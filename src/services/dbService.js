import { supabase } from '../config/supabase.js';
import { extractPhone, isLidJid, isPhoneJid, isUsableContactName } from './dataCleaner.js';
import { logEvent } from './debugConsole.js';
import { findContactsForIds, identityPatch, sortSyncedContacts, linkFoundContacts, hasRealName } from './contactIdentity.js';

// `area` groups related failures in the console (default 'db' for
// generic contact/conversation bookkeeping; callers pass 'ads' or
// 'campaign' for anything on those specific paths).
function logDbFailure(step, context, error, area = 'db') {
    logEvent({
        level: 'error', area, event: `db.${step}_failed`, message: `${step} failed: ${error?.message || error}`,
        business_id: context?.businessId ?? null, contact_id: context?.contactId ?? null,
        details: { ...context, error: { message: error?.message, details: error?.details, hint: error?.hint, code: error?.code } },
    });
    console.error(`[DB] ${step} failed`, {
        ...context,
        message: error?.message,
        details: error?.details || null,
        hint: error?.hint || null,
        code: error?.code || null,
        stack: error?.stack || null,
    });
}

const CONTACT_COLS = 'id, lead_state, name, is_ad_lead, lead_type, original_ad_id, ad_attribution_id';

// The business's own name(s), so we never save them as a customer's name.
const OWNER_NAMES_TTL_MS = 10 * 60 * 1000;
const ownerNamesCache = new Map();
// Contacts are unique per WhatsApp account (social id within an account). The business-level key is only used for
// businesses that have no account yet.
const contactConflict = (accountId) => (accountId ? 'account_id, social_platform, social_id' : 'business_id, social_platform, social_id');

export async function getOwnerNames(businessId) {
    const hit = ownerNamesCache.get(businessId);
    if (hit && Date.now() - hit.at < OWNER_NAMES_TTL_MS) return hit.names;
    let names = [];
    try {
        const { data } = await supabase.from('businesses').select('name').eq('business_id', businessId).maybeSingle();
        if (data?.name) names = [data.name];
    } catch { /* best effort - the name guard just gets weaker, ingestion carries on */ }
    ownerNamesCache.set(businessId, { at: Date.now(), names });
    return names;
}

const lidDigits = (jid) => (isLidJid(jid) ? jid.split('@')[0] : '');

// Finds the contact a chat belongs to under EITHER of its identities (phone JID or LID), an id it was merged from, or
// its number (a contact the owner added by hand, or a LID contact whose number we know) - so one person never
// becomes two contacts. See contactIdentity.js.
async function findExistingContact(businessId, ids, accountId = null) {
    const found = await findContactsForIds(supabase, businessId, ids, accountId);
    for (const id of ids) if (found.has(id)) return found.get(id);
    return null;
}

// jid    - the chat's primary identity (what extractMessageJid returned)
// altJid - the chat's other identity when WhatsApp supplied both (LID <-> phone JID)
// accountId - the WhatsApp account (number) the chat came in on; contacts are separate per account
const LAST_SEEN_REFRESH_MS = 5 * 60_000;
const recentContactWrites = new Map();   // contact id -> { at, row } of our last update

