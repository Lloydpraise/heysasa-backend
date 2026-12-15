// Restart history and "is it restarting right now" for the debug console.
//
// Each start of the backend is appended to a small JSON file (the last 20 starts). A clean stop (pm2 restart, deploy,
// SIGTERM/SIGINT) marks the current start as stopped, so the next start can tell whether the one before it ended
// cleanly or crashed. The deploy script (scripts/deploy.sh) writes its own progress to DEPLOY_STATE_FILE; while it
// says pulling/installing/restarting, the console shows "updating".
//
// No database is touched: the console polls this every few seconds.

import fs from 'node:fs';
import path from 'node:path';

const MAX_STARTS = 20;
// A deploy that has said "installing" for longer than this has died without finishing: stop showing it as running.
const DEPLOY_STALE_MS = 15 * 60_000;

export function createServerStatus({
    file,
    deployStateFile = null,
    now = () => Date.now(),
    pid = process.pid,
    commit = 'unknown',
    fsImpl = fs,
} = {}) {
    const startedAt = new Date(now()).toISOString();
    let history = [];

    function read() {
        try {
            const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
            return Array.isArray(parsed?.starts) ? parsed.starts : [];
        } catch {
            return [];
        }
    }

    function write() {
        try {
            fsImpl.mkdirSync(path.dirname(file), { recursive: true });
            fsImpl.writeFileSync(file, JSON.stringify({ starts: history }, null, 2));
        } catch { /* status is best-effort: never break the server over it */ }
    }

    // Called once at boot.
    function recordStart() {
        history = read();
        const previous = history[history.length - 1];
        // The previous run never wrote a stop: it crashed, was killed hard, or the machine went down.
        if (previous && !previous.stoppedAt) previous.endedBy = 'crash_or_kill';
        history.push({ startedAt, pid, commit });
        history = history.slice(-MAX_STARTS);
        write();
    }

    // Called on SIGTERM/SIGINT (pm2 restart, deploy) or a crash handler.
    function recordStop(reason) {
        if (!history.length) history = read();
        const current = history.find((s) => s.startedAt === startedAt && s.pid === pid);
        if (!current || current.stoppedAt) return;
        current.stoppedAt = new Date(now()).toISOString();
        current.endedBy = reason;
        write();
    }

    function readDeploy() {
        if (!deployStateFile) return null;
        try {
            const d = JSON.parse(fsImpl.readFileSync(deployStateFile, 'utf8'));
            const at = Date.parse(d?.at);
            const busy = ['pulling', 'installing', 'restarting'].includes(d?.state);
            const stale = busy && Number.isFinite(at) && now() - at > DEPLOY_STALE_MS;
            return {
                state: stale ? 'stalled' : d?.state ?? 'unknown',
                at: d?.at ?? null,
                from: d?.from ?? null,
                to: d?.to ?? null,
                message: d?.message ?? null,
                inProgress: busy && !stale,
            };
        } catch {
            return null;   // no deploy has run since the script was installed
        }
    }

    function snapshot() {
        const starts = history.length ? history : read();
        const previous = starts.length > 1 ? starts[starts.length - 2] : null;
        return {
            ok: true,
            now: new Date(now()).toISOString(),
            pid,
            commit,
            node: process.version,
            startedAt,
            uptimeSec: Math.round((now() - Date.parse(startedAt)) / 1000),
            previous: previous ? { startedAt: previous.startedAt, stoppedAt: previous.stoppedAt ?? null, endedBy: previous.endedBy ?? null, commit: previous.commit ?? null } : null,
            restartsLast24h: Math.max(0, starts.filter((s) => now() - Date.parse(s.startedAt) < 24 * 3600_000).length - 1),
            recentStarts: starts.slice(-10).reverse(),
            deploy: readDeploy(),
        };
    }

    return { recordStart, recordStop, snapshot, startedAt };
}
