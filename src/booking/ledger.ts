import { randomUUID } from 'node:crypto';
import { checkVersion, conflict, forbidden, MINUTE, missing } from '../domain.js';
import type { Actor, Audit, Booking, BookingStatus, Cargo, HeldRequest, Leg } from '../domain.js';
import type { Store } from '../storage/database.js';
import { verifyRoute } from '../network/routes.js';
import type { Quote } from '../network/routes.js';

export const HOLD_PERIOD = 15 * MINUTE;

export function getBooking(store: Store, id: string): Booking {
  const record = store.one<Booking>('SELECT * FROM bookings WHERE id=?', id);
  return record ?? missing('订舱');
}

export function assertOwner(booking: Booking, actor: Actor): void {
  if (actor.role !== 'customer' || booking.customer !== actor.id) forbidden();
}

export function bookingLegs(store: Store, bookingId: string, revision?: number): Leg[] {
  return revision === undefined
    ? store.all<Leg>('SELECT * FROM legs WHERE bookingId=? ORDER BY revision,position', bookingId)
    : store.all<Leg>('SELECT * FROM legs WHERE bookingId=? AND revision=? ORDER BY position', bookingId, revision);
}

export function activeLegs(store: Store, booking: Booking): Leg[] {
  const all = bookingLegs(store, booking.id);
  return all.filter(leg => leg.status !== 'released' &&
    (leg.revision === booking.routeRevision || leg.status === 'arrived'))
    .sort((a, b) => a.position - b.position);
}

export function assertBookingState(booking: Booking, ...states: BookingStatus[]): void {
  if (!states.includes(booking.status)) {
    conflict('booking_state', '当前订舱状态无法办理此操作', { state: booking.status });
  }
}

export function audit(
  store: Store,
  booking: Booking,
  actor: Actor | string,
  action: string,
  now: number,
  detail: Record<string, unknown> = {},
): void {
  store.run(
    'INSERT INTO booking_audit(bookingId,version,action,actor,at,detail) VALUES(?,?,?,?,?,?)',
    booking.id, booking.version, action, typeof actor === 'string' ? actor : actor.id, now, JSON.stringify(detail),
  );
}

export function history(store: Store, id: string, after: number, limit: number) {
  return store.all<Audit>(
    'SELECT * FROM booking_audit WHERE bookingId=? AND seq>? ORDER BY seq LIMIT ?', id, after, limit,
  ).map(entry => ({ ...entry, detail: JSON.parse(entry.detail) as Record<string, unknown> }));
}

export function saveLegs(store: Store, id: string, revision: number, offset: number, quote: Quote): void {
  for (const [index, leg] of quote.legs.entries()) {
    store.run(
      `INSERT INTO legs(bookingId,revision,position,runId,status,cost) VALUES(?,?,?,?,'reserved',?)`,
      id, revision, offset + index, leg.runId, leg.amount,
    );
  }
}

export function bumpBooking(store: Store, id: string): Booking {
  store.run('UPDATE bookings SET version=version+1 WHERE id=?', id);
  return getBooking(store, id);
}

export function releaseReserved(store: Store, bookingId: string): number {
  return store.run("UPDATE legs SET status='released' WHERE bookingId=? AND status='reserved'", bookingId);
}

export function expireDue(store: Store, now: number, limit: number): string[] {
  const due = store.all<Booking>(
    "SELECT * FROM bookings WHERE status IN ('held','disrupted') AND confirmedAt IS NULL AND holdUntil<=? ORDER BY holdUntil,id LIMIT ?", now, limit,
  );
  for (const item of due) {
    const released = releaseReserved(store, item.id);
    store.run("UPDATE bookings SET status='expired',version=version+1 WHERE id=?", item.id);
    audit(store, getBooking(store, item.id), 'system', 'hold_expired', now, { released });
  }
  return due.map(item => item.id);
}

export function hold(store: Store, actor: Actor, input: HeldRequest, now: number): Booking {
  const { runs, quote } = verifyRoute(store, input, input.runIds, input.runVersions, now);
  const holdUntil = Math.min(now + HOLD_PERIOD, ...runs.map(run => run.cutoff));
  const id = randomUUID();
  const { origin, destination, ready, deadline, boxes, kg, kind } = input;
  store.run(
    `INSERT INTO bookings(id,customer,origin,destination,ready,deadline,boxes,kg,kind,status,holdUntil,createdAt)
      VALUES(?,?,?,?,?,?,?,?,?,'held',?,?)`,
    id, actor.id, origin, destination, ready, deadline, boxes, kg, kind, holdUntil, now,
  );
  saveLegs(store, id, 1, 0, quote);
  const booking = getBooking(store, id);
  audit(store, booking, actor, 'held', now, { runIds: input.runIds, holdUntil, total: quote.total });
  return booking;
}

export function confirm(store: Store, actor: Actor, id: string, version: number, now: number): Booking {
  const booking = getBooking(store, id);
  assertOwner(booking, actor);
  checkVersion(booking.version, version);
  assertBookingState(booking, 'held');
  if (now >= booking.holdUntil) conflict('hold_expired', '该订舱预留已到期');
  store.run("UPDATE bookings SET status='confirmed',confirmedAt=?,version=version+1 WHERE id=?", now, id);
  const confirmed = getBooking(store, id);
  audit(store, confirmed, actor, 'confirmed', now);
  return confirmed;
}

export function cancel(store: Store, actor: Actor, id: string, version: number, now: number): Booking {
  const booking = getBooking(store, id);
  assertOwner(booking, actor);
  checkVersion(booking.version, version);
  assertBookingState(booking, 'held', 'confirmed', 'disrupted');
  if (booking.confirmedAt === null && now >= booking.holdUntil) conflict('hold_expired', '该订舱预留已到期');
  if (activeLegs(store, booking).some(leg => leg.status !== 'reserved')) {
    conflict('custody_started', '运输方已接收货物，无法取消订舱');
  }
  const released = releaseReserved(store, id);
  store.run("UPDATE bookings SET status='cancelled',version=version+1 WHERE id=?", id);
  const cancelled = getBooking(store, id);
  audit(store, cancelled, actor, 'cancelled', now, { released });
  return cancelled;
}

export function cargoForRemainder(booking: Booking, station: string, ready: number): Cargo {
  return {
    origin: station,
    destination: booking.destination,
    ready,
    deadline: booking.deadline,
    boxes: booking.boxes,
    kg: booking.kg,
    kind: booking.kind,
  };
}