export async function getOrCreateContact(businessId, jid, pushName, altJid = null, accountId = null) {
    const ids = [...new Set([jid, altJid].filter(Boolean))];
    const lidJid = ids.find(isLidJid) || null;
    const pnJid = ids.find(isPhoneJid) || null;
    // phone is ONLY ever a real number: from a phone JID, never from a LID.
    const phone = pnJid ? extractPhone(pnJid) : (lidJid ? null : extractPhone(jid));
    try {
        const ownerNames = await getOwnerNames(businessId);
        const name = isUsableContactName(pushName, ownerNames) ? String(pushName).trim() : null;
        const now = new Date().toISOString();

        const existing = await findExistingContact(businessId, ids, accountId);
        if (existing) {
            // Records any id we did not know yet, fills a missing number, and only names a contact that has no real
            // name - a name the owner gave a customer is not replaced by their WhatsApp profile name.
            const patch = { last_seen: now, ...identityPatch(existing, ids, { name, ownerNames }) };
            // Replace the old bug where a LID's digits were stored as the phone. Never overwrite a real number.
            const phoneIsLidDigits = existing.phone
                && lidDigits(existing.social_id)
                && String(existing.phone).replace(/\D/g, '') === lidDigits(existing.social_id);
            if (phone && phoneIsLidDigits) patch.phone = phone;

            // Nothing to record but "seen again" within LAST_SEEN_REFRESH_MS of our last write: skip the write. A customer
            // sending three messages in a row used to cost three contact updates that changed nothing anyone reads.
            const recent = recentContactWrites.get(existing.id);
            if (Object.keys(patch).length === 1 && recent && Date.now() - recent.at < LAST_SEEN_REFRESH_MS) return recent.row;

            const { data: updated, error } = await supabase
                .from('contacts')
                .update(patch)
                .eq('id', existing.id)
                .select(CONTACT_COLS)
                .single();
            if (error) throw error;
            if (recentContactWrites.size > 50_000) recentContactWrites.clear();
            recentContactWrites.set(existing.id, { at: Date.now(), row: updated });
            return updated;
        }

        // New contact. Prefer the LID as the stable identity when we know it, with the
        // real phone alongside - a later LID-only message then still finds this row.
        const payload = {
            business_id: businessId,
            social_platform: 'whatsapp',
            social_id: lidJid || jid,
            last_seen: now
        };
        if (accountId) payload.account_id = accountId;
        if (phone) payload.phone = phone;
        if (name) payload.name = name;

        const { data: created, error } = await supabase
            .from('contacts')
            .upsert(payload, {
                onConflict: contactConflict(accountId),
                ignoreDuplicates: false
            })
            .select(CONTACT_COLS)
            .single();

        if (error) throw error;
        if (created?.id) recentContactWrites.set(created.id, { at: Date.now(), row: created });
        return created;
    } catch (error) {
        logDbFailure('getOrCreateContact', { businessId, accountId, jid, altJid, pushName, phone }, error);
        throw new Error(`Contact lookup/create failed: ${error.message}`);
    }
}

// Bulk contact writer for contacts.set / contacts.upsert / history sync.
// Differences from the three inline upserts it replaces:
//   - a LID never becomes `phone`
//   - 'Unknown' / numeric / owner names are never written (the old code wrote
//     'Unknown' over a real name whenever a sync carried no name)
//   - columns we have no value for are OMITTED, so an existing name/phone is never
//     blanked; rows are grouped by shape so PostgREST doesn't null the gaps
//   - duplicate ids in one batch are collapsed (they made Postgres reject the batch)
// `extraFields` are applied to every row (history sync passes the new-lead defaults).
export async function upsertContactBatch(businessId, rawContacts, { extraFields = {}, returning = false, accountId = null } = {}) {
    const ownerNames = await getOwnerNames(businessId);
    const now = new Date().toISOString();
    const bySocialId = new Map();

    for (const c of rawContacts) {
        if (!c?.id) continue;
        const row = { business_id: businessId, social_platform: 'whatsapp', social_id: c.id, last_seen: now, ...extraFields };
        if (accountId) row.account_id = accountId;
        const phone = isLidJid(c.id) ? null : extractPhone(c.id);
        if (phone) row.phone = phone;
        const candidate = c.name || c.notify || c.verifiedName;
        if (isUsableContactName(candidate, ownerNames)) row.name = String(candidate).trim();
        bySocialId.set(c.id, row);
    }

    const groups = new Map();
    for (const row of bySocialId.values()) {
        const shape = Object.keys(row).sort().join(',');
        if (!groups.has(shape)) groups.set(shape, []);
        groups.get(shape).push(row);
    }

    const data = [];
    let firstError = null;
    for (const rows of groups.values()) {
        const query = supabase.from('contacts').upsert(rows, { onConflict: contactConflict(accountId) });
        const { data: out, error } = returning ? await query.select('id, social_id') : await query;
        if (error) { firstError = firstError || error; continue; }
        if (out) data.push(...out);
    }
    return { data, error: firstError, count: bySocialId.size };
}

