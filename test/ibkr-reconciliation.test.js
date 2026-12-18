'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { orderOwner, executionOwner, recoverableExits, acknowledgeBatch } = require('../lib/ibkr/execution-identity');
const { partitionLedger, workingOrderIssues, quantityIssue, snapshotIsFresh } = require('../lib/ibkr/reconcile-ledger');
const { recoveryView, slimTradesPayload } = require('../lib/ibkr/trades-view');
const { planReopenAbandonedRow } = require('../lib/ibkr/held-row');
const { parseIbExecTime } = require('../lib/ibkr/ib-exec-time');

const contract = { conId: 13905665, symbol: '6501', currency: 'JPY', secType: 'STK' };
const row = { ticker: '6501.T', contract, side: 'buy', stopId: 1, stopClientId: 93,
  addonStopId: 16, addonStopClientId: 93, addonTp1Id: 17, addonTp1ClientId: 93 };
const state = { byKey: { key: row }, orderClients: { 1: 24 } };
const exec = { clientId: 93, orderId: 1, execId: 'IB1', side: 'SLD', shares: 100 };

test('an unrelated PH cover cannot acknowledge, close or reprice 6501 even with the same ID', () => {
  const ph = { conId: 123, symbol: 'PH', currency: 'USD', secType: 'STK' };
  assert.equal(orderOwner(state, 1, 24), null);
  assert.equal(executionOwner(state, ph, { ...exec, clientId: 24, side: 'BOT', shares: 11 }), null);
  assert.equal(executionOwner(state, ph, exec), null);
  assert.equal(executionOwner(state, contract, { ...exec, side: 'BOT' }), null);
  assert.equal(executionOwner(state, contract, exec).role, 'stop');
});

test('add-on orders and side-client order IDs are attributable; ambiguous ownership fails closed', () => {
  assert.equal(executionOwner(state, contract, { ...exec, orderId: 16 }).role, 'stop');
  assert.equal(executionOwner(state, contract, { ...exec, orderId: 17 }).role, 'tp1');
  const collision = { byKey: { key: row, sibling: { ...row } } };
  assert.equal(executionOwner(collision, contract, exec), null);
  assert.equal(orderOwner(state, 1, undefined), null);
});

test('history recovery uses the fill quantity before the broker overlay and deduplicates partial fills', () => {
  const lot = { key: 'key', ticker: row.ticker, side: 'buy', entryTime: '2026-10-01T00:00:00Z',
    openQty: 300, exitQty: 100, fills: [{ execId: 'old', role: 'stop', qty: 100 }] };
  const payload = recoveryView([lot, { ...lot, openQty: 0 }], 'DU1');
  assert.equal(payload.trades.length, 1);
  assert.equal(payload.trades[0].side, 'buy');
  assert.equal(payload.trades[0].exitQty, 100);
  const one = { owner: executionOwner(state, contract, exec), exec, price: 5000,
    timeMs: Date.parse('2026-11-04T00:01:00Z') };
  const two = { ...one, exec: { ...exec, execId: 'IB2', shares: 200 } };
  const prints = [one, one, two, { ...one, exec: { ...exec, execId: 'old' } }];
  assert.deepEqual(recoverableExits(payload.trades[0], 0, prints, new Set(['old'])), [one, two]);
  assert.deepEqual(recoverableExits(lot, 200, [one], new Set()), [one]);
  assert.deepEqual(recoverableExits(lot, 0, [one], new Set()), []);
  assert.deepEqual(recoverableExits(lot, -100, prints, new Set()), []);
  assert.deepEqual(recoverableExits(lot, 200, [{ ...one, timeMs: 1 }], new Set()), []);
  assert.deepEqual(recoverableExits(lot, 0, prints, new Set(['IB1','old'])), []);
});

test('an explicit Gateway timezone overrides the listing, including midnight', () => {
  assert.equal(parseIbExecTime('20261216 00:39:57 US/Eastern', 'Asia/Tokyo'),
    Date.parse('2026-12-16T05:39:57Z'));
});

test('unconfirmed reports survive a mixed response; terminal rejects are retained for review', () => {
  const fill = { execId: 'a', kind: 'exec' };
  const commission = { execId: 'b', kind: 'commission' };
  const reject = { execId: 'c', kind: 'exec' };
  const inFlight = { execId: 'd', kind: 'exec' };
  const sent = [fill, commission, reject];
  const queue = { pendingReports: [...sent, inFlight] };
  acknowledgeBatch(queue, sent, { patchedExecIds: ['a'], phantomExecIds: ['c'], acceptedExecIds: ['d'] }, 100);
  assert.deepEqual(queue.pendingReports, [fill, commission, inFlight]);
  assert.ok(commission.retryAt > 100);
  assert.equal(queue.rejectedReports[0].execId, 'c');
  acknowledgeBatch(queue, sent, { acceptedExecIds: ['a'], patchedExecIds: ['b'] });
  assert.deepEqual(queue.pendingReports, [inFlight]);
});

