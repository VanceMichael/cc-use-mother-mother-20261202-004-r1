import { DAY, forbidden, invalid, MAX_TIME, requireRole } from '../domain.js';
import type { Role, Run } from '../domain.js';
import { bookingHistory, bookingView, listBookings } from '../booking/views.js';
import { cancel, confirm, expireDue, hold } from '../booking/ledger.js';
import { changeCapacity, getRun, registerRun, remaining, runHistory } from '../network/runs.js';
import { searchRoutes } from '../network/routes.js';
import { issueInvoice, invoiceFor, invoiceScope, applyPayment } from '../operations/billing.js';
import { replace, recoveryOptions, reportMissedConnection, suspendRun } from '../operations/disruptions.js';
import { departureBoard, extendDeadline, reviewQueue } from '../operations/desk.js';
import { carrierSchedule, runManifest, turnaroundQueue } from '../operations/schedule.js';
import { carrierStatement, selectCarrier, unbilledDeliveries } from '../operations/reconciliation.js';
import { corridorOverview } from '../operations/overview.js';
import { reviewDocument, submitDocument } from '../custody/documents.js';
import { recordMovement } from '../custody/movements.js';
import { clearIncident, inspectionQueue, openIncident } from '../custody/incidents.js';
import * as v from './validation.js';
import type { Context } from './transport.js';

interface Route {
  method: 'GET' | 'POST';
  path: string;
  mode: 'read' | 'write';
  roles: Role[];
  status: number;
  handle: (ctx: Context) => unknown;
}

const deskRoles: Role[] = ['dispatcher', 'carrier'];
const bookingRoles: Role[] = ['dispatcher', 'customer', 'carrier', 'inspector', 'billing'];
const docs = ['manifest', 'border-clearance', 'temperature-plan'] as const;

function read(path: string, roles: Role[], handle: Route['handle'], method: Route['method'] = 'GET'): Route {
  return { method, path, mode: 'read', roles, status: 200, handle };
}

function write(path: string, roles: Role[], handle: Route['handle'], status = 200): Route {
  return { method: 'POST', path, mode: 'write', roles, status, handle };
}

function visibleRun(ctx: Context): Run {
  const run = getRun(ctx.store, ctx.params.id!);
  if (ctx.actor.role === 'carrier' && run.carrier !== ctx.actor.id) forbidden();
  return run;
}

function limit(url: URL, max = 100): number {
  return v.queryInt(url, 'limit', Math.min(25, max), 1, max);
}

function afterText(url: URL, max: number): string {
  const raw = url.searchParams.get('after');
  return raw === null ? '' : v.text(raw, 'after', max);
}

const network: Route[] = [
  read('/overview', ['dispatcher'], ({ store, url, now }) => {
    v.queryFields(url, 'from', 'until');
    const from = v.queryInt(url, 'from', now, 1, MAX_TIME);
    const until = v.queryInt(url, 'until', Math.min(from + DAY, MAX_TIME), 1, MAX_TIME);
    return corridorOverview(store, from, until, now);
  }),
  write('/runs', ['dispatcher'], ({ store, actor, access, input, now }) => {
    const draft = v.runDraft(input);
    if (!access.isCarrier(draft.carrier)) invalid('承运方未登记');
    return registerRun(store, actor, draft, now);
  }, 201),
  read('/runs', deskRoles, ({ store, actor, url, now }) => {
    v.queryFields(url, 'station', 'from', 'until', 'after', 'limit');
    const from = v.queryInt(url, 'from', now, 1, MAX_TIME);
    const until = v.queryInt(url, 'until', Math.min(from + 7 * DAY, MAX_TIME), 1, MAX_TIME);
    const station = url.searchParams.get('station');
    return carrierSchedule(store, actor, station === null ? undefined : v.code(station, 'station'),
      from, until, afterText(url, 100), limit(url), now);
  }),
  read('/runs/:id', deskRoles, ctx => {
    const run = visibleRun(ctx);
    return { ...run, remaining: remaining(ctx.store, run, ctx.now) };
  }),
  read('/runs/:id/history', ['dispatcher'], ctx => {
    const run = visibleRun(ctx);
    return { items: runHistory(ctx.store, run.id) };
  }),
  write('/runs/:id/capacity', ['dispatcher'], ({ store, actor, params, input, now }) => {
    v.fields(input, ['version', 'slots', 'kg', 'chilledSlots']);
    return changeCapacity(store, actor, params.id!, v.version(input.version), v.capacity(input), now);
  }),
  write('/runs/:id/suspend', ['dispatcher'], ({ store, actor, params, input, now }) => {
    v.fields(input, ['version', 'reason']);
    return suspendRun(store, actor, params.id!, v.version(input.version), v.text(input.reason, 'reason'), now);
  }),
  read('/runs/:id/board', deskRoles, ctx => {
    v.queryFields(ctx.url, 'after', 'limit');
    return departureBoard(ctx.store, visibleRun(ctx), ctx.now, afterText(ctx.url, 64), limit(ctx.url));
  }),
  read('/runs/:id/manifest', deskRoles, ctx => {
    v.queryFields(ctx.url, 'after', 'limit');
    return runManifest(ctx.store, visibleRun(ctx), afterText(ctx.url, 64), limit(ctx.url));
  }),
];

