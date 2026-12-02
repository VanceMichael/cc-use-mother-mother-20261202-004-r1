import { randomUUID } from 'node:crypto';
import { checkVersion, conflict, forbidden, missing } from '../domain.js';
import type { Actor, Charge, Invoice, Payment } from '../domain.js';
import type { Store } from '../storage/database.js';
import { activeLegs, assertBookingState, audit, bumpBooking, getBooking } from '../booking/ledger.js';
import { getRun } from '../network/runs.js';

export function invoiceFor(store: Store, id: string) {
  const invoice = store.one<Invoice>('SELECT * FROM invoices WHERE bookingId=?', id);
  if (!invoice) missing('运单账单');
  const charges = store.all<Charge>('SELECT * FROM charges WHERE invoiceId=? ORDER BY position', invoice.id);
  const payments = store.all<Payment>('SELECT * FROM payments WHERE invoiceId=? ORDER BY receivedAt,reference', invoice.id);
  return { ...invoice, charges, payments, outstanding: invoice.total - invoice.paid };
}

export function invoiceScope(store: Store, actor: Actor, id: string): void {
  if (actor.role === 'billing' || actor.role === 'dispatcher') return;
  if (actor.role !== 'customer' || getBooking(store, id).customer !== actor.id) forbidden();
}

export function issueInvoice(store: Store, actor: Actor, id: string, now: number) {
  const booking = getBooking(store, id);
  assertBookingState(booking, 'delivered');
  if (store.one('SELECT id FROM invoices WHERE bookingId=?', id)) {
    conflict('invoice_exists', '此运单已有账单');
  }
  const legs = activeLegs(store, booking);
  const charges = legs.map(leg => ({
    position: leg.position,
    runId: leg.runId,
    carrier: getRun(store, leg.runId).carrier,
    amount: leg.cost,
  }));
  const invoiceId = randomUUID();
  const total = charges.reduce((value, charge) => value + charge.amount, 0);
  store.run(
    'INSERT INTO invoices(id,bookingId,issuer,issuedAt,total,paid,state) VALUES(?,?,?,?,?,0,?)',
    invoiceId, id, actor.id, now, total, total === 0 ? 'paid' : 'open',
  );
  for (const charge of charges) {
    store.run('INSERT INTO charges(invoiceId,position,runId,carrier,amount) VALUES(?,?,?,?,?)',
      invoiceId, charge.position, charge.runId, charge.carrier, charge.amount);
  }
  audit(store, bumpBooking(store, id), actor, 'invoice_issued', now, { invoiceId, total });
  return invoiceFor(store, id);
}

export function applyPayment(
  store: Store,
  actor: Actor,
  id: string,
  version: number,
  reference: string,
  amount: number,
  now: number,
) {
  const invoice = invoiceFor(store, id);
  const prior = store.one<Payment>('SELECT * FROM payments WHERE reference=?', reference);
  if (prior) {
    if (prior.invoiceId === invoice.id && prior.amount === amount) return invoice;
    conflict('payment_reference_conflict', '收款凭据已登记于另一项收款');
  }
  checkVersion(invoice.version, version);
  if (amount > invoice.outstanding) {
    conflict('payment_exceeds_balance', '收款金额超过未结余额', { outstanding: invoice.outstanding });
  }
  const paid = invoice.paid + amount;
  const state = paid === invoice.total ? 'paid' : 'open';
  store.run(
    'INSERT INTO payments(invoiceId,reference,amount,receivedAt,actor) VALUES(?,?,?,?,?)',
    invoice.id, reference, amount, now, actor.id,
  );
  store.run('UPDATE invoices SET paid=?,state=?,version=version+1 WHERE id=?', paid, state, invoice.id);
  audit(store, bumpBooking(store, id), actor, 'payment_posted', now, { invoiceId: invoice.id, amount, state });
  return invoiceFor(store, id);
}
