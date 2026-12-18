'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const { SETUPS } = require('./evidence-setup-book');
const { normalizeAccountId } = require('../ibkr/account-scope');
const { singaporeDay, setupKey, indexFills, scoreFills } = require('./setup-book-fills');

function runtimeFile() {
  return process.env.SETUP_BOOK_RUNTIME_FILE
    || path.join(process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data'), 'setup-book-runtime.json');
}
const RUNTIME_FILE = runtimeFile();

const PUBLICATION_FIELDS = Object.freeze([
  'setupId', 'setupTestedId', 'setupTier', 'tierLabel', 'experimental',
  'expectedPf', 'backtestSampleSize', 'expectedPicksPerMonth',
  'backtestBreakevenWinRate', 'setupInputs', 'setupLevels', 'setupExits',
  'setupTag', 'setupPlanVersion', 'setupPublication',
]);

function emptyState() {
  return { version: 1, paused: {}, operatorResume: {}, alerts: [] };
}

function committedPausesFile() {
  return process.env.SETUP_BOOK_PAUSES_FILE
    || path.join(__dirname, '..', '..', 'config', 'setup-book-pauses.json');
}

function committedPauses() {
  try {
    const raw = JSON.parse(fs.readFileSync(committedPausesFile(), 'utf8'));
    return raw.paused && typeof raw.paused === 'object' ? raw.paused : {};
  } catch (_) {
    return {};
  }
}

function readState() {
  const committed = committedPauses();
  try {
    const raw = JSON.parse(fs.readFileSync(runtimeFile(), 'utf8'));
    return {
      version: 1,
      paused: {
        ...committed,
        ...(raw.paused && typeof raw.paused === 'object' ? raw.paused : {}),
      },
      operatorResume: raw.operatorResume && typeof raw.operatorResume === 'object'
        ? raw.operatorResume : {},
      alerts: Array.isArray(raw.alerts) ? raw.alerts : [],
    };
  } catch (_) {
    return { ...emptyState(), paused: { ...committed } };
  }
}

function writeState(state) {
  fs.mkdirSync(path.dirname(runtimeFile()), { recursive: true });
  fs.writeFileSync(runtimeFile(), `${JSON.stringify(state, null, 2)}\n`);
  return state;
}

function operatorResumeIds() {
  return String(process.env.SETUP_BOOK_RESUME_IDS || '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);
}

function isSetupPaused(setupId, state = readState()) {
  if (!setupId || !SETUPS[setupId]) return false;
  if (state.operatorResume[setupId] === true) return false;
  if (operatorResumeIds().includes(setupId)) return false;
  return Boolean(state.paused[setupId]);
}

function pauseReason(setupId, state = readState()) {
  if (!isSetupPaused(setupId, state)) return null;
  return state.paused[setupId] && state.paused[setupId].reason || 'paused';
}

function pauseSetup(setupId, reason) {
  if (!SETUPS[setupId]) return readState();
  const state = readState();
  if (!state.paused[setupId]) {
    state.paused[setupId] = {
      at: new Date().toISOString(),
      reason: reason || 'paused',
    };
    state.alerts.push({ at: state.paused[setupId].at, setupId, reason: state.paused[setupId].reason });
    writeState(state);
  }
  return state;
}

function resumeSetup(setupId) {
  const state = readState();
  delete state.paused[setupId];
  state.operatorResume[setupId] = true;
  return writeState(state);
}

function copyPublicationFields(target, source) {
  if (!target || !source) return target;
  for (const field of PUBLICATION_FIELDS) {
    if (source[field] !== undefined) target[field] = source[field];
  }
  return target;
}

function stampLateEntryDeviation(trade) {
  if (!trade) return false;
  const ticker = String(trade.ticker || '').toUpperCase();
  const day = singaporeDay(trade.entryDate || trade.timestamp);
  if (ticker !== '2503.T' || day !== '2026-10-29') return false;
  if (trade.lateEntryDeviation === true && trade.lateEntryOpen === 2817.5) return false;
  trade.lateEntryDeviation = true;
  trade.lateEntryLimit = 2885;
  trade.lateEntryOpen = 2817.5;
  trade.lateEntryPlacedAt = '2026-10-29T04:15:43.809Z';
  return true;
}

function setupSamples(history, options = {}) {
  const settled = new Set([
    'tp1_then_sl', 'tp1_then_time', 'sl_hit', 'time_limit', 'signal_exit',
    'tp1_hit', 'tp2_hit', 'target', 'stop', 'time', 'runner_stop', 'runner_target',
    'time_after_tp1',
  ]);
  const { byKey, account } = indexFills(options);
  const bySetup = new Map(Object.keys(SETUPS).map(id => [id, {
    account, filled: [], model: [], board: [],
    coverage: {
      recommendations: 0, verifiedClosed: 0, open: 0, partial: 0,
      unmatched: 0, synthetic: 0, corrected: 0, error: 0,
      unverified: 0, unverifiedCosts: 0, ambiguous: 0,
    },
  }]));
  const candidates = new Map();
  for (const trade of history || []) {
    const setupId = trade?.setupId;
    if (!bySetup.has(setupId) || (trade.account && normalizeAccountId(trade.account) !== account)) continue;
    const hz = trade.hz || SETUPS[setupId].horizon;
    const key = setupKey(trade.ticker, hz, trade.entryDate || trade.timestamp);
    // A ledger key can contribute at most one return, even on history replay.
    // Conflicting recommendations must not both claim the same execution.
    const identity = key || Symbol();
    if (!candidates.has(identity)) candidates.set(identity, new Map());
    const owners = candidates.get(identity);
    if (!owners.has(setupId)) owners.set(setupId, { setupId, key, hz });
    const candidate = owners.get(setupId);
    candidate.lateEntryDeviation ||= trade.lateEntryDeviation === true;
    candidate.error ||= trade.errorTrade === true;
    const status = String(trade[`${hz}Status`] || trade.status || '').toLowerCase();
    const pct = trade[`${hz}PnlPct`] ?? trade.pnlPct;
    if (settled.has(status) && pct != null && String(pct).trim() && Number.isFinite(Number(pct))) {
      candidate.board = { ret: Number(pct) / 100 };
    }
  }
  for (const owners of candidates.values()) {
    for (const { setupId, key, hz, lateEntryDeviation, board, error } of owners.values()) {
      const sample = bySetup.get(setupId);
      let outcome;
      if (owners.size !== 1) outcome = { status: 'ambiguous' };
      else if (error) outcome = { status: 'error' };
      else if (!key || hz !== SETUPS[setupId].horizon) outcome = { status: 'unmatched' };
      else outcome = scoreFills(byKey.get(key), key, setupId);
      sample.coverage.recommendations++;
      sample.coverage[outcome.status]++;
      if (board) sample.board.push(board);
      if (outcome.status === 'verifiedClosed') sample.filled.push({ ret: outcome.ret, lateEntryDeviation });
      else if (board) sample.model.push(board);
    }
  }
  return bySetup;
}

function isIbkrFilledTrade(trade, options = {}) {
  const samples = setupSamples([trade], Array.isArray(options) ? { fills: options } : options);
  return samples.get(trade?.setupId)?.filled.length === 1;
}

function metricsFor(rows) {
  const wins = rows.filter(row => row.ret > 0);
  const losses = rows.filter(row => row.ret <= 0);
  const grossWin = wins.reduce((sum, row) => sum + row.ret, 0);
  const grossLoss = Math.abs(losses.reduce((sum, row) => sum + row.ret, 0));
  return {
    trades: rows.length,
    wins: wins.length,
    winRate: rows.length ? +(100 * wins.length / rows.length).toFixed(3) : null,
    profitFactor: grossLoss > 0 ? +(grossWin / grossLoss).toFixed(3) : null,
    avgReturnPct: rows.length ? +(100 * (grossWin - grossLoss) / rows.length).toFixed(4) : null,
  };
}

function labelledMetrics(rows, label) {
  return { label, ...metricsFor(rows) };
}

function shouldPause(setup, metrics) {
  const minTrades = setup.experimental ? 10 : 15;
  if (metrics.trades < minTrades) return null;
  if (metrics.profitFactor != null && metrics.profitFactor < 1) {
    return `PF ${metrics.profitFactor} < 1.0 after ${metrics.trades} closed trades`;
  }
  if (metrics.winRate != null && metrics.winRate < Number(setup.breakevenWinRate)) {
    return `win rate ${metrics.winRate}% < backtest breakeven ${setup.breakevenWinRate}%`;
  }
  return null;
}

function telegramConfigured() {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID)
    && process.env.TELEGRAM_ALERTS !== '0';
}

function sendTelegram(text) {
  if (!telegramConfigured()) return Promise.resolve({ skipped: true });
  const body = JSON.stringify({
    chat_id: process.env.TELEGRAM_CHAT_ID,
    text,
    disable_web_page_preview: true,
  });
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.telegram.org',
      path: `/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, res => {
      res.resume();
      resolve({ status: res.statusCode });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function evaluateSetupBookPauses(history, options = {}) {
  const state = readState();
  // The status endpoint already built its scorecard. Reading the persisted
  // pauses must not create pauses, send alerts, or score the ledger twice.
  if (options.dryRun === true) return { state, newlyPaused: [] };
  const grouped = setupSamples(history, options);
  const newlyPaused = [];
  for (const setup of Object.values(SETUPS)) {
    if (state.operatorResume[setup.id] === true) continue;
    if (operatorResumeIds().includes(setup.id)) continue;
    const { filled, account } = grouped.get(setup.id);
    const metrics = metricsFor(filled);
    const reason = shouldPause(setup, metrics);
    if (!reason) continue;
    if (!state.paused[setup.id]) {
      state.paused[setup.id] = {
        at: new Date().toISOString(),
        reason,
        account,
        metrics,
      };
      newlyPaused.push({ setupId: setup.id, account, reason, metrics });
    }
  }
  if (newlyPaused.length) {
    state.alerts.push(...newlyPaused.map(row => ({
      at: new Date().toISOString(),
      ...row,
    })));
    writeState(state);
    if (options.notify !== false) {
      for (const row of newlyPaused) {
        sendTelegram(
          `SETUP BOOK AUTO-PAUSE ${row.setupId}\n${row.reason}\nNew recommendations paused; open exits stay live.`,
        ).catch(error => console.warn('Setup-book Telegram pause alert failed:', error.message));
      }
    }
  }
  return { state: readState(), newlyPaused };
}

function setupBookPnlViews(history, options = {}) {
  const grouped = setupSamples(history, options);
  const state = readState();
  return Object.fromEntries(Object.values(SETUPS).map(setup => {
    const { account, filled, model, board, coverage } = grouped.get(setup.id);
    const comparable = filled.filter(row => !row.lateEntryDeviation);
    const late = filled.filter(row => row.lateEntryDeviation);
    return [setup.id, {
      tag: `SETUP_BOOK:${setup.id}`,
      ledgerNamespace: `SETUP_BOOK:${setup.id}`,
      paused: isSetupPaused(setup.id, state),
      experimentalLabel: setup.experimentalLabel || null,
      benchmark: setup.benchmark || null,
      hurdle: setup.hurdle || null,
      market: setup.market,
      horizon: setup.horizon,
      source: 'ibkr-filled',
      account,
      coverage,
      // "model" retains the legacy unmatched subset. "board" includes all
      // settled recommendations, even when IBKR closed at a different price.
      ...labelledMetrics(filled, 'IBKR-filled trades'),
      filled: labelledMetrics(filled, 'IBKR-filled trades'),
      filledExcludingLateEntry: labelledMetrics(comparable, 'IBKR-filled trades excluding late-entry deviations'),
      lateEntryDeviation: labelledMetrics(late, 'Late-entry deviations'),
      model: labelledMetrics(model, 'Model (board) trades'),
      board: labelledMetrics(board, 'All settled board trades'),
    }];
  }));
}

module.exports = {
  RUNTIME_FILE,
  PUBLICATION_FIELDS,
  isSetupPaused,
  pauseReason,
  pauseSetup,
  resumeSetup,
  copyPublicationFields,
  evaluateSetupBookPauses,
  setupBookPnlViews,
  sendTelegram,
  telegramConfigured,
  stampLateEntryDeviation,
  shouldPause,
  metricsFor,
  isIbkrFilledTrade,
};