// contacts.set / contacts.upsert: names and numbers for the people WhatsApp tells us about. Someone the business
// already has under another id or by number is linked to that contact instead of being added a second time, and a
// name the owner gave a customer is never replaced by their WhatsApp profile name.
export async function syncWhatsAppContacts(businessId, rawContacts, accountId = null) {
    const ownerNames = await getOwnerNames(businessId);
    const { known, fresh, links, found } = await sortSyncedContacts(supabase, businessId, rawContacts, undefined, accountId);
    const linked = await linkFoundContacts(supabase, links, { ownerNames });
    const knownRows = known.map((c) => (hasRealName(found.get(c.id)?.name, ownerNames) ? { id: c.id } : c));
    const { error, count } = await upsertContactBatch(businessId, [...knownRows, ...fresh], { accountId });
    return { error, linked, written: count };
}

// A contact belongs to one account, so its conversation does too (the database copies the contact's account).
// contact -> conversation never changes once made (one conversation per business+contact), so it is remembered
// instead of being looked up for every incoming message. Bounded: the oldest entries are dropped past CONV_CACHE_MAX.
const CONV_CACHE_MAX = 50_000;
const conversationIds = new Map();
function rememberConversation(key, id) {
    if (conversationIds.size >= CONV_CACHE_MAX) conversationIds.delete(conversationIds.keys().next().value);
    conversationIds.set(key, id);
    return id;
}

export async function getOrCreateConversation(businessId, contactId, jid) {
    const cacheKey = `${businessId}|${contactId}`;
    const known = conversationIds.get(cacheKey);
    if (known) return known;
    const id = await findOrCreateConversation(businessId, contactId, jid);
    return id ? rememberConversation(cacheKey, id) : id;
}

async function findOrCreateConversation(businessId, contactId, jid) {
    try {
        const { data: existing, error: fetchError } = await supabase
            .from('conversations')
            .select('id')
            .eq('business_id', businessId)
            .eq('contact_id', contactId)
            .maybeSingle();

        if (fetchError) throw fetchError;
        if (existing) return existing.id;

        const payload = {
            business_id: businessId,
            contact_id: contactId,
            external_id: jid,
            channel: 'whatsapp',
            type: 'dm',
            status: 'open',
            ai_enabled: true,
            active_agent: 'manager'
        };

        const { data: created, error: createError } = await supabase
            .from('conversations')
            .insert(payload)
            .select('id')
            .single();

        if (createError) {
            if (createError.code !== '23505') throw createError;

            const { data: concurrentConversation, error: retryError } = await supabase
                .from('conversations')
                .select('id')
                .eq('business_id', businessId)
                .eq('contact_id', contactId)
                .maybeSingle();

            if (retryError) throw retryError;
            if (concurrentConversation) return concurrentConversation.id;
            throw createError;
        }
        return created.id;
    } catch (error) {
        logDbFailure('getOrCreateConversation', { businessId, contactId, jid }, error);
        throw new Error(`Conversation lookup/create failed: ${error.message}`);
    }
}