const reservations: Route[] = [
  read('/quotes', ['customer', 'dispatcher'], ({ store, input, now }) => ({
    quotes: searchRoutes(store, v.queryCargo(input), now, input.limit === undefined ? 5 : v.integer(input.limit, 'limit', 1, 20)),
  }), 'POST'),
  write('/bookings', ['customer'], ({ store, actor, input, now }) => hold(store, actor, v.held(input), now), 201),
  read('/bookings', ['customer', 'dispatcher'], ({ store, actor, url, now }) => {
    v.queryFields(url, 'after', 'limit', 'status');
    return listBookings(store, actor, limit(url), afterText(url, 160), v.bookingStatus(url.searchParams.get('status')), now);
  }),
  read('/bookings/:id', bookingRoles, ({ store, actor, params, now }) => bookingView(store, actor, params.id!, now)),
  read('/bookings/:id/history', ['customer', 'dispatcher'], ({ store, actor, params, url }) => {
    v.queryFields(url, 'after', 'limit');
    return bookingHistory(store, actor, params.id!, v.queryInt(url, 'after', 0, 0, Number.MAX_SAFE_INTEGER), limit(url));
  }),
  write('/bookings/:id/confirm', ['customer'], ({ store, actor, params, input, now }) => {
    v.fields(input, ['version']);
    return confirm(store, actor, params.id!, v.version(input.version), now);
  }),
  write('/bookings/:id/cancel', ['customer'], ({ store, actor, params, input, now }) => {
    v.fields(input, ['version']);
    return cancel(store, actor, params.id!, v.version(input.version), now);
  }),
  write('/holds/expire', ['dispatcher'], ({ store, input, now }) => {
    v.fields(input, ['limit']);
    const size = input.limit === undefined ? 100 : v.integer(input.limit, 'limit', 1, 500);
    return { expired: expireDue(store, now, size) };
  }),
];

const recovery: Route[] = [
  read('/connections', ['dispatcher'], ({ store, url, now }) => {
    v.queryFields(url, 'after', 'limit', 'state');
    const state = url.searchParams.get('state');
    return turnaroundQueue(store, state === null ? 'missed' : v.oneOf(state, 'state', ['missed', 'disrupted']),
      now, afterText(url, 64), limit(url));
  }),
  write('/bookings/:id/missed', ['dispatcher'], ({ store, actor, params, input, now }) => {
    v.fields(input, ['version']);
    return reportMissedConnection(store, actor, params.id!, v.version(input.version), now);
  }),
  read('/bookings/:id/recovery', ['dispatcher'], ({ store, params, url, now }) => {
    v.queryFields(url, 'limit');
    return recoveryOptions(store, params.id!, now, limit(url, 20));
  }),
  write('/bookings/:id/replace', ['dispatcher'], ({ store, actor, params, input, now }) => {
    v.fields(input, ['version', 'runIds', 'runVersions']);
    const selection = v.routeSelection(input);
    return replace(store, actor, params.id!, v.version(input.version), selection.runIds, selection.runVersions, now);
  }),
  write('/bookings/:id/deadline', ['dispatcher'], ({ store, actor, params, input, now }) => {
    v.fields(input, ['version', 'deadline', 'reason']);
    return extendDeadline(store, actor, params.id!, v.version(input.version),
      v.timestamp(input.deadline, 'deadline'), v.text(input.reason, 'reason'), now);
  }),
];

const handover: Route[] = [
  read('/documents/queue', ['inspector'], ({ store, url, now }) => {
    v.queryFields(url, 'after', 'limit');
    return reviewQueue(store, afterText(url, 100), limit(url), now);
  }),
  write('/bookings/:id/documents', ['customer'], ({ store, actor, params, input, now }) => {
    v.fields(input, ['version', 'kind', 'reference', 'validUntil']);
    return submitDocument(store, actor, params.id!, v.version(input.version), v.oneOf(input.kind, 'kind', docs),
      v.text(input.reference, 'reference'), v.timestamp(input.validUntil, 'validUntil'), now);
  }, 201),
  write('/bookings/:id/document-reviews', ['inspector'], ({ store, actor, params, input, now }) => {
    v.fields(input, ['kind', 'revision', 'verdict', 'note']);
    return reviewDocument(store, actor, params.id!, v.oneOf(input.kind, 'kind', docs),
      v.integer(input.revision, 'revision', 1, Number.MAX_SAFE_INTEGER),
      v.oneOf(input.verdict, 'verdict', ['accepted', 'rejected']), v.text(input.note, 'note'), now);
  }),
  write('/bookings/:id/movements', ['carrier'], ({ store, actor, params, input, now }) => {
    const updated = recordMovement(store, actor, params.id!, v.movement(input), now);
    return { id: updated.id, version: updated.version, status: updated.status };
  }, 201),
];

