import { conflict, DAY, invalid, MINUTE } from '../domain.js';
import type { Capacity, Cargo, Run } from '../domain.js';
import type { Store } from '../storage/database.js';
import { getRun, remaining } from './runs.js';

export const TRANSFER_TIME = 30 * MINUTE;
export const MAX_LEGS = 3;
const MAX_CANDIDATE_RUNS = 4000;
const MAX_SEARCH_STEPS = 75_000;

export interface QuoteLeg {
  runId: string;
  version: number;
  origin: string;
  destination: string;
  depart: number;
  arrive: number;
  cutoff: number;
  gate: Run['gate'];
  amount: number;
}

export interface Quote {
  legs: QuoteLeg[];
  arrival: number;
  total: number;
}

export function validateCargo(cargo: Cargo): void {
  if (cargo.origin === cargo.destination) invalid('始发站和目的站应不同');
  if (cargo.ready >= cargo.deadline || cargo.deadline - cargo.ready > 21 * DAY) {
    invalid('提货期限须晚于备货时间，且查询窗口不得超过二十一天');
  }
}

export function price(run: Run, cargo: Cargo): number {
  return run.perBox * cargo.boxes + Math.ceil(run.perTonne * cargo.kg / 1000);
}

function fits(capacity: Capacity, cargo: Cargo): boolean {
  return capacity.slots >= cargo.boxes && capacity.kg >= cargo.kg &&
    (cargo.kind === 'standard' || capacity.chilledSlots >= cargo.boxes);
}

function routeQuote(path: Run[], cargo: Cargo): Quote {
  const legs = path.map(run => ({
    runId: run.id,
    version: run.version,
    origin: run.origin,
    destination: run.destination,
    depart: run.depart,
    arrive: run.arrive,
    cutoff: run.cutoff,
    gate: run.gate,
    amount: price(run, cargo),
  }));
  return {
    legs,
    arrival: legs.at(-1)!.arrive,
    total: legs.reduce((total, leg) => total + leg.amount, 0),
  };
}

function compareQuotes(a: Quote, b: Quote): number {
  return a.arrival - b.arrival || a.total - b.total || a.legs.length - b.legs.length ||
    a.legs.map(leg => leg.runId).join('/').localeCompare(b.legs.map(leg => leg.runId).join('/'), 'en');
}

export function searchRoutes(
  store: Store,
  cargo: Cargo,
  now: number,
  limit: number,
  maxLegs = MAX_LEGS,
  excludedStations: ReadonlySet<string> = new Set(),
): Quote[] {
  validateCargo(cargo);
  const candidates = store.all<Run>(
    `SELECT * FROM runs WHERE status='open' AND cutoff>? AND depart>=? AND arrive<=?
     ORDER BY depart,id LIMIT ?`,
    now, cargo.ready, cargo.deadline, MAX_CANDIDATE_RUNS + 1,
  );
  if (candidates.length > MAX_CANDIDATE_RUNS) {
    conflict('search_window_too_broad', '查询涵盖的车次过多，请收窄时间范围');
  }
  const outgoing = new Map<string, Run[]>();
  for (const run of candidates) {
    if (!fits(remaining(store, run, now), cargo)) continue;
    const from = outgoing.get(run.origin);
    if (from) from.push(run);
    else outgoing.set(run.origin, [run]);
  }
  const best: Quote[] = [];
  let steps = 0;
  function visit(station: string, earliest: number, path: Run[], seen: Set<string>): void {
    if (path.length >= maxLegs) return;
    for (const run of outgoing.get(station) ?? []) {
      if (++steps > MAX_SEARCH_STEPS) conflict('search_window_too_broad', '接续组合过多，请收窄时间范围');
      if (run.depart < earliest || seen.has(run.destination)) continue;
      const next = [...path, run];
      if (run.destination === cargo.destination) {
        const quote = routeQuote(next, cargo);
        best.push(quote);
        best.sort(compareQuotes);
        if (best.length > limit) best.pop();
      } else {
        seen.add(run.destination);
        visit(run.destination, run.arrive + TRANSFER_TIME, next, seen);
        seen.delete(run.destination);
      }
    }
  }
  visit(cargo.origin, cargo.ready, [], new Set([...excludedStations, cargo.origin]));
  return best;
}

export function verifyRoute(
  store: Store,
  cargo: Cargo,
  ids: string[],
  versions: number[],
  now: number,
  excludedStations: ReadonlySet<string> = new Set(),
): { runs: Run[]; quote: Quote } {
  validateCargo(cargo);
  if (ids.length < 1 || ids.length > MAX_LEGS || ids.length !== versions.length ||
      new Set(ids).size !== ids.length) invalid('车次与版号须一一匹配，每条路径最多三段且不得重复');
  const runs = [];
  const seen = new Set(excludedStations);
  seen.add(cargo.origin);
  let origin = cargo.origin;
  let earliest = cargo.ready;
  for (const [index, id] of ids.entries()) {
    const run = getRun(store, id);
    if (run.version !== versions[index]) {
      conflict('quote_changed', '车次已调整，请重新询舱', { runId: id, currentVersion: run.version });
    }
    if (run.status !== 'open' || run.cutoff <= now) {
      conflict('run_unavailable', '车次已停运或超过订舱截止时间', { runId: id });
    }
    if (run.origin !== origin || run.depart < earliest || run.arrive > cargo.deadline ||
        seen.has(run.destination)) {
      conflict('invalid_route', '车次接续、备货时间或到达期限不满足要求', { runId: id });
    }
    if (!fits(remaining(store, run, now), cargo)) {
      conflict('capacity_shortage', '路径存在运力不足的车次', { runId: id });
    }
    runs.push(run);
    seen.add(run.destination);
    origin = run.destination;
    earliest = run.arrive + TRANSFER_TIME;
  }
  if (origin !== cargo.destination) conflict('invalid_route', '路径未到达目的站');
  return { runs, quote: routeQuote(runs, cargo) };
}