export async function recordAdAttribution(businessId, contactId, adData, accountId = null) {
    if (!adData?.ad_id) return null;
    try {
        if (!accountId) {
            const { data: owner } = await supabase.from('contacts').select('account_id').eq('id', contactId).maybeSingle();
            accountId = owner?.account_id ?? null;
        }
        const { data: adRecord, error: adError } = await supabase
            .from('ad_attributions')
            .upsert({
                business_id:      businessId,
                ...(accountId ? { account_id: accountId } : {}),
                ad_id:            adData.ad_id,
                ad_headline:      adData.ad_headline,
                ad_body:          adData.ad_body,
                ad_thumbnail_url: adData.ad_thumbnail_url,
                ad_source_url:    adData.ad_source_url,
                ad_platform:      adData.ad_platform,
            }, { onConflict: accountId ? 'account_id, ad_id' : 'business_id, ad_id', ignoreDuplicates: false })
            .select('id')
            .single();

        if (adError) throw adError;

        // Everything we know about the ad goes on the contact, so lists, filters and AI drafts can use it without
        // another lookup. (ad_id / ad_body / thumbnail used to be filled only after an analysis run.)
        const adFields = {
            is_ad_lead:        true,
            ad_attribution_id: adRecord.id,
            ad_id:             adData.ad_id,
            original_ad_id:    adData.ad_id,
            ad_headline:       adData.ad_headline,
            ad_body:           adData.ad_body,
            ad_thumbnail_url:  adData.ad_thumbnail_url,
            ad_source_url:     adData.ad_source_url,
            ad_platform:       adData.ad_platform,
            ad_attributed_at:  adData.captured_at || new Date().toISOString()
        };

        // An ad click means a real customer, so the chat becomes a business lead. The one exception is a type the
        // owner set themselves (or an old "personal" mark): that stays. This used to force 'business' on every ad
        // message, which brought back chats the owner had marked as personal.
        const { data: current, error: currentError } = await supabase
            .from('contacts').select('lead_type, lead_type_source').eq('id', contactId).maybeSingle();
        if (currentError) throw currentError;
        const ownerSet = current?.lead_type_source === 'manual' || (current?.lead_type === 'personal' && !current?.lead_type_source);
        if (!ownerSet) adFields.lead_type = 'business';

        const { error: contactError } = await supabase.from('contacts').update(adFields).eq('id', contactId);

        if (contactError) throw contactError;

        logEvent({
            level: 'ok', area: 'ads', event: 'ads.attributed', message: `Contact attributed to ad ${adData.ad_id}`,
            business_id: businessId, contact_id: contactId,
            details: { adId: adData.ad_id, adPlatform: adData.ad_platform, adHeadline: adData.ad_headline },
        });
        return adRecord.id;
    } catch (error) {
        logDbFailure('recordAdAttribution', { businessId, contactId, adId: adData?.ad_id }, error, 'ads');
        return null;
    }
}

export async function updateLeadStateOnReply(contactId, currentState) {
    const transitionStates = ['new', 'stalled', 'ghosted', 'warm'];
    if (!transitionStates.includes(currentState)) return;

    try {
        const { error } = await supabase.from('contacts').update({ lead_state: 'engaged' }).eq('id', contactId);
        if (error) throw error;
        const recent = recentContactWrites.get(contactId);
        if (recent?.row) recent.row = { ...recent.row, lead_state: 'engaged' };   // the next message of a burst does not repeat this
    } catch (error) {
        logDbFailure('updateLeadStateOnReply', { contactId, currentState }, error);
    }
}

// Cheap, local sentiment for reactions — no AI round-trip needed since an
// emoji reaction is already a compact, explicit signal. Text replies go
// through campaignReplyIntentClassifier.js instead (see that file for why
// this can't happen inline here — it needs the AI infra that only lives
// in the followup-engine service, not this one).
const POSITIVE_REACTIONS = new Set(['👍', '❤️', '❤', '😍', '🔥', '🙌', '✅', '🎉', '😂', '💯']);
const NEGATIVE_REACTIONS = new Set(['👎', '😡', '💔', '😢', '😞']);

function classifyReactionEmoji(emoji) {
    if (!emoji) return null;
    if (POSITIVE_REACTIONS.has(emoji)) return 'positive';
    if (NEGATIVE_REACTIONS.has(emoji)) return 'negative';
    return 'neutral';
}

