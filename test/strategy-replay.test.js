'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { replay, exitDecision, correlation } = require('../lib/research/strategy-replay');
const { simulateSetupTrade, setupSignalAt } = require('../lib/strategy/evidence-setup-book');

const FIRST = 274;
const iso = bar => new Date(bar.t * 1000).toISOString().slice(0, 10);
function series(days, close = () => 100) {
  const firstTime = Date.UTC(2024, 11, 30) / 1000;
  return Array.from({ length: FIRST + days }, (_, i) => {
    const c = close(i);
    return { t: firstTime + (i - FIRST) * 86400, o: c, c, h: c + 1, l: c - 1, v: 1000 };
  });
}

const trend = { strategy: 'trend', atr: 10, stopAtr: 1.5, targetAtr: 3, holdBars: 15, score: 1 };
const once = ({ asset }) => asset.index === FIRST ? [trend] : [];
function books(bars, extra = {}) {
  const result = replay({
    market: 'US', marketBars: series(bars.length - FIRST), assets: [{ symbol: 'A', sector: 'Tech', bars }],
    from: iso(bars[FIRST]), to: iso(bars.at(-1)), candidates: once, ...extra,
  });
  return Object.fromEntries(result.books.map(book => [book.id, book]));
}

test('no manufactured fills, unmatched dates expire and final signals remain pending', () => {
  const bars = series(4);
  const empty = books(bars, { candidates: () => [] }).trend.total;
  assert.equal(empty.eligibleDates, 4);
  assert.equal(empty.tradeDays, 0);
  assert.equal(empty.returnPct, 0);
  assert.equal(empty.profitFactor, null);
  assert.equal(empty.expectancyPct, null);
  const gap = bars.filter((_, i) => i !== FIRST + 1);
  const t = books(bars, {
    assets: [{ symbol: 'A', bars: gap }],
    candidates: ({ asset }) => [FIRST, FIRST + 2].includes(asset.index) ? [trend] : [],
  }).trend.total;
  assert.equal(t.signalDates, 2);
  assert.equal(t.rejected.noFill, 1);
  assert.equal(t.pending, 1);
  assert.equal(t.entries, 0);
});

test('a date with both research signals counts once, not as two recommendations', () => {
  const bars = series(3);
  const { coverage } = replay({
    market: 'US', marketBars: bars, assets: [{ symbol: 'A', bars }],
    from: iso(bars[FIRST]), to: iso(bars.at(-1)),
    candidates: ({ asset }) => asset.index === FIRST ? [trend, { ...trend, strategy: 'reversal' }] : [],
  });
  assert.deepEqual(coverage, { eligibleDays: 3, researchDays: 1, researchWithoutMr: 1, noResearchDays: 2 });
});

test('next open, unrealised mark, cost reserve and year boundary are accounted for once', () => {
  const bars = series(3);
  Object.assign(bars[FIRST + 1], { o: 110, h: 112, l: 98, c: 99 });
  Object.assign(bars[FIRST + 2], { o: 99, h: 141, l: 98, c: 140 });
  const { total, periods } = books(bars).trend;
  assert.equal(total.entries, 1);
  assert.equal(total.closed, 1);
  assert.equal(total.tradeDays, 1);
  assert.equal(total.exposedDays, 2);
  assert.equal(total.maxDrawdownPct, 1.022);
  assert.equal(total.expectancyPct, 27.05273);
  assert.deepEqual(total.regimes.down, { closed: 1, expectancyPct: 27.05273 });
  assert.equal(total.returnPct, 2.70527);
  assert.equal(total.noLosses, true);
  assert.equal(periods[0].closed, 0);
  assert.equal(periods[0].open, 1);
  assert.equal(periods[0].returnPct, -1.022);
  assert.equal(periods[1].entries, 0);
  assert.equal(periods[1].closed, 1);
  assert.deepEqual(books(bars.slice(0, -1)).trend.total, periods[0]);
});

test('gap-through fills at open and ambiguous stop/target bars take the stop first', () => {
  for (const setupId of [null, 'US_SHORT_MR', 'COMMODITIES_MEDIUM_MR']) {
    const position = { setupId, entry: 100, entryIndex: 0, stop: 90, target1: 120, holdBars: 1 };
    const bars = [{ o: 80, h: 125, l: 75, c: 110 }];
    assert.equal(exitDecision(position, bars, 0).price, 80);
    bars[0].o = 100;
    assert.equal(exitDecision(position, bars, 0).price, 90);
  }
});

