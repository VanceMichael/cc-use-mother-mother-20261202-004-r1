import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Desk, cargo, run, when } from './client.js';

test('询舱同时约束冷位、载重和最短接续时间，并按到达时间排序', async t => {
  const desk = await Desk.create();
  t.after(() => desk.close());
  await desk.add(
    run('first', 'A', 'B', 60, 90),
    run('tooSoon', 'B', 'C', 119, 130, { gate: 'border' }),
    run('usable', 'B', 'C', 120, 165, { gate: 'border' }),
    run('noCold', 'A', 'C', 60, 100, { chilledSlots: 0 }),
    run('light', 'A', 'C', 90, 105, { kg: 649 }),
    run('late', 'A', 'C', 75, 180),
  );
  const inquiry = cargo({ kind: 'chilled' });
  const result = await desk.ok('alpha', '/quotes', inquiry);
  assert.deepEqual(result.quotes.map((quote: { arrival: number }) => quote.arrival), [when(165), when(180)]);
  assert.deepEqual(result.quotes[0].legs.map((leg: { runId: string }) => leg.runId), ['first', 'usable']);
  assert.equal(result.quotes[0].total, 1180);
  assert.equal(result.quotes[0].legs[1].gate, 'border');
  const ordinary = await desk.ok('alpha', '/quotes', cargo());
  assert.equal(ordinary.quotes[0].legs[0].runId, 'noCold');
  const noPath = await desk.ok('alpha', '/quotes', cargo({ kind: 'chilled', deadline: when(140) }));
  assert.deepEqual(noPath.quotes, []);
});

test('两位客户并发争同一路径时只产生一个完整承诺，等待超时后释放全部资源', async t => {
  const desk = await Desk.create();
  t.after(() => desk.close());
  await desk.add(run('first', 'A', 'B', 60, 90), run('last', 'B', 'C', 130, 160, { slots: 1 }));
  const input = { ...cargo(), runIds: ['first', 'last'], runVersions: [1, 1] };
  const replies = await Promise.all([
    desk.call('alpha', '/bookings', input),
    desk.call('beta', '/bookings', input),
  ]);
  assert.deepEqual(replies.map(item => item.status).sort(), [201, 409]);
  const failed = replies.find(item => item.status === 409)!;
  assert.equal(failed.body.error, 'capacity_shortage');
  assert.equal(failed.body.details.runId, 'last');
  const success = replies.find(item => item.status === 201)!;
  const id = success.body.id;
  assert.equal(success.body.holdUntil, when(15));
  const owner = success.body.customer as 'alpha' | 'beta';
  const other = owner === 'alpha' ? 'beta' : 'alpha';
  assert.equal((await desk.ok('desk', '/runs/first')).remaining.slots, 1);
  assert.equal((await desk.ok('desk', '/runs/last')).remaining.slots, 0);
  assert.deepEqual((await desk.ok(other, '/bookings')).items, []);
  desk.timeAt(15);
  assert.equal((await desk.ok(owner, '/bookings/' + id)).status, 'expired');
  assert.equal((await desk.ok('desk', '/runs/last')).remaining.slots, 1);
  await desk.error(owner, '/bookings/' + id + '/confirm', { version: 1 }, 409, 'hold_expired');
  const sweep = await desk.ok('desk', '/holds/expire', { limit: 1 });
  assert.deepEqual(sweep.expired, [id]);
  const history = await desk.ok(owner, '/bookings/' + id + '/history');
  assert.deepEqual(history.items.map((item: { action: string }) => item.action), ['held', 'hold_expired']);
  assert.equal((await desk.hold(other, ['first', 'last'])).status, 'held');
});

test('提交回执跨重启重放，同一凭据不能改变路线或数量', async t => {
  const desk = await Desk.create();
  t.after(() => desk.close());
  await desk.add(run('direct', 'A', 'C', 60, 90));
  const payload = { ...cargo(), runIds: ['direct'], runVersions: [1] };
  const first = await desk.call('alpha', '/bookings', payload, 'desk-order-1');
  assert.equal(first.status, 201);
  assert.equal(first.replayed, null);
  await desk.restart();
  const replay = await desk.call('alpha', '/bookings', { runVersions: [1], runIds: ['direct'], ...cargo() }, 'desk-order-1');
  assert.equal(replay.status, 201);
  assert.equal(replay.replayed, 'true');
  assert.deepEqual(replay.body, first.body);
  const invalid = await desk.call('alpha', '/bookings', { ...payload, kg: 646 }, 'desk-order-1');
  assert.equal(invalid.status, 409);
  assert.equal(invalid.body.error, 'idempotency_mismatch');
  const outsider = await desk.call('beta', '/bookings', payload, 'desk-order-1');
  assert.equal(outsider.status, 201);
  assert.notEqual(outsider.body.id, first.body.id);
  assert.equal((await desk.ok('desk', '/runs/direct')).remaining.slots, 0);
  const listed = await desk.ok('alpha', '/bookings');
  assert.deepEqual(listed.items.map((item: { id: string }) => item.id), [first.body.id]);
});