// A lead wrote to us: find the campaign message this answers and mark it replied. The matching lives in the
// attribute_campaign_reply database function so it is one atomic step. It treats an uploaded contact and the
// same person's real WhatsApp chat as one lead (matched by phone), looks at sends from the last 7 days even if
// the campaign has since finished, and answers only the most recent send, once. Returns the step event id
// (the follow-up engine uses it to classify the reply) or null when this was not a reply to a campaign.
export async function recordCampaignStepReply(businessId, contactId, sentAtIso = null) {
    try {
        const { data, error } = await supabase.rpc('attribute_campaign_reply', {
            p_business_id: businessId,
            p_contact_id: contactId,
            p_at: sentAtIso || new Date().toISOString(),
        });
        if (error) throw error;
        const hit = Array.isArray(data) ? data[0] : data;
        if (!hit?.step_event_id) return null;

        logEvent({
            level: 'ok', area: 'campaign', event: 'campaign.reply_attributed',
            message: 'Inbound reply attributed to a campaign step',
            business_id: businessId, contact_id: contactId, entity_id: hit.step_event_id,
            details: { enrollmentId: hit.enrollment_id, campaignId: hit.campaign_id, enrolledContactId: hit.lead_id },
        });
        return hit.step_event_id;
    } catch (error) {
        logDbFailure('recordCampaignStepReply', { businessId, contactId }, error, 'campaign');
        return null;
    }
}

// A lead reacted to one of our messages. reactedMessageId is the WhatsApp id of the message that was reacted to;
// the database function finds the campaign step that message belonged to. Zero matches simply means the
// reaction was to something that was not a campaign send, which is normal and not logged as an event.
export async function recordCampaignStepReaction(businessId, reactedMessageId, emoji, sentAtIso = null) {
    if (!reactedMessageId || !emoji) return 0;
    try {
        const { data, error } = await supabase.rpc('attribute_campaign_reaction', {
            p_business_id: businessId,
            p_reacted_whatsapp_message_id: reactedMessageId,
            p_emoji: emoji,
            p_intent: classifyReactionEmoji(emoji),
            p_at: sentAtIso || new Date().toISOString(),
        });
        if (error) throw error;
        const matched = Number(data ?? 0);
        if (matched > 0) {
            logEvent({
                level: 'ok', area: 'campaign', event: 'campaign.reaction_attributed',
                message: `Reaction "${emoji}" attributed to a campaign step`,
                business_id: businessId, entity_id: reactedMessageId, details: { emoji, matched },
            });
        }
        return matched;
    } catch (error) {
        logDbFailure('recordCampaignStepReaction', { businessId, reactedMessageId }, error, 'campaign');
        return 0;
    }
}

// Marks a conversation as needing its lead stage re-classified. Called when a
// lead responds. The follow-up engine's stage classifier only calls OpenAI for
// conversations carrying this stamp (after a short quiet period), so this is
// what turns "poll every minute" into "react to lead activity".
// Overwriting the timestamp on every response is intentional: the classifier
// uses it as a watermark, so a message that arrives mid-classification is not lost.
// Never throws: a failure here must not break message ingestion.
export async function requestStageReview(conversationId, reason = 'responded') {
    if (!conversationId) return;
    try {
        const { error } = await supabase
            .from('conversations')
            .update({ stage_review_requested_at: new Date().toISOString(), stage_review_reason: reason })
            .eq('id', conversationId);
        if (error) throw error;
    } catch (error) {
        logDbFailure('requestStageReview', { conversationId, reason }, error);
    }
}

// A burst of messages from one customer cancels their queued follow-ups once, not once per message. Safe: the sender
// also refuses to send to anyone who wrote in the last few minutes (lead_recently_active), whatever the queue says.
const CANCEL_DEBOUNCE_MS = 60_000;
const lastCancelAt = new Map();

