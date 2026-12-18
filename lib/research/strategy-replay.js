'use strict';

const { researchCandidates } = require('../strategy/research-candidates');
const { SETUPS, passesSetupRegime, rebaseSetupLevels, setupExitDecision } = require('../strategy/evidence-setup-book');
const { signalAt, atr, sma } = require('./mean-reversion');
const { estimateRoundTripCostPct } = require('./cost-model');

const BASELINES = { US: 'US_SHORT_MR', Commodities: 'COMMODITIES_MEDIUM_MR' };
const POLICY = Object.freeze({
  maxNames: 10, maxWeight: 0.1, riskFraction: 0.0035, sectorNames: 2,
  correlation: 0.75, lookback: 60, warmup: 275,
});
const BOOKS = [
  { id: 'mr-2R', strategy: 'mr', replaceExits: true },
  ...['mr', 'trend', 'reversal'].flatMap(strategy => [
    { id: strategy, strategy },
    { id: `${strategy}-sized`, strategy, sized: true },
    { id: `${strategy}-capped`, strategy, sized: true, capped: true },
  ]),
];

const iso = bar => new Date(bar.t * 1000).toISOString().slice(0, 10);
const day = bar => Math.floor(bar.t / 86400);
const round = n => Number.isFinite(n) ? +n.toFixed(5) : null;

// Classify at signal time, not at exit. Same trend rules as buildMarketRegime.
function trendAt(bars, i) {
  if (i < 199) return 'unknown';
  const close = bars[i].c, slow = sma(bars, i, 200), fast = sma(bars, i, 50);
  const rising = fast > sma(bars, i - 10, 50);
  if (close > fast && fast > slow && rising) return 'up';
  return close <= slow && !rising ? 'down' : 'flat';
}

// The costly volatility gate is identical for all names.
function baselineGate(setup, marketBars, i, date) {
  if (i < POLICY.warmup - 1 || iso(marketBars[i]) !== date) return null;
  if (!passesSetupRegime(setup, marketBars.slice(i + 1 - POLICY.warmup, i + 1), date)) return null;
  const down = marketBars[i].c <= sma(marketBars, i, 200)
    && sma(marketBars, i, 50) <= sma(marketBars, i - 10, 50);
  return new Map([[date, { riskOff: down, trend: down ? 'down' : 'flat' }]]);
}

function signalsAt({ asset, market, marketBars, gate }) {
  const { symbol, bars, index, sectorBars, sectorIndex } = asset;
  const signals = researchCandidates({ symbol, market, bars, index, marketBars });
  const setup = SETUPS[BASELINES[market]];
  if (gate && signalAt(bars, index, setup, gate, sectorBars, sectorIndex)) {
    const range = atr(bars, index);
    if (range > 0) signals.push({
      strategy: 'mr', score: 100, atr: range, stopAtr: setup.stopAtr, holdBars: setup.timeStopBars,
    });
  }
  return signals;
}

// Compare only returns covering identical dates, never positional offsets
// across missing sessions. Both cursors are at or before the signal close.
function correlation(a, b) {
  let i = a.index, j = b.index, n = 0, x = 0, y = 0, xx = 0, yy = 0, xy = 0;
  while (i > 0 && j > 0 && n < POLICY.lookback) {
    const delta = day(a.bars[i]) - day(b.bars[j]);
    if (delta > 0) { i--; continue; }
    if (delta < 0) { j--; continue; }
    if (day(a.bars[i - 1]) === day(b.bars[j - 1])) {
      const u = a.bars[i].c / a.bars[i - 1].c - 1;
      const v = b.bars[j].c / b.bars[j - 1].c - 1;
      x += u; y += v; xx += u ** 2; yy += v ** 2; xy += u * v; n++;
    }
    i--; j--;
  }
  const denom = Math.sqrt((n * xx - x * x) * (n * yy - y * y));
  return n === POLICY.lookback && denom > 0 ? (n * xy - x * y) / denom : null;
}

function exitDecision(position, bars, index) {
  if (position.setupId) return setupExitDecision(position.setupId, position, bars, index);
  const bar = bars[index];
  if (bar.o <= position.stop) return { action: 'exit', price: bar.o, reason: 'gap_stop' };
  if (bar.l <= position.stop) return { action: 'exit', price: position.stop, reason: 'stop' };
  if (bar.h >= position.target1) return { action: 'exit', price: position.target1, reason: 'target' };
  if (index - position.entryIndex + 1 >= position.holdBars) {
    return { action: 'exit', price: bar.c, reason: 'time' };
  }
  return { action: 'hold' };
}

