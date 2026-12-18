'use strict';

const { atr, sma, williamsR } = require('../research/mean-reversion');

// Research only. Neither the event publisher nor the bridge accepts these as
// setup IDs. The replay and the scanner use the exact same closed-bar rules.
function day(bar) {
  const time = Number(bar?.t);
  return Math.floor(time / (time < 1e12 ? 86400 : 86400000));
}

function relativeStrength(bars, index, benchmark) {
  // Use the prior benchmark session: EWJ, for example, closes after Tokyo.
  const date = day(bars[index]);
  let left = 0, right = benchmark.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (day(benchmark[mid]) < date) left = mid + 1;
    else right = mid;
  }
  const i = left - 1;
  if (i < 63 || !(date - day(benchmark[i]) <= 5)) return null;
  const ratio = Number(benchmark[i].c) / Number(benchmark[i - 63].c);
  if (!Number.isFinite(ratio) || ratio <= 0 || !(bars[index - 63].c > 0)) return null;
  return Number(bars[index].c) / Number(bars[index - 63].c) / ratio - 1;
}

function researchCandidates({ symbol, market, bars, marketBars, index = bars?.length - 1 }) {
  if (!symbol || !Array.isArray(bars) || !Number.isInteger(index) || index < 199 || index >= bars.length) return [];
  const bar = bars[index], prior = bars[index - 1];
  const close = Number(bar.c), ma50 = sma(bars, index, 50), ma200 = sma(bars, index, 200);
  if (!(day(bar) > day(prior) && close > ma200 && ma200 > 0 && ma50 > 0
    && bar.h >= close && close >= bar.l && bar.l > 0)) return [];
  const range = atr(bars, index);
  if (!(range > 0 && range / close <= 0.08)) return [];
  const base = { symbol, market, atr: range, stopAtr: 1.5, targetAtr: 3, holdBars: 15 };
  const signals = [];
  const previousHigh = Math.max(...bars.slice(index - 20, index).map(b => Number(b.h)));
  if (close > previousHigh && ma50 > ma200 && Array.isArray(marketBars)) {
    const rs = relativeStrength(bars, index, marketBars);
    if (rs > 0 && Number.isFinite(rs)) signals.push({ ...base, strategy: 'trend', score: rs * 100 });
  }
  const oversold = williamsR(bars, index - 1);
  if (oversold != null && oversold <= -90 && close > prior.h && close > bar.o) {
    signals.push({ ...base, strategy: 'reversal', score: (close - prior.c) / range });
  }
  return signals;
}

// Never pass a research row to the shortlist. Only these display fields
// survive, with no action, setupId, order levels or trade key.
function watchRows(input, now = Date.now()) {
  const last = input.bars?.at(-1);
  const stamp = day(last) * 86400000;
  if (!(stamp > 0 && stamp <= now && now - stamp < 4 * 86400000)) return [];
  return researchCandidates(input).map(({ symbol, market, strategy, score }) => ({
    symbol, market, strategy, score: +score.toFixed(2),
    signalDate: new Date(stamp).toISOString().slice(0, 10),
  }));
}

function rankWatch(rows, excluded, sectorOf, limit = 5) {
  // Scores have different units. Alternate between the ranked lists rather
  // than comparing an excess return against an ATR multiple.
  const pools = ['trend', 'reversal'].map(strategy => rows.filter(r => r.strategy === strategy)
    .sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol)));
  const selected = [], seen = new Set(excluded), sectors = new Set(), markets = new Map();
  for (let i = 0; i < Math.max(...pools.map(p => p.length)); ++i) {
    for (const pool of pools) {
      const row = pool[i];
      if (!row || seen.has(row.symbol) || markets.get(row.market) >= 2) continue;
      const sector = sectorOf(row.symbol);
      if (sector && sectors.has(sector)) continue;
      seen.add(row.symbol);
      sectors.add(sector);
      markets.set(row.market, (markets.get(row.market) || 0) + 1);
      selected.push(row);
      if (selected.length === limit) return selected;
    }
  }
  return selected;
}

function scanSummary(scan, today, excluded) {
  if (!scan || scan.dryRun || scan.sgtDay !== today || !scan.research) return null;
  const gates = [];
  for (const cell of Object.values(scan.setups)) {
    if (cell.paused || !cell.symbolsScanned) continue;
    const top = cell.drops.reduce((best, d) => !best || d.symbols.length > best.symbols.length ? d : best, null);
    if (top) gates.push({ market: cell.market, horizon: cell.horizon, gate: top.gate,
      count: top.symbols.length, scanned: cell.symbolsScanned });
  }
  const danelfin = scan.danelfin;
  return { day: today, scanned: scan.scanned, total: scan.total, gates,
    danelfin: danelfin?.orders === false && Array.isArray(danelfin.ideas)
      ? { date: danelfin.date, orders: false, ideas: danelfin.ideas.filter(item => !excluded.has(item.symbol)) }
      : null,
    watch: scan.research.filter(item => !excluded.has(item.symbol)).slice(0, 5) };
}

module.exports = { researchCandidates, watchRows, rankWatch, scanSummary };