export async function cancelPendingFollowUps(contactId) {
    const at = lastCancelAt.get(contactId);
    if (at && Date.now() - at < CANCEL_DEBOUNCE_MS) return;
    if (lastCancelAt.size > 50_000) lastCancelAt.clear();
    lastCancelAt.set(contactId, Date.now());
    try {
        const { data: cancelled, error } = await supabase.from('follow_up_queue')
            .update({ status: 'cancelled', skip_reason: 'lead_replied' })
            .eq('contact_id', contactId)
            .in('status', ['pending', 'ready_to_send'])
            .select('campaign_id');

        if (error) throw error;

        // A lead who replied must also leave the campaigns whose messages were just cancelled. Cancelling only the queue row
        // left the enrollment open, so the campaign scheduler queued the same step again and the lead got it anyway.
        // Follow-up AI campaigns (ai_managed) keep the lead enrolled: their planner decides what happens after a reply.
        let campaignIds = [...new Set((cancelled ?? []).map(r => r.campaign_id).filter(Boolean))];
        if (campaignIds.length) {
            const { data: plain } = await supabase.from('campaigns').select('id').in('id', campaignIds).neq('ai_managed', true);
            campaignIds = (plain ?? []).map(c => c.id);
        }
        if (campaignIds.length) {
            const { error: exitError } = await supabase.from('campaign_enrollments')
                .update({ status: 'exited' })
                .eq('lead_id', contactId)
                .in('campaign_id', campaignIds)
                .in('status', ['pending', 'active']);
            if (exitError) throw exitError;
        }
    } catch (error) {
        logDbFailure('cancelPendingFollowUps', { contactId }, error);
    }
}

export function aggregateSentimentTrend(snapshots = [], anchorDate = new Date(), weeks = 8) {
    if (!Array.isArray(snapshots) || snapshots.length === 0) return [];

    const since = new Date(anchorDate);
    since.setDate(since.getDate() - weeks * 7);

    const buckets = {};

    for (const snapshot of snapshots) {
        const createdAt = snapshot.created_at || snapshot.createdAt;
        if (!createdAt) continue;

        const d = new Date(createdAt);
        const weekIdx = Math.floor((d - since) / (7 * 24 * 3600 * 1000));
        
        if (!Number.isFinite(weekIdx) || weekIdx < 0 || weekIdx >= weeks) continue;

        if (!buckets[weekIdx]) buckets[weekIdx] = [];
        buckets[weekIdx].push(Number(snapshot.sentiment_score));
    }

    return Object.keys(buckets)
        .sort((a, b) => Number(a) - Number(b))
        .map((idx, index) => {
            const scores = buckets[idx].filter((score) => Number.isFinite(score));
            if (!scores.length) return null;

            const avg = scores.reduce((sum, value) => sum + value, 0) / scores.length;
            return { week: `W${index + 1}`, score: (avg + 1) / 2 };
        })
        .filter(Boolean);
}

export async function getSentimentTrend(businessId, weeks = 8) {
    try {
        const since = new Date();
        since.setDate(since.getDate() - weeks * 7);

        const { data: snapshots, error } = await supabase
            .from('sentiment_snapshots')
            .select('sentiment_score, created_at')
            .eq('business_id', businessId)
            .gte('created_at', since.toISOString())
            .order('created_at', { ascending: true });

        if (error) throw error;

        return aggregateSentimentTrend(snapshots || [], new Date(), weeks);
    } catch (error) {
        logDbFailure('getSentimentTrend', { businessId, weeks }, error);
        return [];
    }
}

export async function getMarketIntelligence(businessId) {
    return { market_intelligence: { business_id: businessId } };
}

export async function getDashboardMetrics(businessId) {
    const [marketData, sentimentTrend] = await Promise.all([
        getMarketIntelligence(businessId),
        getSentimentTrend(businessId),
    ]);

    return {
        ...marketData,
        sentiment_trend: sentimentTrend,
    };
}