function newPeriod(from, start) {
  return {
    from, start, peak: start, dd: 0, sessions: 0, eligibleDates: 0, signalDates: 0,
    signals: 0, tradeDays: 0, entries: 0, exposedDays: 0, staleMarks: 0, closed: 0,
    wins: 0, gains: 0, losses: 0, sumRet: 0, sumR: 0, exposure: 0,
    regimes: {},
    rejected: { held: 0, capacity: 0, sector: 0, correlation: 0, history: 0, noFill: 0 },
  };
}

function summary(p) {
  return {
    from: p.from, to: p.to, sessions: p.sessions, eligibleDates: p.eligibleDates,
    signalDates: p.signalDates, signals: p.signals, tradeDays: p.tradeDays, entries: p.entries,
    exposedDays: p.exposedDays, avgExposurePct: round(100 * p.exposure / p.sessions),
    closed: p.closed, open: p.open, pending: p.pending, staleMarks: p.staleMarks,
    returnPct: round(100 * (p.end / p.start - 1)), maxDrawdownPct: round(100 * p.dd),
    profitFactor: p.losses ? round(p.gains / p.losses) : null,
    noLosses: p.losses === 0 && p.gains > 0, winPct: round(100 * p.wins / p.closed),
    expectancyPct: round(100 * p.sumRet / p.closed), expectancyR: round(p.sumR / p.closed),
    regimes: Object.fromEntries(Object.entries(p.regimes).map(([key, bucket]) => [
      key, { closed: bucket.closed, expectancyPct: round(100 * bucket.net / bucket.closed) },
    ])),
    rejected: p.rejected,
  };
}

function reject(periods, reason) {
  for (const p of periods) p.rejected[reason]++;
}

// Freeze ranking, capacity, sizing and correlation at the signal close.
// Neither next-day intrabar exits nor unavailable opens promote a lower rank.
function schedule(book, signals, periods) {
  const reserved = book.positions.map(pos => pos.asset);
  let cash = book.cash;
  book.pending = [];
  for (const signal of signals) {
    const { asset, atr: range } = signal;
    const stopAtr = book.replaceExits ? 1.5 : signal.stopAtr;
    if (reserved.includes(asset)) { reject(periods, 'held'); continue; }
    if (reserved.length >= POLICY.maxNames || cash <= 1e-10) { reject(periods, 'capacity'); continue; }
    if (book.capped) {
      if (reserved.filter(other => other.sector === asset.sector).length >= POLICY.sectorNames) {
        reject(periods, 'sector'); continue;
      }
      const correlations = reserved.map(other => correlation(asset, other));
      if (correlations.includes(null)) { reject(periods, 'history'); continue; }
      if (correlations.some(value => value >= POLICY.correlation)) { reject(periods, 'correlation'); continue; }
    }
    const close = asset.bars[asset.index].c;
    const weight = book.sized ? POLICY.riskFraction * close / (range * stopAtr) : POLICY.maxWeight;
    const notional = Math.min(book.equity * Math.min(weight, POLICY.maxWeight), cash / (1 + book.cost));
    book.pending.push({ ...signal, stopAtr, notional });
    cash -= notional * (1 + book.cost);
    reserved.push(asset);
  }
}

function settle(book, date, periods) {
  let entries = 0;
  for (const order of book.pending) {
    const { asset, notional, atr: range, stopAtr } = order;
    const entry = asset.today?.o;
    if (!(entry > range * stopAtr)) { reject(periods, 'noFill'); continue; }
    const setupId = book.strategy === 'mr' && !book.replaceExits ? BASELINES[book.market] : null;
    const levels = setupId ? rebaseSetupLevels(setupId, entry, range) : {
      entry, stop: entry - range * stopAtr, target1: entry + range * (book.replaceExits ? 3 : order.targetAtr),
    };
    book.positions.push({
      asset, setupId, ...levels, notional, entryIndex: asset.index, holdBars: order.holdBars, regime: order.regime,
      risk: (entry - levels.stop) / entry, remaining: 1, proceeds: 0, mark: entry,
    });
    book.cash -= notional * (1 + book.cost);
    entries++;
  }
  const exposed = book.positions.length > 0;
  let value = 0;
  book.positions = book.positions.filter(pos => {
    const { asset } = pos;
    if (asset.today) {
      pos.mark = asset.today.c;
      const action = exitDecision(pos, asset.bars, asset.index);
      if (action.action === 'exit' || action.action === 'partial') {
        const fraction = action.action === 'partial' ? action.fraction : pos.remaining;
        const proceeds = fraction * action.price / pos.entry;
        book.cash += pos.notional * proceeds;
        pos.proceeds += proceeds;
        pos.remaining -= fraction;
        pos.tp1Hit = true;
        if (!pos.remaining) {
          const ret = pos.proceeds - 1 - book.cost;
          for (const p of periods) {
            p.closed++;
            p.sumRet += ret;
            p.sumR += ret / pos.risk;
            const bucket = p.regimes[pos.regime] ??= { closed: 0, net: 0 };
            bucket.closed++;
            bucket.net += ret;
            if (ret > 0) { p.wins++; p.gains += pos.notional * ret; }
            else p.losses -= pos.notional * ret;
          }
          return false;
        }
      }
    } else {
      for (const p of periods) p.staleMarks++;
    }
    value += pos.notional * pos.remaining * pos.mark / pos.entry;
    return true;
  });
  book.equity = book.cash + value;
  for (const p of periods) {
    p.to = date;
    p.sessions++;
    p.entries += entries;
    p.tradeDays += Number(entries > 0);
    p.exposedDays += Number(exposed);
    p.exposure += value / book.equity;
    p.end = book.equity;
    p.peak = Math.max(p.peak, p.end);
    p.dd = Math.max(p.dd, 1 - p.end / p.peak);
    p.open = book.positions.length;
  }
}

