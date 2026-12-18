'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { strategyReadiness, COHORT } = require('../lib/risk/strategy-readiness');
const { SETUPS } = require('../lib/strategy/evidence-setup-book');
const { COST_MODEL_VERSION } = require('../lib/research/cost-model');
const { PAPER_ACCOUNT } = require('../lib/ibkr/account-scope');

function sample() {
  const now = Date.parse('2026-12-17T10:00Z');
  const setup = SETUPS.US_SHORT_MR;
  const history = [], fills = [];
  for (let i = 0; i < 100; ++i) {
    const ticker = `TEST${i}`, decisionId = `d${i}`;
    const day = `2026-11-${String(1 + i % 20).padStart(2, '0')}`;
    const entryDate = day + 'T12:00:00Z';
    history.push({ ticker, entryDate, hz: 'short', setupId: setup.id,
      decisionSnapshots: { short: { decisionId, decision: { eligible: true, action: 'Buy' },
        context: { publicationId: `pub${i}` } } },
      setupPublication: { ticker, publicationId: `pub${i}`, horizon: 'short', setupId: setup.id, signalDate: day, side: 'buy',
        policyVersions: { cohort: COHORT, setupBook: setup.testedId } } });
    const row = { ticker, key: `${ticker}|short|${day}`, decisionId, setupId: setup.id,
      account: PAPER_ACCOUNT, qty: 1, commission: 0.1, currency: 'USD', side: 'buy' };
    const exec = `00000001.${String(i).padStart(8, '0')}`;
    fills.push({ ...row, role: 'entry', time: entryDate, price: 100, execId: `${exec}.01.01` },
      { ...row, role: 'tp1', time: day + 'T13:00:00Z', price: 101, execId: `${exec}.02.01` });
  }
  return {
    now, since: Date.parse('2026-10-01'), history, fills,
    recon: { account: PAPER_ACCOUNT, at: new Date(now).toISOString(), positions: [], inSync: true,
      positionsComplete: true, ordersChecked: true, errors: 0, pendingIssues: 0,
      untrackedIb: 0, correctivePending: 0, issues: [] },
    report: { generatedAt: new Date(now).toISOString(), afterCosts: true, cohort: COHORT,
      costVersion: COST_MODEL_VERSION, pointInTimeUniverse: true, untouched: true, frozenAt: '2025-12-31',
      outOfSample: { start: '2026-01-01', end: '2026-10-01', profitFactor: 1.31,
        maxDrawdownPct: 9.99, expectancyPct: { up: 1, flat: 0.2, down: 0.1 } } },
  };
}

test('readiness requires independent, current, after-cost results and fresh clean orders/positions', () => {
  const input = sample();
  const { report, recon } = input;
  const valid = strategyReadiness(input);
  assert.equal(valid.pass, true, JSON.stringify(valid));
  for (const patch of [null, { ...report, untouched: false }, { ...report, generatedAt: '2026-12-01' },
    { ...report, cohort: 'another-strategy' }, { ...report, frozenAt: report.outOfSample.start }]) {
    assert.equal(strategyReadiness({ ...input, report: patch }).pass, false);
  }
  for (const change of [{ profitFactor: 1.3 }, { maxDrawdownPct: 10 }, { maxDrawdownPct: null },
    { expectancyPct: { up: 1, down: 0, flat: 1 } }, { expectancyPct: { up: 1, flat: 1 } }]) {
    assert.equal(strategyReadiness({ ...input, report: { ...report,
      outOfSample: { ...report.outOfSample, ...change } } }).pass, false);
  }
  for (const change of [{ ordersChecked: false }, { pendingIssues: 1 }, { at: '2026-12-17T09:40Z' },
    { account: 'U1234' }, { inSync: false }, { positionsComplete: false }]) {
    assert.equal(strategyReadiness({ ...input, recon: { ...recon, ...change } }).pass, false);
  }
});

test('no credit for partial, unlinked, legacy, repeated, estimated or wrong-account trades', () => {
  const input = sample();
  input.history.push(input.history[0]);
  input.fills.push(input.fills[0]);
  assert.equal(strategyReadiness(input).paper.trades, 100);
  for (const patch of [{ account: 'U12345' }, { decisionId: null }, { qty: 2 },
    { commission: null }, { synthetic: true }, { errorTrade: true }]) {
    const fills = input.fills.map((r, i) => i === 2 ? { ...r, ...patch } : r);
    const result = strategyReadiness({ ...input, fills });
    assert.equal(result.paper.trades, 99);
    assert.equal(result.pass, false);
  }
  input.history[2].setupId = 'JAPAN_LONG_ENGINE';
  assert.equal(strategyReadiness(input).pass, false);
  for (const row of input.history) row.setupPublication.signalDate = '2026-10-30';
  assert.equal(strategyReadiness(input).checks.distinctSignalDates, false);
});
