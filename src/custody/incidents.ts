import { randomUUID } from 'node:crypto';
import { checkVersion, conflict, forbidden, invalid, missing } from '../domain.js';
import type { Actor, Booking, Leg } from '../domain.js';
import type { Store } from '../storage/database.js';
import { activeLegs, assertBookingState, audit, bumpBooking, getBooking } from '../booking/ledger.js';
import { getRun } from '../network/runs.js';

export type IncidentKind = 'seal' | 'damage' | 'temperature';
export type IncidentState = 'open' | 'cleared';

export interface Incident {
  id: string;
  bookingId: string;
  reportedBy: string;
  runId: string;
  revision: number;
  position: number;
  kind: IncidentKind;
  evidence: string;
  observedAt: number;
  openedAt: number;
  state: IncidentState;
  inspector: string | null;
  inspectedAt: number | null;
  inspectionStation: string | null;
  resolution: string | null;
}

export interface IncidentReport {
  version: number;
  runId: string;
  kind: IncidentKind;
  evidence: string;
  at: number;
}

interface Inspection {
  version: number;
  station: string;
  at: number;
  resolution: string;
}

export function incidentsFor(store: Store, bookingId: string, carrier?: string): Incident[] {
  return store.all<Incident>(
    `SELECT * FROM incidents WHERE bookingId=? AND (? IS NULL OR reportedBy=?)
      ORDER BY openedAt,id`,
    bookingId, carrier ?? null, carrier ?? null,
  );
}

function incidentFor(store: Store, bookingId: string, id: string): Incident {
  return store.one<Incident>('SELECT * FROM incidents WHERE bookingId=? AND id=?', bookingId, id) ?? missing('货况异常');
}

function currentCustodian(store: Store, booking: Booking): Leg {
  const chain = activeLegs(store, booking);
  const onboard = chain.find(leg => leg.status === 'loaded');
  if (onboard) return onboard;
  const latest = chain.filter(leg => leg.status === 'arrived').at(-1);
  if (!latest) conflict('custody_not_started', '承运方尚未接收此货物');
  return latest;
}

export function openIncident(store: Store, actor: Actor, bookingId: string, input: IncidentReport, now: number): Incident {
  const booking = getBooking(store, bookingId);
  checkVersion(booking.version, input.version);
  assertBookingState(booking, 'confirmed', 'disrupted');
  const leg = currentCustodian(store, booking);
  const run = getRun(store, leg.runId);
  if (actor.role === 'carrier' && run.carrier !== actor.id) forbidden();
  if (run.id !== input.runId) conflict('custodian_changed', '当前保管车次已变化', { runId: run.id });
  if (input.kind === 'temperature' && booking.kind !== 'chilled') {
    invalid('温控异常仅适用于冷藏货物');
  }
  if (input.at < leg.loadedAt! || input.at > now) invalid('观察时间须在该段接货与当前时间之间');
  const active = store.one<Pick<Incident, 'id'>>(
    "SELECT id FROM incidents WHERE bookingId=? AND kind=? AND state='open'", bookingId, input.kind,
  );
  if (active) conflict('incident_already_open', '同类货况异常仍在复核', active);
  const id = randomUUID();
  store.run(
    `INSERT INTO incidents(id,bookingId,reportedBy,runId,revision,position,kind,evidence,observedAt,openedAt,state)
      VALUES(?,?,?,?,?,?,?,?,?,?,'open')`,
    id, bookingId, actor.id, run.id, leg.revision, leg.position, input.kind, input.evidence, input.at, now,
  );
  audit(store, bumpBooking(store, bookingId), actor, 'incident_opened', now, {
    id, runId: run.id, kind: input.kind,
  });
  return incidentFor(store, bookingId, id);
}

export function clearIncident(
  store: Store, actor: Actor, bookingId: string, incidentId: string, input: Inspection, now: number,
): Incident {
  const booking = getBooking(store, bookingId);
  checkVersion(booking.version, input.version);
  assertBookingState(booking, 'confirmed', 'disrupted');
  const incident = incidentFor(store, bookingId, incidentId);
  if (incident.state !== 'open') conflict('incident_cleared', '货况异常已复核');
  const leg = currentCustodian(store, booking);
  if (leg.status !== 'arrived') conflict('inspection_in_transit', '须等待货物到站才能复核');
  const run = getRun(store, leg.runId);
  if (input.station !== run.destination) conflict('inspection_station', '复核站点与货物实际位置不符');
  if (input.at < Math.max(leg.arrivedAt!, incident.observedAt) || input.at > now) {
    invalid('复核时间须在异常观察、到站之后且不晚于当前时间');
  }
  store.run(
    `UPDATE incidents SET state='cleared',inspector=?,inspectedAt=?,inspectionStation=?,resolution=? WHERE id=?`,
    actor.id, input.at, input.station, input.resolution, incidentId,
  );
  audit(store, bumpBooking(store, bookingId), actor, 'incident_cleared', now, {
    id: incidentId, station: input.station,
  });
  return incidentFor(store, bookingId, incidentId);
}

export function custodyBlocks(store: Store, bookingId: string): Pick<Incident, 'id' | 'kind' | 'runId'>[] {
  return store.all<Pick<Incident, 'id' | 'kind' | 'runId'>>(
    "SELECT id,kind,runId FROM incidents WHERE bookingId=? AND state='open' ORDER BY openedAt,id", bookingId,
  );
}

export function inspectionQueue(store: Store, after: string, limit: number) {
  const rows = store.all<Incident>(
    "SELECT * FROM incidents WHERE state='open' AND id>? ORDER BY id LIMIT ?", after, limit + 1,
  );
  const items = rows.slice(0, limit).map(incident => {
    const booking = getBooking(store, incident.bookingId);
    const leg = currentCustodian(store, booking);
    return {
      ...incident,
      version: booking.version,
      station: leg.status === 'arrived' ? getRun(store, leg.runId).destination : null,
    };
  });
  return { items, next: rows.length > limit ? items.at(-1)!.id : null };
}
