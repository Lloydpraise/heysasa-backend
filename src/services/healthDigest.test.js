import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHealthDigest, messageShape } from './healthDigest.js';
import { buildHealthReport, renderHealthMarkdown, evaluate, healthThresholds } from './healthReport.js';

const resources = () => ({ rssMb: 200, heapUsedMb: 90, load1: 0.4, cpus: 4, freeMemMb: 3000, totalMemMb: 8000, diskFreePct: 60, diskFreeGb: 40 });
const at = (t) => new Date(t).toISOString();

test('messageShape folds ids, numbers and query strings into one shape', () => {
  const a = messageShape('GET 500 https://x.supabase.co/rest/v1/contacts?id=eq.8f1c2b3a-1111-2222-3333-444455556666 took 812ms');
  const b = messageShape('GET 500 https://x.supabase.co/rest/v1/contacts?id=eq.9999 took 3021ms');
  assert.equal(a, b);
  assert.equal(messageShape('send to 254712345678@s.whatsapp.net failed'), messageShape('send to 254799999999@s.whatsapp.net failed'));
});

test('groups repeated errors, counts Supabase load and survives a restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-'));
  const file = path.join(dir, 'digest.json');
  let t = Date.parse('2026-12-15T08:10:00Z');
  const d = createHealthDigest({ file, now: () => t, sampleResources: resources });
  d.start();
  for (let i = 0; i < 30; i++) {
    d.record({ ts: at(t), level: 'error', area: 'sender', event: 'send.failed', message: `Send to lead ${1000 + i} failed: 503`, business_id: i % 2 ? 'biz-a' : 'biz-b' });
  }
  // backend's own client: one event per call
  d.record({ ts: at(t), level: 'debug', area: 'db', event: 'db.ok', message: 'GET 200 ...', details: { method: 'GET', url: 'https://x.supabase.co/rest/v1/contacts?select=*' } });
  d.record({ ts: at(t), level: 'warn', area: 'db', event: 'db.slow', message: 'GET 200 slow', details: { method: 'GET', url: 'https://x.supabase.co/rest/v1/messages' } });
  // engine dbGuard: one stats line per minute
  d.record({ ts: at(t), level: 'warn', area: 'db', event: 'db.high_volume', message: 'engine 1200 calls', details: { total: 1200, perSecond: 20, blocked: 0, top: { 'GET conversations': 1100, 'PATCH follow_up_queue': 100 } } });
  d.record({ ts: at(t), level: 'error', area: 'db', event: 'db.error', message: '[engine] GET conversations -> 500 (+4 identical in the last minute): boom', details: { key: 'GET conversations', status: 500, repeats: 4 } });
  d.stop();

  t += 3600_000; // an hour later, after a restart
  const d2 = createHealthDigest({ file, now: () => t, sampleResources: resources });
  d2.start();
  const s = d2.summarize(24);
  d2.stop();

  const send = s.issues.find((i) => i.event === 'send.failed');
  assert.equal(send.count, 30);
  assert.equal(send.businesses.length, 2);
  assert.equal(send.isNew, true);
  const dbErr = s.issues.find((i) => i.event === 'db.error');
  assert.equal(dbErr.count, 5);
  assert.ok(!s.issues.find((i) => i.event === 'db.high_volume'), 'load lines are counted as load, not listed as issues');
  assert.equal(s.db.calls, 1202);
  assert.equal(s.db.slow, 1);
  assert.equal(s.db.peakPerSecond, 20);
  assert.equal(s.db.highVolumeMinutes, 1);
  assert.equal(s.db.topTargets[0].target, 'GET conversations');
  assert.equal(s.db.errors, 5);
  assert.equal(s.resourcesWorst.rssMb, 200);
});

test('drops hours older than seven days', () => {
  let t = Date.parse('2026-12-01T08:00:00Z');
  const d = createHealthDigest({ now: () => t, sampleResources: resources });
  d.record({ ts: at(t), level: 'error', area: 'system', event: 'old', message: 'old thing' });
  t += 8 * 24 * 3600_000;
  d.save();
  const s = d.summarize(168);
  assert.equal(s.issues.length, 0);
});

test('report flags crashes, database strain and missing snapshot; renders markdown', async () => {
  let t = Date.parse('2026-12-15T08:00:00Z');
  const d = createHealthDigest({ now: () => t, sampleResources: resources });
  d.record({ ts: at(t), level: 'error', area: 'system', event: 'crash.uncaught_exception', message: 'Cannot read properties of undefined' });
  for (let i = 0; i < 60; i++) d.record({ ts: at(t), level: 'info', area: 'db', event: 'db.stats', message: 'stats', details: { total: 9000, perSecond: 150, top: { 'GET conversations': 9000 } } });
  const report = await buildHealthReport({
    digest: d,
    env: {},
    now: () => t,
    checks: {
      server: () => ({ commit: 'abc', uptimeSec: 3600, restartsLast24h: 1, node: 'v22', deploy: { state: 'done', at: at(t) } }),
      engine: () => ({ running: false, restarts: 2 }),
      openai: () => ({ available: true }),
      evolution: () => { throw new Error('ECONNREFUSED'); },
      queue: () => ({ pending: 3, failed: 2, overdueReady: 7 }),
      sessions: () => ({ byStatus: { connected: 1, disconnected: 1 }, notConnected: [{ instance_name: 'shop1', status: 'disconnected' }] }),
      dbSnapshot: () => ({ missingFunction: true }),
    },
  });
  assert.equal(report.status, 'critical');
  const titles = report.findings.map((f) => f.title).join('\n');
  assert.match(titles, /crashed 1 time/);
  assert.match(titles, /engine is not running/);
  assert.match(titles, /Evolution API/);
  assert.match(titles, /Supabase requests running at about/);
  assert.match(titles, /ready to send but over an hour late/);
  assert.match(titles, /snapshot not installed/);
  assert.equal(report.findings[0].severity, 'critical');
  const md = renderHealthMarkdown(report);
  assert.match(md, /# HeySasa health report: CRITICAL/);
  assert.match(md, /GET conversations/);
});

test('database snapshot thresholds', () => {
  const summary = createHealthDigest({ sampleResources: resources }).summarize(24);
  const MB = 1024 * 1024;
  const findings = evaluate({
    summary,
    t: healthThresholds({}),
    live: {
      dbSnapshot: {
        db_size_bytes: 470 * MB, max_connections: 60, connections: { active: 10, idle: 40 }, waiting_on_locks: 0,
        long_running: [{ seconds: 400, query: 'select * from messages' }], cache_hit_pct: 99.5,
        cron_failures_24h: [{ jobid: 27, jobname: 'stage-classifier', failures: 24, last_message: 'timeout' }], cron_history_rows: 250000,
        top_tables: [{ table: 'public.system_logs', total_bytes: 160 * MB, live_rows: 100000, dead_rows: 400000 }],
      },
    },
  });
  const titles = findings.map((f) => `${f.severity} ${f.title}`).join('\n');
  assert.match(titles, /critical Database is 470 MB, 94%/);
  assert.match(titles, /warn 50 of 60 database connections/);
  assert.match(titles, /running over a minute/);
  assert.match(titles, /pg_cron job/);
  assert.match(titles, /250,000 rows/);
  assert.match(titles, /Dead-row bloat in public.system_logs/);
});
