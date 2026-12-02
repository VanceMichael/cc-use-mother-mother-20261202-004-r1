import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Desk, credentials, cargo, run } from './client.js';

test('不合法的协议输入不会落单，授权错误及分页参数各自可识别', async t => {
  const desk = await Desk.create();
  t.after(() => desk.close());
  const auth = await desk.raw(null, '/bookings');
  assert.equal(auth.status, 401);
  assert.equal(auth.headers.get('www-authenticate'), 'Bearer');
  const method = await desk.raw('alpha', '/bookings', { method: 'DELETE' });
  assert.equal(method.status, 405);
  assert.equal(method.headers.get('allow'), 'POST, GET');
  const noKey = await desk.raw('alpha', '/bookings', { method: 'POST', body: '{}' });
  assert.equal(noKey.status, 400);
  assert.equal((await noKey.json()).error, 'idempotency_key');
  const headers = { 'content-type': 'application/json', 'idempotency-key': 'bad' };
  const malformed = await desk.raw('alpha', '/bookings', { method: 'POST', headers, body: '{missing' });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error, 'invalid_json');
  const oversized = await desk.raw('alpha', '/bookings', {
    method: 'POST', headers, body: JSON.stringify({ padding: 'x'.repeat(33_000) }),
  });
  assert.equal(oversized.status, 413);
  const deep = await desk.raw('alpha', '/bookings', {
    method: 'POST', headers, body: '{"payload":' + '['.repeat(30) + '0' + ']'.repeat(30) + '}',
  });
  assert.equal(deep.status, 400);
  assert.equal((await deep.json()).error, 'json_depth');
  await desk.error('alpha', '/bookings?limit=1&limit=2', undefined, 422, 'invalid_input');
  await desk.error('alpha', '/quotes', { ...cargo(), boxes: 0.5 }, 422, 'invalid_input');
  await desk.error('desk', '/runs', run('bad', 'A', 'C', 60, 110, { carrier: 'no-one' }), 422, 'invalid_input');
  assert.deepEqual((await desk.ok('alpha', '/bookings')).items, []);
});

test('正式命令入口读取授权文件并在进程关闭后保留业务变更', { timeout: 10_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rail-cli-'));
  const db = join(dir, 'work.sqlite');
  const accessPath = join(dir, 'access.json');
  const auth = credentials();
  await writeFile(accessPath, JSON.stringify(auth.access), { mode: 0o600 });
  t.after(() => rm(dir, { recursive: true, force: true }));

  async function launch() {
    const child = spawn(process.execPath, ['dist/src/main.js', '--db', db, '--access', accessPath, '--port', '0'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const finished = once(child, 'exit');
    const lines = createInterface({ input: child.stdout });
    let failure = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { failure += chunk; });
    const first = await Promise.race([
      once(lines, 'line').then(([line]) => String(line)),
      finished.then(() => { throw new Error(failure); }),
    ]);
    const port = JSON.parse(first).port as number;
    assert.ok(port > 0);
    return {
      station: 'http://127.0.0.1:' + port,
      async close() {
        child.kill('SIGTERM');
        assert.deepEqual(await finished, [0, null]);
      },
    };
  }

  const now = Date.now();
  const draft = {
    ...run('startup', 'A', 'C', 60, 90),
    cutoff: now + 610000, depart: now + 1000000, arrive: now + 2000000,
  };
  const initial = await launch();
  try {
    const response = await fetch(initial.station + '/runs', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + auth.tokens.desk,
        'content-type': 'application/json',
        'idempotency-key': 'run-cli',
      },
      body: JSON.stringify(draft),
    });
    assert.equal(response.status, 201);
    const saved = await response.json();
    assert.equal(saved.id, draft.id);
    assert.equal(saved.version, 1);
  } finally {
    await initial.close();
  }
  const resumed = await launch();
  try {
    const response = await fetch(resumed.station + '/runs/startup', {
      headers: { authorization: 'Bearer ' + auth.tokens.desk },
    });
    assert.equal(response.status, 200);
    const stored = await response.json();
    assert.equal(stored.depart, draft.depart);
    assert.equal(stored.remaining.kg, draft.kg);
  } finally {
    await resumed.close();
  }
});

test('运营窗口分开短期预留和已逾期预留，停售车次不计可售容量', async t => {
  const desk = await Desk.create();
  t.after(() => desk.close());
  await desk.add(run('running', 'A', 'C', 60, 90), run('stopped', 'A', 'C', 80, 100));
  await desk.hold('alpha', ['running'], { kind: 'chilled' });
  const before = await desk.ok('desk', '/overview');
  assert.equal(before.lanes[0].boxesLeft, 3);
  assert.equal(before.lanes[0].chilledLeft, 1);
  assert.equal(before.backlog.activeHolds, 1);
  await desk.ok('desk', '/runs/stopped/suspend', { version: 1, reason: '临时停售' });
  desk.timeAt(16);
  const after = await desk.ok('desk', '/overview');
  assert.equal(after.lanes[0].openRuns, 1);
  assert.equal(after.lanes[0].suspendedRuns, 1);
  assert.equal(after.lanes[0].boxesLeft, 2);
  assert.equal(after.backlog.activeHolds, 0);
  assert.equal(after.backlog.expiredHolds, 1);
  await desk.error('desk', '/overview?from=42&until=44', undefined, 422, 'invalid_input');
  await desk.error('alpha', '/overview', undefined, 403, 'forbidden');
});
