'use strict';

const { sma } = require('../research/mean-reversion');
const { dateOf } = require('./evidence-setup-book');

// Keep only a compact set of completed-session features until the end of
// the scan. The US ranking may arrive while the universe is being scanned.
function dailyFeatures(symbol, bars) {
  const i = bars.length - 1;
  if (i < 19) return null;
  const close = Number(bars[i].c), date = dateOf(bars[i]);
  if (!date || !(close >= 5)) return null;
  const adv = sma(bars, i, 20, b => Number(b.c) * Number(b.v));
  if (!(adv >= 20e6)) return null;
  const rising = period => {
    const current = sma(bars, i, period), previous = sma(bars, i - 21, period);
    return previous > 0 && current > previous && close > current;
  };
  const gain = (from, to = 0) => {
    const base = Number(bars[i - from]?.c);
    const end = Number(bars[i - to]?.c);
    return base > 0 && end > base ? +(100 * (end / base - 1)).toFixed(2) : null;
  };
  return {
    symbol, date, close: +close.toFixed(2),
    short: close > sma(bars, i, 20) ? gain(5) : null,
    medium: rising(50) ? gain(63) : null,
    long: rising(200) ? gain(252, 21) : null,
  };
}

const factors = {
  short: ['technical', 'sentiment'],
  medium: ['technical', 'fundamental'],
  long: ['fundamental', 'low_risk'],
};

// Research only. Scores are tied to the same completed session, never to a
// ticker's last appearance on a historical AI 10 list. No trade event fields.
function dailyDanelfin(rows, date, list, excluded, now = Date.now()) {
  const age = now - Date.parse(date);
  if (!(age >= 0 && age < 4 * 86400000) || !list?.scores || list.truncated) return null;
  if (!Object.values(list.scores).some(x => x?.date === date && x.aiscore === 10)) return null;
  const ideas = [];
  for (const [horizon, fields] of Object.entries(factors)) {
    const pool = [];
    for (const row of rows) {
      if (!row || row.date !== date || excluded.has(row.symbol) || !(row[horizon] > 0)) continue;
      const score = list.scores[row.symbol];
      if (score?.date !== date || score.aiscore !== 10) continue;
      const [first, second] = fields.map(field => score[field]);
      if (![first, second].every(n => Number.isInteger(n) && n >= 1 && n <= 10)) continue;
      pool.push({ symbol: row.symbol, horizon, ai: 10, first, second,
        close: row.close, gain: row[horizon] });
    }
    pool.sort((a, b) => (b.first + b.second) - (a.first + a.second)
      || b.gain - a.gain || a.symbol.localeCompare(b.symbol));
    ideas.push(...pool.slice(0, 3));
  }
  return { date, orders: false, ideas };
}

module.exports = { dailyFeatures, dailyDanelfin };
