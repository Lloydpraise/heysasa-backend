// Builds the daily health report: the digest (what went wrong, Supabase volume, server resources) plus a handful of
// live checks, turned into a short list of findings with a severity. GET /debug/api/health-report serves it as
// JSON, or as Markdown with ?format=md, which is what the daily Claude check reads.
//
// Cost per report: 4 small Supabase requests (2 queue counts, whatsapp_sessions statuses, one health_db_snapshot
// RPC) and one Evolution ping. Nothing is written anywhere.

const CHECK_TIMEOUT_MS = 8000;
const MB = 1024 * 1024;

function num(env, name, fallback) {
    const v = Number(env[name]);
    return Number.isFinite(v) && v > 0 ? v : fallback;
}

export function healthThresholds(env = process.env) {
    return {
        dbLimitMb: num(env, 'HEALTH_DB_LIMIT_MB', 500),              // Supabase free tier database size
        dbCallsPerDayWarn: num(env, 'HEALTH_DB_CALLS_PER_DAY_WARN', 100_000),
        dbCallsPerDayCritical: num(env, 'HEALTH_DB_CALLS_PER_DAY_CRITICAL', 300_000),
        dbPeakPerSecondWarn: num(env, 'HEALTH_DB_PEAK_RPS_WARN', 15),
        failedQueueWarn: num(env, 'HEALTH_FAILED_QUEUE_WARN', 25),
        restartsWarn: num(env, 'HEALTH_RESTARTS_WARN', 4),
    };
}

