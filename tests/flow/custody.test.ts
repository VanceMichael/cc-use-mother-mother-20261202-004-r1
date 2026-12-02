import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Desk, run, when } from './client.js';
import { interruptedJourney } from './recovery.js';

test('停运接续保留实绩，要求新版放行文件，最终只对履行的车次计费', async t => {
  const desk = await Desk.create();
  t.after(() => desk.close());
  const { path, invoice } = await interruptedJourney(desk);
  const first = await desk.ok('finance', path + '/payments', {
    version: invoice.version, amount: 780, reference: 'bank-first',
  }, 201);
  assert.equal(first.outstanding, 1000);
  const replay = await desk.ok('finance', path + '/payments', {
    version: invoice.version, amount: 780, reference: 'bank-first',
  }, 201);
  assert.equal(replay.version, first.version);
  await desk.error('finance', path + '/payments', {
    version: first.version, amount: 1001, reference: 'bank-too-high',
  }, 409, 'payment_exceeds_balance');
  await desk.restart();
  const customer = await desk.ok('alpha', path + '/invoice');
  assert.equal(customer.payments.length, 1);
  assert.equal(customer.state, 'open');
  const paid = await desk.ok('finance', path + '/payments', {
    version: customer.version, amount: 1000, reference: 'bank-last',
  }, 201);
  assert.equal(paid.outstanding, 0);
  assert.equal(paid.state, 'paid');
  const statement = await desk.ok('west', '/billing/statement');
  assert.equal(statement.summary.amount, 1190);
  assert.equal(statement.summary.paidInvoices, 1);
  await desk.error('beta', path + '/invoice', undefined, 403, 'forbidden');
  await desk.error('finance', path + '/invoice', {}, 409, 'invoice_exists');
});

test('旧版批准在替换件提交后立即失效，接货不能引用未来审批', async t => {
  const desk = await Desk.create();
  t.after(() => desk.close());
  await desk.add(run('direct', 'A', 'C', 60, 90));
  const held = await desk.hold('alpha', ['direct']);
  await desk.confirm(held.id);
  await desk.approve(held.id, 'manifest');
  const path = '/bookings/' + held.id;
  desk.timeAt(20);
  let current = await desk.booking(held.id);
  const v2 = await desk.ok('alpha', path + '/documents', {
    kind: 'manifest', version: current.version, reference: 'corrected', validUntil: when(120),
  }, 201);
  assert.equal(v2.revision, 2);
  const queue = await desk.ok('inspection', '/documents/queue');
  assert.equal(queue.items.length, 1);
  assert.equal(queue.items[0].reference, 'corrected');
  current = await desk.booking(held.id);
  const movement = { runId: 'direct', kind: 'load', receipt: 'gate1', at: when(20), version: current.version };
  const pending = await desk.error('east', path + '/movements', movement, 409, 'documents_blocked');
  assert.equal(pending.details[0].reason, 'pending');
  desk.timeAt(25);
  await desk.ok('inspection', path + '/document-reviews', {
    kind: 'manifest', revision: 2, verdict: 'accepted', note: '已核对新版',
  });
  current = await desk.booking(held.id);
  const historical = await desk.error('east', path + '/movements', {
    ...movement, version: current.version,
  }, 409, 'documents_blocked');
  assert.equal(historical.details[0].reason, 'not_yet_approved');
  await desk.move(held.id, 'east', 'direct', 'load', 35);
  const manifest = await desk.ok('east', '/runs/direct/manifest');
  assert.equal(manifest.items[0].status, 'loaded');
  assert.equal(manifest.items[0].receipts[0].at, when(35));
  assert.deepEqual(manifest.totals, { boxes: 1, kg: 650, chilledBoxes: 0 });
  await desk.error('desk', '/runs/direct/suspend', { version: 1, reason: '临时停运' }, 409, 'custody_in_transit');
  const carrierView = await desk.ok('east', path);
  assert.equal(carrierView.customer, undefined);
  assert.equal(carrierView.documents, undefined);
  assert.equal(carrierView.legs[0].cost, undefined);
});

