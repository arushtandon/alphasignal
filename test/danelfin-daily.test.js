'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { dailyFeatures, dailyDanelfin } = require('../lib/strategy/danelfin-daily');
const { namesFromBody } = require('../lib/strategy/danelfin-sweep');
const { scanSummary } = require('../lib/strategy/research-candidates');

const date = '2026-12-17';
const now = Date.parse('2026-12-18T01:00:00Z');
const bars = Array.from({ length: 253 }, (_, i) => ({
  t: Date.parse(date) / 1000 - (252 - i) * 86400, c: 100 + i, v: 1e6,
}));
const full = { aiscore: 10, fundamental: 10, technical: 10, sentiment: 10, low_risk: 10 };

test('liquidity, price trend and enough history are required for each horizon', () => {
  const row = dailyFeatures('AAA', bars);
  assert.equal(row.date, date);
  assert.equal(row.long, 231);
  assert.equal(row.medium, 21.8);
  assert.equal(row.short, 1.44);
  assert.equal(dailyFeatures('AAA', bars.slice(-70)).medium, null);
  assert.equal(dailyFeatures('AAA', bars.slice(1)).long, null);
  assert.equal(dailyFeatures('AAA', bars.map(b => ({ ...b, v: 100 }))), null);
  const falling = dailyFeatures('AAA', [...bars.slice(0, -1), { ...bars.at(-1), c: 20 }]);
  assert.deepEqual([falling.short, falling.medium, falling.long], [null, null, null]);
});

test('three independent AI 10 rankings with no broker fields, held names or duplicate board picks', () => {
  const scores = {
    FAST: { ...full, fundamental: 5, low_risk: 5 },
    CORE: { ...full, sentiment: 6, low_risk: 5 },
    SAFE: { ...full, technical: 5, sentiment: 6 },
    NEXT: { ...full, technical: 3, fundamental: 4, sentiment: 3, low_risk: 4 },
    HELD: full, NINE: { ...full, aiscore: 9 },
  };
  const rows = Object.keys(scores).map(symbol => dailyFeatures(symbol, bars));
  const result = dailyDanelfin(rows, date, namesFromBody({ [date]: scores }), new Set(['HELD']), now);
  assert.equal(result.orders, false);
  assert.equal(result.ideas.length, 9);
  assert.deepEqual(result.ideas.filter((_, i) => i % 3 === 0).map(x => x.symbol), ['FAST', 'CORE', 'SAFE']);
  assert.ok(result.ideas.every(x => !['HELD', 'NINE', 'NEXT'].includes(x.symbol) && !x.action && !x.setupId));
  const scan = { danelfin: result, research: [], setups: {}, sgtDay: '2026-12-18' };
  assert.ok(scanSummary(scan, scan.sgtDay, new Set(['FAST'])).danelfin.ideas.every(x => x.symbol !== 'FAST'));
});

test('missing, stale, future or truncated rankings never fall back to historical scores', () => {
  const rows = [dailyFeatures('AAA', bars)];
  const list = namesFromBody({ [date]: { AAA: { ...full, technical: null } } });
  const rank = (book, time = now) => dailyDanelfin(rows, date, book, new Set(), time);
  assert.deepEqual(rank(list).ideas.map(x => x.horizon), ['long']);
  assert.equal(rank(null), null);
  assert.equal(rank({ ...list, truncated: true }), null);
  assert.equal(rank(list, now - 2 * 86400000), null);
  assert.equal(rank(list, now + 4 * 86400000), null);
  assert.equal(rank(namesFromBody({ '2026-12-16': { AAA: full } })), null);
  rows[0].date = '2026-12-16';
  assert.deepEqual(rank(list).ideas, []);
});