test('profit factor uses net P&L; stop sizing and dollar cost cap affect the equity return', () => {
  const a = series(2), b = series(2);
  a.at(-1).h = 130;
  b.at(-1).l = 85;
  const result = books(a, { assets: [{ symbol: 'B', bars: b }, { symbol: 'A', bars: a }] });
  const t = result.trend.total;
  assert.equal(t.signalDates, 1);
  assert.equal(t.tradeDays, 1);
  assert.equal(t.closed, 2);
  assert.equal(t.returnPct, 1.456);
  assert.equal(t.expectancyPct, 7.28);
  assert.equal(t.expectancyR, 0.48533);
  assert.equal(t.profitFactor, +(29.78 / 15.22).toFixed(5));
  assert.equal(result['trend-sized'].total.returnPct, 0.33973);
});

test('score-ranked reservations enforce overlap, sector and prior-return correlation caps', () => {
  const a = series(3, i => 100 + Math.sin(i));
  const b = series(3, i => 100 + Math.cos(i));
  const c = series(3, i => 100 + Math.sin(i));
  const assets = [
    { symbol: 'A', sector: 'Tech', bars: a }, { symbol: 'B', sector: 'Tech', bars: b },
    { symbol: 'C', sector: 'Tech', bars: c }, { symbol: 'D', sector: 'Energy', bars: a },
  ];
  const run = rows => books(a, {
    assets: rows, candidates: ({ asset }) => asset.index === FIRST + 2 ? [] : [trend],
  })['trend-capped'].total;
  const t = run(assets);
  assert.deepEqual(t, run([...assets].reverse()));
  assert.equal(t.rejected.sector, 2);
  assert.equal(t.rejected.correlation, 2);
  assert.equal(t.rejected.held, 2);
  assert.equal(t.entries, 2);
  const other = c.filter((_, i) => i !== FIRST - 5);
  assert.ok(correlation({ bars: a, index: FIRST }, { bars: other, index: FIRST - 1 }) > 0.99999);
});

test('dated membership controls signals, not exits, and missing closes carry the prior mark', () => {
  const bars = series(5);
  bars.at(-1).l = 80;
  const t = books(bars, {
    assets: [{ symbol: 'A', bars: bars.filter((_, i) => i !== FIRST + 3) }],
    membersAt: date => new Set(date === iso(bars[FIRST + 1]) ? ['A'] : []),
    candidates: () => [trend],
  }).trend.total;
  assert.equal(t.signalDates, 1);
  assert.equal(t.staleMarks, 1);
  assert.equal(t.closed, 1);
  assert.equal(t.expectancyPct, -15.22);
});

test('production commodity MR parity: next-open levels, half target, gap runner and repo costs', () => {
  const bars = series(3, i => 100 + i * 0.5);
  Object.assign(bars[FIRST], { o: 219, h: 220, l: 217, c: 218 });
  Object.assign(bars[FIRST + 1], { o: 218, h: 224, l: 217, c: 223 });
  Object.assign(bars[FIRST + 2], { o: 213, h: 220, l: 212, c: 219 });
  const marketBars = series(3, i => 100 + i * 0.1);
  const context = {
    bars, marketBars, symbol: 'A', marketRegime: new Map(marketBars.map(bar => [iso(bar), { trend: 'up' }])),
  };
  const golden = simulateSetupTrade('COMMODITIES_MEDIUM_MR', context, FIRST);
  assert.equal(golden.decisions[0].action, 'partial');
  assert.equal(golden.exit.price, 213);
  const result = books(bars, { market: 'Commodities', marketBars, candidates: undefined });
  assert.equal(result.mr.total.closed, 1);
  assert.equal(result.mr.total.expectancyPct, +(golden.ret * 100).toFixed(5));
});

test('US volatility/sector gate matches frozen setup and shared breakout uses the signal index', () => {
  const marketBars = series(3, i => 100 + i * 0.1);
  const bars = series(3, i => 100 + i * 0.5);
  Object.assign(bars[FIRST], { o: 220, h: 221, l: 218, c: 218 });
  const context = {
    bars, marketBars, marketRegime: new Map(marketBars.map(bar => [iso(bar), { trend: 'up' }])),
  };
  assert.ok(setupSignalAt('US_SHORT_MR', context, FIRST));
  const t = books(bars, { marketBars, candidates: undefined, to: iso(bars[FIRST]) });
  assert.equal(t.mr.total.pending, 1);
  const breakout = series(3, i => 100 + i * 0.5);
  Object.assign(breakout[FIRST], { o: 237, h: 241, l: 236, c: 240 });
  const signal = () => books(breakout, { marketBars, candidates: undefined, to: iso(bars[FIRST]) }).trend.total;
  const before = signal();
  assert.equal(before.pending, 1);
  breakout.at(-1).c = marketBars.at(-1).c = 1;
  assert.deepEqual(signal(), before);
});
