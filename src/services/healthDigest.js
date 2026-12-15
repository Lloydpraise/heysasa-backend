// Health digest: a compact, rolling summary of what went wrong, kept on the server (never in Supabase).
//
// WHY: the debug console is built for a person watching live. A daily check (Claude, or you on your phone) needs
// the opposite: one small answer to "what broke in the last 24 hours, and is the database under strain?".
// system_logs in Supabase is the wrong home for that: it is what filled the free tier before, and every read of it
// is another request against the quota. So this module listens to the same event stream as the console and keeps
// only counters:
//   - every warn/error, grouped by area + event + message shape ("db.error on contacts -> 500" seen 340 times),
//     with first/last seen, a sample message, the businesses it touched, and an hour-by-hour count;
//   - Supabase request volume per hour, from the backend's own client and from the engine/analyser db.stats
//     lines, with the busiest tables and the peak requests/second;
//   - server resources (memory, load, disk) sampled every 5 minutes;
//   - crashes, engine exits and restarts.
// It is saved to a small JSON file next to the code (.runtime/health-digest.json, git-ignored) every few minutes
// and on shutdown, so a restart or deploy does not wipe the day. Seven days are kept.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOUR_MS = 3600_000;
const KEEP_HOURS = 24 * 7;
const MAX_ISSUES = 400;
const SAVE_EVERY_MS = 5 * 60_000;
const SAMPLE_EVERY_MS = 5 * 60_000;
const MAX_TARGETS_PER_HOUR = 40;

// Turns "GET 500 https://x.supabase.co/rest/v1/contacts?id=eq.8f1c..." and "lead 4411 failed after 3021ms"
// into one shape, so 500 repeats of the same problem become one line with a count instead of 500 lines.
export function messageShape(message) {
    return String(message || '')
        .replace(/https?:\/\/[^\s?]+(\?\S*)?/g, (url) => url.split('?')[0])
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
        .replace(/\b\d{6,}@[a-z.]+/gi, '<jid>')
        .replace(/\+?\d[\d\s-]{7,}\d/g, '<number>')
        .replace(/\d+(\.\d+)?/g, 'N')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 160);
}

const hourKey = (ms) => new Date(Math.floor(ms / HOUR_MS) * HOUR_MS).toISOString().slice(0, 13) + ':00Z';

function emptyHour(key) {
    return {
        hour: key,
        levels: {},                 // level -> count (every event, debug included)
        db: { calls: 0, errors: 0, slow: 0, peakPerSecond: 0, blocked: 0, highVolumeMinutes: 0, targets: {} },
        resources: null,            // worst sample of the hour
        crashes: 0,
        engineExits: 0,
    };
}

