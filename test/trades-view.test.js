'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { slimTradesPayload, historyActions } = require('../lib/ibkr/trades-view');

const full = {
  ok: true,
  book: 'paper',
  era: 'new',
  trades: [
    { key: 'A|short|d', ticker: 'A', openQty: 10, errorTrade: false, mark: 5, unrealizedUsd: 12, fills: [{ qty: 10 }, { qty: 4 }] },
    { key: 'B|short|d', ticker: 'B', openQty: 0, fills: [{ qty: 1 }, { qty: 1 }, { qty: 1 }] }
  ],
  totals: { realizedUsd: 3 },
  account: { currentBalance: 100 },
  expenses: { commissionUsd: 1, rows: [{ ticker: 'A' }, { ticker: 'B' }] },
  stampDuty: { totalGbp: 2, rows: [{}, {}] },
  performance: { fromStartUsd: 4, points: [{}, {}, {}] },
  daily: [{ date: '2026-11-01' }]
};

test('positions view keeps open lots and drops the fill tape', () => {
  const out = slimTradesPayload(full, 'positions');
  assert.equal(out.trades.length, 1);
  assert.equal(out.trades[0].ticker, 'A');
  assert.equal(out.trades[0].fills, undefined);
  assert.equal(out.daily, undefined);
});

test('mtm view keeps marks and totals and drops closed lots and row lists', () => {
  const out = slimTradesPayload(full, 'mtm');
  assert.equal(out.trades.length, 1);
  assert.equal(out.trades[0].mark, 5);
  assert.equal(out.totals.realizedUsd, 3);
  assert.equal(out.expenses.rows, undefined);
  assert.equal(out.performance.points, undefined);
  assert.equal(out.daily, undefined);
  assert.equal(JSON.stringify(out).includes('fills'), false);
});

test('history actions keep the hold check and drop the rest of the row', () => {
  const rows = historyActions([{
    ticker: 'NVDA', hz: 'short', entryDate: '2026-08-06', action: 'Buy',
    shortAction: 'Buy', thesis: 'x'.repeat(5000)
  }]);
  assert.equal(rows[0].ticker, 'NVDA');
  assert.equal(rows[0].shortAction, 'Buy');
  assert.equal(rows[0].thesis, undefined);
});