test('容量调小不会抹掉已确认的重量承诺，已改车次版号会使旧询价失效', async t => {
  const desk = await Desk.create();
  t.after(() => desk.close());
  await desk.add(run('direct', 'A', 'C', 60, 90));
  const held = await desk.hold('alpha', ['direct'], { kind: 'chilled' });
  await desk.confirm(held.id);
  const below = await desk.error('desk', '/runs/direct/capacity', {
    version: 1, slots: 2, kg: 649, chilledSlots: 1,
  }, 409, 'capacity_committed');
  assert.deepEqual(below.details, { slots: 1, kg: 650, chilledSlots: 1 });
  const adjusted = await desk.ok('desk', '/runs/direct/capacity', { version: 1, slots: 3, kg: 2200, chilledSlots: 2 });
  assert.equal(adjusted.version, 2);
  const payload = { ...cargo(), runIds: ['direct'], runVersions: [1] };
  await desk.error('beta', '/bookings', payload, 409, 'quote_changed');
  const confirmed = await desk.booking(held.id);
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.commitment, 590);
  const updated = await desk.hold('beta', ['direct'], {}, [2]);
  assert.equal(updated.status, 'held');
  const history = await desk.ok('desk', '/runs/direct/history');
  assert.equal(history.items[1].action, 'capacity_changed');
  assert.equal(JSON.parse(history.items[1].reason).after.chilledSlots, 2);
});

test('行程或角色错误不会产生占用，客户取消后才可再次出售', async t => {
  const desk = await Desk.create();
  t.after(() => desk.close());
  await desk.add(run('out', 'A', 'B', 60, 90), run('return', 'B', 'A', 120, 150), run('direct', 'A', 'C', 180, 200));
  await desk.error('alpha', '/bookings', {
    ...cargo(), runIds: ['out', 'return', 'direct'], runVersions: [1, 1, 1],
  }, 409, 'invalid_route');
  assert.equal((await desk.ok('desk', '/runs/out')).remaining.kg, 2000);
  const held = await desk.hold('alpha', ['direct']);
  await desk.error('beta', '/bookings/' + held.id + '/cancel', { version: 1 }, 403, 'forbidden');
  await desk.error('east', '/bookings/' + held.id + '/confirm', { version: 1 }, 403, 'forbidden');
  const cancelled = await desk.ok('alpha', '/bookings/' + held.id + '/cancel', { version: 1 });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal((await desk.booking(held.id)).legs[0].status, 'released');
  assert.equal((await desk.ok('desk', '/runs/direct')).remaining.kg, 2000);
  await desk.error('alpha', '/bookings/' + held.id + '/confirm', { version: 1 }, 409, 'stale_version');
});

test('站点车次与订舱列表按稳定游标分页并保有身份边界', async t => {
  const desk = await Desk.create();
  t.after(() => desk.close());
  await desk.add(
    run('a', 'A', 'C', 60, 90, { slots: 4 }),
    run('b', 'B', 'C', 60, 100),
    run('c', 'A', 'C', 60, 105, { carrier: 'west' }),
  );
  const one = await desk.ok('east', '/runs?station=C&limit=1');
  assert.equal(one.items[0].id, 'a');
  const two = await desk.ok('east', '/runs?station=C&limit=1&after=' + one.next);
  assert.equal(two.items[0].id, 'b');
  assert.equal(two.next, null);
  await desk.error('east', '/runs/c', undefined, 403, 'forbidden');
  const first = await desk.hold('alpha', ['a']);
  const second = await desk.hold('alpha', ['a']);
  await desk.hold('beta', ['c']);
  const a = await desk.ok('alpha', '/bookings?limit=1');
  const b = await desk.ok('alpha', '/bookings?limit=1&after=' + a.next);
  assert.deepEqual(new Set([a.items[0].id, b.items[0].id]), new Set([first.id, second.id]));
  assert.equal(b.next, null);
  await desk.error('alpha', '/bookings?after=bad', undefined, 422, 'invalid_cursor');
});