export function createHealthDigest({
    file = null,
    now = () => Date.now(),
    fsImpl = fs,
    sampleResources = defaultResourceSample,
} = {}) {
    let state = { version: 1, hours: {}, issues: {} };

    function load() {
        if (!file) return;
        try {
            const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
            if (parsed && parsed.version === 1 && parsed.hours && parsed.issues) state = parsed;
        } catch { /* first run, or a damaged file: start fresh */ }
        prune();
    }

    function save() {
        prune();
        if (!file) return;
        try {
            fsImpl.mkdirSync(path.dirname(file), { recursive: true });
            const tmp = `${file}.tmp`;
            fsImpl.writeFileSync(tmp, JSON.stringify(state));
            fsImpl.renameSync(tmp, file);
        } catch { /* best effort: the digest must never break the server */ }
    }

    function prune() {
        const oldest = hourKey(now() - KEEP_HOURS * HOUR_MS);
        for (const key of Object.keys(state.hours)) if (key < oldest) delete state.hours[key];
        for (const [id, issue] of Object.entries(state.issues)) {
            for (const key of Object.keys(issue.byHour)) if (key < oldest) delete issue.byHour[key];
            if (!Object.keys(issue.byHour).length) delete state.issues[id];
        }
        const ids = Object.keys(state.issues);
        if (ids.length > MAX_ISSUES) {
            ids.sort((a, b) => (state.issues[a].lastSeen < state.issues[b].lastSeen ? -1 : 1))
                .slice(0, ids.length - MAX_ISSUES)
                .forEach((id) => delete state.issues[id]);
        }
    }

    function hour(ms = now()) {
        const key = hourKey(ms);
        if (!state.hours[key]) state.hours[key] = emptyHour(key);
        return state.hours[key];
    }

    function addTarget(h, target, calls, errors = 0) {
        if (!target) return;
        const t = h.db.targets;
        if (!t[target] && Object.keys(t).length >= MAX_TARGETS_PER_HOUR) target = 'other';
        t[target] = t[target] || { calls: 0, errors: 0 };
        t[target].calls += calls;
        t[target].errors += errors;
    }

    function noteDb(row, h) {
        const d = row.details || {};
        // The backend's own client (config/supabase.js) logs one event per call: db.ok / db.slow / db.error
        // with details.method + details.url. The engine and analyser (dbGuard) log a db.stats line per minute
        // instead, and their db.error lines are summaries whose calls the next db.stats already counts.
        if (['db.ok', 'db.slow', 'db.error', 'db.network_error'].includes(row.event) && d.method && !d.key) {
            const target = tableFromUrl(d.url);
            const failed = row.event === 'db.error' || row.event === 'db.network_error';
            h.db.calls += 1;
            if (failed) h.db.errors += 1;
            if (row.event === 'db.slow') h.db.slow += 1;
            addTarget(h, `${d.method} ${target}`, 1, failed ? 1 : 0);
            return;
        }
        if (row.event === 'db.stats' || row.event === 'db.high_volume') {
            const total = Number(d.total) || 0;
            h.db.calls += total;
            h.db.blocked += Number(d.blocked) || 0;
            h.db.peakPerSecond = Math.max(h.db.peakPerSecond, Number(d.perSecond) || 0);
            if (row.event === 'db.high_volume') h.db.highVolumeMinutes += 1;
            for (const [target, n] of Object.entries(d.top || {})) addTarget(h, target, Number(n) || 0);
            return;
        }
        if (row.event === 'db.error' && d.key) h.db.errors += 1 + (Number(d.repeats) || 0);
    }

    function record(row) {
        try {
            const ts = Date.parse(row.ts) || now();
            const h = hour(ts);
            h.levels[row.level] = (h.levels[row.level] || 0) + 1;
            if (row.area === 'db') noteDb(row, h);
            if (String(row.event).startsWith('crash.')) h.crashes += 1;
            if (row.event === 'engine.exit' && row.level === 'error') h.engineExits += 1;
            if (row.level !== 'warn' && row.level !== 'error') return;
            // db.stats lines above 15 req/s arrive as warn: they are load, counted above, not an "issue" row each minute.
            if (row.event === 'db.high_volume') return;

            const shape = messageShape(row.message);
            const id = `${row.level}|${row.area}|${row.event}|${shape}`;
            const key = hourKey(ts);
            const iso = new Date(ts).toISOString();
            let issue = state.issues[id];
            if (!issue) {
                issue = state.issues[id] = {
                    level: row.level, area: row.area, event: row.event, shape,
                    sample: String(row.message || '').slice(0, 400),
                    firstSeen: iso, lastSeen: iso, byHour: {}, businesses: [],
                };
            }
            const repeats = Number(row.details?.repeats) || 0;   // dbGuard folds identical errors into one line
            issue.byHour[key] = (issue.byHour[key] || 0) + 1 + repeats;
            issue.lastSeen = iso;
            issue.sample = String(row.message || '').slice(0, 400);
            if (row.business_id && !issue.businesses.includes(row.business_id) && issue.businesses.length < 8) {
                issue.businesses.push(row.business_id);
            }
        } catch { /* never let the digest break logging */ }
    }

    function sample() {
        try {
            const s = sampleResources();
            const h = hour();
            const r = h.resources;
            h.resources = r ? {
                rssMb: Math.max(r.rssMb, s.rssMb),
                heapUsedMb: Math.max(r.heapUsedMb, s.heapUsedMb),
                load1: Math.max(r.load1, s.load1),
                cpus: s.cpus,
                freeMemMb: Math.min(r.freeMemMb, s.freeMemMb),
                totalMemMb: s.totalMemMb,
                diskFreePct: s.diskFreePct == null ? r.diskFreePct : Math.min(r.diskFreePct ?? 100, s.diskFreePct),
                diskFreeGb: s.diskFreeGb ?? r.diskFreeGb,
            } : s;
        } catch { /* sampling is best effort */ }
    }

    // ─── Reading ────────────────────────────────────────────────────────────
    function window(hours) {
        const from = hourKey(now() - (hours - 1) * HOUR_MS);
        return Object.values(state.hours).filter((h) => h.hour >= from).sort((a, b) => (a.hour < b.hour ? -1 : 1));
    }

    function summarize(hours = 24) {
        const span = Math.max(1, Math.min(KEEP_HOURS, Math.round(hours)));
        const from = hourKey(now() - (span - 1) * HOUR_MS);
        const prevFrom = hourKey(now() - (2 * span - 1) * HOUR_MS);
        const hs = window(span);

        const levels = {};
        const db = { calls: 0, errors: 0, slow: 0, blocked: 0, highVolumeMinutes: 0, peakPerSecond: 0, busiestHour: null, targets: {} };
        let crashes = 0;
        let engineExits = 0;
        let worst = null;
        for (const h of hs) {
            for (const [lvl, n] of Object.entries(h.levels)) levels[lvl] = (levels[lvl] || 0) + n;
            db.calls += h.db.calls; db.errors += h.db.errors; db.slow += h.db.slow;
            db.blocked += h.db.blocked; db.highVolumeMinutes += h.db.highVolumeMinutes;
            db.peakPerSecond = Math.max(db.peakPerSecond, h.db.peakPerSecond);
            if (!db.busiestHour || h.db.calls > db.busiestHour.calls) db.busiestHour = { hour: h.hour, calls: h.db.calls };
            for (const [t, v] of Object.entries(h.db.targets)) {
                db.targets[t] = db.targets[t] || { calls: 0, errors: 0 };
                db.targets[t].calls += v.calls; db.targets[t].errors += v.errors;
            }
            crashes += h.crashes; engineExits += h.engineExits;
            if (h.resources) {
                const r = h.resources;
                worst = worst ? {
                    rssMb: Math.max(worst.rssMb, r.rssMb), heapUsedMb: Math.max(worst.heapUsedMb, r.heapUsedMb),
                    load1: Math.max(worst.load1, r.load1), cpus: r.cpus,
                    freeMemMb: Math.min(worst.freeMemMb, r.freeMemMb), totalMemMb: r.totalMemMb,
                    diskFreePct: r.diskFreePct == null ? worst.diskFreePct : Math.min(worst.diskFreePct ?? 100, r.diskFreePct),
                    diskFreeGb: r.diskFreeGb ?? worst.diskFreeGb,
                } : { ...r };
            }
        }
        const coveredHours = hs.length;
        db.perDayEstimate = coveredHours ? Math.round((db.calls / coveredHours) * 24) : 0;
        db.topTargets = Object.entries(db.targets).sort((a, b) => b[1].calls - a[1].calls).slice(0, 10)
            .map(([target, v]) => ({ target, calls: v.calls, errors: v.errors }));
        delete db.targets;

        const issues = Object.values(state.issues).map((issue) => {
            let count = 0; let previous = 0;
            for (const [k, n] of Object.entries(issue.byHour)) {
                if (k >= from) count += n;
                else if (k >= prevFrom) previous += n;
            }
            return { ...issue, count, previousWindowCount: previous, byHour: undefined, isNew: issue.firstSeen >= new Date(Date.parse(from)).toISOString() };
        }).filter((i) => i.count > 0)
            .sort((a, b) => (a.level === b.level ? b.count - a.count : a.level === 'error' ? -1 : 1));

        return {
            windowHours: span,
            coveredHours,
            trackingSince: Object.keys(state.hours).sort()[0] || null,
            levels,
            crashes,
            engineExits,
            db,
            resourcesWorst: worst,
            resourcesNow: safeSample(sampleResources),
            issues: issues.slice(0, 40),
            issueCount: issues.length,
            hourly: hs.map((h) => ({ hour: h.hour, errors: h.levels.error || 0, warns: h.levels.warn || 0, dbCalls: h.db.calls, peakPerSecond: h.db.peakPerSecond })),
        };
    }

    let timers = [];
    function start({ onEvent } = {}) {
        load();
        if (onEvent) onEvent(record);
        sample();
        timers = [setInterval(sample, SAMPLE_EVERY_MS), setInterval(save, SAVE_EVERY_MS)];
        for (const t of timers) t.unref?.();
    }
    function stop() { for (const t of timers) clearInterval(t); timers = []; save(); }

    return { start, stop, record, sample, save, load, summarize, _state: () => state };
}

function tableFromUrl(url) {
    try {
        const p = new URL(url).pathname;
        const m = p.match(/\/rest\/v1\/(rpc\/)?([^/?]+)/);
        if (m) return m[1] ? `rpc:${m[2]}` : m[2];
        return p.split('/').slice(0, 3).join('/') || 'unknown';
    } catch { return 'unknown'; }
}

function safeSample(fn) { try { return fn(); } catch { return null; } }

export function defaultResourceSample() {
    const mem = process.memoryUsage();
    let diskFreePct = null; let diskFreeGb = null;
    try {
        const s = fs.statfsSync('/');
        diskFreePct = Math.round((s.bavail / s.blocks) * 1000) / 10;
        diskFreeGb = Math.round(((s.bavail * s.bsize) / 1024 ** 3) * 10) / 10;
    } catch { /* statfs not available on this platform */ }
    return {
        rssMb: Math.round(mem.rss / 1024 / 1024),
        heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
        load1: Math.round(os.loadavg()[0] * 100) / 100,
        cpus: os.cpus().length,
        freeMemMb: Math.round(os.freemem() / 1024 / 1024),
        totalMemMb: Math.round(os.totalmem() / 1024 / 1024),
        diskFreePct,
        diskFreeGb,
    };
}
