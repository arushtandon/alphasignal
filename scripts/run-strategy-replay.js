#!/usr/bin/env node
'use strict';

// Read-only: never import server.js, load credentials, refresh a cache or publish.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { membershipAt } = require('../lib/research/us-universe');
const { COST_MODEL_VERSION } = require('../lib/research/cost-model');
const { POLICY, replay } = require('../lib/research/strategy-replay');

const ROOT = path.join(__dirname, '..', 'data', 'research');
const STOCKS = 'strategy-amendment-prices';
const FUNDS = 'exit-amendment-prices';
const FROM = '2022-01-01', TO = '2026-09-30';
const FIRST = Date.parse('2020-09-01') / 1000;
const END = Date.parse(TO) / 1000 + 86400;
const SECTORS = {
  Technology: 'XLK', 'Communication Services': 'XLC', 'Financial Services': 'XLF',
  Energy: 'XLE', Healthcare: 'XLV', 'Basic Materials': 'XLB', 'Consumer Cyclical': 'XLY',
  'Consumer Defensive': 'XLP', Industrials: 'XLI', Utilities: 'XLU', 'Real Estate': 'XLRE',
};
const PROXIES = {
  'GC=F': 'GLD', 'SI=F': 'SLV', 'PL=F': 'PPLT', 'PA=F': 'PALL',
  'CL=F': 'USO', 'BZ=F': 'BNO', 'NG=F': 'UNG', 'HG=F': 'CPER',
};

function run(market) {
  const us = market === 'US';
  const benchmark = us ? 'SPY' : 'DBC';
  const directory = us ? STOCKS : FUNDS;
  const hash = createHash('sha256');
  const audit = { benchmark, directory, missing: [], noWindow: [], unknownSector: 0, invalid: 0, outsideRange: 0 };
  function read(folder, symbol) {
    if (!/^[\w.=-]+$/.test(symbol)) throw new Error(`Invalid cache symbol ${symbol}`);
    const file = path.join(ROOT, folder, `${symbol}.json`);
    if (!fs.existsSync(file)) return null;
    const source = fs.readFileSync(file, 'utf8');
    hash.update(`${folder}/${symbol}\0`).update(source);
    return JSON.parse(source);
  }
  function prices(folder, symbol) {
    const data = read(folder, symbol);
    if (!data) return null;
    const bars = [];
    for (const b of data.bars || data) {
      if (b.t < FIRST || b.t >= END) continue;
      if (![b.t, b.o, b.h, b.l, b.c].every(v => Number.isFinite(v) && v > 0) || b.h < b.l) {
        audit.invalid++;
        continue;
      }
      // Some futures settlement closes lie outside the reported trading range.
      // Retain the raw OHLC for parity with the shared candidate function.
      if (b.c > b.h || b.c < b.l || b.o > b.h || b.o < b.l) audit.outsideRange++;
      if (bars.length && Math.floor(b.t / 86400) <= Math.floor(bars.at(-1).t / 86400)) {
        throw new Error(`Non-increasing daily cache for ${symbol}`);
      }
      bars.push(b);
    }
    return bars;
  }
  const marketBars = prices(directory, benchmark);
  if (!marketBars?.length || marketBars.at(-1).t < Date.parse(TO) / 1000) {
    throw new Error(`Incomplete local ${benchmark} benchmark through ${TO}`);
  }
  const snapshot = us ? read('fmp', 'us-universe') : null;
  if (us && !snapshot?.historicalMembership?.available) throw new Error('Missing dated US membership cache');
  const symbols = us ? snapshot.candidateSymbols : Object.keys(PROXIES);
  const sectors = new Map([[benchmark, marketBars]]);
  const assets = [];
  for (const symbol of [...symbols].sort()) {
    const bars = prices(directory, symbol);
    if (!bars) { audit.missing.push(symbol); continue; }
    if (bars.length < POLICY.warmup || bars.at(-1).t < Date.parse(FROM) / 1000) {
      audit.noWindow.push(symbol); continue;
    }
    let sector, proxy;
    if (us) {
      const profile = read('fmp-profiles', symbol);
      sector = SECTORS[profile?.sector] || 'unknown';
      if (sector === 'unknown') audit.unknownSector++;
      proxy = sector === 'unknown' ? benchmark : sector;
    } else {
      sector = ['CL=F', 'BZ=F', 'NG=F'].includes(symbol) ? 'energy' : 'metals';
      proxy = PROXIES[symbol];
    }
    if (!sectors.has(proxy)) {
      const sectorBars = prices(directory, proxy);
      if (!sectorBars?.length) throw new Error(`Missing local sector proxy ${proxy}`);
      sectors.set(proxy, sectorBars);
    }
    assets.push({ symbol, bars, sector, sectorBars: sectors.get(proxy) });
  }
  audit.symbols = assets.length;
  audit.cacheSha256 = hash.digest('hex');
  const result = replay({
    market, marketBars, assets, from: FROM, to: TO,
    membersAt: us ? date => membershipAt(snapshot, date) : undefined,
  });
  return { ...result, audit };
}

function main(args) {
  const valid = ['--json', '--market=US', '--market=Commodities'];
  if (args.some(arg => !valid.includes(arg)) || args.filter(a => a.startsWith('--market=')).length > 1) {
    throw new Error('Usage: node scripts/run-strategy-replay.js [--market=US|Commodities] [--json]');
  }
  const market = args.find(a => a.startsWith('--market='))?.split('=')[1];
  const results = (market ? [market] : ['Commodities', 'US']).map(run);
  const report = { from: FROM, to: TO, policy: POLICY, costs: COST_MODEL_VERSION, results };
  if (args.includes('--json')) return console.log(JSON.stringify(report, null, 2));
  console.log(`Offline historical replay ${FROM} to ${TO}; ${COST_MODEL_VERSION}; --json for diagnostics`);
  for (const result of results) {
    const { audit, books } = result;
    console.log(`\n${result.baseline} (${audit.symbols} symbols, ${result.costPct}% round trip, ` +
      `${result.eligibleSymbolSessions}/${result.memberSessions} eligible symbol sessions)`);
    console.log(`cache ${audit.cacheSha256}; missing ${audit.missing.length}; insufficient ${audit.noWindow.length}; ` +
      `unknown sector ${audit.unknownSector}; invalid ${audit.invalid}; outside range ${audit.outsideRange}`);
    const { eligibleDays, researchDays, researchWithoutMr } = result.coverage;
    console.log(`Trend or reversal before holdings: ${researchDays}/${eligibleDays} days; ` +
      `${researchWithoutMr} days with no baseline signal. Research only.`);
    console.log('book | eligible/signal/entry days | closed/open | net % | DD % | PF | exp % | exp R | annual MTM % (2022-26 YTD)');
    for (const { id, total: t, periods } of books) {
      console.log([id, `${t.eligibleDates}/${t.signalDates}/${t.tradeDays}`, `${t.closed}/${t.open}`,
        t.returnPct, t.maxDrawdownPct, t.profitFactor ?? (t.noLosses ? 'Inf' : '-'),
        t.expectancyPct ?? '-', t.expectancyR ?? '-', periods.map(row => row.returnPct).join(', ')].join(' | '));
    }
  }
}

if (require.main === module) main(process.argv.slice(2));
