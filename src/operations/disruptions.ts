import { checkVersion, conflict } from '../domain.js';
import type { Actor, Booking, HeldRequest, Run } from '../domain.js';
import type { Store } from '../storage/database.js';
import {
  activeLegs, assertBookingState, audit, cargoForRemainder, getBooking, releaseReserved, saveLegs,
} from '../booking/ledger.js';
import { getRun, recordRunHistory } from '../network/runs.js';
import { MAX_LEGS, searchRoutes, TRANSFER_TIME, verifyRoute } from '../network/routes.js';

function disrupt(store: Store, booking: Booking, actor: Actor, reason: string, now: number): Booking {
  const released = releaseReserved(store, booking.id);
  store.run(
    "UPDATE bookings SET status='disrupted',disruptionReason=?,version=version+1 WHERE id=?",
    reason, booking.id,
  );
  const updated = getBooking(store, booking.id);
  audit(store, updated, actor, 'disrupted', now, { reason, released });
  return updated;
}

export function suspendRun(
  store: Store,
  actor: Actor,
  runId: string,
  version: number,
  reason: string,
  now: number,
): { run: Run; affected: string[] } {
  const run = getRun(store, runId);
  checkVersion(run.version, version);
  if (run.status === 'suspended') conflict('run_closed', '车次已停运');
  if (store.one("SELECT 1 FROM legs WHERE runId=? AND status='loaded'", runId)) {
    conflict('custody_in_transit', '本车次仍有在途货物，请先完成到站交接');
  }
  const bookings = store.all<Booking>(
    `SELECT b.* FROM bookings b JOIN legs l ON l.bookingId=b.id AND l.revision=b.routeRevision
     WHERE l.runId=? AND l.status='reserved' AND b.status IN ('held','confirmed') ORDER BY b.id`, runId,
  );
  store.run("UPDATE runs SET status='suspended',version=version+1 WHERE id=?", runId);
  recordRunHistory(store, runId, actor, now, 'suspended', reason);
  const affected: string[] = [];
  for (const booking of bookings) {
    if (booking.status === 'held' && booking.holdUntil <= now) {
      releaseReserved(store, booking.id);
      store.run("UPDATE bookings SET status='expired',version=version+1 WHERE id=?", booking.id);
      audit(store, getBooking(store, booking.id), 'system', 'hold_expired', now);
    } else {
      disrupt(store, booking, actor, reason, now);
      affected.push(booking.id);
    }
  }
  return { run: getRun(store, runId), affected };
}

export function reportMissedConnection(
  store: Store,
  actor: Actor,
  id: string,
  version: number,
  now: number,
): Booking {
  const booking = getBooking(store, id);
  checkVersion(booking.version, version);
  assertBookingState(booking, 'confirmed');
  const next = activeLegs(store, booking).find(leg => leg.status === 'reserved');
  if (!next) conflict('no_pending_leg', '没有等待接续的车次');
  const run = getRun(store, next.runId);
  if (now < run.depart) conflict('connection_still_open', '接续车次尚未发车');
  return disrupt(store, booking, actor, '错过车次 ' + run.id, now);
}

export function replace(
  store: Store,
  actor: Actor,
  id: string,
  version: number,
  runIds: HeldRequest['runIds'],
  runVersions: HeldRequest['runVersions'],
  now: number,
): Booking {
  const booking = getBooking(store, id);
  checkVersion(booking.version, version);
  assertBookingState(booking, 'disrupted');
  const { previous, visited, cargo } = rebuildOrigin(store, booking);
  if (previous.length + runIds.length > MAX_LEGS) {
    conflict('too_many_legs', '已履行和待接续车次合计不得超过三段');
  }
  const { runs, quote } = verifyRoute(store, cargo, runIds, runVersions, now, visited);
  const revision = booking.routeRevision + 1;
  const holdUntil = booking.confirmedAt === null
    ? Math.min(booking.holdUntil, ...runs.map(run => run.cutoff))
    : booking.holdUntil;
  if (booking.confirmedAt === null && holdUntil <= now) {
    conflict('hold_expired', '原订舱预留已到期，请新办订舱');
  }
  const status = booking.confirmedAt === null ? 'held' : 'confirmed';
  saveLegs(store, id, revision, previous.length, quote);
  store.run(
    'UPDATE bookings SET routeRevision=?,status=?,holdUntil=?,disruptionReason=NULL,version=version+1 WHERE id=?',
    revision, status, holdUntil, id,
  );
  const updated = getBooking(store, id);
  audit(store, updated, actor, 'route_replaced', now, {
    revision, completedPositions: previous.length, runIds, holdUntil, remainingPrice: quote.total,
  });
  return updated;
}


function rebuildOrigin(store: Store, booking: Booking) {
  const previous = activeLegs(store, booking);
  if (previous.some(leg => leg.status === 'loaded')) {
    conflict('cargo_in_transit', '须待当前在途货物到站才能重新接续');
  }
  const last = previous.at(-1);
  const visited = new Set(previous.map(leg => getRun(store, leg.runId).origin));
  const cargo = cargoForRemainder(
    booking,
    last ? getRun(store, last.runId).destination : booking.origin,
    last ? Math.max(booking.ready, last.arrivedAt! + TRANSFER_TIME) : booking.ready,
  );
  if (cargo.ready >= cargo.deadline) conflict('deadline_missed', '已无法满足原订舱交付期限');
  return { previous, visited, cargo };
}

export function recoveryOptions(store: Store, id: string, now: number, limit: number) {
  const booking = getBooking(store, id);
  assertBookingState(booking, 'disrupted');
  if (booking.confirmedAt === null && booking.holdUntil <= now) {
    conflict('hold_expired', '原订舱预留已到期，请新办订舱');
  }
  const { previous, visited, cargo } = rebuildOrigin(store, booking);
  return {
    bookingVersion: booking.version,
    origin: cargo.origin,
    ready: cargo.ready,
    completed: previous.map(leg => leg.runId),
    quotes: searchRoutes(store, cargo, now, limit, MAX_LEGS - previous.length, visited),
  };
}
