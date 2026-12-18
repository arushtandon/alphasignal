'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { writeScanDiagnostic } = require('../lib/strategy/scan-diagnostic-store');

test('empty morning scan publishes only research, never emits orders or authorizes promotion', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'as-scan-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  Object.assign(process.env, { DATA_DIR: dir, DATABASE_URL: '', AUTH_TEST_BYPASS: '1',
    SETUP_BOOK_ENABLED: '1', ISOLATED_DATA_DIR_WRITES: '1' });
  global.fetch = async () => { throw new Error('Network disabled'); };
  let now = Date.parse('2026-12-18T01:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const day = '2026-12-18';
  const date = '2026-12-17';
  writeScanDiagnostic(dir, day, {
    sgtDay: day, scanned: 100, total: 101, research: [{ symbol: 'WATCH', market: 'Japan', strategy: 'reversal' }],
    pendingRanking: { date, rows: [{ symbol: 'IDEA', date, close: 120, short: 2, medium: 6, long: 18 }] },
    setups: { test: { market: 'Japan', horizon: 'medium', symbolsScanned: 100,
      drops: [{ gate: 'regime', symbols: ['NEVER_EXPOSE'] }] } }
  });
  fs.writeFileSync(path.join(dir, 'universe_shortlist.json'), JSON.stringify({
    version: 1, ts: now, scannedOk: 100, shortlist: []
  }));
  fs.writeFileSync(path.join(dir, 'dashboard_picks.json'), JSON.stringify({
    version: 1, dashTs: now - 86400000, dashData: { medium: [{ ticker: 'YESTERDAY' }] }
  }));
  const routes = {};
  for (const method of ['get', 'post']) {
    const register = express.application[method];
    t.mock.method(express.application, method, function (url, ...args) {
      if (args.length) routes[method + url] = args.at(-1);
      return register.call(this, url, ...args);
    });
  }
  const server = require('../server');
  const get = async (route, body) => {
    let response;
    const res = { setHeader() {}, status(code) { this.code = code; return this; }, json(data) { response = data; } };
    await routes[(body ? 'post' : 'get') + route]({ authUser: 'fixture', query: {}, body }, res);
    return { data: response, status: res.code };
  };
  await server.scanSchedulerTick();
  const { data } = await get('/api/dashboard/picks');
  assert.equal(data.dashTs, now);
  assert.equal(data.scan.watch[0].symbol, 'WATCH');
  assert.equal(data.scan.danelfin, null);
  assert.equal(data.scan.pendingRanking, undefined);
  assert.equal(JSON.stringify(data).includes('NEVER_EXPOSE'), false);
  assert.equal(Object.values(data.dashData).flat().length, 0);
  fs.mkdirSync(path.join(dir, 'danelfin-live'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'danelfin-live', `${date}-ai10.json`), JSON.stringify({
    [date]: { IDEA: { aiscore: 10, technical: 8, sentiment: 7, fundamental: 9, low_risk: 6 } }
  }));
  now += 61000;
  const refreshed = (await get('/api/dashboard/picks')).data;
  assert.deepEqual(refreshed.scan.danelfin.ideas.map(x => x.horizon), ['short', 'medium', 'long']);
  assert.equal(refreshed.scan.danelfin.orders, false);
  assert.equal(Object.values(refreshed.dashData).flat().length, 0);
  assert.equal(fs.existsSync(server.TRADE_EVENTS_FILE), false);
  const risk = await get('/api/risk/promotion');
  assert.equal(risk.data.evidence.strategy.pass, false);
  assert.equal(risk.data.next.allowed, false);
  assert.equal((await get('/api/risk/promotion/advance', {})).status, 409);
  const status = await get('/api/setup-book/status');
  assert.equal(status.data.pnl.JAPAN_MEDIUM_MR.filled.trades, 0);
  assert.equal(fs.existsSync(path.join(dir, 'setup-book-runtime.json')), false);
});
