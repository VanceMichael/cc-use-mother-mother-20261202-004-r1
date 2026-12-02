import assert from 'node:assert/strict';
import { Desk } from './client.js';
import { interruptedJourney } from './recovery.js';

const desk = await Desk.create();
try {
  const { path, invoice } = await interruptedJourney(desk);
  const paid = await desk.ok('finance', path + '/payments', {
    version: invoice.version, amount: invoice.total, reference: 'demo-bank-1',
  }, 201);
  assert.equal(paid.state, 'paid');
  assert.equal(paid.outstanding, 0);
  const statement = await desk.ok('west', '/billing/statement');
  assert.equal(statement.items[0].runId, 'relief');
  assert.equal(statement.summary.paidInvoices, 1);
  console.log(JSON.stringify({
    交付: '已签收并结清',
    履行车次: invoice.charges.map((item: { runId: string }) => item.runId),
    运费分: invoice.total,
    未结分: paid.outstanding,
  }));
} finally {
  await desk.close();
}