test('estimated entry cost is not proof of a broker fill, even with matching shares', () => {
  const t = { entryQty: 4600, exitQty: 0, openQty: 4600, fills: [{ role: 'entry', execId: 'recon-entry-pad' }] };
  const { review, model } = partitionLedger([t]);
  assert.equal(model.length, 0);
  assert.equal(review[0].reason, 'Estimated entry');
});

test('matching quantities cannot validate a repriced or synthetic fill', () => {
  const lot = { entryQty: 100, exitQty: 100, openQty: 0 };
  const { model, review } = partitionLedger([
    { ...lot, fills: [{ priceCorrectedFrom: 112 }] },
    { ...lot, fills: [{ synthetic: true }] }
  ]);
  assert.equal(model.length, 0);
  assert.deepEqual(review.map(t => t.reason), ['Corrected price needs execution', 'Unverified fill']);
});

test('do not resurrect an unrelated sibling, reversed or partial pre-release position', () => {
  const held = { row: { closed: true, preReleaseCancelled: true, contract, qtyTotal: 2100, side: 'buy' },
    posInDir: 2100, orders: [] };
  assert.equal(planReopenAbandonedRow(held).reopen, true);
  assert.equal(planReopenAbandonedRow({ ...held, otherOpenOwns: true }).reopen, false);
  assert.equal(planReopenAbandonedRow({ ...held, posInDir: -100 }).reopen, false);
  assert.equal(planReopenAbandonedRow({ ...held, posInDir: 100 }).reopen, false);
});

test('broker and model are separate: unknown exits, excess exits and reversed positions cannot affect win rate', () => {
  const lot = { ticker: '2503.T', entryQty: 1600, exitQty: 0, openQty: 0, ibQty: 0, realizedUsd: -15.93 };
  const good = { ...lot, exitQty: 1600 };
  const partial = { ...lot, exitQty: 800, openQty: 800 };
  const { model, review } = partitionLedger([lot, { ...lot, exitQty: 1700 }, good, partial,
    { ...lot, ibQty: -100, ibReconciled: 'side-mismatch' }, { ...good, fills: [{ recon: 'qty-trim' }] }]);
  assert.deepEqual(model, [good, partial]);
  assert.deepEqual(review.map(r => r.reason), ['Missing exits','Excess exits','Opposite direction','Estimated exit']);
  assert.equal(review[2].ibQty, -100);
  assert.equal(quantityIssue('6501.T', 289, -100).code, 'side-mismatch');
  assert.equal(quantityIssue('2503.T', 1600, 0).severity, 'pending');
  assert.equal(quantityIssue('EN.PA', -227, -227), null);
});

test('an empty snapshot requires explicit completeness; stale data cannot override the tape', () => {
  const snap = { at: '2026-12-16T07:00:00Z', positions: [] };
  const now = Date.parse(snap.at);
  assert.equal(snapshotIsFresh(snap, now), false);
  assert.equal(snapshotIsFresh({ ...snap, positionsComplete: true }, now), true);
  assert.equal(snapshotIsFresh({ ...snap, positions: [row] }, now + 16 * 60000), false);
  assert.equal(slimTradesPayload({ ledgerVersion: 'updated' }, 'mtm').ledgerVersion, 'updated');
});

test('working orders: count only protective direction, sum split stops and flag flat sells', () => {
  const positions = [{ ticker: '6501.T', conId: 1, qty: -100 }, { ticker: '9007.T', conId: 2, qty: 3000 }];
  const sell = { type: 'STP', action: 'SELL', qty: 1500, conId: 2 };
  const issues = workingOrderIssues(positions, [sell, sell, { ...sell, conId: 1, qty: 100 },
    { ...sell, conId: 3, entry: true }, { ...sell, conId: 4, yahoo: '2503.T' },
    { ...sell, type: 'LMT', conId: 5, yahoo: 'MNDI.L' }]);
  assert.deepEqual(issues.map(i => i.code), ['stop-quantity', 'flat-sell', 'flat-sell']);
  assert.deepEqual(workingOrderIssues(positions, null), []);
});