function advance(asset, session) {
  while (asset.index + 1 < asset.bars.length && day(asset.bars[asset.index + 1]) <= session) asset.index++;
  const bar = asset.bars[asset.index];
  asset.today = bar && day(bar) === session ? bar : null;
}

function replay({ market, marketBars, assets, from, to, membersAt, candidates = signalsAt }) {
  const setup = SETUPS[BASELINES[market]];
  if (!setup || !marketBars.length || !assets.length) throw new Error(`Missing setup or replay inputs: ${market}`);
  const benchmark = { bars: marketBars, index: -1 };
  const indexes = new Map();
  const series = assets.map(asset => {
    const sectorBars = asset.sectorBars || marketBars;
    if (!indexes.has(sectorBars)) indexes.set(sectorBars, new Map(sectorBars.map((b, i) => [iso(b), i])));
    return { ...asset, index: -1, sectorBars, sectorIndex: indexes.get(sectorBars) };
  });
  const calendar = new Set(marketBars.map(day));
  if (market === 'Commodities') for (const asset of series) for (const bar of asset.bars) calendar.add(day(bar));
  const cost = estimateRoundTripCostPct({ market, side: 'buy' }) / 100;
  const books = BOOKS.map(spec => ({
    ...spec, market, cost, cash: 1, equity: 1, positions: [], pending: [], years: {},
  }));
  let memberSessions = 0, eligibleSymbolSessions = 0;
  const coverage = { eligibleDays: 0, researchDays: 0, researchWithoutMr: 0, noResearchDays: 0 };
  for (const session of [...calendar].sort((a, b) => a - b)) {
    const date = new Date(session * 86400000).toISOString().slice(0, 10);
    if (date < from || date > to) continue;
    const year = date.slice(0, 4);
    advance(benchmark, session);
    const members = membersAt?.(date);
    memberSessions += members?.size ?? series.length;
    const gate = baselineGate(setup, marketBars, benchmark.index, date);
    const regime = trendAt(marketBars, benchmark.index);
    const grouped = { mr: [], trend: [], reversal: [] };
    let eligible = false;
    for (const asset of series) {
      advance(asset, session);
      if (!asset.today || asset.index + 1 < POLICY.warmup || benchmark.index + 1 < POLICY.warmup
          || (members && !members.has(asset.symbol))) continue;
      eligible = true;
      eligibleSymbolSessions++;
      for (const signal of candidates({ asset, market, marketBars, gate })) {
        grouped[signal.strategy].push({ ...signal, asset, regime });
      }
    }
    if (eligible) {
      coverage.eligibleDays++;
      if (grouped.trend.length || grouped.reversal.length) {
        coverage.researchDays++;
        if (!grouped.mr.length) coverage.researchWithoutMr++;
      } else coverage.noResearchDays++;
    }
    for (const signals of Object.values(grouped)) {
      signals.sort((a, b) => b.score - a.score || a.asset.symbol.localeCompare(b.asset.symbol, 'en'));
    }
    for (const book of books) {
      const periods = [
        book.total ??= newPeriod(date, book.equity),
        book.years[year] ??= newPeriod(date, book.equity),
      ];
      settle(book, date, periods);
      const signals = grouped[book.strategy];
      schedule(book, signals, periods);
      for (const p of periods) {
        p.eligibleDates += Number(eligible);
        p.signalDates += Number(signals.length > 0);
        p.signals += signals.length;
        p.pending = book.pending.length;
      }
    }
  }
  if (!eligibleSymbolSessions) throw new Error(`No eligible symbol sessions in ${market}: ${from} to ${to}`);
  return {
    market, baseline: setup.id, costPct: round(cost * 100), memberSessions, eligibleSymbolSessions, coverage,
    books: books.map(book => ({ id: book.id, total: summary(book.total), periods: Object.values(book.years).map(summary) })),
  };
}

module.exports = { POLICY, replay, exitDecision, correlation };
