'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

test('IB reconciliation preserves the tape, and only an exact exit restores a closed trade to stats', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'as-ledger-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  process.env.DATA_DIR = tmp;
  process.env.ISOLATED_DATA_DIR_WRITES = '1';
  process.env.AUTH_TEST_BYPASS = '1';
  process.env.DATABASE_URL = '';
  global.fetch = async () => { throw new Error('offline fixture'); };
  // Capture route handlers without opening a port or starting the scheduler.
  const routes = {};
  for (const method of ['get', 'post']) {
    const register = express.application[method];
    express.application[method] = function (url, ...args) {
      if (args.length && String(url).startsWith('/api/ibkr/')) routes[method + url] = args.at(-1);
      return register.call(this, url, ...args);
    };
    t.after(() => { express.application[method] = register; });
  }
  require('../server');
  const account = 'DU1764495';
  const tape = path.join(tmp, 'ibkr_fills.jsonl');
  const entry = { ticker: 'TESTA', key: 'TESTA|short|Tue Dec 15 2026', role: 'entry', account,
    side: 'buy', qty: 10, price: 100, currency: 'USD', time: '2026-12-15T16:00:00Z', execId: '00000001.abcdef01.01.01' };
  const other = { ...entry, ticker: 'TESTB', key: 'TESTB|short|Tue Dec 15 2026', execId: '00000001.abcdef02.01.01' };
  const before = [entry, other].map(r => JSON.stringify(r)).join('\n') + '\n';
  fs.writeFileSync(tape, before);
  async function call(route, body, query = {}) {
    let response;
    const res = { setHeader() {}, status(code) { this.code = code; return this; }, json(value) { response = value; } };
    await routes[(body ? 'post' : 'get') + '/api/ibkr/' + route]({
      headers: {}, machineAuthorized: true, query: { account, ...query }, body
    }, res);
    assert.equal(response.ok, true, JSON.stringify(response.error));
    return response;
  }
  const snap = { account, positionsComplete: true, positions: [
    { ticker: 'TESTA', qty: -4, conId: 1001, avgCost: 200, currency: 'USD' }
  ] };
  const result = await call('recon', snap);
  assert.equal(result.inSync, false);
  assert.equal(result.errors, 1);
  assert.equal(result.pendingIssues, 1);
  assert.equal(fs.readFileSync(tape, 'utf8'), before);
  const recovery = await call('trades', null, { view: 'recovery' });
  assert.deepEqual(recovery.trades.map(r => r.openQty), [10, 10]);
  const book = await call('trades');
  assert.equal(book.brokerPositions[0].qty, -4);
  assert.equal(book.ledgerReview.length, 2);
  assert.equal(book.totals.openCount, 0);
  assert.equal(book.totals.closedCount, 0);
  assert.equal(book.totals.winRate, null);
  const report = { account, reports: [{ ...other, execId: '00000001.abcdef03.01.01',
    role: 'stop', price: 80, time: '2026-12-16T15:00:00Z' }] };
  assert.equal((await call('report', report)).stored, 1);
  assert.equal((await call('report', report)).stored, 0);
  const updated = await call('trades');
  assert.equal(updated.ledgerReview.length, 1);
  assert.equal(updated.totals.losses, 1);
  assert.equal(updated.totals.realizedUsd, -200);
  assert.notEqual(updated.ledgerVersion, book.ledgerVersion);
  assert.equal((await call('trades', null, { view: 'mtm' })).ledgerVersion, updated.ledgerVersion);
});
