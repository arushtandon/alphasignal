'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(__dirname, '.setup-book-runtime-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
process.env.SETUP_BOOK_RUNTIME_FILE = path.join(tmp, 'runtime.json');
process.env.SETUP_BOOK_PAUSES_FILE = path.join(tmp, 'committed.json');
process.env.SETUP_BOOK_RESUME_IDS = '';
delete require.cache[require.resolve('../lib/strategy/setup-book-runtime')];
const {
  isSetupPaused,
  resumeSetup,
  evaluateSetupBookPauses,
  setupBookPnlViews,
  isIbkrFilledTrade,
  copyPublicationFields,
  shouldPause,
} = require('../lib/strategy/setup-book-runtime');
const { SETUPS } = require('../lib/strategy/evidence-setup-book');
const { PAPER_ACCOUNT: account } = require('../lib/ibkr/account-scope');

const setupId = 'JAPAN_MEDIUM_MR';
const trade = {
  setupId, ticker: '7203.T', hz: 'medium', entryDate: '2026-11-03T16:00:00Z',
  mediumStatus: 'time_limit', mediumPnlPct: 1, ibkrFilled: true,
};

function pair(row = trade, price = 101, index = 1) {
  const base = {
    account, ticker: row.ticker, key: `${row.ticker}|medium|Wed Nov 04 2026`,
    side: 'buy', qty: 10, currency: 'JPY', commission: 0,
  };
  const id = `00000001.${index.toString(16).padStart(8, '0')}`;
  return [
    { ...base, execId: `${id}.01.01`, role: 'entry', time: '2026-11-04T01:00:00Z', price: 100 },
    { ...base, execId: `${id}.02.01`, role: 'flatten', time: '2026-11-05T01:00:00Z', price },
  ];
}

function score(fills, history = [trade]) {
  return setupBookPnlViews(history, { fills, account })[setupId];
}

test('board percentage points stay in one unit; flags alone never measure IB results', () => {
  const view = score([], [
    trade,
    { ...trade, ticker: 'B', mediumPnlPct: -3, fillProvenance: 'ibkr', entryFilled: true },
    { ...trade, ticker: 'C', mediumPnlPct: null },
  ]);
  assert.equal(view.model.profitFactor, 0.333);
  assert.equal(view.board.avgReturnPct, -1);
  assert.equal(view.model.trades, 2);
  assert.equal(view.trades, 0);
  assert.equal(view.winRate, null);
  assert.equal(view.filled.profitFactor, null);
  assert.equal(view.filled.avgReturnPct, null);
  assert.equal(view.coverage.unmatched, 3);
  assert.equal(isIbkrFilledTrade(trade, new Set(['7203.T|MEDIUM|2026-11-04'])), false);
});

test('Singapore date is exact and independent of board close state or flags', () => {
  const fills = pair();
  const row = { ...trade, ibkrFilled: false, mediumStatus: 'open', mediumPnlPct: null };
  assert.equal(score(fills, [row]).trades, 1);
  assert.equal(score(fills, [row]).board.trades, 0);
  assert.equal(isIbkrFilledTrade(row, { fills, account }), true);
  assert.equal(score(fills, [{ ...row, entryDate: '2026-11-03T15:59:59Z' }]).trades, 0);
  assert.equal(score(fills.map(f => ({ ...f, key: '7203.t|medium|2026-11-04' }))).trades, 1);
  for (const key of ['7203.T|short|2026-11-04', '7203.T|medium|2026-11-05',
    '7203.T|medium|Wed Nov 04 2026|cursor-err', '7203.T|medium|Thu Nov 04 2026', '']) {
    assert.equal(score(fills.map(f => ({ ...f, setupId, key }))).trades, 0, key);
  }
});

test('account filtering precedes dedupe; neither anonymous nor mismatched fills complete a trade', () => {
  const [entry, exit] = pair();
  const other = { ...exit, account: 'U123', price: 50 };
  assert.equal(score([entry, other]).coverage.open, 1);
  assert.equal(score([entry, { ...exit, account: undefined }]).trades, 0);
  assert.equal(score([other, entry, exit]).avgReturnPct, 1);
  assert.equal(score([entry, exit], [{ ...trade, account: 'U123' }]).trades, 0);
  for (const override of [{ setupId: 'HK_MEDIUM_ENGINE' }, { ticker: 'B' }, { hz: 'long' }]) {
    assert.equal(score([entry, { ...exit, ...override }]).coverage.unmatched, 1);
  }
});

