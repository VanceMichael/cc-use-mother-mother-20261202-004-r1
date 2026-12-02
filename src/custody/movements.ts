import { checkVersion, conflict, forbidden, invalid, MINUTE } from '../domain.js';
import type { Actor, Booking, Leg, Movement } from '../domain.js';
import type { Store } from '../storage/database.js';
import { activeLegs, assertBookingState, audit, bumpBooking, getBooking } from '../booking/ledger.js';
import { TRANSFER_TIME } from '../network/routes.js';
import { getRun } from '../network/runs.js';
import { gateStatus } from './documents.js';
import { custodyBlocks } from './incidents.js';

export interface MovementInput {
  runId: string;
  kind: Movement['kind'];
  version: number;
  at: number;
  receipt: string;
}

export function listMovements(store: Store, id: string, carrier?: string): Movement[] {
  return store.all<Movement>(
    `SELECT * FROM movements WHERE bookingId=? AND (? IS NULL OR actor=?)
     ORDER BY position,CASE kind WHEN 'load' THEN 0 WHEN 'arrive' THEN 1 ELSE 2 END`,
    id, carrier ?? null, carrier ?? null,
  );
}

function applyLoad(store: Store, booking: Booking, leg: Leg, chain: Leg[], at: number, now: number): void {
  assertBookingState(booking, 'confirmed');
  if (leg.status !== 'reserved' || chain.find(item => item.status !== 'arrived') !== leg) {
    conflict('wrong_custody_order', '须先完成前一段到站交接');
  }
  const run = getRun(store, leg.runId);
  const previous = chain[leg.position - 1];
  const ready = previous ? previous.arrivedAt! + TRANSFER_TIME : booking.ready;
  if (run.status !== 'open' || at < Math.max(ready, booking.confirmedAt!, run.depart - 60 * MINUTE) || at > run.depart || now > run.arrive) {
    conflict('load_window', '装车时间不在备货、接续或车次允许的范围');
  }
  const blocked = gateStatus(store, booking, run, now, at);
  if (blocked.length) conflict('documents_blocked', '装车所需凭据尚未放行', blocked);
  store.run("UPDATE legs SET status='loaded',loadedAt=? WHERE bookingId=? AND revision=? AND position=?",
    at, booking.id, leg.revision, leg.position);
}

function applyArrival(store: Store, booking: Booking, leg: Leg, at: number): void {
  assertBookingState(booking, 'confirmed', 'disrupted');
  if (leg.status !== 'loaded') conflict('wrong_custody_order', '车次尚未收货或已经结束');
  if (at < getRun(store, leg.runId).depart || at < leg.loadedAt!) {
    conflict('arrival_time', '到站时间不可早于装车或发车');
  }
  store.run("UPDATE legs SET status='arrived',arrivedAt=? WHERE bookingId=? AND revision=? AND position=?",
    at, booking.id, leg.revision, leg.position);
}

function applyDelivery(store: Store, booking: Booking, leg: Leg, chain: Leg[], at: number): void {
  assertBookingState(booking, 'confirmed');
  if (chain.at(-1) !== leg || chain.some(item => item.status !== 'arrived') ||
      getRun(store, leg.runId).destination !== booking.destination) {
    conflict('destination_not_reached', '全部运输段到站后才可办理目的站签收');
  }
  if (at < leg.arrivedAt!) conflict('delivery_time', '签收时间不可早于到站');
  store.run("UPDATE bookings SET status='delivered' WHERE id=?", booking.id);
}

export function recordMovement(store: Store, actor: Actor, id: string, input: MovementInput, now: number): Booking {
  const booking = getBooking(store, id);
  const run = getRun(store, input.runId);
  if (run.carrier !== actor.id) forbidden();
  const prior = store.one<Movement>('SELECT * FROM movements WHERE actor=? AND receipt=?', actor.id, input.receipt);
  if (prior) {
    if (prior.bookingId === id && prior.runId === input.runId && prior.kind === input.kind && prior.at === input.at) {
      return booking;
    }
    conflict('receipt_conflict', '交接单号已用于另一笔交接');
  }
  checkVersion(booking.version, input.version);
  if (input.at > now || input.at < booking.createdAt) invalid('实际交接时间不在订舱建立与当前时间之间');
  const chain = activeLegs(store, booking);
  const leg = chain.find(item => item.runId === run.id);
  if (!leg) conflict('leg_not_active', '所报车次不属于当前运输路径');
  if (store.one(
    'SELECT 1 FROM movements WHERE bookingId=? AND routeRevision=? AND position=? AND kind=?',
    id, leg.revision, leg.position, input.kind,
  )) conflict('movement_recorded', '该段交接已登记');
  if (input.kind !== 'arrive') {
    const blocked = custodyBlocks(store, booking.id);
    if (blocked.length) conflict('inspection_required', '须完成货况复核才能继续转运或交付', blocked);
  }
  switch (input.kind) {
    case 'load':
      applyLoad(store, booking, leg, chain, input.at, now);
      break;
    case 'arrive':
      applyArrival(store, booking, leg, input.at);
      break;
    case 'deliver':
      applyDelivery(store, booking, leg, chain, input.at);
      break;
  }
  store.run(
    `INSERT INTO movements(bookingId,runId,routeRevision,position,kind,actor,at,receipt,recordedAt)
      VALUES(?,?,?,?,?,?,?,?,?)`,
    id, run.id, leg.revision, leg.position, input.kind, actor.id, input.at, input.receipt, now,
  );
  const updated = bumpBooking(store, booking.id);
  audit(store, updated, actor, input.kind, now, { runId: run.id, position: leg.position, actualAt: input.at });
  return updated;
}
