import { checkVersion, conflict, DAY, invalid, MINUTE, missing } from '../domain.js';
import type { Actor, Run, RunDraft } from '../domain.js';
import type { Store } from '../storage/database.js';

export interface RunHistory {
  seq: number;
  actor: string;
  at: number;
  action: string;
  reason: string;
}

export function getRun(store: Store, id: string): Run {
  const run = store.one<Run>('SELECT * FROM runs WHERE id=?', id);
  return run ?? missing('车次');
}

export function registerRun(store: Store, actor: Actor, draft: RunDraft, now: number): Run {
  if (store.one('SELECT id FROM runs WHERE id=?', draft.id)) {
    conflict('run_exists', '车次编号已占用');
  }
  if (draft.origin === draft.destination) invalid('始发站和到达站应不同');
  if (draft.cutoff <= now || draft.depart - draft.cutoff < 5 * MINUTE) {
    invalid('订舱截止时间须在未来，且至少早于发车五分钟');
  }
  if (draft.arrive <= draft.depart || draft.arrive - draft.depart > 7 * DAY) {
    invalid('到达时间须晚于发车且运输时间不得超过七天');
  }
  if (draft.chilledSlots > draft.slots) invalid('冷藏位不能超过总箱位');
  store.run(
    `INSERT INTO runs(id,carrier,origin,destination,depart,arrive,cutoff,slots,kg,chilledSlots,perBox,perTonne,gate)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    draft.id, draft.carrier, draft.origin, draft.destination, draft.depart, draft.arrive, draft.cutoff,
    draft.slots, draft.kg, draft.chilledSlots, draft.perBox, draft.perTonne, draft.gate,
  );
  recordRunHistory(store, draft.id, actor, now, 'registered', '发布车次');
  return getRun(store, draft.id);
}

export function changeCapacity(
  store: Store,
  actor: Actor,
  id: string,
  version: number,
  capacity: { slots: number; kg: number; chilledSlots: number },
  now: number,
): Run {
  const run = getRun(store, id);
  checkVersion(run.version, version);
  if (run.status !== 'open' || now >= run.cutoff) {
    conflict('run_closed', '仅可在订舱窗口内调整开放车次的运力');
  }
  if (capacity.chilledSlots > capacity.slots) invalid('冷藏位不能超过总箱位');
  const usage = capacityUsed(store, id, now);
  if (capacity.slots < usage.slots || capacity.kg < usage.kg || capacity.chilledSlots < usage.chilledSlots) {
    conflict('capacity_committed', '调整后的额度不足以履行现有承诺', usage);
  }
  store.run(
    'UPDATE runs SET slots=?,kg=?,chilledSlots=?,version=version+1 WHERE id=?',
    capacity.slots, capacity.kg, capacity.chilledSlots, id,
  );
  recordRunHistory(store, id, actor, now, 'capacity_changed', JSON.stringify({ before: {
    slots: run.slots, kg: run.kg, chilledSlots: run.chilledSlots,
  }, after: capacity }));
  return getRun(store, id);
}

export function capacityUsed(store: Store, runId: string, now: number) {
  return store.one<{ slots: number; kg: number; chilledSlots: number }>(
    `SELECT COALESCE(SUM(b.boxes),0) slots, COALESCE(SUM(b.kg),0) kg,
       COALESCE(SUM(CASE WHEN b.kind='chilled' THEN b.boxes ELSE 0 END),0) chilledSlots
       FROM legs l JOIN bookings b ON b.id=l.bookingId
       WHERE l.runId=? AND l.status<>'released'
         AND (l.status IN ('loaded','arrived') OR b.status IN ('confirmed','disrupted')
              OR (b.status='held' AND b.holdUntil>?))`,
    runId, now,
  )!;
}

export function remaining(store: Store, run: Run, now: number) {
  const used = capacityUsed(store, run.id, now);
  return {
    slots: run.slots - used.slots,
    kg: run.kg - used.kg,
    chilledSlots: run.chilledSlots - used.chilledSlots,
  };
}

export function recordRunHistory(store: Store, id: string, actor: Actor, at: number, action: string, reason: string): void {
  store.run('INSERT INTO run_audit(runId,actor,at,action,reason) VALUES(?,?,?,?,?)', id, actor.id, at, action, reason);
}

export function runHistory(store: Store, id: string): RunHistory[] {
  return store.all<RunHistory>('SELECT seq,actor,at,action,reason FROM run_audit WHERE runId=? ORDER BY seq', id);
}