const inspections: Route[] = [
  read('/incidents/queue', ['inspector'], ({ store, url }) => {
    v.queryFields(url, 'after', 'limit');
    return inspectionQueue(store, afterText(url, 64), limit(url));
  }),
  write('/bookings/:id/incidents', ['carrier', 'dispatcher'], ({ store, actor, params, input, now }) => {
    v.fields(input, ['version', 'runId', 'kind', 'evidence', 'at']);
    return openIncident(store, actor, params.id!, {
      version: v.version(input.version),
      runId: v.code(input.runId, 'runId'),
      kind: v.oneOf(input.kind, 'kind', ['seal', 'damage', 'temperature']),
      evidence: v.text(input.evidence, 'evidence', 1000),
      at: v.timestamp(input.at, 'at'),
    }, now);
  }, 201),
  write('/bookings/:id/incidents/:incident/clear', ['inspector'], ({ store, actor, params, input, now }) => {
    v.fields(input, ['version', 'station', 'at', 'resolution']);
    return clearIncident(store, actor, params.id!, params.incident!, {
      version: v.version(input.version),
      station: v.code(input.station, 'station'),
      at: v.timestamp(input.at, 'at'),
      resolution: v.text(input.resolution, 'resolution', 1000),
    }, now);
  }),
];

const settlement: Route[] = [
  read('/billing/unbilled', ['billing', 'dispatcher'], ({ store, url }) => {
    v.queryFields(url, 'after', 'limit');
    return unbilledDeliveries(store, afterText(url, 64), limit(url));
  }),
  read('/billing/statement', ['billing', 'dispatcher', 'carrier'], ({ store, actor, access, url, now }) => {
    v.queryFields(url, 'carrier', 'from', 'until', 'after', 'limit');
    const carrier = v.code(selectCarrier(actor, url.searchParams.get('carrier')), 'carrier');
    if (!access.isCarrier(carrier)) invalid('承运方未登记');
    const until = v.queryInt(url, 'until', Math.min(now + 1, MAX_TIME), 1, MAX_TIME);
    const from = v.queryInt(url, 'from', Math.max(1, until - 7 * DAY), 1, MAX_TIME);
    return carrierStatement(store, { carrier, from, until, after: afterText(url, 96), limit: limit(url) });
  }),
  read('/bookings/:id/invoice', ['customer', 'billing', 'dispatcher'], ({ store, actor, params }) => {
    invoiceScope(store, actor, params.id!);
    return invoiceFor(store, params.id!);
  }),
  write('/bookings/:id/invoice', ['billing'], ({ store, actor, params, input, now }) => {
    v.fields(input, []);
    return issueInvoice(store, actor, params.id!, now);
  }, 201),
  write('/bookings/:id/payments', ['billing'], ({ store, actor, params, input, now }) => {
    v.fields(input, ['version', 'reference', 'amount']);
    return applyPayment(store, actor, params.id!, v.version(input.version), v.code(input.reference, 'reference'),
      v.integer(input.amount, 'amount', 1, Number.MAX_SAFE_INTEGER), now);
  }, 201),
];

const routes = [...network, ...reservations, ...recovery, ...handover, ...inspections, ...settlement].map(route => ({
  ...route, parts: route.path.split('/'),
}));

export function matchRoute(url: URL, method: string | undefined) {
  const parts = url.pathname.split('/');
  const matches = [];
  for (const route of routes) {
    if (route.parts.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let matchesPath = true;
    for (const [index, part] of route.parts.entries()) {
      const value = parts[index]!;
      if (part.startsWith(':')) {
        if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value)) {
          matchesPath = false;
          break;
        }
        params[part.slice(1)] = value;
      } else if (part !== value) {
        matchesPath = false;
        break;
      }
    }
    if (!matchesPath) continue;
    if (route.method === method) return { route, params, allowed: [] };
    matches.push(route.method);
  }
  return { route: undefined, params: {}, allowed: [...new Set(matches)] };
}

export function dispatch(route: Route, context: Context) {
  requireRole(context.actor, ...route.roles);
  return { status: route.status, body: route.handle(context) };
}
