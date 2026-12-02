import { checkVersion, conflict, MINUTE } from '../domain.js';
import type { Actor, Booking, DocumentRecord, Run } from '../domain.js';
import type { Store } from '../storage/database.js';
import { activeLegs, audit, bumpBooking, getBooking } from '../booking/ledger.js';
import { gateStatus } from '../custody/documents.js';
import { custodyBlocks } from '../custody/incidents.js';
import { TRANSFER_TIME } from '../network/routes.js';
import { remaining } from '../network/runs.js';

export function departureBoard(store: Store, run: Run, now: number, after: string, limit: number) {
  const candidates = store.all<Booking>(
    `SELECT b.* FROM bookings b JOIN legs l ON l.bookingId=b.id AND l.revision=b.routeRevision
      WHERE l.runId=? AND l.status='reserved' AND b.status IN ('held','confirmed')
        AND (b.status<>'held' OR b.holdUntil>?) AND b.id>? ORDER BY b.id LIMIT ?`,
    run.id, now, after, limit + 1,
  );
  const items = candidates.slice(0, limit).map(booking => {
    const chain = activeLegs(store, booking);
    const next = chain.find(leg => leg.status !== 'arrived');
    const blocks = [];
    if (booking.status === 'held') blocks.push('unconfirmed');
    if (next?.runId !== run.id) blocks.push('awaiting_previous_leg');
    if (now > run.depart || run.status !== 'open') blocks.push('departure_closed');
    const predecessor = next?.runId === run.id ? chain[next.position - 1] : undefined;
    const ready = predecessor ? predecessor.arrivedAt! + TRANSFER_TIME : booking.ready;
    if (now < Math.max(ready, run.depart - 60 * MINUTE)) blocks.push('load_window_not_open');
    if (ready > run.depart) blocks.push('connection_too_short');
    if (custodyBlocks(store, booking.id).length) blocks.push('inspection_required');
    const documents = gateStatus(store, booking, run, now);
    if (documents.length) blocks.push('documents');
    return {
      id: booking.id, version: booking.version, boxes: booking.boxes, kg: booking.kg,
      kind: booking.kind, blocks, documents,
    };
  });
  return { items, remaining: remaining(store, run, now), next: candidates.length > limit ? items.at(-1)!.id : null };
}

export function reviewQueue(store: Store, after: string, limit: number, now: number) {
  const pending = store.all<DocumentRecord>(
    `SELECT d.* FROM documents d JOIN bookings b ON b.id=d.bookingId
      WHERE d.verdict IS NULL AND d.routeRevision=b.routeRevision AND d.validUntil>?
        AND b.status IN ('held','confirmed') AND (b.status='confirmed' OR b.holdUntil>?)
        AND d.revision=(SELECT MAX(sub.revision) FROM documents sub
          WHERE sub.bookingId=d.bookingId AND sub.kind=d.kind AND sub.routeRevision=d.routeRevision)
        AND (d.bookingId || '/' || d.kind)>?
      ORDER BY d.bookingId,d.kind LIMIT ?`,
    now, now, after, limit + 1,
  );
  const items = pending.slice(0, limit);
  const last = items.at(-1);
  return { items, next: pending.length > limit && last ? last.bookingId + '/' + last.kind : null };
}

export function extendDeadline(
  store: Store,
  actor: Actor,
  id: string,
  version: number,
  deadline: number,
  reason: string,
  now: number,
): Booking {
  const booking = getBooking(store, id);
  checkVersion(booking.version, version);
  if (booking.status !== 'disrupted' || booking.confirmedAt === null) {
    conflict('deadline_not_extendable', '仅已确认的中断订舱可记录经货主同意的新期限');
  }
  if (deadline <= Math.max(booking.deadline, now)) {
    conflict('deadline_not_extendable', '新期限须晚于原期限及当前时间');
  }
  store.run('UPDATE bookings SET deadline=? WHERE id=?', deadline, id);
  const updated = bumpBooking(store, id);
  audit(store, updated, actor, 'deadline_extended', now, { from: booking.deadline, to: deadline, reason });
  return updated;
}
