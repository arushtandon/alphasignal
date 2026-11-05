'use strict';
const assert = require('assert');
const {
  preferredCommoditySpec,
  orderedCommoditySpecs,
  keepHeldSpecOnRoll,
  ibFutSymbolToYahoo,
  INSTRUMENT_NOTIONAL_USD,
  futuresLocalMonthLabel,
  futuresStillTradable,
  futuresExpired,
  officialFuturesSettlePx,
  preferLiveFuturesContract
} = require('../lib/ibkr/commodity-futures');
const { toContract } = require('../ibkr-bridge/bridge');
const { calculateRiskSize } = require('../lib/risk/sizing');

assert.strictEqual(INSTRUMENT_NOTIONAL_USD, 10000);

assert.strictEqual(preferredCommoditySpec('GC=F', 3400).symbol, '1OZ',
  'gold uses 1-oz so ~$10k is reachable (MGC is ~$34k)');
assert.strictEqual(preferredCommoditySpec('CL=F', 75).symbol, 'MCL');
assert.strictEqual(preferredCommoditySpec('BZ=F', 87).symbol, 'G',
  'most liquid 100-bbl Brent mini that fits $10k');
assert.strictEqual(preferredCommoditySpec('NG=F', 3).symbol, 'QG');
assert.strictEqual(preferredCommoditySpec('HG=F', 4.4).symbol, 'MHG');
assert.strictEqual(preferredCommoditySpec('SI=F', 38).symbol, 'SIC');
assert.strictEqual(preferredCommoditySpec('PA=F', 1000).symbol, 'PAM');
assert.strictEqual(preferredCommoditySpec('PL=F', 950).symbol, 'PLM');

const goldOrder = orderedCommoditySpecs('GC=F', 3400).map(s => s.symbol);
assert.ok(goldOrder.indexOf('1OZ') < goldOrder.indexOf('MGC'));
assert.ok(goldOrder.indexOf('MGC') < goldOrder.indexOf('GC'));

assert.strictEqual(ibFutSymbolToYahoo('MCL'), 'CL=F');
assert.strictEqual(ibFutSymbolToYahoo('BZ'), 'BZ=F');
assert.strictEqual(ibFutSymbolToYahoo('MGC'), 'GC=F');
assert.strictEqual(ibFutSymbolToYahoo('G'), 'BZ=F');

assert.strictEqual(toContract('CL=F').symbol, 'MCL');
assert.strictEqual(toContract('CL=F').multiplier, 100);
assert.strictEqual(toContract('GC=F').symbol, '1OZ');
assert.strictEqual(toContract('BZ=F').symbol, 'G');
assert.strictEqual(toContract('BZ=F').multiplier, 100);
assert.strictEqual(toContract('ES=F').symbol, 'ES', 'index futures stay on the E-mini');

const mcl = calculateRiskSize({
  nlv: 467_000, entry: 75, stop: 70, multiplier: 100, lot: 1, secType: 'FUT',
  maxNotionalUsd: 10000
});
assert.strictEqual(mcl.eligible, true);
assert.strictEqual(mcl.quantity, 1);
assert.ok(mcl.notionalUsd <= 10000, 'micro WTI stays inside $10k');

const oz = calculateRiskSize({
  nlv: 467_000, entry: 3400, stop: 3200, multiplier: 1, lot: 1, secType: 'FUT',
  maxNotionalUsd: 10000
});
assert.strictEqual(oz.eligible, true);
assert.strictEqual(oz.quantity, 2);
assert.ok(oz.notionalUsd <= 10000);

assert.strictEqual(futuresLocalMonthLabel('BZV6'), 'Oct 2026');
assert.strictEqual(futuresLocalMonthLabel('BZV26'), 'Oct 2026');
assert.strictEqual(futuresLocalMonthLabel('G X6'), 'Nov 2026');

const lastBz = '20260828 14:30:00 US/Eastern';
assert.strictEqual(futuresStillTradable(lastBz, new Date('2026-08-28T12:00:00Z')), true);
assert.strictEqual(futuresStillTradable(lastBz, new Date('2026-08-31T06:00:00Z')), false,
  'Oct Brent last-traded 28 Aug is expired on 31 Aug');
assert.strictEqual(futuresStillTradable('202610', new Date('2026-08-31T06:00:00Z')), true);
assert.strictEqual(futuresExpired({
  secType: 'FUT',
  lastTradeDateOrContractMonth: lastBz,
  localSymbol: 'BZV6'
}, new Date('2026-08-31T06:00:00Z')), true);
assert.strictEqual(futuresExpired({
  secType: 'STK',
  lastTradeDateOrContractMonth: lastBz
}, new Date('2026-08-31T06:00:00Z')), false);
assert.strictEqual(officialFuturesSettlePx('BZ=F', lastBz), 89.31);
assert.strictEqual(officialFuturesSettlePx('BZ=F', ''), 89.31);
assert.strictEqual(officialFuturesSettlePx('BZ=F', '20261130'), 0);

const oct = { secType: 'FUT', lastTradeDateOrContractMonth: '20260828 14:30:00 US/Eastern', localSymbol: 'BZV6' };
const nov = { secType: 'FUT', lastTradeDateOrContractMonth: '20260930', localSymbol: 'BZX6' };
const now = new Date('2026-09-01T04:00:00Z');
assert.strictEqual(futuresExpired(oct, now), true);
assert.strictEqual(futuresExpired(nov, now), false);
assert.strictEqual(preferLiveFuturesContract(nov, oct, now), nov,
  'expired Oct ghost must not replace Nov portfolio mark');
assert.strictEqual(preferLiveFuturesContract(oct, nov, now), nov);
const stockA = { secType: 'STK', symbol: 'NVDA', conId: 1 };
const stockB = { secType: 'STK', symbol: 'NVDA', conId: 1 };
assert.strictEqual(preferLiveFuturesContract(stockA, stockB, now), stockA);
const clA = { secType: 'FUT', localSymbol: 'MCLZ6', lastTradeDateOrContractMonth: '20261120' };
const clB = { secType: 'FUT', localSymbol: 'MCLZ6', lastTradeDateOrContractMonth: '20261120' };
assert.strictEqual(preferLiveFuturesContract(clA, clB, now), clA);

assert.strictEqual(keepHeldSpecOnRoll('BZ=F', { symbol: 'BZ', multiplier: 1000 }, 87.44), false,
  'full-size Brent (~$87k) must roll onto the mini, not another BZ×1000');
assert.strictEqual(keepHeldSpecOnRoll('BZ=F', { symbol: 'G', multiplier: 100 }, 87.44), true,
  'already on the ICE mini — keep G');
assert.strictEqual(keepHeldSpecOnRoll('CL=F', { symbol: 'MCL', multiplier: 100 }, 75), true);
assert.strictEqual(keepHeldSpecOnRoll('ES=F', { symbol: 'ES', multiplier: 50 }, 5300), true,
  'index futures are not on the commodity mini ladder');

console.log('PASS commodity-futures minis');