test('发现封志异常时允许卸货但冻结继续装运，非现场复核不能解锁', async t => {
  const desk = await Desk.create();
  t.after(() => desk.close());
  await desk.add(run('east1', 'A', 'B', 60, 90), run('west1', 'B', 'C', 150, 190, { carrier: 'west' }));
  const held = await desk.hold('alpha', ['east1', 'west1']);
  await desk.confirm(held.id);
  await desk.approve(held.id, 'manifest');
  const path = '/bookings/' + held.id;
  const loaded = await desk.move(held.id, 'east', 'east1', 'load', 55);
  const report = { version: loaded.version, runId: 'east1', kind: 'seal', evidence: '封志编号需复核', at: when(55) };
  await desk.error('west', path + '/incidents', report, 403, 'forbidden');
  const incident = await desk.ok('east', path + '/incidents', report, 201);
  const clear = path + '/incidents/' + incident.id + '/clear';
  const tasks = await desk.ok('inspection', '/incidents/queue');
  assert.equal(tasks.items[0].station, null);
  const form = { version: tasks.items[0].version, station: 'B', at: when(55), resolution: '双方复测通过' };
  await desk.error('inspection', clear, form, 409, 'inspection_in_transit');
  const arrived = await desk.move(held.id, 'east', 'east1', 'arrive', 90);
  const pending = await desk.ok('inspection', '/incidents/queue');
  assert.equal(pending.items[0].station, 'B');
  const update = { ...form, version: arrived.version, at: when(90) };
  await desk.error('inspection', clear, { ...update, station: 'C' }, 409, 'inspection_station');
  desk.timeAt(125);
  const board = await desk.ok('west', '/runs/west1/board');
  assert.deepEqual(board.items[0].blocks, ['inspection_required']);
  await desk.error('west', path + '/movements', {
    version: arrived.version, runId: 'west1', kind: 'load', at: when(125), receipt: 'premature',
  }, 409, 'inspection_required');
  const cleared = await desk.ok('inspection', clear, update);
  assert.equal(cleared.state, 'cleared');
  assert.equal(cleared.inspectionStation, 'B');
  assert.deepEqual((await desk.ok('inspection', '/incidents/queue')).items, []);
  await desk.move(held.id, 'west', 'west1', 'load', 125);
  await desk.move(held.id, 'west', 'west1', 'arrive', 190);
  assert.equal((await desk.move(held.id, 'west', 'west1', 'deliver', 191)).status, 'delivered');
  const finished = await desk.booking(held.id);
  assert.equal(finished.movements.length, 5);
});

test('错过接续后用实际货位询价，延长履约期限必须留下原因', async t => {
  const desk = await Desk.create();
  t.after(() => desk.close());
  await desk.add(
    run('early', 'A', 'B', 45, 70),
    run('missing', 'B', 'C', 110, 145),
    run('again', 'B', 'C', 190, 260),
  );
  const id = (await desk.hold('alpha', ['early', 'missing'], { deadline: when(150) })).id;
  const path = '/bookings/' + id;
  await desk.confirm(id);
  await desk.approve(id, 'manifest');
  await desk.move(id, 'east', 'early', 'load', 40);
  const arrived = await desk.move(id, 'east', 'early', 'arrive', 100);
  await desk.error('desk', path + '/missed', { version: arrived.version }, 409, 'connection_still_open');
  desk.timeAt(111);
  const missed = await desk.ok('desk', '/connections');
  assert.equal(missed.items[0].nextRunId, 'missing');
  assert.equal(missed.items[0].physicalStation, 'B');
  const disrupted = await desk.ok('desk', path + '/missed', { version: arrived.version });
  assert.equal(disrupted.disruptionReason, '错过车次 missing');
  assert.deepEqual((await desk.ok('desk', path + '/recovery')).quotes, []);
  const extended = await desk.ok('desk', path + '/deadline', {
    version: disrupted.version, deadline: when(270), reason: '货主书面同意延至下一班',
  });
  const options = await desk.ok('desk', path + '/recovery');
  assert.equal(options.bookingVersion, extended.version);
  assert.equal(options.quotes[0].legs[0].runId, 'again');
  const history = await desk.ok('alpha', path + '/history');
  assert.equal(history.items.at(-1).detail.from, when(150));
  assert.equal(history.items.at(-1).detail.to, when(270));
});
