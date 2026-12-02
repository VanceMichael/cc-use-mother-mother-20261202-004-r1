import { createHash } from 'node:crypto';
import { conflict } from '../domain.js';
import type { Actor } from '../domain.js';
import type { Store } from './database.js';

export interface Outcome {
  status: number;
  body: unknown;
}

interface Receipt {
  fingerprint: string;
  status: number;
  response: string;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const entries = Object.keys(obj).sort().map(key => JSON.stringify(key) + ':' + canonical(obj[key]));
    return '{' + entries.join(',') + '}';
  }
  return JSON.stringify(value);
}

export function receive(
  store: Store,
  actor: Actor,
  key: string,
  path: string,
  input: unknown,
  now: number,
  handle: () => Outcome,
): Outcome & { replayed: boolean } {
  const fingerprint = createHash('sha256').update(canonical([actor.role, path, input])).digest('hex');
  const prior = store.one<Receipt>(
    'SELECT fingerprint,status,response FROM request_receipts WHERE actor=? AND key=?', actor.id, key,
  );
  if (prior) {
    if (prior.fingerprint !== fingerprint) {
      conflict('idempotency_mismatch', '请求凭据已用于另一笔办理');
    }
    return { status: prior.status, body: JSON.parse(prior.response), replayed: true };
  }
  const outcome = handle();
  store.run(
    'INSERT INTO request_receipts(actor,key,fingerprint,status,response,at) VALUES(?,?,?,?,?,?)',
    actor.id, key, fingerprint, outcome.status, JSON.stringify(outcome.body), now,
  );
  return { ...outcome, replayed: false };
}
