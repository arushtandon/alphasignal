'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { researchCandidates, rankWatch, watchRows, scanSummary } = require('../lib/strategy/research-candidates');
const { setupFillLevels } = require('../lib/strategy/setup-book-execution');
const { completedDailyBars } = require('../lib/strategy/evidence-setup-book');

function fixture() {
  const bars = Array.from({ length: 240 }, (_, i) => ({
    t: Date.UTC(2025, 0, i + 1) / 1000, o: 100 + i, c: 101 + i, l: 99 + i, h: 101.5 + i,
  }));
  const marketBars = bars.map(b => ({ t: b.t, c: 100 }));
  return { symbol: 'TEST', market: 'US', bars, marketBars };
}

test('breakout uses no same-day foreign close, future bar or stale benchmark', () => {
  const input = fixture();
  const index = 209;
  const expected = researchCandidates({ ...input, index });
  assert.equal(expected[0].strategy, 'trend');
  input.marketBars[index].c = 999;
  input.bars[index + 1].c = 1;
  assert.deepEqual(researchCandidates({ ...input, index }), expected);
  assert.deepEqual(researchCandidates({ ...input, index, marketBars: input.marketBars.slice(0, 195) }), []);
  assert.deepEqual(researchCandidates({ ...input, index: 198 }), []);
});

test('reversal needs a prior washout and confirmation; stale or future research stays hidden', () => {
  const input = fixture();
  Object.assign(input.bars.at(-2), { o: 330, h: 331, l: 309, c: 310 });
  const last = input.bars.at(-1);
  Object.assign(last, { o: 310, h: 334, l: 309, c: 330 });
  const now = last.t * 1000;
  assert.deepEqual(watchRows(input, now), []);
  last.c = 333;
  const [idea] = watchRows(input, now);
  assert.equal(idea.strategy, 'reversal');
  assert.equal(idea.action, undefined);
  assert.equal(idea.setupId, undefined);
  assert.deepEqual(watchRows(input, now + 5 * 86400000), []);
  assert.deepEqual(watchRows(input, now - 1000), []);
  assert.equal(completedDailyBars([last], 'Japan', new Date(now + 6.25 * 3600000)).length, 0);
});

test('independent research ranks exclude holdings, concentrated sectors, board picks and dry runs', () => {
  const rows = ['HELD', 'A', 'B', 'C', 'D'].map((symbol, i) => ({
    symbol, market: 'Japan', strategy: i === 4 ? 'reversal' : 'trend', score: 10 - i,
  }));
  const research = rankWatch(rows, new Set(['HELD']), sym => ['A', 'B'].includes(sym) ? 'bank' : sym);
  assert.deepEqual(research.map(r => r.symbol), ['D', 'A']);
  const scan = { research, sgtDay: '2026-12-18', setups: {
    us: { symbolsScanned: 2, drops: [{ gate: 'regime', symbols: ['A', 'B'] }] }
  } };
  const excluded = new Set(['D']);
  assert.equal(scanSummary(scan, '2026-12-19', excluded), null);
  assert.equal(scanSummary({ ...scan, dryRun: true }, scan.sgtDay, excluded), null);
  const summary = scanSummary(scan, scan.sgtDay, excluded);
  assert.deepEqual(summary.watch.map(r => r.symbol), ['A']);
  assert.equal(summary.gates[0].count, 2);
  assert.equal(summary.gates[0].symbols, undefined);
});

test('board to broker retains the decision, setup shape and no time stop, never promoting watch rows', () => {
  process.env.SETUP_BOOK_ENABLED = '1';
  process.env.DATABASE_URL = '';
  process.env.AUTH_TEST_BYPASS = '1';
  const server = require('../server');
  const setupId = 'JAPAN_MEDIUM_MR';
  const levels = setupFillLevels(setupId, 100, 1);
  const pick = { ticker: 'TEST.T', setupId, setupLevels: levels, mediumEntry: 100,
    mediumTarget1: 101, mediumStopLoss: 97.5, setupExits: { timeStopBars: 21 },
    decisionSnapshots: { medium: { decisionId: 'only-medium' }, short: { decisionId: 'other' } } };
  const [trade] = server.serverPicksToHistoryRecords({ medium: [pick] });
  server.fixHistoryRecordMinRR(trade);
  assert.equal(trade.mediumTarget1, 101);
  assert.equal(trade.mediumTrailingSL, false);
  assert.deepEqual(Object.keys(trade.decisionSnapshots), ['medium']);
  const event = server.tradeEventSnapshot({ ...trade, mediumTarget1: 107.2 }, 'medium');
  assert.equal(event.decisionId, 'only-medium');
  assert.equal(event.setupTimeStopBars, null);
  assert.deepEqual([event.tp1, event.tp2, event.sl], [levels.target1, levels.target2, levels.stop]);
  const row = { sym: 'TEST.T', market: 'NIKKEI225', qs: {}, research: [{ strategy: 'trend' }] };
  assert.deepEqual(server.buildShortlistFromRows([row]), []);
  assert.deepEqual(server.serverPicksToHistoryRecords({ research: row.research }), []);
  row.qs.long = { action: 'Buy', buyScore: 75 };
  assert.deepEqual(server.buildShortlistFromRows([row]), []);
  row.engineGate = { long: 'RR < 1.1' };
  assert.deepEqual(server.buildShortlistFromRows([row]), []);
  row.engineGate.long = true;
  assert.equal(server.buildShortlistFromRows([row])[0].setupPlan.setupId, 'JAPAN_LONG_ENGINE');
});