test('partial, synthetic, corrected, unknown and over-exited groups never score', () => {
  const [entry, exit] = pair();
  for (const [status, patch] of [
    ['partial', { role: 'tp1', qty: 5 }], ['unmatched', { qty: 11 }],
    ['unmatched', { time: '2026-11-03T12:00:00Z' }], ['error', { errorTrade: true }],
    ['synthetic', { synthetic: true }], ['synthetic', { recon: 'qty-trim' }],
    ['synthetic', { execId: 'ibhist-123' }], ['corrected', { priceCorrectedFrom: 120 }],
    ['corrected', { recon: 'avg-correct' }], ['corrected', { execId: '00000001.00000001.02.02' }],
    ['unverified', { execId: null }], ['unverified', { execId: 'invented' }],
    ['unverified', { role: 'other' }], ['unverified', { qty: 0 }],
    ['unverifiedCosts', { commission: null }], ['unverifiedCosts', { commissionSrc: 'ibkr-pro-schedule' }],
    ['unverifiedCosts', { commission: 2, commissionCcy: 'USD' }],
  ]) {
    const view = score([entry, { ...exit, ...patch }]);
    assert.equal(view.trades, 0, JSON.stringify(patch));
    assert.equal(view.coverage[status], 1, JSON.stringify(patch));
  }
  assert.equal(score([entry, exit, { ...exit, execId: 'recon-flat-1' }]).coverage.synthetic, 1);
  assert.equal(score([entry, exit, { ...exit, price: 88 }]).coverage.corrected, 1);
  assert.equal(score([entry, exit, { ...exit }], [trade, { ...trade }]).trades, 1);
  assert.equal(score([entry, exit], [trade, { ...trade, setupId: 'HK_MEDIUM_ENGINE' }]).coverage.ambiguous, 1);
});

test('net FIFO return uses all actual fills, direction, multiplier and costs, not board P&L', () => {
  const [entry, exit] = pair();
  const parts = [
    { ...entry, commission: 3 },
    { ...exit, role: 'tp1', qty: 4, price: 104, commission: 1 },
    { ...exit, execId: '00000001.00000001.03.01', qty: 6, price: 98, commission: 2 },
  ];
  // Gross gain 4 on 1000, less 6 commission: -0.2% despite a +1% board close.
  const view = score(parts.reverse());
  assert.equal(view.avgReturnPct, -0.2);
  assert.equal(view.winRate, 0);
  assert.equal(view.board.avgReturnPct, 1);
  assert.equal(score(parts.map(f => ({ ...f, side: 'sell', multiplier: 10 }))).avgReturnPct, -0.46);
  const hk = { ...trade, ticker: '0005.HK', setupId: 'HK_MEDIUM_ENGINE' };
  const fills = pair(hk).map(f => ({ ...f, currency: 'HKD' }));
  assert.equal(setupBookPnlViews([hk], { account, fills })[hk.setupId].avgReturnPct, 0.799);
});

test('auto-pause only fires at the verified threshold, using net trades and not board returns', () => {
  const history = Array.from({ length: 16 }, (_, index) => ({
    ...trade, ticker: `${7200 + index}.T`, mediumPnlPct: 5,
  }));
  const fills = history.flatMap((row, i) => pair(row, i < 8 ? 101 : 97, i));
  const evaluate = rows => evaluateSetupBookPauses(history, { notify: false, account, fills: rows });
  assert.deepEqual(evaluate([]).newlyPaused, []);
  assert.deepEqual(evaluate(fills.slice(0, 29)).newlyPaused, []); // 14 closes + 1 entry
  const view = score(fills, history);
  assert.equal(view.profitFactor, 0.333);
  assert.equal(view.board.winRate, 100);
  const readOnly = evaluateSetupBookPauses(history, { notify: false, account, fills, dryRun: true });
  assert.deepEqual(readOnly.newlyPaused, []);
  assert.equal(readOnly.state.paused[setupId], undefined);
  assert.equal(fs.existsSync(process.env.SETUP_BOOK_RUNTIME_FILE), false);
  const { newlyPaused } = evaluate(fills);
  assert.equal(newlyPaused[0].setupId, setupId);
  assert.equal(newlyPaused[0].metrics.profitFactor, view.profitFactor);
  assert.equal(isSetupPaused(setupId), true);
  assert.deepEqual(evaluate(fills).newlyPaused, []);
  resumeSetup(setupId);
  assert.equal(isSetupPaused(setupId), false);
  assert.deepEqual(evaluate(fills).newlyPaused, []);
});

test('experimental setups use the 10-trade pause threshold', () => {
  const reason = shouldPause(SETUPS.US_SHORT_MR, {
    trades: 10, winRate: 40, profitFactor: 0.8,
  });
  assert.ok(reason.includes('PF'));
  assert.equal(shouldPause(SETUPS.US_SHORT_MR, {
    trades: 9, winRate: 40, profitFactor: 0.8,
  }), null);
});

test('publication fields are copied and not invented', () => {
  const target = { ticker: '7203.T' };
  copyPublicationFields(target, {
    setupId: 'JAPAN_MEDIUM_MR',
    setupPublication: { publicationId: 'pub_test' },
    expectedPf: 1.753,
  });
  assert.equal(target.setupId, 'JAPAN_MEDIUM_MR');
  assert.equal(target.setupPublication.publicationId, 'pub_test');
  assert.equal(target.expectedPf, 1.753);
});
