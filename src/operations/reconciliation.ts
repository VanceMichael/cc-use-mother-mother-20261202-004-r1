import { DAY, invalid } from '../domain.js';
import type { Actor } from '../domain.js';
import type { Store } from '../storage/database.js';

interface StatementFilter {
  carrier: string;
  from: number;
  until: number;
  after: string;
  limit: number;
}

interface StatementRow {
  invoiceId: string;
  issuedAt: number;
  bookingId: string;
  position: number;
  runId: string;
  amount: number;
  state: 'open' | 'paid';
}

function statementCursor(value: string): [number, string, number] {
  if (!value) return [0, '', -1];
  const parsed = /^(\d{1,13})\/([0-9a-f-]{36})\/([0-2])$/.exec(value);
  if (!parsed) invalid('对账游标格式无效');
  return [Number(parsed[1]), parsed[2]!, Number(parsed[3])];
}

export function carrierStatement(store: Store, filter: StatementFilter) {
  const { carrier, from, until, after, limit } = filter;
  if (until <= from || until - from > 31 * DAY) invalid('出账时间范围应在三十一天内');
  const cursor = statementCursor(after);
  const rows = store.all<StatementRow>(
    `SELECT i.id invoiceId,i.issuedAt,i.bookingId,i.state,c.position,c.runId,c.amount
      FROM invoices i JOIN charges c ON c.invoiceId=i.id
      WHERE c.carrier=? AND i.issuedAt>=? AND i.issuedAt<? AND (i.issuedAt,i.id,c.position)>(?,?,?)
      ORDER BY i.issuedAt,i.id,c.position LIMIT ?`,
    carrier, from, until, ...cursor, limit + 1,
  );
  const summary = store.one<{ amount: number; paidInvoices: number; charges: number }>(
    `SELECT COALESCE(SUM(c.amount),0) amount, COUNT(DISTINCT CASE WHEN i.state='paid' THEN i.id END) paidInvoices,
       COUNT(*) charges FROM invoices i JOIN charges c ON c.invoiceId=i.id
       WHERE c.carrier=? AND i.issuedAt>=? AND i.issuedAt<?`, carrier, from, until,
  );
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    carrier, from, until, items, summary,
    next: rows.length > limit && last ? [last.issuedAt, last.invoiceId, last.position].join('/') : null,
  };
}

interface Unbilled {
  id: string;
  customer: string;
  arrivedAt: number;
  deliveredAt: number;
  amount: number;
  legs: number;
}

export function unbilledDeliveries(store: Store, after: string, limit: number) {
  const rows = store.all<Unbilled>(
    `SELECT b.id,b.customer,m.at deliveredAt,MAX(l.arrivedAt) arrivedAt,SUM(l.cost) amount,COUNT(*) legs
      FROM bookings b JOIN legs l ON l.bookingId=b.id AND l.status='arrived'
      JOIN movements m ON m.bookingId=b.id AND m.kind='deliver'
      WHERE b.status='delivered' AND b.id>? AND NOT EXISTS(SELECT 1 FROM invoices i WHERE i.bookingId=b.id)
      GROUP BY b.id ORDER BY b.id LIMIT ?`, after, limit + 1,
  );
  const items = rows.slice(0, limit);
  return { items, next: rows.length > limit ? items.at(-1)!.id : null };
}

export function selectCarrier(actor: Actor, requested: string | null): string {
  if (actor.role === 'carrier') {
    if (requested !== null && requested !== actor.id) invalid('承运方只能查询本方出账');
    return actor.id;
  }
  if (!requested) invalid('需指定对账承运方');
  return requested;
}
