import assert from 'node:assert/strict';
import { Desk, run, when } from './client.js';

export async function interruptedJourney(desk: Desk) {
  await desk.add(
    run('inbound', 'A', 'B', 60, 85),
    run('cancelled', 'B', 'C', 130, 180, { carrier: 'west', gate: 'border', perBox: 100 }),
    run('relief', 'B', 'C', 210, 260, { carrier: 'west', gate: 'border', perBox: 800 }),
  );
  const held = await desk.hold('alpha', ['inbound', 'cancelled'], { kind: 'chilled' });
  const path = '/bookings/' + held.id;
  await desk.confirm(held.id);
  for (const kind of ['manifest', 'temperature-plan', 'border-clearance']) await desk.approve(held.id, kind);
  const current = await desk.booking(held.id);
  assert.equal(current.commitment, 1080);
  await desk.move(held.id, 'east', 'inbound', 'load', 55);
  const mark = await desk.ok('desk', '/runs/cancelled/suspend', { version: 1, reason: '运行图调整' });
  assert.deepEqual(mark.affected, [held.id]);
  assert.equal(mark.run.status, 'suspended');
  assert.equal((await desk.ok('desk', '/runs/cancelled')).remaining.slots, 2);
  assert.equal((await desk.ok('desk', '/runs/inbound')).remaining.chilledSlots, 0);
  const stop = await desk.booking(held.id);
  assert.equal(stop.status, 'disrupted');
  assert.equal(stop.commitment, null);
  assert.equal(stop.legs[1].status, 'released');
  await desk.error('desk', path + '/recovery', undefined, 409, 'cargo_in_transit');
  const during = await desk.ok('desk', '/connections?state=disrupted');
  assert.equal(during.items[0].inTransit, 'inbound');
  assert.equal(during.items[0].physicalStation, null);
  await desk.restart();
  await desk.move(held.id, 'east', 'inbound', 'arrive', 90);
  const ready = await desk.ok('desk', path + '/recovery');
  assert.equal(ready.origin, 'B');
  assert.equal(ready.ready, when(120));
  assert.deepEqual(ready.completed, ['inbound']);
  assert.equal(ready.quotes[0].legs[0].runId, 'relief');
  const replacement = await desk.ok('desk', path + '/replace', {
    version: ready.bookingVersion, runIds: ['relief'], runVersions: [1],
  });
  assert.equal(replacement.routeRevision, 2);
  const after = await desk.booking(held.id);
  assert.equal(after.commitment, 1780);
  assert.deepEqual(after.legs.map((leg: { status: string }) => leg.status), ['arrived', 'released', 'reserved']);
  assert.ok(after.documents.every((doc: { routeRevision: number }) => doc.routeRevision === 1));
  await desk.error('inspection', path + '/document-reviews', {
    kind: 'border-clearance', revision: 1, verdict: 'accepted', note: '复核旧线路',
  }, 409, 'document_superseded');
  desk.timeAt(180);
  const blocked = await desk.error('west', path + '/movements', {
    version: after.version, runId: 'relief', kind: 'load', receipt: 'beforePermit', at: when(180),
  }, 409, 'documents_blocked');
  assert.deepEqual(blocked.details.map((item: { kind: string }) => item.kind), [
    'manifest', 'temperature-plan', 'border-clearance',
  ]);
  for (const kind of ['manifest', 'temperature-plan', 'border-clearance']) await desk.approve(held.id, kind);
  await desk.move(held.id, 'west', 'relief', 'load', 200);
  await desk.move(held.id, 'west', 'relief', 'arrive', 260);
  await desk.move(held.id, 'west', 'relief', 'deliver', 265);
  const unbilled = await desk.ok('finance', '/billing/unbilled');
  assert.deepEqual(unbilled.items.map((item: { id: string; amount: number }) => [item.id, item.amount]), [[held.id, 1780]]);
  const invoice = await desk.ok('finance', path + '/invoice', {}, 201);
  assert.equal(invoice.total, 1780);
  assert.deepEqual(invoice.charges.map((item: { runId: string }) => item.runId), ['inbound', 'relief']);
  assert.deepEqual((await desk.ok('finance', '/billing/unbilled')).items, []);
  return { path, held, invoice };
}