async function timed(fn) {
    if (!fn) return { skipped: true };
    let timer;
    try {
        return await Promise.race([
            Promise.resolve().then(fn),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${CHECK_TIMEOUT_MS / 1000}s`)), CHECK_TIMEOUT_MS); }),
        ]);
    } catch (error) {
        return { checkFailed: true, error: error?.message || String(error) };
    } finally {
        clearTimeout(timer);
    }
}

// checks: { server, engine, openai, evolution, queue, sessions, dbSnapshot } — each an async () => object.
export async function buildHealthReport({ digest, checks = {}, hours = 24, env = process.env, now = () => Date.now() }) {
    const t = healthThresholds(env);
    const names = ['server', 'engine', 'openai', 'evolution', 'queue', 'sessions', 'dbSnapshot'];
    const results = await Promise.all(names.map((n) => timed(checks[n])));
    const live = Object.fromEntries(names.map((n, i) => [n, results[i]]));
    const summary = digest.summarize(hours);
    const findings = evaluate({ summary, live, t });
    const rank = { critical: 2, warn: 1, info: 0 };
    findings.sort((a, b) => rank[b.severity] - rank[a.severity]);
    const status = findings.some((f) => f.severity === 'critical') ? 'critical'
        : findings.some((f) => f.severity === 'warn') ? 'warn' : 'ok';
    return { ok: true, status, generatedAt: new Date(now()).toISOString(), windowHours: summary.windowHours, findings, live, digest: summary, thresholds: t };
}

export function evaluate({ summary, live, t }) {
    const out = [];
    const add = (severity, area, title, detail = null) => out.push({ severity, area, title, detail });

    // ── Server and processes
    const server = live.server;
    if (summary.crashes > 0) add('critical', 'server', `Backend crashed ${summary.crashes} time(s) in the last ${summary.windowHours}h`, 'See the crash.* issues below for the error.');
    if (server && !server.checkFailed) {
        if (server.restartsLast24h >= t.restartsWarn) add('warn', 'server', `Backend restarted ${server.restartsLast24h} times in 24h`, 'Deploys restart it too; several restarts with no new commit point at crashes or pm2 memory limits.');
        if (server.previous?.endedBy === 'crash_or_kill') add('warn', 'server', 'The run before this one ended without a clean stop (crash, kill or reboot)', `It started ${server.previous.startedAt}.`);
        const deploy = server.deploy;
        if (deploy && ['failed', 'stalled', 'error'].includes(deploy.state)) add('critical', 'deploy', `Last deploy is ${deploy.state}`, deploy.message || null);
    }
    const engine = live.engine;
    if (engine && !engine.checkFailed && engine.running === false) add('critical', 'engine', 'Follow-up engine is not running', 'No follow-ups or campaign sends go out while it is down.');
    if (summary.engineExits > 0) add('warn', 'engine', `Follow-up engine exited with an error ${summary.engineExits} time(s)`, 'The backend restarts it after 5 s; repeated exits mean a crash loop.');

    // ── Outside services
    const evo = live.evolution;
    if (evo && (evo.checkFailed || evo.ok === false)) add('critical', 'whatsapp', 'Evolution API (WhatsApp) is not answering', evo.error || `HTTP ${evo.status}`);
    const ai = live.openai;
    if (ai && !ai.checkFailed && ai.available === false) add('critical', 'openai', 'OpenAI is marked unavailable', ai.message || ai.reason || null);

    const sessions = live.sessions;
    if (sessions && !sessions.checkFailed && sessions.notConnected?.length) {
        add('info', 'whatsapp', `${sessions.notConnected.length} WhatsApp number(s) not connected`, sessions.notConnected.slice(0, 8).map((s) => `${s.instance_name} (${s.status})`).join(', '));
    }

    const queue = live.queue;
    if (queue && !queue.checkFailed) {
        if (queue.failed >= t.failedQueueWarn) add('warn', 'followups', `${queue.failed} follow-ups in failed state`, 'Check /debug Queue for the dispatch errors; transient ones can be retried there.');
        if (queue.overdueReady > 0) add('warn', 'followups', `${queue.overdueReady} follow-ups ready to send but over an hour late`, 'The sender is stuck, the number is disconnected, or a lane is paused.');
    }

    // ── Supabase load, as seen from the server
    const db = summary.db;
    if (db.perDayEstimate >= t.dbCallsPerDayCritical) add('critical', 'database', `Supabase requests running at about ${db.perDayEstimate.toLocaleString('en')} a day`, `Free tier trouble started around 300k/day in Oct. Busiest: ${topTargets(db)}`);
    else if (db.perDayEstimate >= t.dbCallsPerDayWarn) add('warn', 'database', `Supabase requests running at about ${db.perDayEstimate.toLocaleString('en')} a day`, `Busiest: ${topTargets(db)}`);
    if (db.peakPerSecond >= t.dbPeakPerSecondWarn || db.highVolumeMinutes > 0) add('warn', 'database', `Supabase request bursts: peak ${db.peakPerSecond}/s, ${db.highVolumeMinutes} high-volume minute(s)`, 'A loop or a big batch is hammering one table; see busiest tables.');
    if (db.blocked > 0) add('warn', 'database', `Circuit breaker blocked ${db.blocked} Supabase call(s)`, 'One endpoint failed 100 times in a row; see db.circuit_open in issues.');
    if (db.errors > 50) add('warn', 'database', `${db.errors} failed Supabase calls`, null);
    if (db.slow > 50) add('warn', 'database', `${db.slow} slow Supabase calls (over 800 ms)`, null);

    // ── Database itself
    const snap = live.dbSnapshot;
    if (snap?.missingFunction) {
        add('info', 'database', 'Database snapshot not installed yet', 'Run supabase/migrations/20261215000000_health_db_snapshot.sql in the Supabase SQL editor to add size, connection and slow-query checks.');
    } else if (snap && !snap.checkFailed && !snap.skipped) {
        const sizeMb = Math.round((snap.db_size_bytes || 0) / MB);
        const pct = Math.round((sizeMb / t.dbLimitMb) * 100);
        if (pct >= 90) add('critical', 'database', `Database is ${sizeMb} MB, ${pct}% of the ${t.dbLimitMb} MB plan limit`, `Biggest: ${bigTables(snap)}`);
        else if (pct >= 75) add('warn', 'database', `Database is ${sizeMb} MB, ${pct}% of the ${t.dbLimitMb} MB plan limit`, `Biggest: ${bigTables(snap)}`);
        const totalConn = Object.values(snap.connections || {}).reduce((a, b) => a + Number(b || 0), 0);
        if (snap.max_connections && totalConn / snap.max_connections >= 0.7) add('warn', 'database', `${totalConn} of ${snap.max_connections} database connections in use`, null);
        if (snap.long_running?.length) add('warn', 'database', `${snap.long_running.length} query(ies) running over a minute`, snap.long_running.slice(0, 3).map((q) => `${q.seconds}s: ${q.query}`).join(' | '));
        if (snap.waiting_on_locks > 3) add('warn', 'database', `${snap.waiting_on_locks} queries waiting on locks`, null);
        if (Array.isArray(snap.cron_failures_24h) && snap.cron_failures_24h.length) {
            add('warn', 'database', `${snap.cron_failures_24h.length} pg_cron job(s) failing`, snap.cron_failures_24h.slice(0, 4).map((c) => `${c.jobname || c.jobid}: ${c.failures}x ${c.last_message || ''}`.trim()).join(' | '));
        }
        if (snap.cron_history_rows > 100_000) add('warn', 'database', `cron.job_run_details holds ${snap.cron_history_rows.toLocaleString('en')} rows`, 'Old cron history; safe to delete rows older than 7 days.');
        const bloated = (snap.top_tables || []).filter((tb) => tb.total_bytes > 10 * MB && tb.dead_rows > tb.live_rows * 0.5 && tb.dead_rows > 10_000);
        if (bloated.length) add('warn', 'database', `Dead-row bloat in ${bloated.map((tb) => tb.table).join(', ')}`, 'VACUUM would reclaim space.');
        if (snap.cache_hit_pct != null && snap.cache_hit_pct < 95) add('warn', 'database', `Cache hit rate ${snap.cache_hit_pct}% (healthy is 99%)`, 'The database is reading from disk a lot: more RAM or fewer big scans.');
    } else if (snap?.checkFailed) {
        add('warn', 'database', 'Database snapshot failed', snap.error);
    }

    // ── Server resources
    const r = summary.resourcesWorst || summary.resourcesNow;
    if (r) {
        if (r.diskFreePct != null && r.diskFreePct < 10) add('critical', 'server', `Disk almost full: ${r.diskFreePct}% free (${r.diskFreeGb} GB)`, 'Check docker images, pm2 logs and /root/deploy.log.');
        else if (r.diskFreePct != null && r.diskFreePct < 20) add('warn', 'server', `Disk ${r.diskFreePct}% free (${r.diskFreeGb} GB)`, null);
        if (r.totalMemMb && r.freeMemMb / r.totalMemMb < 0.08) add('warn', 'server', `Memory ran low: ${r.freeMemMb} MB free of ${r.totalMemMb} MB at the worst point`, null);
        if (r.rssMb > 1500) add('warn', 'server', `Backend process grew to ${r.rssMb} MB`, 'Possible memory leak.');
        if (r.cpus && r.load1 > r.cpus * 2) add('warn', 'server', `CPU load peaked at ${r.load1} on ${r.cpus} core(s)`, null);
    }

    // ── Errors in the logs
    const errors = summary.issues.filter((i) => i.level === 'error');
    const fresh = errors.filter((i) => i.isNew);
    if (fresh.length) add('warn', 'errors', `${fresh.length} new kind(s) of error appeared`, fresh.slice(0, 5).map((i) => `${i.event} x${i.count}: ${i.sample.slice(0, 120)}`).join(' | '));
    const spikes = summary.issues.filter((i) => !i.isNew && i.count >= 20 && i.count >= 3 * Math.max(1, i.previousWindowCount));
    if (spikes.length) add('warn', 'errors', `${spikes.length} problem(s) spiked vs the day before`, spikes.slice(0, 5).map((i) => `${i.event} ${i.previousWindowCount}→${i.count}`).join(' | '));

    if (summary.coveredHours < Math.min(summary.windowHours, 6)) add('info', 'report', `Only ${summary.coveredHours}h of history so far (tracking since ${summary.trackingSince || 'now'})`, null);
    return out;
}

function topTargets(db) {
    return db.topTargets.slice(0, 4).map((x) => `${x.target} ${x.calls.toLocaleString('en')}`).join(', ') || 'n/a';
}
function bigTables(snap) {
    return (snap.top_tables || []).slice(0, 4).map((tb) => `${tb.table} ${Math.round(tb.total_bytes / MB)} MB`).join(', ');
}

// ── Markdown, for Claude and for reading on a phone ─────────────────────────
export function renderHealthMarkdown(report) {
    const L = [];
    const icon = { ok: 'OK', warn: 'WARN', critical: 'CRITICAL' }[report.status];
    const d = report.digest;
    L.push(`# HeySasa health report: ${icon}`);
    L.push(`Generated ${report.generatedAt} for the last ${report.windowHours}h (history covers ${d.coveredHours}h, since ${d.trackingSince || 'n/a'}).`);
    L.push('');
    L.push('## Findings');
    if (!report.findings.length) L.push('- Nothing needs attention.');
    for (const f of report.findings) L.push(`- **${f.severity.toUpperCase()}** [${f.area}] ${f.title}${f.detail ? `. ${f.detail}` : ''}`);

    const s = report.live.server;
    L.push('', '## Server');
    if (s && !s.checkFailed) {
        L.push(`- Commit ${s.commit}, up ${Math.round(s.uptimeSec / 3600 * 10) / 10}h, ${s.restartsLast24h} restart(s) in 24h, node ${s.node}`);
        if (s.deploy) L.push(`- Last deploy: ${s.deploy.state} at ${s.deploy.at}${s.deploy.to ? ` (${s.deploy.to})` : ''}`);
    }
    const e = report.live.engine;
    if (e && !e.checkFailed) L.push(`- Follow-up engine: ${e.running ? 'running' : 'NOT running'}, ${e.restarts ?? 0} restart(s)${e.lastExit ? `, last exit ${e.lastExit.at} code ${e.lastExit.code}` : ''}`);
    const r = d.resourcesNow; const w = d.resourcesWorst;
    if (r) L.push(`- Now: backend ${r.rssMb} MB, load ${r.load1}/${r.cpus} cores, ${r.freeMemMb}/${r.totalMemMb} MB RAM free, disk ${r.diskFreePct ?? '?'}% free`);
    if (w) L.push(`- Worst in window: backend ${w.rssMb} MB, load ${w.load1}, ${w.freeMemMb} MB RAM free, disk ${w.diskFreePct ?? '?'}% free`);
    const evo = report.live.evolution; const ai = report.live.openai;
    if (evo) L.push(`- Evolution: ${evo.ok ? `ok (${evo.durationMs} ms)` : `DOWN ${evo.error || evo.status || ''}`}`);
    if (ai && !ai.checkFailed) L.push(`- OpenAI: ${ai.available === false ? `UNAVAILABLE ${ai.message || ''}` : 'available'}`);

    L.push('', '## Supabase load (from this server)');
    L.push(`- ${d.db.calls.toLocaleString('en')} requests in the window (about ${d.db.perDayEstimate.toLocaleString('en')}/day), ${d.db.errors} failed, ${d.db.slow} slow, peak ${d.db.peakPerSecond}/s, ${d.db.blocked} blocked by breaker`);
    if (d.db.busiestHour) L.push(`- Busiest hour ${d.db.busiestHour.hour}: ${d.db.busiestHour.calls.toLocaleString('en')} requests`);
    if (d.db.topTargets.length) L.push(`- Busiest: ${d.db.topTargets.map((x) => `${x.target} ${x.calls.toLocaleString('en')}${x.errors ? ` (${x.errors} err)` : ''}`).join(', ')}`);

    const snap = report.live.dbSnapshot;
    L.push('', '## Database');
    if (snap?.missingFunction) L.push('- health_db_snapshot() not installed yet.');
    else if (snap?.checkFailed) L.push(`- Snapshot failed: ${snap.error}`);
    else if (snap && !snap.skipped) {
        L.push(`- Size ${Math.round(snap.db_size_bytes / MB)} MB of ${report.thresholds.dbLimitMb} MB; cache hit ${snap.cache_hit_pct}%; connections ${JSON.stringify(snap.connections)} of ${snap.max_connections}; ${snap.waiting_on_locks} waiting on locks`);
        L.push(`- Biggest tables: ${(snap.top_tables || []).slice(0, 8).map((tb) => `${tb.table} ${Math.round(tb.total_bytes / MB)} MB (${tb.dead_rows} dead)`).join(', ')}`);
        if (snap.long_running?.length) L.push(`- Long-running: ${snap.long_running.map((q) => `${q.seconds}s ${q.query}`).join(' | ')}`);
        if (Array.isArray(snap.cron_failures_24h)) L.push(`- pg_cron failures (24h): ${snap.cron_failures_24h.length ? snap.cron_failures_24h.map((c) => `${c.jobname || c.jobid} x${c.failures}`).join(', ') : 'none'}; history rows ${snap.cron_history_rows}`);
        if (Array.isArray(snap.top_statements) && snap.top_statements.length) {
            L.push('- Heaviest statements since stats reset:');
            for (const q of snap.top_statements.slice(0, 5)) L.push(`  - ${q.calls} calls, ${q.total_seconds}s total, ${q.mean_ms} ms avg: \`${q.query}\``);
        }
    }

    const q = report.live.queue; const ss = report.live.sessions;
    L.push('', '## Follow-ups and WhatsApp');
    if (q && !q.checkFailed) L.push(`- Queue: ${q.pending} pending, ${q.failed} failed, ${q.overdueReady} ready-to-send over an hour late`);
    if (ss && !ss.checkFailed) L.push(`- Sessions: ${Object.entries(ss.byStatus || {}).map(([k, v]) => `${v} ${k}`).join(', ') || 'none'}`);
    const failedChecks = Object.entries(report.live).filter(([, v]) => v?.checkFailed);
    if (failedChecks.length) L.push('', `Checks that could not run: ${failedChecks.map(([k, v]) => `${k} (${v.error})`).join('; ')}`);

    L.push('', `## Issues (${d.issueCount} kinds; levels in window: ${JSON.stringify(d.levels)})`);
    if (!d.issues.length) L.push('- No warnings or errors.');
    for (const i of d.issues.slice(0, 25)) {
        const trend = i.isNew ? 'NEW' : `prev ${i.previousWindowCount}`;
        L.push(`- ${i.level} ${i.area}/${i.event} x${i.count} (${trend}; last ${i.lastSeen}${i.businesses.length ? `; ${i.businesses.length} business(es)` : ''}): ${i.sample.replace(/\s+/g, ' ').slice(0, 220)}`);
    }

    L.push('', '## Hourly (errors / warns / db calls / peak req/s)');
    L.push(d.hourly.map((h) => `${h.hour.slice(11, 13)}h ${h.errors}/${h.warns}/${h.dbCalls}/${h.peakPerSecond}`).join(' · ') || 'n/a');
    return L.join('\n');
}
