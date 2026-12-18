'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  requestExpiry, updateQuote, holdRetryDue, recoveryTarget, verifiedOcaStop, targetComplete
} = require('../lib/ibkr/bridge-guards');
const { workingOrderIssues } = require('../lib/ibkr/reconcile-ledger');
const { openingCoverQty, recordCoverFill } = require('../lib/ibkr/cover-queue');

test('approved Tokyo cover only fires in the opening window against an uncovered paper short', () => {
  const job = { session: 'TSE_OPEN', openAt: '2026-12-21T00:00:00Z', account: 'DU1', symbol: '6501',
    action: 'BUY', orderType: 'MKT', tif: 'DAY', qty: 100, conId: 123, ticker: '6501.T', status: 'queued' };
  const contract = { symbol: '6501', conId: 123, secType: 'STK', currency: 'JPY' };
  const held = { contract, pos: -100 };
  const now = new Date(job.openAt);
  const qty = (h = held, orders = [], at = now) => openingCoverQty(job, 'DU1', h, orders, at);
  assert.equal(qty(), 100);
  assert.equal(qty({ contract, pos: -200 }), 100);
  assert.equal(qty({ contract, pos: -50 }), 50);
  assert.equal(qty({ contract, pos: 100 }), 0);
  assert.equal(qty({ contract: { ...contract, conId: 99 }, pos: -100 }), 0);
  assert.equal(qty(held, [{ conId: 123 }]), 0);
  assert.equal(qty(held, [], new Date(+now - 1)), 0);
  assert.equal(qty(held, [], new Date(+now + 300000)), 0);
  assert.equal(openingCoverQty(job, 'DU2', held, [], now), 0);
  assert.equal(openingCoverQty(job, 'U1', held, [], now), 0);
  job.orderId = 4;
  assert.equal(qty(), 0);
  job.sentQty = 50;
  recordCoverFill({ jobs: [job] }, 4, { shares: 50, execId: 'X' }, 5600);
  assert.equal(job.status, 'filled');
});

test('IB requests use the dated MCL contract without the trading clock', () => {
  assert.equal(requestExpiry('20261218 14:30:00 US/Eastern'), '20261218');
  assert.equal(requestExpiry('20261218'), '20261218');
  assert.equal(requestExpiry('202701'), '202701');
  assert.equal(requestExpiry(undefined), undefined);
});

test('delayed bid, ask and last are distinct; a close or unrelated tick does not refresh a live quote', () => {
  const row = { blocked: true, retryAt: 4000 };
  updateQuote(row, 66, 20, 1);
  updateQuote(row, 67, 21, 2);
  updateQuote(row, 68, 20.5, 3);
  updateQuote(row, 75, 19, 4);
  updateQuote(row, 14, 25, 5);
  assert.deepEqual([row.bid, row.ask, row.last, row.close, row.lastTickAt], [20, 21, 20.5, 19, 3]);
  assert.equal(row.delayed, true);
  assert.equal(row.blocked, false);
  assert.equal(row.retryAt, undefined);
  updateQuote(row, 1, 22, 6);
  assert.deepEqual([row.delayed, row.bid, row.ask, row.last], [false, 22, null, null]);
  row.marketDataType = 2;
  updateQuote(row, 4, 22, 7);
  assert.equal(row.delayed, true);
});

test('expired hold cancellations cannot force a full Render reconciliation on every poll', () => {
  const now = Date.parse('2026-12-17T09:00:00');
  const row = { closed: true, holdCancelledUnfilled: true };
  const due = (day, extra) => holdRetryDue(`X|medium|${day}`, { ...row, ...extra }, 86400000, now);
  assert.equal(due('Wed Oct 28 2026'), false);
  assert.equal(due('Thu Dec 17 2026'), true);
  assert.equal(due('Thu Dec 17 2026', { holdReseedAt: new Date(now - 5000).toISOString() }), false);
  assert.equal(due('Thu Dec 17 2026', { entryFilled: true }), false);
  assert.equal(due('Thu Dec 17 2026', { supersededByNewBoard: true }), false);
  assert.equal(due('invalid'), false);
});

const row = { setupId: 'JAPAN_MEDIUM_MR', contract: { conId: 13905755 },
  stopId: 64867937, stopClientId: 31, ocaLinked: true };
const stop = { conId: row.contract.conId, orderId: row.stopId, clientId: 31, status: 'PreSubmitted',
  action: 'SELL', type: 'STP', qty: 2100, ocaGroup: '', ocaType: 3 };

test('6952.T recovery uses the full setup target without changing legacy or one-lot policies', () => {
  assert.equal(recoveryTarget(row, 2100, 100), 2100);
  assert.equal(recoveryTarget({}, 2100, 100), 1000);
  assert.equal(recoveryTarget({}, 919, 1), 459);
  assert.equal(recoveryTarget({}, 1, 1), 1);
  assert.equal(recoveryTarget(row, 100, 100), 0);
  assert.equal(targetComplete({ qtySold: 2100 }, 1000), false);
  assert.equal(targetComplete({ qtySold: 2100 }, 2100), true);
  assert.equal(targetComplete({ qtySold: 0 }, 0), false);
});

test('a local linked flag is not evidence of a broker-side stop group', () => {
  const linked = { ...stop, ocaGroup: 'group', ocaType: 1 };
  const valid = stops => verifiedOcaStop(stops, row, 2100, 'group');
  assert.equal(valid([linked]), true);
  assert.equal(valid([stop]), false);
  assert.equal(valid([linked, stop]), false);
  assert.equal(valid([]), false);
  for (const mismatch of [{ qty: 1000 }, { clientId: 25 }, { orderId: 2 }, { conId: 3 },
    { ocaGroup: 'other' }, { ocaType: 3 }, { locateHeld: true }, { status: 'PendingCancel' }]) {
    assert.equal(valid([{ ...linked, ...mismatch }]), false);
  }
});

test('distinguish a normal stop waiting for a trigger from a securities locate', () => {
  const position = { ticker: '6952.T', qty: 2100, conId: stop.conId };
  const target = { ...stop, type: 'LMT', orderId: 64867938, qty: 1000, locateHeld: true };
  const issues = workingOrderIssues([position], [stop, target]);
  assert.deepEqual(issues.map(i => i.code), ['locate-held']);
  assert.match(issues[0].detail, /64867938/);
  assert.deepEqual(workingOrderIssues([position], [{ ...stop, locateHeld: true }])
    .map(i => i.code), ['stop-quantity', 'locate-held']);
  assert.deepEqual(workingOrderIssues([position], [stop, { ...target, locateHeld: false }, target])
    .map(i => i.code), ['multiple-targets', 'locate-held']);
});
