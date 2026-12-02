import { forbidden, Problem } from '../domain.js';
import type { Actor, Booking, BookingStatus } from '../domain.js';
import type { Store } from '../storage/database.js';
import { gateStatus, documents } from '../custody/documents.js';
import { listMovements } from '../custody/movements.js';
import { incidentsFor } from '../custody/incidents.js';
import { getRun } from '../network/runs.js';
import { activeLegs, bookingLegs, getBooking, history } from './ledger.js';

interface Cursor {
  createdAt: number;
  id: string;
}

export function effectiveStatus(booking: Booking, now: number): BookingStatus {
  return (booking.status === 'held' || booking.status === 'disrupted') &&
    booking.confirmedAt === null && booking.holdUntil <= now ? 'expired' : booking.status;
}

function visible(store: Store, actor: Actor, booking: Booking): void {
  if (actor.role === 'dispatcher' || actor.role === 'inspector' || actor.role === 'billing') return;
  if (actor.role === 'customer' && booking.customer === actor.id) return;
  if (actor.role === 'carrier' && activeLegs(store, booking).some(leg => getRun(store, leg.runId).carrier === actor.id)) return;
  forbidden();
}

export function bookingView(store: Store, actor: Actor, id: string, now: number) {
  const booking = getBooking(store, id);
  visible(store, actor, booking);
  const status = effectiveStatus(booking, now);
  const legs = activeLegs(store, booking);
  const next = legs.find(leg => leg.status !== 'arrived');
  const run = next && getRun(store, next.runId);
  if (actor.role === 'carrier') {
    return {
      id,
      version: booking.version,
      status,
      boxes: booking.boxes,
      kg: booking.kg,
      kind: booking.kind,
      nextRunId: run?.carrier === actor.id ? run.id : null,
      legs: legs.filter(leg => getRun(store, leg.runId).carrier === actor.id)
        .map(({ cost: _cost, ...leg }) => leg),
      movements: listMovements(store, id, actor.id),
      incidents: incidentsFor(store, id, actor.id),
    };
  }
  const displayPrice = actor.role !== 'inspector';
  return {
    ...booking,
    status,
    legs: bookingLegs(store, id).map(({ cost, ...leg }) => displayPrice ? { ...leg, cost } : leg),
    commitment: displayPrice && ['held', 'confirmed', 'delivered'].includes(status)
      ? legs.reduce((sum, leg) => sum + leg.cost, 0)
      : null,
    documents: actor.role === 'billing' ? [] : documents(store, id),
    nextGate: run && actor.role !== 'billing' && ['held', 'confirmed'].includes(status)
      ? { runId: run.id, blocked: gateStatus(store, booking, run, now) }
      : null,
    movements: listMovements(store, id),
    incidents: actor.role === 'billing' ? [] : incidentsFor(store, id),
  };
}

function decodeCursor(encoded: string | undefined): Cursor | undefined {
  if (!encoded) return undefined;
  try {
    const decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Cursor;
    if (!Number.isSafeInteger(decoded.createdAt) || decoded.createdAt < 0 ||
        typeof decoded.id !== 'string' || !/^[0-9a-f-]{36}$/.test(decoded.id)) {
      throw new Error('游标格式错误');
    }
    return decoded;
  } catch {
    throw new Problem(422, 'invalid_cursor', '无法识别订舱列表游标');
  }
}

export function listBookings(
  store: Store,
  actor: Actor,
  limit: number,
  encoded: string | undefined,
  status: BookingStatus | undefined,
  now: number,
) {
  if (actor.role !== 'dispatcher' && actor.role !== 'customer') forbidden();
  const cursor = decodeCursor(encoded);
  const owner = actor.role === 'customer' ? actor.id : null;
  const rows = store.all<Booking>(
    `SELECT * FROM bookings
      WHERE (? IS NULL OR customer=?)
        AND (? IS NULL OR (CASE WHEN status IN ('held','disrupted') AND confirmedAt IS NULL AND holdUntil<=? THEN 'expired' ELSE status END)=?)
        AND (? IS NULL OR (createdAt,id) < (?,?))
      ORDER BY createdAt DESC,id DESC LIMIT ?`,
    owner, owner, status ?? null, now, status ?? null,
    cursor?.id ?? null, cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1,
  );
  const more = rows.length > limit;
  const items = rows.slice(0, limit).map(booking => ({ ...booking, status: effectiveStatus(booking, now) }));
  const last = items.at(-1);
  const next = more && last
    ? Buffer.from(JSON.stringify({ createdAt: last.createdAt, id: last.id })).toString('base64url')
    : null;
  return { items, next };
}

export function bookingHistory(store: Store, actor: Actor, id: string, after: number, limit: number) {
  const booking = getBooking(store, id);
  if (actor.role !== 'dispatcher' && (actor.role !== 'customer' || actor.id !== booking.customer)) forbidden();
  const entries = history(store, id, after, limit + 1);
  const items = entries.slice(0, limit);
  return { items, next: entries.length > limit ? items.at(-1)!.seq : null };
}
