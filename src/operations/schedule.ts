import { DAY, invalid } from '../domain.js';
import type { Actor, Booking, Leg, Movement, Run } from '../domain.js';
import type { Store } from '../storage/database.js';
import { activeLegs } from '../booking/ledger.js';
import { remaining } from '../network/runs.js';

export function carrierSchedule(
  store: Store,
  actor: Actor,
  station: string | undefined,
  from: number,
  until: number,
  after: string,
  limit: number,
  now: number,
) {
  if (until <= from || until - from > 31 * DAY) invalid('车次时间范围应在三十一天内');
  const parts = after === '' ? null : /^(\d{1,13})\.([A-Za-z0-9][A-Za-z0-9_.-]{0,63})$/.exec(after);
  if (after !== '' && !parts) invalid('车次列表游标无效');
  const cursorDepart = parts ? Number(parts[1]) : 0;
  const cursorId = parts ? parts[2]! : '';
  const carrier = actor.role === 'carrier' ? actor.id : null;
  const rows = store.all<Run>(
    `SELECT * FROM runs WHERE depart>=? AND depart<? AND (depart,id)>(?,?)
      AND (? IS NULL OR carrier=?) AND (? IS NULL OR origin=? OR destination=?)
      ORDER BY depart,id LIMIT ?`,
    from, until, cursorDepart, cursorId, carrier, carrier, station ?? null, station ?? null, station ?? null, limit + 1,
  );
  const items = rows.slice(0, limit).map(run => ({ ...run, remaining: remaining(store, run, now) }));
  const last = items.at(-1);
  return { items, next: rows.length > limit && last ? last.depart + '.' + last.id : null };
}

interface ManifestRow extends Pick<Leg, 'bookingId' | 'position' | 'revision' | 'status' | 'loadedAt' | 'arrivedAt'> {
  boxes: number;
  kg: number;
  kind: Booking['kind'];
}

export function runManifest(store: Store, run: Run, after: string, limit: number) {
  const rows = store.all<ManifestRow>(
    `SELECT l.bookingId,l.position,l.revision,l.status,l.loadedAt,l.arrivedAt,b.boxes,b.kg,b.kind
      FROM legs l JOIN bookings b ON b.id=l.bookingId
      WHERE l.runId=? AND l.status IN ('loaded','arrived') AND l.bookingId>?
      ORDER BY l.bookingId LIMIT ?`,
    run.id, after, limit + 1,
  );
  const items = rows.slice(0, limit).map(row => {
    const receipts = store.all<Pick<Movement, 'kind' | 'at' | 'receipt'>>(
      `SELECT kind,at,receipt FROM movements WHERE bookingId=? AND routeRevision=? AND position=?
        ORDER BY CASE kind WHEN 'load' THEN 0 WHEN 'arrive' THEN 1 ELSE 2 END`,
      row.bookingId, row.revision, row.position,
    );
    return { ...row, receipts };
  });
  const totals = store.one<{ boxes: number; kg: number; chilledBoxes: number }>(
    `SELECT COALESCE(SUM(b.boxes),0) boxes, COALESCE(SUM(b.kg),0) kg,
        COALESCE(SUM(CASE WHEN b.kind='chilled' THEN b.boxes ELSE 0 END),0) chilledBoxes
      FROM legs l JOIN bookings b ON b.id=l.bookingId WHERE l.runId=? AND l.status IN ('loaded','arrived')`, run.id,
  );
  return { runId: run.id, items, totals, next: rows.length > limit ? items.at(-1)!.bookingId : null };
}

export function turnaroundQueue(store: Store, state: 'missed' | 'disrupted', now: number, after: string, limit: number) {
  const rows = state === 'missed'
    ? store.all<Booking>(
      `SELECT b.* FROM bookings b WHERE b.status='confirmed' AND b.id>? AND EXISTS(
        SELECT 1 FROM legs l JOIN runs r ON r.id=l.runId
          WHERE l.bookingId=b.id AND l.revision=b.routeRevision AND l.status='reserved' AND r.depart<=?)
      ORDER BY b.id LIMIT ?`, after, now, limit + 1,
    )
    : store.all<Booking>(
      "SELECT * FROM bookings WHERE status='disrupted' AND id>? ORDER BY id LIMIT ?", after, limit + 1,
    );
  const items = rows.slice(0, limit).map(booking => {
    const chain = activeLegs(store, booking);
    const pending = chain.find(leg => leg.status === 'reserved');
    const aboard = chain.find(leg => leg.status === 'loaded');
    const anchor = chain.filter(leg => leg.status === 'arrived').at(-1);
    return {
      id: booking.id,
      version: booking.version,
      deadline: booking.deadline,
      reason: booking.disruptionReason,
      nextRunId: pending?.runId ?? null,
      inTransit: aboard?.runId ?? null,
      physicalStation: aboard ? null : anchor ? anchorStation(store, anchor.runId) : booking.origin,
      expiredHold: booking.confirmedAt === null && booking.holdUntil <= now,
    };
  });
  return { items, next: rows.length > limit ? items.at(-1)!.id : null };
}

function anchorStation(store: Store, runId: string): string {
  return store.one<Pick<Run, 'destination'>>('SELECT destination FROM runs WHERE id=?', runId)!.destination;
}
