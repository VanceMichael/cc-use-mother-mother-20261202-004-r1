import type { Run } from '../domain.js';
import { DAY, invalid } from '../domain.js';
import type { Store } from '../storage/database.js';
import { remaining } from '../network/runs.js';

interface Counts {
  activeHolds: number;
  expiredHolds: number;
  confirmed: number;
  disrupted: number;
  delivering: number;
  unbilled: number;
  openInspections: number;
}

interface LaneRow {
  origin: string;
  destination: string;
  openRuns: number;
  suspendedRuns: number;
  boxesLeft: number;
  chilledLeft: number;
  kgLeft: number;
}

export function corridorOverview(store: Store, from: number, until: number, now: number) {
  if (from < now || until <= from || until - from > DAY) invalid('运营概览仅支持未来一天内的发车窗口');
  const runs = store.all<Run>(
    'SELECT * FROM runs WHERE depart>=? AND depart<? ORDER BY origin,destination,id LIMIT 1001', from, until,
  );
  if (runs.length > 1000) invalid('窗口内车次过多，请缩短时间范围');
  const lanes = new Map<string, LaneRow>();
  for (const run of runs) {
    const key = run.origin + '/' + run.destination;
    const lane = lanes.get(key) ?? {
      origin: run.origin,
      destination: run.destination,
      openRuns: 0,
      suspendedRuns: 0,
      boxesLeft: 0,
      chilledLeft: 0,
      kgLeft: 0,
    };
    if (run.status === 'suspended') {
      lane.suspendedRuns += 1;
    } else {
      lane.openRuns += 1;
      if (run.cutoff > now) {
        const left = remaining(store, run, now);
        lane.boxesLeft += left.slots;
        lane.kgLeft += left.kg;
        lane.chilledLeft += Math.min(left.slots, left.chilledSlots);
      }
    }
    lanes.set(key, lane);
  }
  const backlog = store.one<Counts>(
    `SELECT
      (SELECT COUNT(*) FROM bookings WHERE status='held' AND holdUntil>?) activeHolds,
      (SELECT COUNT(*) FROM bookings WHERE status IN ('held','disrupted') AND confirmedAt IS NULL AND holdUntil<=?) expiredHolds,
      (SELECT COUNT(*) FROM bookings WHERE status='confirmed') confirmed,
      (SELECT COUNT(*) FROM bookings WHERE status='disrupted' AND (confirmedAt IS NOT NULL OR holdUntil>?)) disrupted,
      (SELECT COUNT(*) FROM legs WHERE status='loaded') delivering,
      (SELECT COUNT(*) FROM bookings b WHERE b.status='delivered' AND NOT EXISTS(
        SELECT 1 FROM invoices i WHERE i.bookingId=b.id)) unbilled,
      (SELECT COUNT(*) FROM incidents WHERE state='open') openInspections`,
    now, now, now,
  );
  return { from, until, asOf: now, lanes: [...lanes.values()], backlog };
}
