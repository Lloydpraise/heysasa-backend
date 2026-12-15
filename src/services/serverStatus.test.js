import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServerStatus } from './serverStatus.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'srvstat-'));

test('records starts, clean stops and crashes across restarts', () => {
  const dir = tmp();
  const file = path.join(dir, 'starts.json');
  let t = Date.parse('2026-12-15T10:00:00Z');
  const a = createServerStatus({ file, now: () => t, pid: 1, commit: 'aaa' });
  a.recordStart();
  t += 60_000; a.recordStop('stopped (SIGTERM)');
  t += 5_000;
  const b = createServerStatus({ file, now: () => t, pid: 2, commit: 'bbb' });
  b.recordStart();                       // b never stops: looks like a crash to the next start
  t += 120_000;
  const c = createServerStatus({ file, now: () => t, pid: 3, commit: 'ccc' });
  c.recordStart();
  t += 30_000;
  const snap = c.snapshot();
  assert.equal(snap.commit, 'ccc');
  assert.equal(snap.uptimeSec, 30);
  assert.equal(snap.restartsLast24h, 2);
  assert.equal(snap.previous.endedBy, 'crash_or_kill');
  assert.equal(snap.recentStarts[2].endedBy, 'stopped (SIGTERM)');
  assert.equal(snap.deploy, null);
});

test('deploy state: in progress, done, and stalled after 15 minutes', () => {
  const dir = tmp();
  const deployStateFile = path.join(dir, 'deploy.json');
  let t = Date.parse('2026-12-15T10:00:00Z');
  const s = createServerStatus({ file: path.join(dir, 's.json'), deployStateFile, now: () => t });
  s.recordStart();
  fs.writeFileSync(deployStateFile, JSON.stringify({ state: 'installing', at: new Date(t).toISOString(), from: 'a1', to: 'b2', message: 'Installing packages' }));
  assert.equal(s.snapshot().deploy.inProgress, true);
  t += 16 * 60_000;
  assert.deepEqual([s.snapshot().deploy.state, s.snapshot().deploy.inProgress], ['stalled', false]);
  fs.writeFileSync(deployStateFile, JSON.stringify({ state: 'done', at: new Date(t).toISOString(), to: 'b2' }));
  assert.equal(s.snapshot().deploy.inProgress, false);
});

test('a broken status file never throws', () => {
  const dir = tmp();
  const file = path.join(dir, 'starts.json');
  const deployStateFile = path.join(dir, 'deploy.json');
  fs.writeFileSync(file, '{not json');
  fs.writeFileSync(deployStateFile, '{not json');
  const s = createServerStatus({ file, deployStateFile });
  s.recordStart();
  assert.equal(s.snapshot().ok, true);
  assert.equal(s.snapshot().deploy, null);
});
