#!/usr/bin/env node
/**
 * AlphaSignal → IBKR paper bridge (v2)
 *
 * Architecture:
 *   AlphaSignal (Render / local) emits trade lifecycle events (JSONL feed)
 *   This process runs NEXT TO IB Gateway or TWS (cannot run on Render)
 *   Polls GET /api/ibkr/events and mirrors the AlphaSignal exit spec exactly:
 *
 *     entry        → parent MARKET / US pre-market LMT / cash-open OPG:
 *                      • US pre: if the live print is at/better than the model entry,
 *                        LMT @ the recommended cap immediately (buy rec 224 / pre 222 →
 *                        LMT 224, fills at ~222). Never MKT-EXT (IB queues those until 09:30).
 *                        Unfilled into 09:28 ET → OPG; keep OPG through the 09:30 auction
 *                        (do not cancel at the bell). After ~2 min of RTH still unfilled → MKT.
 *                      • US post / overnight: do not submit. 06:00 SGT recs wait for
 *                        the next US pre (LMT-EXT if the quote is at/better than entry,
 *                        else OPG). Never fill after 16:00 ET.
 *                      • US RTH first fire: MKT with chase cap; skipped when converting a
 *                        missed pre/OPG so the open print is taken.
 *                      • US fully closed: MOO for next open
 *                      • JP / HK / EU / UK: OPG before the open; hold OPG through the auction
 *                        (~2 min); only then MKT if still unfilled.
 *                      • Unfilled HK/JP still open on the model are re-armed
 *                        (missed Asia opens are chased while the signal is live)
 *                    + STP stop  @ SL   for the FULL quantity  (pre-TP1 an SL hit
 *                      exits the WHOLE position — same as the simulator)
 *                    + LMT TP1   @ TP1  for 50% (2+ lots) or 100% (1-lot / 1-contract
 *                      futures). Unsplittable lots are OCA with the stop so a TP1
 *                      fill exits the whole position and cancels the SL.
 *                    After the entry fill prints, TP1 and SL are rescaled off
 *                    the actual fill. Generic rows preserve recommendation
 *                    percentages; setup-book rows preserve tested ATR distances.
 *                    Setup full exits use one 100% +1 ATR LMT OCA with the STP.
 *                    Setup partial exits require splittable size: 50% at +1 ATR,
 *                    then a +2 ATR runner target with its stop fixed at entry.
 *                    If the parent was sent standalone (HK/JP/LSE) or a child was
 *                    rejected, the fill handler parks TP1+SL immediately — it
 *                    does not wait for the 60s / 15-min sweep.
 *                    After TP1, the runner parks a LMT at TP2 plus the TSL.
 *     TP1 fill     → IB orderStatus on the TP1 child only. Generic rows resize
 *                    to the runner TSL; setup rows move the stop to exact entry.
 *                    TP2 LMT is parked for remaining shares.
 *     tsl_update   → paper History may emit this; live authority is the bridge
 *                    daily catch-up after a real IB TP1 print (tp1Done).
 *                    Never loosen. Never apply if TP1 has not
 *                    actually been banked. Setup rows ignore TSL updates.
 *     exit         → flatten only on a live Buy↔Sell flip or an operational
 *                    close (unauthorized / abandon / IB-flat), plus explicit
 *                    setup-book time exits after the tested session count.
 *                    Generic paper `tp1_then_sl` / time-limit exits are ignored.
 *
 *   Venue routing is the bridge's job, not the operator's: HK→SEHK, JP→TSEJ,
 *   LSE→LSE, otherwise SMART (then listing venue on IB error 200). A reject
 *   is not "parked" — TP1 / SL / entries retry until IB shows Working.
 *
 * Orders go to IBKR from this process. An approved one-off may use another
 * client id (never 27) and must append each fill to one-off-inbox.json so
 * the next start posts it to the AlphaSignal ledger. archive/ scripts that
 * call placeOrder are retired; do not run them.
 *
 *   A reconciliation sweep runs every few minutes as a belt-and-braces pass:
 *   any open order belonging to a closed key is cancelled, and any key flat
 *   in IB but still "open" in state is marked closed.
 *
 * Env:
 *   ALPHASIGNAL_URL      e.g. https://your-app.onrender.com
 *   IBKR_EVENTS_TOKEN    same as AlphaSignal IBKR_EVENTS_TOKEN (optional)
 *   IBKR_HOST            default 127.0.0.1
 *   IBKR_PORT            7497 (TWS paper) or 4002 (Gateway paper)
 *   IBKR_CLIENT_ID       manager socket (run-forever pins 27)
 *   IBKR_MASTER_CLIENT_ID  Gateway Master API client ID (27). Addon cancels
 *                        go out on this socket. Set the same value in Gateway.
 *   IBKR_EXEC_POOL_SIZE  execution sockets including manager (default 20, max 25)
 *   IBKR_EXEC_POOL_START first worker id (default 30; skips 18/19/25-26/28-29)
 *   IBKR_ACCOUNT         paper account id (optional; IB default if unset)
 *   IBKR_DRY_RUN         1 = log only, no orders (default 1)
 *   IBKR_POLL_MS         default 15000
 *   RISK_PER_TRADE_PCT   default 0.003 (0.30% of IBKR NLV before caps)
 *   IBKR_MAX_EVENT_AGE_H default 24 — entry events older than this are skipped
 *                        (prevents replaying stale history on a fresh cursor)
 *   IBKR_ALLOW_NSE       1 = attempt NSE orders (default skip — IB restricts
 *                        NSE for most non-India accounts)
 *   IBKR_OUTSIDE_RTH     0 = restore per-venue outsideRth (US pre/Globex true,
 *                        cash RTH/OPG/Asia false). Default: true on every order.
 *   STATE_FILE           cursor + order map path (default ./bridge-state.json)
 *   IBKR_RECON_MS        full reconcile sweep interval (default 900000 = 15 min)
 *   TELEGRAM_BOT_TOKEN   BotFather token — risk alerts + US EOD performance summary
 *   TELEGRAM_CHAT_ID     chat/group id to receive alerts
 *   TELEGRAM_ALERTS      set 0 to disable (default on when token+chat set)
 *   IBKR_EOD_ALERTS      set 0 to disable EOD summary only (default on with Telegram)
 *   IBKR_ALERT_MIN_MS    min gap between identical alerts (default = IBKR_RECON_MS)
 *   IBKR_UNFILLED_ALERT_MIN_MS  unfilled RTH entry age before alert (default 10 min)
 *   IBKR_GATEWAY_DOWN_ALERT_MIN_MS  Telegram after Gateway refused (default 10 min)
 *   IBKR_GATEWAY_DOWN_REMIND_MS     reminder while still down (default 30 min)
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const crypto = require('crypto');
const Holidays = require('date-holidays');
const { telegramConfigured, sendTelegramAlert } = require('./telegram');
const {
  isOcaRepairLabel,
  isModifyRejectCode,
  safeRepairStopQty,
  shouldSkipPairRepair,
  markRepairLocked,
} = require('../lib/ibkr/runner-oca-repair');
const {
  adoptAddonIds,
  foldAddonOnTp1,
  isAddonOrder,
  primaryStopTargetQty,
  refusePrimaryEnlarge,
} = require('../lib/ibkr/addon-coverage');
const {
  planReopenAbandonedRow,
  otherOpenRowOwnsConId,
  shouldAbandonStaleUnfilled,
  shouldClearFalseOpgFill,
} = require('../lib/ibkr/held-row');
const {
  loadCoverQueue,
  saveCoverQueue,
  queuedJobs,
  recordCoverFill,
  sessionDue: coverSessionDue,
} = require('../lib/ibkr/cover-queue');
const COVER_QUEUE_FILE = path.join(__dirname, 'cover-queue.json');
const { admitPolledEntries } = require('./account-summary-refresh');
const { partitionStaleRetries } = require('../lib/schedule/entry-cutoff');
const {
  gatewayDownDecision,
  gatewayRecoverDecision,
  formatGatewayDownAlert,
  formatGatewayRecoveredAlert
} = require('../lib/ibkr/gateway-alert');
const { calculateRiskSize, DEFAULT_LIMITS: RISK_SIZING_LIMITS, liveTicketScale } = require('../lib/risk/sizing');
const {
  tp1SoldQty,
  tp1OrderQty,
  isFullQtyTp1,
  synthesizeTp1Px,
  synthesizeTp2Px,
  resolveRunnerTp2Px,
  openIfAboveSpec,
  passiveCloseLimit,
  maybeTwoLotTotal,
  isLimitTp1Fill,
  isLimitTp2Fill,
  reconcileTp1LatchFromPosition,
  protectiveStopQty
} = require('../lib/ibkr/tp1-policy');
const { tslAfterTp1, catchUpTslFromDailyBars, pickLiveTslCatchUp } = require('../lib/ibkr/tsl-policy');
const { rebaseExitsFromFill, alignFillToModel } = require('../lib/ibkr/fill-rebase');
const {
  STAMP: OPEN_EXIT_WIDEN_STAMP,
  recDayOnOrBeforeWidenCutoff,
  widenOpenExits
} = require('../lib/ibkr/widen-open-exits');
const {
  evaluateAvailableCapitalAddition,
  MAX_CAPITAL_UTILIZATION_PCT
} = require('../lib/risk/portfolio');
const { BridgeSqliteStore } = require('../lib/storage/bridge-sqlite');
const { atomicWriteJsonSync } = require('../lib/storage/atomic-json');
const {
  ENTRY_RELEASE_HOUR_SGT,
  entryReleaseBlock,
  scheduledEntryReleaseAllowed,
  boardPublishedAtRelease,
  isManualEntryBypass
} = require('../lib/schedule/entry-release');
const {
  isLiveAuthorizedServerExit,
  shouldApplyLiveTslUpdate,
  initialProtectiveStop,
  isForceCashOpenTicker,
  ignoreServerExitForUnfilledForcePrint
} = require('../lib/ibkr/live-exit-authority');
const {
  preferredExchange,
  fallbackExchange,
  nextLseVenue,
  LSE_THROUGH_PCT,
  parentStandalone,
  isRoutingError,
  isSessionBlockedError,
  isShortSaleReject,
  asiaCashBlocksRestingOrders,
  shouldDeferProtectiveChildren,
  ibLocalSymbol,
  placeableStkContract
} = require('../lib/ibkr/order-routing');
const {
  parseIbExecTime: parseIbExecTimeRaw,
  execHistoryFilter
} = require('../lib/ibkr/ib-exec-time');
const { estimateIbkrCommission, fillNeedsEstimatedCommission, applyEstimatedCommission } = require('../lib/ibkr/ib-commission');
const {
  YAHOO_FUTURES,
  INSTRUMENT_NOTIONAL_USD,
  orderedCommoditySpecs,
  keepHeldSpecOnRoll,
  specFields,
  ibFutSymbolToYahoo,
  isCommodityYahoo,
  futuresStillTradable,
  futuresExpired,
  preferLiveFuturesContract,
  futuresLocalMonthLabel,
  officialFuturesSettlePx
} = require('../lib/ibkr/commodity-futures');
const { futuresDueForRoll, planFuturesRoll } = require('../lib/ibkr/futures-roll');
const {
  buildExecPoolIds,
  orderIdFloor,
  pickLeastBusy,
  rememberOrderClient,
  clientForOrder,
  rowOwningOrder,
  tagOpenOrderClientId,
  preferWorkerOpenOrder,
  runWithConcurrency
} = require('../lib/ibkr/exec-client-pool');
const {
  compareSetupEntries,
  setupOrderShape,
  setupFillLevels,
  evaluateSetupCapacity,
  evaluateCapitalPool,
  capitalPoolEnabled,
  capitalSlotPlan,
  capitalEntryFit,
  setupTicketUsd,
} = require('../lib/strategy/setup-book-execution');
const { sendTelegram } = require('../lib/strategy/setup-book-runtime');
const { instrumentFor } = require('../lib/research/exit-amendment');
const { SETUPS: EVIDENCE_SETUPS } = require('../lib/strategy/evidence-setup-book');
const {
  isUsSetupBookBuy,
  usPremarketParentDecision,
  noteOfficialOpen,
} = require('../lib/strategy/us-premarket-entry');
const { LATE_AFTER_MIN, missedOpenDue, latestSessionOpen } = require('../lib/strategy/late-open-entry');

const LIVE_ROLE = process.argv.includes('live') || process.env.IBKR_BRIDGE_ROLE === 'live';
if (!LIVE_ROLE) {
  try { require('../lib/strategy/feature-flags').applyPaperFlagsFromDisk(); } catch (_) {}
}
const SETUP_BOOK_PAPER_EXECUTION = !LIVE_ROLE
  && require('../lib/strategy/feature-flags').setupBookPaperExecutionEnabled();
const LIVE_GOAHEAD = process.env.IBKR_LIVE_GOAHEAD === '1';
const LIVE_ARM = process.env.IBKR_LIVE_ARM === '1';
const BASE = String(process.env.ALPHASIGNAL_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const TOKEN = process.env.IBKR_EVENTS_TOKEN || '';
const HOST = process.env.IBKR_HOST || '127.0.0.1';
const PORT = parseInt(process.env.IBKR_PORT || '7497', 10);
const _bracketParkPending = new Set();
/** Prefer env; else randomize per launch (avoids zombie clientId conflicts). */
const CLIENT_ID = (() => {
  const fromEnv = parseInt(process.env.IBKR_CLIENT_ID || '', 10);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return 20 + Math.floor(Math.random() * 40); // 20–59
})();
const ACCOUNT = process.env.IBKR_ACCOUNT || '';
const POLL_MS = Math.max(5000, parseInt(process.env.IBKR_POLL_MS || '15000', 10));
const MAX_EVENT_AGE_MS = Math.max(1, parseFloat(process.env.IBKR_MAX_EVENT_AGE_H || '24')) * 3600 * 1000;
const ALLOW_NSE = process.env.IBKR_ALLOW_NSE === '1';
/** Trial: send outsideRth on every order. IB accepts, ignores (2109), or rejects per venue. */
const ORDER_OUTSIDE_RTH = process.env.IBKR_OUTSIDE_RTH !== '0';
const ACC_SUMMARY_REQ = 870001;
const ACC_SUMMARY_TAGS = [
  'NetLiquidation', 'AvailableFunds', 'FullAvailableFunds', 'BuyingPower',
  'TotalCashValue', 'PreviousDayEquityWithLoanValue', 'EquityWithLoanValue',
  'GrossPositionValue', 'ExcessLiquidity', 'LookAheadAvailableFunds',
  'LookAheadExcessLiquidity', 'InitMarginReq', 'MaintMarginReq',
  'FullInitMarginReq', 'FullMaintMarginReq',
  'RealizedPnL', 'UnrealizedPnL', 'AccruedCash', 'AccruedDividend',
  'DividendReceivable', 'Cushion'
].join(',');
const EXEC_POOL_SIZE = Math.max(1, Math.min(25, parseInt(process.env.IBKR_EXEC_POOL_SIZE || '20', 10) || 20));
const EXEC_POOL_START = Math.max(1, parseInt(process.env.IBKR_EXEC_POOL_START || '30', 10) || 30);
const STATE_FILE = process.env.STATE_FILE || path.join(__dirname, 'bridge-state.json');
const STATE_DB_FILE = process.env.STATE_DB_FILE || path.join(__dirname, 'bridge-state.sqlite');
const PAPER_API_PORTS = new Set([4002, 7497]);
function liveOrdersAllowed() {
  return LIVE_ROLE && LIVE_GOAHEAD && LIVE_ARM && process.env.IBKR_DRY_RUN === '0'
    && !PAPER_API_PORTS.has(PORT)
    && !/^D[UF]/i.test(String(ACCOUNT || ''))
    && /live/i.test(path.basename(STATE_FILE || ''));
}
const DRY = LIVE_ROLE ? !liveOrdersAllowed() : process.env.IBKR_DRY_RUN !== '0';
if (LIVE_ROLE) {
  const base = path.basename(STATE_FILE || '');
  const dbBase = path.basename(STATE_DB_FILE || '');
  if (base === 'bridge-state.json' || dbBase === 'bridge-state.sqlite') {
    console.error('LIVE REFUSE: paper state file', STATE_FILE);
    process.exit(2);
  }
  if (PAPER_API_PORTS.has(PORT)) {
    console.error('LIVE REFUSE: paper port', PORT);
    process.exit(2);
  }
  if (!ACCOUNT) {
    console.error('LIVE REFUSE: IBKR_ACCOUNT required for live role');
    process.exit(2);
  }
  if (/^D[UF]/i.test(String(ACCOUNT || ''))) {
    console.error('LIVE REFUSE: paper account', ACCOUNT);
    process.exit(2);
  }
  if (!LIVE_GOAHEAD) {
    console.error('LIVE LOCK: no go-ahead — dry-run only, no live orders.');
  }
}
/** Full reconcile + risk-alert cadence (default 15 min). */
const SWEEP_MS = Math.max(
  60 * 1000,
  parseInt(process.env.IBKR_RECON_MS || String(15 * 60 * 1000), 10) || (15 * 60 * 1000)
);
const ALERT_MIN_MS = Math.max(
  60 * 1000,
  parseInt(process.env.IBKR_ALERT_MIN_MS || String(SWEEP_MS), 10) || SWEEP_MS
);
const UNFILLED_ALERT_MIN_MS = Math.max(
  60 * 1000,
  parseInt(process.env.IBKR_UNFILLED_ALERT_MIN_MS || String(10 * 60 * 1000), 10) || (10 * 60 * 1000)
);
const GATEWAY_DOWN_ALERT_MIN_MS = Math.max(
  60 * 1000,
  parseInt(process.env.IBKR_GATEWAY_DOWN_ALERT_MIN_MS || String(10 * 60 * 1000), 10) || (10 * 60 * 1000)
);
const GATEWAY_DOWN_REMIND_MS = Math.max(
  60 * 1000,
  parseInt(process.env.IBKR_GATEWAY_DOWN_REMIND_MS || String(30 * 60 * 1000), 10) || (30 * 60 * 1000)
);
/** EOD Telegram summary after US post-market close (default on with Telegram). */
const EOD_ALERTS = process.env.IBKR_EOD_ALERTS !== '0';
/** Minutes after US post close (20:00 ET / 00:00 UTC DST) to attempt EOD send. */
const EOD_WINDOW_MIN = Math.max(30, parseInt(process.env.IBKR_EOD_WINDOW_MIN || '120', 10) || 120);
/** Force-error tickers: env + error-tickers.txt (AIR.DE / AIR.PA dual-list, etc.).
 *  These win over provenance for flatten + UI classification. */
function loadErrorTradeTickers() {
  const out = new Set(
    String(process.env.IBKR_ERROR_TICKERS || '')
      .split(/[\s,]+/).filter(Boolean).map(s => s.toUpperCase())
  );
  try {
    const p = path.join(__dirname, 'error-tickers.txt');
    if (fs.existsSync(p)) {
      for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
        const t = line.replace(/#.*$/, '').trim().toUpperCase();
        if (t) out.add(t);
      }
    }
  } catch (_) { /* optional file */ }
  return out;
}
const ERROR_TRADE_TICKERS = loadErrorTradeTickers();
/** Specific lots that are Error-trades PnL (not a forever ticker ban). */
const FORCE_ERROR_KEYS = new Set([
  'FDS|short|Wed Sep 09 2026',
  'WDAY|short|Wed Sep 09 2026'
]);
function isForceErrorKey(key) {
  return FORCE_ERROR_KEYS.has(String(key || ''));
}

function dashboardPaneFor(hz, side) {
  if (String(side || '').toLowerCase() === 'sell') {
    return hz === 'medium' ? 'medSell' : hz === 'long' ? 'longSell' : 'shortSell';
  }
  return hz === 'medium' ? 'medium' : hz === 'long' ? 'long' : 'short';
}

function publishedBoardHasPick(dashData, ticker, hz, side) {
  if (!dashData || !ticker) return false;
  const pane = dashboardPaneFor(hz, side);
  const y = normalizeYahooTicker(ticker);
  return (dashData[pane] || []).some(r => r && setHasYahooAlias(yahooAliases(y), normalizeYahooTicker(r.ticker)));
}

/** Unfilled working entry whose name has left the 06:00 board must be cancelled.
 *  Filled lots stay — we never flatten because the board moved. */
function shouldCancelUnfilledOffBoard(row, dashData, key, nowMs = Date.now()) {
  if (!row || row.closed || row.entryFilled) return false;
  if (row.userReentry || row.correctiveReentry) return false;
  if (keepUnfilledWorking(row, key, nowMs)) return false;
  if (!dashData) return false;
  return !publishedBoardHasPick(dashData, row.ticker, row.hz || 'short', row.side);
}
function isForceErrorTicker(ticker) {
  const y = normalizeYahooTicker(ticker);
  if (!y) return false;
  if (ERROR_TRADE_TICKERS.has(y)) return true;
  for (const a of yahooAliases(y)) {
    if (ERROR_TRADE_TICKERS.has(a)) return true;
  }
  return false;
}
/** Max adverse slippage vs model entry for US RTH market chase (bps). */
const US_RTH_MAX_CHASE_BPS = Math.max(0, parseInt(process.env.IBKR_US_RTH_MAX_CHASE_BPS || '100', 10) || 100);

/** Match server.js singaporeToDateString — IBKR keys use Asia/Singapore calendar days. */
function singaporeToDateString(ms = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Singapore',
    weekday: 'short',
    month: 'short',
    day: '2-digit',
    year: 'numeric'
  }).formatToParts(new Date(ms));
  const get = (t) => (parts.find(p => p.type === t) || {}).value || '';
  return `${get('weekday')} ${get('month')} ${get('day')} ${get('year')}`;
}

/** Dual-list aliases — same conId identity; authorize by provenance not name. */
const {
  normalizeYahooTicker,
  yahooAliases,
  setHasYahooAlias,
  bloombergTicker,
  yahooSuffixFromIbPrimary
} = require('./listing-aliases.js');
const { asiaUnfilledRearmReason, LSE_THROUGH_SIT_MS } = require('../lib/ibkr/asia-entry-rearm');

/**
 * IB execDetails sometimes returns coarse integer prices (9988 @124) while
 * orderStatus.avgFillPrice / portfolio averageCost show the true ~123.8.
 */
function pickFillPrice(execPrice, avgFillPrice, lastFillPrice, contract) {
  const ep = Number(execPrice);
  const avg = Number(avgFillPrice);
  const last = Number(lastFillPrice);
  const candidates = [last, avg, ep].filter(x => Number.isFinite(x) && x > 0);
  if (!candidates.length) return ep;
  // Prefer non-integer when exec looks truncated (common on HK/JP).
  const coarse = Number.isFinite(ep) && Number.isInteger(ep) && ep >= 10;
  if (coarse) {
    if (Number.isFinite(last) && last > 0 && !Number.isInteger(last)) return last;
    if (Number.isFinite(avg) && avg > 0 && !Number.isInteger(avg)) return avg;
  }
  if (Number.isFinite(last) && last > 0) return last;
  if (Number.isFinite(ep) && ep > 0) return ep;
  return avg;
}

function log(...a) {
  const line = [new Date().toISOString(), ...a].map(x => (typeof x === 'string' ? x : String(x))).join(' ');
  // Always append to the daily log (cmd >> redirection block-buffers Node stdout
  // so the bridge can look "dead" for minutes while still running).
  try {
    const day = new Date().toISOString().slice(0, 10);
    const dir = path.join(__dirname, 'logs');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const liveLog = process.argv.includes('live') || process.env.IBKR_BRIDGE_ROLE === 'live';
    fs.appendFileSync(path.join(dir, liveLog ? `bridge-live-${day}.log` : `bridge-${day}.log`), line + '\n');
  } catch (_) {}
  if (process.stdout.isTTY) {
    try { process.stdout.write(line + '\n'); } catch (_) {}
  }
}

const _logOnceKeys = new Set();
function logOnce(key, ...a) {
  const k = String(key || '');
  if (!k || _logOnceKeys.has(k)) return;
  _logOnceKeys.add(k);
  log(...a);
}

let bridgeStore;
function getBridgeStore() {
  if (bridgeStore !== undefined) return bridgeStore;
  try { bridgeStore = new BridgeSqliteStore(STATE_DB_FILE); }
  catch (error) {
    console.error('Bridge SQLite unavailable; atomic JSON fallback active:', error.message);
    bridgeStore = null;
  }
  return bridgeStore;
}
function loadState() {
  try {
    const store = getBridgeStore();
    const persisted = store && store.loadState();
    if (persisted) return applySinceFloor(persisted);
  } catch (error) { console.error('Bridge SQLite load failed:', error.message); }
  let legacy;
  try { legacy = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
  catch (_) { legacy = { since: 0, byKey: {} }; }
  legacy = applySinceFloor(legacy);
  try { const store = getBridgeStore(); if (store) store.saveState(legacy); } catch (_) {}
  return legacy;
}

function applySinceFloor(st) {
  if (!st || typeof st !== 'object') return st;
  const floor = parseInt(process.env.IBKR_SINCE_SEQ || '', 10);
  const empty = !st.byKey || Object.keys(st.byKey).length === 0;
  if (Number.isFinite(floor) && floor > 0 && empty && !(Number(st.since) > 0)) {
    st.since = floor;
  }
  return st;
}
function saveState(st) {
  const payload = JSON.stringify(st);
  const checksum = crypto.createHash('sha256').update(payload).digest('hex');
  const store = getBridgeStore();
  if (store) store.saveState(st, checksum);
  atomicWriteJsonSync(STATE_FILE, st, 2);
}

function fetchJson(urlPath) {
  const u = new URL(BASE + urlPath);
  const lib = u.protocol === 'https:' ? https : http;
  const headers = { 'Accept-Encoding': 'gzip' };
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;
  return new Promise((resolve, reject) => {
    const req = lib.get(u, { headers }, res => {
      const chunks = [];
      res.on('data', c => { chunks.push(c); });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        let buf = Buffer.concat(chunks);
        if (String(res.headers['content-encoding'] || '').includes('gzip')) {
          try { buf = zlib.gunzipSync(buf); }
          catch (e) { return reject(e); }
        }
        const raw = buf.toString('utf8');
        try { resolve(JSON.parse(raw)); }
        catch (e) { reject(new Error(`Bad JSON ${res.statusCode}: ${raw.slice(0, 200)}`)); }
      });
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('timeout')));
  });
}

/** Direct Yahoo v7 pre/post print — used when Render /api/prices is not yet deployed. */
function fetchYahooExtQuote(ticker) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    Accept: 'application/json',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: 'https://finance.yahoo.com/',
    Origin: 'https://finance.yahoo.com'
  };
  const urls = [
    'https://query1.finance.yahoo.com/v7/finance/quote?symbols=' + encodeURIComponent(ticker),
    'https://query2.finance.yahoo.com/v7/finance/quote?symbols=' + encodeURIComponent(ticker)
  ];
  function one(url) {
    return new Promise((resolve) => {
      const req = https.get(url, { headers }, res => {
        let raw = '';
        res.on('data', c => { raw += c; });
        res.on('end', () => {
          try {
            const q = JSON.parse(raw)?.quoteResponse?.result?.[0] || {};
            resolve({
              pre: Number(q.preMarketPrice) || 0,
              post: Number(q.postMarketPrice) || 0,
              last: Number(q.regularMarketPrice) || 0,
              state: String(q.marketState || '').toUpperCase()
            });
          } catch (_) { resolve(null); }
        });
      });
      req.on('error', () => resolve(null));
      req.setTimeout(8000, () => { try { req.destroy(); } catch (_) {} resolve(null); });
    });
  }
  return (async () => {
    for (const url of urls) {
      const y = await one(url);
      if (y && (y.pre > 0 || y.post > 0)) return y;
    }
    return null;
  })();
}

function fetchYahooDailyBars(ticker) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    Accept: 'application/json',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: 'https://finance.yahoo.com/',
    Origin: 'https://finance.yahoo.com'
  };
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/'
    + encodeURIComponent(ticker) + '?interval=1d&range=3mo';
  return new Promise((resolve) => {
    const req = https.get(url, { headers }, res => {
      let raw = '';
      res.on('data', c => { raw += c; });
      res.on('end', () => {
        try {
          const r = JSON.parse(raw)?.chart?.result?.[0];
          const q = r && r.indicators && r.indicators.quote && r.indicators.quote[0];
          const ts = (r && r.timestamp) || [];
          if (!q || !ts.length) return resolve([]);
          const bars = [];
          for (let i = 0; i < ts.length; i++) {
            const o = Number(q.open && q.open[i]);
            const c = Number(q.close && q.close[i]);
            if (o > 0 || c > 0) bars.push({ t: ts[i] * 1000, o: o || c, c: c || o });
          }
          resolve(bars);
        } catch (_) { resolve([]); }
      });
    });
    req.on('error', () => resolve([]));
    req.setTimeout(8000, () => { try { req.destroy(); } catch (_) {} resolve([]); });
  });
}

function postJson(urlPath, body) {
  const u = new URL(BASE + urlPath);
  if (TOKEN) u.searchParams.set('token', TOKEN);
  const lib = u.protocol === 'https:' ? https : http;
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = lib.request(u, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {})
      }
    }, res => {
      let raw = '';
      res.on('data', c => { raw += c; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        try { resolve(JSON.parse(raw)); }
        catch (e) { reject(new Error(`Bad JSON ${res.statusCode}: ${raw.slice(0, 200)}`)); }
      });
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('timeout')));
    req.end(payload);
  });
}

// ── Contract mapping ─────────────────────────────────────────────────────────
/**
 * Yahoo continuous futures (=F) → IB root. Commodity names prefer the most
 * liquid mini/micro that can sit near a $10k notional; see commodity-futures.js.
 * Front month is resolved live via reqContractDetails (with mini fallbacks).
 */

/** Yahoo crypto → IB CRYPTO (PAXOS). */
const YAHOO_CRYPTO = {
  'BTC-USD': { symbol: 'BTC', exchange: 'PAXOS', currency: 'USD', market: 'CRYPTO', lotHint: 0.0001 },
  'ETH-USD': { symbol: 'ETH', exchange: 'PAXOS', currency: 'USD', market: 'CRYPTO', lotHint: 0.001 }
};

/** Yahoo-style ticker → IB contract stub. Live orders are qualified by resolveInstrument(). */
/** SEHK/TSE names whose board lot is not the 100-share default. */
const BOARD_LOT_OVERRIDES = {
  '0669.HK': 500, '669.HK': 500,
  '0992.HK': 2000, '992.HK': 2000,
  '4062.T': 100
};
function boardLotHint(ticker, fallback) {
  const y = String(ticker || '').toUpperCase();
  if (BOARD_LOT_OVERRIDES[y] != null) return BOARD_LOT_OVERRIDES[y];
  const n = Number(fallback);
  return n > 0 ? n : 1;
}

function toContract(ticker) {
  const t = String(ticker || '').toUpperCase();
  if (YAHOO_FUTURES[t]) {
    const f = YAHOO_FUTURES[t];
    return {
      yahooTicker: t,
      symbol: f.symbol,
      secType: 'FUT',
      exchange: f.exchange,
      currency: f.currency,
      multiplier: f.multiplier,
      tick: f.tick,
      tradingClass: f.tradingClass,
      market: f.market,
      lotHint: 1,
      needsFrontMonth: true
    };
  }
  if (YAHOO_CRYPTO[t]) {
    const c = YAHOO_CRYPTO[t];
    return {
      yahooTicker: t,
      symbol: c.symbol,
      secType: 'CRYPTO',
      exchange: c.exchange,
      currency: c.currency,
      market: c.market,
      lotHint: c.lotHint || 0.0001,
      crypto: true
    };
  }
  if (t.includes('=F') || t.endsWith('-USD')) {
    // Unknown continuous future / crypto pair — leave null (logged at place).
    return null;
  }
  if (t.endsWith('.NS') || t.endsWith('.BO')) {
    if (!ALLOW_NSE) return null;                                      // IB NSE restriction
    return { symbol: t.replace(/\.(NS|BO)$/, ''), secType: 'STK', exchange: 'NSE', currency: 'INR' };
  }
  // SMART routing everywhere (primaryExch pins the listing) — direct routing
  // trips TWS's "higher trade fees" API precaution and orders get discarded.
  if (t.endsWith('.L')) {
    // Yahoo drops punctuation from some LSE symbols. BAE Systems is BA. on
    // LSE/IB; bare BA is Boeing's US symbol and IB rejects BA/LSE/GBP.
    const base = t.replace(/\.L$/, '');
    const ibSymbol = t === 'BA.L' ? 'BA.' : base;
    return { symbol: ibSymbol, localSymbol: t === 'BA.L' ? 'BA.' : undefined, secType: 'STK', exchange: 'SMART', primaryExch: 'LSE', currency: 'GBP', penceQuoted: true, market: 'LSE', yahooTicker: t, bloomberg: bloombergTicker(t) };
  }
  if (t.endsWith('.DE')) return { symbol: t.replace(/\.DE$/, ''), secType: 'STK', exchange: 'SMART', primaryExch: 'IBIS', currency: 'EUR', market: 'XETRA', yahooTicker: t, bloomberg: bloombergTicker(t), listingCountry: 'Germany' };
  if (t.endsWith('.PA')) return { symbol: t.replace(/\.PA$/, ''), secType: 'STK', exchange: 'SMART', primaryExch: 'SBF',  currency: 'EUR', market: 'EURONEXT', yahooTicker: t, bloomberg: bloombergTicker(t), listingCountry: 'France' };
  if (t.endsWith('.AS')) return { symbol: t.replace(/\.AS$/, ''), secType: 'STK', exchange: 'SMART', primaryExch: 'AEB',  currency: 'EUR', market: 'EURONEXT', yahooTicker: t, bloomberg: bloombergTicker(t) };
  if (t.endsWith('.MI')) return { symbol: t.replace(/\.MI$/, ''), secType: 'STK', exchange: 'SMART', primaryExch: 'BVME', currency: 'EUR', market: 'EURONEXT', yahooTicker: t, bloomberg: bloombergTicker(t) };
  if (t.endsWith('.HK')) return { symbol: String(parseInt(t.replace(/\.HK$/, ''), 10)), secType: 'STK', exchange: 'SMART', primaryExch: 'SEHK', currency: 'HKD', lotHint: boardLotHint(t, 100), market: 'HK', yahooTicker: t, bloomberg: bloombergTicker(t) };
  if (t.endsWith('.T'))  return { symbol: t.replace(/\.T$/, ''),  secType: 'STK', exchange: 'SMART', primaryExch: 'TSEJ', currency: 'JPY', lotHint: boardLotHint(t, 100), market: 'JP', yahooTicker: t, bloomberg: bloombergTicker(t) };
  if (t.includes('.'))   return null;                                 // unknown suffix
  // Yahoo uses BRK-B; IB's local symbol is "BRK B". Sending "BRK-B" is error 200.
  const US_SHARE_CLASS = {
    'BRK-B': 'BRK B', 'BRK.B': 'BRK B', BRKB: 'BRK B',
    'BRK-A': 'BRK A', 'BRK.A': 'BRK A', BRKA: 'BRK A',
    'BF-B': 'BF B', 'BF.B': 'BF B'
  };
  const symbol = US_SHARE_CLASS[t] || t;
  return {
    symbol, secType: 'STK', exchange: 'SMART', currency: 'USD',
    primaryExch: 'NYSE', usRth: true, market: 'US', yahooTicker: t
  };
}

function isAuctionEntryStyle(style) {
  return style === 'OPG' || style === 'LMT-OPEN' || style === 'MKT-OPEN';
}

function riskFindingsFingerprint(findings) {
  const list = Array.isArray(findings) ? findings : [];
  return list.map(f => f.fingerprint || (f.code + ':' + f.text)).sort().join('|') || 'ok';
}
function shouldAlertReconFailure(resp) {
  return !!(resp && resp.ok === false && resp.error
    && (!resp.transient || Number(resp.failureMs) >= 3 * 60 * 1000));
}

const MARKET_CLOCKS = Object.freeze({
  US: { timeZone: 'America/New_York', country: 'US', open: 570, close: 960, preOpen: 240, postClose: 1200 },
  JP: { timeZone: 'Asia/Tokyo', country: 'JP', open: 540, close: 900, lunchStart: 690, lunchEnd: 750 },
  HK: { timeZone: 'Asia/Hong_Kong', country: 'HK', open: 570, close: 960, lunchStart: 720, lunchEnd: 780 },
  XETRA: { timeZone: 'Europe/Berlin', country: 'DE', open: 540, close: 1050 },
  EURONEXT: { timeZone: 'Europe/Paris', country: 'FR', open: 540, close: 1050 },
  LSE: { timeZone: 'Europe/London', country: 'GB', open: 480, close: 990 }
});
const holidayCalendars = new Map();
function localClock(nowMs, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date(nowMs));
  const get = type => (parts.find(p => p.type === type) || {}).value;
  return {
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
    weekend: ['Sat', 'Sun'].includes(get('weekday')),
    date: `${get('year')}-${get('month')}-${get('day')}`
  };
}
function isMarketHoliday(clock, country) {
  if (!country) return false;
  try {
    if (!holidayCalendars.has(country)) holidayCalendars.set(country, new Holidays(country));
    return Boolean(holidayCalendars.get(country).isHoliday(new Date(`${clock.date}T12:00:00Z`)));
  } catch (_) { return false; }
}
/** DST-, weekend-, and holiday-aware listing session phase. */
function sessionPhase(contract, nowMs = Date.now()) {
  const d = new Date(nowMs);
  const utcMin = d.getUTCHours() * 60 + d.getUTCMinutes();
  const dow = d.getUTCDay(); // 0=Sun
  const m = contract.market || (contract.usRth ? 'US' : 'OTHER');
  if (m === 'GLOBE' || m === 'CRYPTO') {
    if (dow === 6) return 'closed';
    if (dow === 0 && utcMin < 22 * 60) return 'closed';
    return 'rth';
  }
  const w = MARKET_CLOCKS[m] || MARKET_CLOCKS.XETRA;
  const clock = localClock(nowMs, w.timeZone);
  if (clock.weekend || isMarketHoliday(clock, w.country)) return 'closed';
  const localMin = clock.minutes;
  if (m === 'US') {
    if (localMin >= w.open && localMin < w.close) return 'rth';
    if (localMin >= w.preOpen && localMin < w.open) return 'pre';
    if (localMin >= w.close && localMin < w.postClose) return 'post';
    return 'closed';
  }
  if (m === 'HK' && w.lunchStart != null
    && localMin >= w.lunchStart && localMin < w.lunchEnd) return 'lunch';
  if (m === 'JP' && w.lunchStart != null
    && localMin >= w.lunchStart && localMin < w.lunchEnd) return 'lunch';
  if (localMin >= w.open && localMin < w.close) return 'rth';
  if (localMin < w.open) return 'pre';
  return 'closed';
}

function nextSgtWeekdayMs(fromMs) {
  const recDay = singaporeToDateString(fromMs);
  let t = Number(fromMs) + 12 * 3600 * 1000;
  while (singaporeToDateString(t) === recDay) t += 3600 * 1000;
  for (let i = 0; i < 3; i++) {
    const label = singaporeToDateString(t);
    if (!label.startsWith('Sat') && !label.startsWith('Sun')) return t;
    t += 24 * 3600 * 1000;
  }
  return t;
}

/**
 * Unfilled HK/JP board names keep one extra cash session. A 24h gate from
 * Thursday 06:00 SGT abandons 6098.T at Friday 06:00 — two hours before TSE open.
 */
function asiaUnfilledCarryActive(row, key, nowMs = Date.now()) {
  if (!row || row.closed || row.entryFilled) return false;
  const contract = row.contract || toContract(row.ticker);
  const m = contract && contract.market;
  if (m !== 'JP' && m !== 'HK') return false;
  const recMs = Date.parse(String(key || '').split('|')[2] || '');
  if (!Number.isFinite(recMs)) return false;
  const recDay = singaporeToDateString(recMs);
  const nowDay = singaporeToDateString(nowMs);
  if (nowDay === recDay) return true;
  const nextDay = singaporeToDateString(nextSgtWeekdayMs(recMs));
  if (nowDay !== nextDay) return false;
  const phase = sessionPhase(contract, nowMs);
  if (phase === 'pre' || phase === 'rth' || phase === 'lunch') return true;
  const w = MARKET_CLOCKS[m];
  const localMin = localClock(nowMs, w.timeZone).minutes;
  return localMin < w.open;
}

/** Pinned 6098.T stays live until the parent fills (or 5 days), board drop or not. */
function forceCashOpenActive(row, nowMs = Date.now()) {
  if (!row || row.closed || row.entryFilled) return false;
  if (!isForceCashOpenTicker(row.ticker)) return false;
  const t = Date.parse(row.admittedAt || '');
  if (!Number.isFinite(t)) return true;
  return (Number(nowMs) - t) < 5 * 24 * 3600 * 1000;
}

function keepUnfilledWorking(row, key, nowMs = Date.now()) {
  return asiaUnfilledCarryActive(row, key, nowMs) || forceCashOpenActive(row, nowMs);
}

const REARM_SETUP_FIELDS = [
  'setupId', 'setupTag', 'ledgerNamespace', 'setupAtr', 'setupStopAtr',
  'setupPartial', 'setupTimeStopBars', 'tp2', 'noStop', 'momentumOpen', 'benchmark',
];

function rearmBracketEvent(key, row, src, reason) {
  const source = src && typeof src === 'object' ? src : {};
  const hasSource = Object.keys(source).length > 0;
  const rowTp2 = row && (Number(row.tp2Px) > 0 ? Number(row.tp2Px) : (Number(row.modelTp2) > 0 ? Number(row.modelTp2) : null));
  const fallback = {
    key,
    ticker: row && row.ticker,
    hz: row && row.hz,
    side: row && row.side,
    entry: row && row.entry,
    tp1: row && row.tp1Px,
    tp2: rowTp2,
    sl: row && (Number(row.originalSl) > 0 ? Number(row.originalSl) : row.stopPx),
    entryDate: row && row.admittedAt,
    setupId: row && row.setupId,
    setupTag: row && row.setupTag,
    ledgerNamespace: row && row.ledgerNamespace,
    setupAtr: row && row.setupAtr,
    setupStopAtr: row && row.setupStopAtr,
    setupPartial: row && row.setupPartial === true,
    setupTimeStopBars: row && row.setupTimeStopBars,
    noStop: !!(row && row.momentumNoStop),
    momentumOpen: !!(row && row.momentumNoStop),
    benchmark: row && row.benchmark,
  };
  const base = hasSource ? { ...source } : { ...fallback };
  const contract = (row && row.contract) || (row && row.ticker ? toContract(row.ticker) : null);
  const market = (contract && (contract.market || (contract.usRth ? 'US' : ''))) || '';
  const asia = market === 'HK' || market === 'JP';
  const event = {
    ...base,
    key,
    ticker: (row && row.ticker) || base.ticker,
    hz: (row && row.hz) || base.hz,
    side: (row && row.side) || base.side,
    entry: source.entry != null ? source.entry : (row && row.entry),
    tp1: source.tp1 != null ? source.tp1 : (row && row.tp1Px),
    sl: Number(row && row.originalSl) > 0 ? Number(row.originalSl)
      : (source.sl != null ? source.sl : (row && row.stopPx)),
    trailSl: null,
    entryDate: source.entryDate || source.t || (row && row.admittedAt),
    reason: source.reason || (row && row.userReentry ? 'rearm-model-entry' : base.reason),
    decisionId: source.decisionId || (row && row.decisionId),
    admittedAt: (row && row.admittedAt) || base.admittedAt,
    sector: source.sector || (row && row.sector),
    country: source.country || (row && row.country),
    correlationCluster: source.correlationCluster || (row && row.correlationCluster),
    userReentry: !!((row && row.userReentry) || source.userReentry),
    restoreMustPrint: !!(row && row.restoreMustPrint),
    qtyTotal: Number(row && row.qtyTotal) || base.qtyTotal,
    forceOpg: reason === 'us-pre-handoff-opg' || reason === 'us-pre-park-opg'
      || reason === 'us-pre-unfavorable-to-opg' || reason === 'us-setup-pre-to-open'
      || reason === 'asia-opg-refresh' || reason === 'asia-to-opg',
    usPremarketEntry: !!(row && (row.usPremarketEntry || row.entryStyle === 'LMT-PRE')),
    remainderQty: reason === 'us-setup-pre-to-open' && Number(row && row.qtyFilled) > 0
      ? Math.max(0, Number(row.qtyTotal) - Number(row.qtyFilled)) : undefined,
    positionQty: reason === 'us-setup-pre-to-open' ? Number(row && row.qtyTotal) || undefined : undefined,
    skipChase: (!!((row && row.userReentry) || source.userReentry) && !(row && row.restoreMustPrint))
      || reason === 'us-rth-after-opg' || reason === 'eu-rth-after-opg',
    carryUnfilled: ((asia || market === 'LSE') && row && !row.entryFilled) || forceCashOpenActive(row),
    throughPct: (market === 'LSE' && (reason === 'asia-rth-reprice' || reason === 'asia-rth-retry'
      || reason === 'eu-rth-after-opg' || reason === 'eu-rth-mkt-unfilled'))
      ? LSE_THROUGH_PCT
      : ((reason === 'asia-rth-reprice' || reason === 'asia-rth-retry'
        || reason === 'eu-rth-after-opg' || reason === 'eu-rth-mkt-unfilled') ? 0.02 : undefined),
    prevExtLmt: (market !== 'LSE' && (reason === 'asia-rth-reprice' || reason === 'asia-rth-retry'))
      ? (Number(row && row.extLmt) || 0) : undefined,
    placeExchange: (market === 'LSE' && (reason === 'asia-rth-retry' || reason === 'asia-rth-reprice'
      || reason === 'eu-rth-mkt-unfilled' || reason === 'eu-rth-after-opg'))
      ? nextLseVenue((row && row.placeExchange) || preferredExchange(contract), contract)
      : ((row && row.placeExchange) || undefined),
    t: new Date().toISOString(),
  };
  for (const field of REARM_SETUP_FIELDS) {
    if (event[field] == null && fallback[field] != null) event[field] = fallback[field];
  }
  return event;
}

/** Keep OPG live through the opening auction; do not cancel at the bell. */
const AUCTION_HOLD_MIN = 2;

/** Minutes until US 09:30 ET (DST window in sessionPhase). Negative = already RTH. */
function minutesUntilUsRth(nowMs = Date.now()) {
  return MARKET_CLOCKS.US.open - localClock(nowMs, MARKET_CLOCKS.US.timeZone).minutes;
}

/** Minutes since US 09:30 ET (DST window). Negative = still pre. */
function minutesSinceUsRth(nowMs = Date.now()) {
  return localClock(nowMs, MARKET_CLOCKS.US.timeZone).minutes - MARKET_CLOCKS.US.open;
}

/** Minutes since Xetra / Euronext / LSE cash open (07:00 UTC in summer). */
function minutesSinceEuRth(nowMs = Date.now()) {
  return localClock(nowMs, MARKET_CLOCKS.XETRA.timeZone).minutes - MARKET_CLOCKS.XETRA.open;
}

/** Minutes since TSE / SEHK cash open. */
function minutesSinceMarketRth(market, nowMs = Date.now()) {
  const w = MARKET_CLOCKS[market];
  if (!w) return null;
  return localClock(nowMs, w.timeZone).minutes - w.open;
}

/** Human label for fill/session stamps on the IBKR tab. */
function sessionLabel(phase) {
  return ({
    rth: 'Market', pre: 'Pre-market', post: 'Post-market',
    lunch: 'Lunch', closed: 'After hours'
  })[phase] || phase || '—';
}

/** True when extended-hours quote is at/better than the model entry. */
function premarketFavorable(side, entryPx, quotePx) {
  const e = Number(entryPx);
  const q = Number(quotePx);
  if (!(e > 0) || !(q > 0)) return false;
  const sell = String(side || '').toLowerCase() === 'sell';
  return sell ? q >= e : q <= e;
}

/** Parent styles that were meant to work in US pre/post (LMT-EXT is the real one). */
function isUsExtStyle(style) {
  return style === 'LMT-EXT' || style === 'MKT-EXT';
}

/** Marketable pre/post LMT at the model cap. Rec 224 / pre 222 → LMT 224, which
 *  still fills at ~222. A tight LMT-at-print misses on a 1-tick move. */
function extendedFillLimit(side, entryPx, quotePx, contract) {
  const e = Number(entryPx);
  if (!(e > 0)) return null;
  const sell = String(side || '').toLowerCase() === 'sell';
  return roundPx(e, contract, sell ? 'down' : 'up');
}

/**
 * Parent entry order: MOO / RTH MKT / US extended LMT (price-gated).
 * opts: { side, entryPx, quotePx } — quotePx gates US pre/extended only.
 */
function momentumNoStopEntry(evt) {
  if (!evt || evt.noStop !== true || evt.momentumOpen !== true) return false;
  if (evt.setupId === 'UK_LONG_MOMENTUM' || evt.setupId === 'FRANCE_LONG_MOMENTUM') return true;
  // Incubation books (docs/incubation-tier.md) reuse the no-stop open path.
  const kind = EVIDENCE_SETUPS[evt.setupId]?.kind;
  return EVIDENCE_SETUPS[evt.setupId]?.incubation === true && (kind === 'momentum' || kind === 'tom');
}

function entryChildFlags({ asiaStandalone, momentumNoStop, oneLotRunner, tp1Px, tp2Px, sold, runner }) {
  return {
    stop: !(asiaStandalone || momentumNoStop),
    tp1: !asiaStandalone && !momentumNoStop && !oneLotRunner && tp1Px > 0 && sold > 0,
    tp2: !asiaStandalone && !momentumNoStop && oneLotRunner && tp2Px > 0 && runner > 0,
  };
}

function minutesSinceCashOpen(contract, nowMs = Date.now()) {
  const market = contract && (contract.market || (contract.usRth ? 'US' : null));
  const clock = MARKET_CLOCKS[market];
  if (!clock) return null;
  return localClock(nowMs, clock.timeZone).minutes - clock.open;
}

function parentEntrySpec(contract, action, qty, opts = {}) {
  const phase = opts.phaseOverride || sessionPhase(contract);
  const side = opts.side || (String(action).toUpperCase() === 'SELL' ? 'sell' : 'buy');
  const entryPx = Number(opts.entryPx);
  const quotePx = Number(opts.quotePx);
  if (opts.setupId && phase === 'rth') {
    const since = opts.minutesSinceOpen != null
      ? Number(opts.minutesSinceOpen)
      : minutesSinceCashOpen(contract, opts.nowMs || Date.now());
    if (since > LATE_AFTER_MIN) {
      const openPx = Number(opts.officialOpen);
      if (!(openPx > 0)) {
        return { defer: true, entryStyle: 'DEFER-OFFICIAL-OPEN', action, totalQuantity: qty };
      }
      const sell = side === 'sell';
      const rounded = roundPx(openPx, contract, sell ? 'up' : 'down');
      const lmtPrice = sell ? Math.max(rounded, openPx) : Math.min(rounded, openPx);
      return {
        orderType: 'LMT', action, totalQuantity: qty,
        lmtPrice, tif: 'DAY', outsideRth: false, transmit: true,
        entryStyle: 'LMT-MISSED-OPEN',
      };
    }
  }
  if (opts.momentumOpen && contract && contract.market === 'LSE') {
    const ref = quotePx > 0 ? quotePx : entryPx;
    if (ref > 0) {
      const sell = side === 'sell';
      const raw = sell ? ref * (1 - LSE_THROUGH_PCT) : ref * (1 + LSE_THROUGH_PCT);
      return {
        orderType: 'LMT', action, totalQuantity: qty,
        lmtPrice: roundPx(raw, contract, sell ? 'down' : 'up'),
        tif: 'DAY', outsideRth: ORDER_OUTSIDE_RTH, transmit: true,
        entryStyle: phase === 'rth' ? 'LMT-THROUGH' : 'LMT-OPEN',
      };
    }
  }
  if (opts.momentumOpen && phase !== 'rth' && phase !== 'lunch' && phase !== 'closed') {
    return {
      orderType: 'MKT', action, totalQuantity: qty, tif: 'OPG',
      outsideRth: false, transmit: true, entryStyle: 'OPG-MOMENTUM',
    };
  }
  // Futures / crypto on Globex & PAXOS — MKT while the venue is open.
  if (contract.secType === 'FUT' || contract.secType === 'CRYPTO' || contract.market === 'GLOBE' || contract.market === 'CRYPTO') {
    if (phase === 'closed') {
      return { defer: true, entryStyle: 'DEFER-GLOBE-CLOSED', action, totalQuantity: qty };
    }
    const crypto = contract.secType === 'CRYPTO' || contract.market === 'CRYPTO';
    // PAXOS BUY MKT requires cashQty and tif IOC (IB 10289 / 201). ETH-USD 4 Sep.
    const ref = quotePx > 0 ? quotePx : entryPx;
    const cashQty = crypto && String(action).toUpperCase() === 'BUY' && ref > 0 && qty > 0
      ? Number((qty * ref).toFixed(2))
      : undefined;
    return {
      orderType: 'MKT', action, totalQuantity: qty,
      tif: crypto ? 'IOC' : 'DAY',
      outsideRth: crypto ? false : ORDER_OUTSIDE_RTH,
      transmit: crypto, entryStyle: 'MKT-GLOBE',
      ...(cashQty > 0 ? { cashQty } : {})
    };
  }
  // IB SMART often rejects orderType 'MOO' (error 321). The portable form is
  // MKT + tif OPG (submit to the opening auction).
  if (contract.usRth) {
    // US cash entries print at the 09:30 auction / RTH only. outsideRth on
    // MKT+OPG let FDS fill at 288.72 in Sep 9 pre — above that day's 287.95 high.
    const usCash = false;
    if (opts.usSetupPremarket && isUsSetupBookBuy({
      side: opts.side, setupId: opts.setupId, market: 'US',
    })) {
      const decision = usPremarketParentDecision(opts.nowMs || Date.now());
      if (decision === 'defer') {
        return { defer: true, entryStyle: 'DEFER-US-UNTIL-PRE', action, totalQuantity: qty };
      }
      if (decision === 'limit' && entryPx > 0) {
        return {
          orderType: 'LMT', action, totalQuantity: qty,
          lmtPrice: roundPx(entryPx, contract, side === 'sell' ? 'down' : 'up'),
          tif: 'DAY', outsideRth: true, transmit: true, entryStyle: 'LMT-PRE',
        };
      }
    }
    if (opts.forceOpg && phase === 'pre') {
      return { orderType: 'MKT', action, totalQuantity: qty, tif: 'OPG', outsideRth: usCash, transmit: false, entryStyle: 'OPG' };
    }
    if (phase === 'rth') {
      // Missed pre-market / OPG still working → take the open/RTH print even if
      // it is worse than the model entry. Chase cap only applies to a late first
      // RTH fire (FSLR 248 vs 236.8), not this handoff.
      if (!opts.skipChase && !opts.setupId && entryPx > 0 && quotePx > 0) {
        const sell = side === 'sell';
        const adverseBps = sell
          ? ((entryPx - quotePx) / entryPx) * 10000
          : ((quotePx - entryPx) / entryPx) * 10000;
        if (adverseBps > US_RTH_MAX_CHASE_BPS) {
          return {
            defer: true, entryStyle: 'SKIP-CHASE', action, totalQuantity: qty,
            skipReason: 'us-rth-chase ' + adverseBps.toFixed(0) + 'bps > ' + US_RTH_MAX_CHASE_BPS
          };
        }
      }
      return { orderType: 'MKT', action, totalQuantity: qty, tif: 'DAY', outsideRth: usCash, transmit: false, entryStyle: 'MKT' };
    }
    if (phase === 'pre') {
      // Park at the opening auction. Do not lift in pre/post — those prints
      // sit outside the regular high/low (FDS 288.72 vs RTH high 287.95).
      // forceExt is the only exception (confirmed corrective re-entry).
      if (opts.forceExt && quotePx > 0) {
        return {
          orderType: 'LMT', action, totalQuantity: qty,
          lmtPrice: roundPx(quotePx, contract, side === 'sell' ? 'down' : 'up'),
          tif: 'DAY', outsideRth: ORDER_OUTSIDE_RTH, transmit: false, entryStyle: 'LMT-EXT'
        };
      }
      return { orderType: 'MKT', action, totalQuantity: qty, tif: 'OPG', outsideRth: usCash, transmit: false, entryStyle: 'OPG' };
    }
    // 06:00 SGT board is for the next US cash session. Do not send OPG/LMT
    // overnight — recon places at the next pre (LMT-EXT or OPG).
    return { defer: true, entryStyle: 'DEFER-US-UNTIL-PRE', action, totalQuantity: qty };
  }
  if (phase === 'rth') {
    // TSE does not accept native MKT during continuous trading. IB converts it
    // to a limit at last — delayed last + a transmit:false STP child left 6098
    // sitting unfilled all afternoon. Send a through-limit that transmits now.
    if (contract.market === 'JP') {
      const ref = quotePx > 0 ? quotePx : entryPx;
      if (ref > 0) {
        const sell = side === 'sell';
        const thru = Number(opts.throughPct) > 0 ? Number(opts.throughPct) : 0.02;
        let raw = sell ? ref * (1 - thru) : ref * (1 + thru);
        const prev = Number(opts.prevExtLmt) || 0;
        if (prev > 0) {
          raw = sell ? Math.min(raw, prev * (1 - thru)) : Math.max(raw, prev * (1 + thru));
        }
        return {
          orderType: 'LMT', action, totalQuantity: qty,
          lmtPrice: roundPx(raw, contract, sell ? 'down' : 'up'),
          tif: 'DAY', outsideRth: ORDER_OUTSIDE_RTH, transmit: true, entryStyle: 'LMT-THROUGH'
        };
      }
    }
    // LSE native MKT is converted to a limit at last. Delayed last (SHEL.L
    // stuck at 3482.5 on 8 Sep) leaves the buy unfilled all morning. Through-
    // limit stays close to last (0.5%) — walking 2% tripped IB 2161.
    if (contract.market === 'LSE') {
      const ref = quotePx > 0 ? quotePx : entryPx;
      if (ref > 0) {
        const sell = side === 'sell';
        const thru = Number(opts.throughPct) > 0 ? Number(opts.throughPct) : LSE_THROUGH_PCT;
        const raw = sell ? ref * (1 - thru) : ref * (1 + thru);
        return {
          orderType: 'LMT', action, totalQuantity: qty,
          lmtPrice: roundPx(raw, contract, sell ? 'down' : 'up'),
          tif: 'DAY', outsideRth: ORDER_OUTSIDE_RTH, transmit: true, entryStyle: 'LMT-THROUGH'
        };
      }
    }
    // Late board after the cash open — take market now (HK/EU)
    return { orderType: 'MKT', action, totalQuantity: qty, tif: 'DAY', outsideRth: ORDER_OUTSIDE_RTH, transmit: false, entryStyle: 'MKT' };
  }
  if (phase === 'lunch') {
    // SEHK midday break — do not submit (IB often returns error 200).
    return { defer: true, entryStyle: 'DEFER-LUNCH', action, totalQuantity: qty };
  }
  if (contract.market === 'LSE') {
    // LSE SMART rejects MKT+OPG for some listings (BA/ LN: IB error 201).
    // Queue a DAY limit at the recommendation price for the cash open instead.
    // A buy cannot fill above the model entry; a sell cannot fill below it.
    if (entryPx > 0) {
      return {
        orderType: 'LMT', action, totalQuantity: qty,
        lmtPrice: roundPx(entryPx, contract, side === 'sell' ? 'down' : 'up'),
        tif: 'DAY', outsideRth: ORDER_OUTSIDE_RTH, transmit: false, entryStyle: 'LMT-OPEN'
      };
    }
    return { orderType: 'MKT', action, totalQuantity: qty, tif: 'DAY', outsideRth: ORDER_OUTSIDE_RTH, transmit: false, entryStyle: 'MKT-OPEN' };
  }
  // Pre-open or after previous close → opening auction (EU/UK/Asia).
  // JP parent transmits alone: TSE bag children (STP) never ack, leaving the
  // parent at transmit:false for the whole cash session (6098.T 27 Aug).
  if (contract.market === 'JP') {
    return { orderType: 'MKT', action, totalQuantity: qty, tif: 'OPG', outsideRth: ORDER_OUTSIDE_RTH, transmit: true, entryStyle: 'OPG' };
  }
  return { orderType: 'MKT', action, totalQuantity: qty, tif: 'OPG', outsideRth: ORDER_OUTSIDE_RTH, transmit: false, entryStyle: 'OPG' };
}

function correctiveExtExitSpec(contract, originalSide, qty, quotePx) {
  const action = String(originalSide || '').toLowerCase() === 'sell' ? 'BUY' : 'SELL';
  const px = roundPx(quotePx, contract, action === 'SELL' ? 'down' : 'up');
  if (!(qty > 0) || !(px > 0)) return null;
  return {
    action,
    orderType: 'LMT',
    totalQuantity: qty,
    lmtPrice: px,
    tif: 'DAY',
    outsideRth: ORDER_OUTSIDE_RTH,
    transmit: true
  };
}

// ── FX sizing ────────────────────────────────────────────────────────────────
// Convert the contract currency to USD for NLV/stop-risk sizing.
const FX_SYMBOLS = { JPY: 'USDJPY=X', HKD: 'USDHKD=X', INR: 'USDINR=X', EUR: 'EURUSD=X', GBP: 'GBPUSD=X' };
const _fxCache = { at: 0, rates: {} };
async function usdToCurrency(ccy) {
  if (!ccy || ccy === 'USD') return 1;
  if (Date.now() - _fxCache.at > 3600 * 1000) {
    try {
      const syms = Object.values(FX_SYMBOLS).join(',');
      const j = await fetchJson('/api/prices?symbols=' + encodeURIComponent(syms));
      const px = {};
      for (const [k, v] of Object.entries(j || {})) px[k] = Number(v && (v.price ?? v.regularMarketPrice ?? v)) || null;
      _fxCache.rates = px;
      _fxCache.at = Date.now();
    } catch (e) { log('FX fetch failed (sizing falls back to 1:1):', e.message); }
  }
  const r = _fxCache.rates || {};
  switch (ccy) {
    case 'JPY': return r['USDJPY=X'] || 150;
    case 'HKD': return r['USDHKD=X'] || 7.8;
    case 'INR': return r['USDINR=X'] || 84;
    case 'EUR': return r['EURUSD=X'] ? 1 / r['EURUSD=X'] : 0.92;
    case 'GBP': return r['GBPUSD=X'] ? 1 / r['GBPUSD=X'] : 0.78;
    default: return 1;
  }
}

/** Whole-share / contract / crypto-qty split of the FX-adjusted notional. */
async function shareSplit(entry, contract, lotOverride, riskInput = {}) {
  const e = Number(entry);
  if (!(e > 0)) return { total: 0, sold: 0, runner: 0 };
  const lot = Math.max(Number(lotOverride || contract.lotHint) || 1, contract.secType === 'CRYPTO' ? 1e-8 : 1);
  const localPerUsd = await usdToCurrency(contract.currency);
  const penceScale = contract.penceQuoted ? 100 : 1;
  const normalizedEntry = e / penceScale;
  const normalizedStop = Number(riskInput.stop) / penceScale;
  const sizing = calculateRiskSize({
    nlv: riskInput.nlv,
    entry: normalizedEntry,
    stop: normalizedStop,
    fxToUsd: 1 / localPerUsd,
    multiplier: contract.secType === 'FUT' ? Number(contract.multiplier) || 1 : 1,
    lot: contract.secType === 'CRYPTO' ? (lot > 0 && lot < 1 ? lot : 0.0001) : lot,
    allowFractional: contract.secType === 'CRYPTO',
    secType: contract.secType,
    advShares: riskInput.advShares,
    spreadBps: riskInput.spreadBps,
    drawdownPct: riskInput.drawdownPct,
    capitalScale: riskInput.capitalScale,
    ticketScale: liveTicketScale(),
    allowMinLot: riskInput.allowMinLot === true,
    ticketNotionalUsd: riskInput.ticketNotionalUsd,
    setupBook: riskInput.setupBook === true,
    netLiquidityAvailable: riskInput.netLiquidityAvailable,
    liquidityFloorPct: riskInput.liquidityFloorPct,
    maxNotionalUsd: (contract.secType === 'FUT' || contract.secType === 'CRYPTO')
      ? INSTRUMENT_NOTIONAL_USD * liveTicketScale() : undefined
  });
  if (!sizing.eligible) {
    log('risk sizing rejected', contract.symbol, sizing.reason,
      'NLV=' + (Number(riskInput.nlv) || 0), 'entry=' + e, 'stop=' + riskInput.stop);
    return { total: 0, sold: 0, runner: 0, risk: sizing };
  }
  if (sizing.bindingLimit === 'min-lot-liquidity') {
    log('risk sizing 1-lot override (liquidity still above 20% NLV)', contract.symbol,
      sizing.reason, 'qty=' + sizing.quantity, 'notionalUsd=' + sizing.notionalUsd,
      'stopRiskUsd=' + sizing.stopRiskUsd);
  }
  let total = sizing.quantity;
  if (contract.secType === 'STK' && sizing.bindingLimit !== 'min-lot-liquidity') {
    const bumped = maybeTwoLotTotal({
      total, lot, nlv: riskInput.nlv, entry: normalizedEntry,
      fxToUsd: 1 / localPerUsd,
      multiplier: contract.secType === 'FUT' ? Number(contract.multiplier) || 1 : 1,
      maxPositionPct: RISK_SIZING_LIMITS.maxPositionPct * liveTicketScale(),
      secType: contract.secType
    });
    if (bumped > total) {
      log('size bump to 2 lots for TP1 split', contract.symbol, total, '→', bumped);
      total = bumped;
    }
  }
  const sold = tp1OrderQty(total, lot);
  return { total, sold, runner: total - sold, risk: sizing };
}

function hkTickSize(px) {
  const a = Math.abs(Number(px) || 0);
  if (a < 0.25) return 0.001;
  if (a < 0.5) return 0.005;
  if (a < 10) return 0.01;
  if (a < 20) return 0.02;
  if (a < 100) return 0.05;
  if (a < 200) return 0.1;
  if (a < 500) return 0.2;
  if (a < 1000) return 0.5;
  if (a < 2000) return 1;
  return 2;
}

/** LSE SETS pence bands — 666.1 was IB error 110 (band tick is 0.5).
 *  SGRO 859.5 also 110: IB uses 1p on the 500–1000 band for this name. */
function lseTickSize(px) {
  const a = Math.abs(Number(px) || 0);
  if (a < 10) return 0.01;
  if (a < 50) return 0.05;
  if (a < 100) return 0.1;
  if (a < 500) return 0.1;
  if (a < 1000) return 1;
  if (a < 5000) return 1;
  return 5;
}

/** TSE yen ticks (post-2023 table). 6098 @17155 lives on the 10-yen band. */
function jpTickSize(px) {
  const a = Math.abs(Number(px) || 0);
  if (a < 1000) return 1;
  if (a < 5000) return 5;
  if (a < 10000) return 5;
  if (a < 30000) return 10;
  if (a < 50000) return 50;
  return 100;
}

/** Xetra / Euronext cash ticks (MiFID-style). 53.41 was IB error 110.
 *  SAP 124.35 was 110: liquid 100–200 names tick 0.02, not 0.05. */
function xetraTickSize(px) {
  const a = Math.abs(Number(px) || 0);
  if (a < 1) return 0.001;
  if (a < 2) return 0.002;
  if (a < 5) return 0.005;
  if (a < 10) return 0.01;
  if (a < 20) return 0.01;
  if (a < 50) return 0.01;
  if (a < 100) return 0.02;
  if (a < 200) return 0.02;
  if (a < 500) return 0.1;
  return 0.5;
}

/** Round to exchange tick. HK uses SEHK price bands; others keep legacy steps.
 *  dir: 'up' | 'down' | undefined (nearest) — use up/down for stop/TP validity. */
function roundPx(x, contract, dir) {
  const n = Number(x);
  if (!Number.isFinite(n)) return n;
  if (contract && (contract.secType === 'FUT' || contract.tick > 0)) {
    const tick = Number(contract.tick) || 0.01;
    const dp = tick >= 1 ? 0 : Math.min(8, (String(tick).split('.')[1] || '').length);
    let stepped;
    if (dir === 'down') stepped = Math.floor(n / tick + 1e-12) * tick;
    else if (dir === 'up') stepped = Math.ceil(n / tick - 1e-12) * tick;
    else stepped = Math.round(n / tick) * tick;
    return +stepped.toFixed(dp);
  }
  if (contract && contract.market === 'HK') {
    const tick = hkTickSize(n);
    const dp = tick >= 1 ? 0 : (String(tick).split('.')[1] || '').length;
    let stepped;
    if (dir === 'down') stepped = Math.floor(n / tick + 1e-9) * tick;
    else if (dir === 'up') stepped = Math.ceil(n / tick - 1e-9) * tick;
    else stepped = Math.round(n / tick) * tick;
    return +stepped.toFixed(dp);
  }
  if (contract && (contract.market === 'LSE' || contract.penceQuoted)) {
    const tick = lseTickSize(n);
    const dp = tick >= 1 ? 0 : (String(tick).split('.')[1] || '').length;
    let stepped;
    if (dir === 'down') stepped = Math.floor(n / tick + 1e-9) * tick;
    else if (dir === 'up') stepped = Math.ceil(n / tick - 1e-9) * tick;
    else stepped = Math.round(n / tick) * tick;
    return +stepped.toFixed(dp);
  }
  if (contract && (contract.market === 'JP' || contract.currency === 'JPY')) {
    const tick = jpTickSize(n);
    const dp = tick >= 1 ? 0 : (String(tick).split('.')[1] || '').length;
    let stepped;
    if (dir === 'down') stepped = Math.floor(n / tick + 1e-9) * tick;
    else if (dir === 'up') stepped = Math.ceil(n / tick - 1e-9) * tick;
    else stepped = Math.round(n / tick) * tick;
    return +stepped.toFixed(dp);
  }
  if (contract && (contract.market === 'XETRA' || contract.market === 'EURONEXT' || contract.currency === 'EUR')) {
    const tick = xetraTickSize(n);
    const dp = tick >= 1 ? 0 : Math.min(8, (String(tick).split('.')[1] || '').length);
    let stepped;
    if (dir === 'down') stepped = Math.floor(n / tick + 1e-9) * tick;
    else if (dir === 'up') stepped = Math.ceil(n / tick - 1e-9) * tick;
    else stepped = Math.round(n / tick) * tick;
    return +stepped.toFixed(dp);
  }
  const tick = n >= 1000 ? 1 : n >= 100 ? 0.1 : 0.01;
  const dp = tick >= 1 ? 0 : (String(tick).split('.')[1] || '').length;
  let stepped;
  if (dir === 'down') stepped = Math.floor(n / tick + 1e-12) * tick;
  else if (dir === 'up') stepped = Math.ceil(n / tick - 1e-12) * tick;
  else stepped = Math.round(n / tick) * tick;
  return +stepped.toFixed(dp);
}

/**
 * Build a placeable IB contract from a position snapshot.
 * Position events often omit primaryExch; SMART + bare "6690" then returns
 * error 200 (no security definition). Pin the listing exchange from currency.
 */
/** Attach market/usRth so sessionPhase does not fall through to XETRA for US names. */
function enrichSessionMeta(c) {
  if (!c) return c;
  if (c.secType === 'FUT' || c.market === 'GLOBE') {
    c.market = 'GLOBE';
    c.usRth = false;
    return c;
  }
  if (c.secType === 'CRYPTO' || c.market === 'CRYPTO') {
    c.market = 'CRYPTO';
    c.usRth = false;
    return c;
  }
  const ccy = String(c.currency || '');
  if (ccy === 'USD' || c.usRth) {
    c.usRth = true;
    c.market = 'US';
  } else if (ccy === 'HKD') c.market = 'HK';
  else if (ccy === 'JPY') c.market = 'JP';
  else if (ccy === 'GBP') c.market = 'LSE';
  else if (ccy === 'EUR') {
    const suf = yahooSuffixFromIbPrimary(c.primaryExch);
    c.market = (suf === '.PA' || suf === '.AS' || suf === '.MI') ? 'EURONEXT' : 'XETRA';
  }
  return c;
}

function orderContractFromPos(c) {
  if (!c) return null;
  if (c.secType === 'FUT') {
    const out = {
      secType: 'FUT',
      symbol: String(c.symbol || ''),
      exchange: c.exchange || 'COMEX',
      currency: c.currency || 'USD',
      lastTradeDateOrContractMonth: c.lastTradeDateOrContractMonth,
      multiplier: c.multiplier != null ? String(c.multiplier) : undefined,
      tradingClass: c.tradingClass || undefined,
      localSymbol: c.localSymbol || undefined
    };
    const conId = Number(c.conId);
    if (conId > 0) out.conId = conId;
    return enrichSessionMeta(Object.assign({}, c, out));
  }
  if (c.secType === 'CRYPTO') {
    const out = {
      secType: 'CRYPTO',
      symbol: String(c.symbol || ''),
      exchange: c.exchange || 'PAXOS',
      currency: c.currency || 'USD'
    };
    const conId = Number(c.conId);
    if (conId > 0) out.conId = conId;
    return enrichSessionMeta(Object.assign({}, c, out));
  }
  const out = {
    secType: c.secType || 'STK',
    exchange: preferredExchange(c),
    currency: c.currency || 'USD'
  };
  const conId = Number(c.conId);
  if (conId > 0) out.conId = conId;
  if (c.symbol != null && c.symbol !== '') out.symbol = String(c.symbol);
  const ls = ibLocalSymbol(c.localSymbol);
  if (ls) out.localSymbol = ls;
  if (c.primaryExch) {
    out.primaryExch = c.primaryExch;
  } else if (out.currency === 'HKD') {
    out.primaryExch = 'SEHK';
  } else if (out.currency === 'JPY') {
    out.primaryExch = 'TSEJ';
  } else if (out.currency === 'EUR') {
    // Never invent IBIS (GY / .DE). A French listing (FP / .PA) with omitted
    // primaryExch would be remapped onto Xetra. conId is enough for IB.
    if (!(conId > 0)) out.primaryExch = 'IBIS';
  } else if (out.currency === 'GBP') {
    out.primaryExch = 'LSE';
  } else if (out.currency === 'USD') {
    out.primaryExch = 'NASDAQ';
  }
  return enrichSessionMeta(out);
}

/** Placeable IB contract object for placeOrder. */
function placeableContract(contract, exchangeOverride) {
  if (!contract) return null;
  if (contract.secType === 'FUT') {
    const oc = {
      symbol: String(contract.symbol),
      secType: 'FUT',
      exchange: contract.exchange || 'COMEX',
      currency: contract.currency || 'USD',
      lastTradeDateOrContractMonth: contract.lastTradeDateOrContractMonth,
      multiplier: contract.multiplier != null ? String(contract.multiplier) : undefined
    };
    if (contract.conId > 0) oc.conId = Number(contract.conId);
    if (contract.localSymbol) oc.localSymbol = String(contract.localSymbol);
    if (contract.tradingClass) oc.tradingClass = String(contract.tradingClass);
    return oc;
  }
  if (contract.secType === 'CRYPTO') {
    const oc = {
      symbol: String(contract.symbol),
      secType: 'CRYPTO',
      exchange: contract.exchange || 'PAXOS',
      currency: contract.currency || 'USD'
    };
    if (contract.conId > 0) oc.conId = Number(contract.conId);
    return oc;
  }
  return placeableStkContract(contract, exchangeOverride);
}

// ── Main ─────────────────────────────────────────────────────────────────────
function absorbOneOffInbox(state) {
  const inbox = path.join(__dirname, 'one-off-inbox.json');
  if (!fs.existsSync(inbox)) return;
  let body;
  try { body = JSON.parse(fs.readFileSync(inbox, 'utf8')); }
  catch (e) { log('one-off inbox unreadable', e.message); return; }
  const reports = Array.isArray(body && body.reports) ? body.reports : [];
  if (!reports.length) return;
  state.pendingReports = state.pendingReports || [];
  const have = new Set(state.pendingReports.map(r => String(r && r.execId || '')));
  let n = 0;
  for (const r of reports) {
    const id = String(r && r.execId || '');
    if (!id || have.has(id)) continue;
    state.pendingReports.push(r);
    have.add(id);
    n++;
  }
  if (n) {
    saveState(state);
    log('one-off inbox queued', n, 'fill(s) for the ledger');
  }
}

async function main() {
  const state = loadState();
  absorbOneOffInbox(state);
  for (const job of queuedJobs(loadCoverQueue(COVER_QUEUE_FILE))) {
    log('cover queue', job.status, job.ticker, job.action, job.qty, job.session,
      'avgCostBefore=' + job.avgCostBefore, job.avgCostCcy || '',
      job.orderId ? ('oid=' + job.orderId) : 'oid=(not sent)');
  }
  log(`Bridge start | AlphaSignal=${BASE} | IB=${HOST}:${PORT} clientId=${CLIENT_ID} | execPool=${EXEC_POOL_SIZE} from ${EXEC_POOL_START} | dryRun=${DRY} | outsideRth=${ORDER_OUTSIDE_RTH} | risk/trade=${(RISK_SIZING_LIMITS.riskPct * 100).toFixed(2)}% NLV`);
  log(`SETUP_BOOK_ENABLED=${process.env.SETUP_BOOK_ENABLED === '1' ? '1' : '0'} SETUP_BOOK_PAPER_EXECUTION=${SETUP_BOOK_PAPER_EXECUTION ? '1' : '0'} role=${LIVE_ROLE ? 'live' : 'paper'} account=${ACCOUNT || '(unset)'}`);
  log(`Reconcile every ${(SWEEP_MS / 60000).toFixed(0)}m | Telegram alerts=${telegramConfigured() ? 'ON' : 'OFF (set TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID)'}`
    + (telegramConfigured() && EOD_ALERTS ? ' | EOD summary after US post-close' : ''));
  if (!state.alertMeta || typeof state.alertMeta !== 'object') {
    state.alertMeta = { lastFp: '', lastAt: 0, lastHadIssues: false, eodSentDay: '' };
  }

  let ib = null;
  let EventName = null;
  let nextOrderId = 1;
  const execSlots = [];
  let execRr = 0;
  let activeClientId = CLIENT_ID;
  if (!state.orderClients || typeof state.orderClients !== 'object') state.orderClients = {};
  const orderFills = {}; // orderId -> filled qty (from orderStatus) — LOST on restart
  const orderAvgFill = new Map(); // orderId -> { avgFillPrice, lastFillPrice, filled }
  const lastOrderStatusLog = new Map(); // orderId -> last logged status|filled|remaining
  // Live positions from IB (survives restarts, unlike orderFills). Keyed
  // "SYMBOL|CCY" -> { pos, contract }. Populated by the reqPositions subscription.
  const posMap = new Map();
  const pendingOrders = new Map(); // orderId → { contract, order, label, exchange, retried }
  const unknownOrderIds = new Set(); // IB 10147 — gone, do not keep cancelling
  let positionsReady = false; // set once IB's initial position snapshot lands
  let forceReconcile = false; // set on positionEnd so Asia re-arms don't wait 5m
  let lastLiveStops = [];
  let lastLiveBrackets = [];
  let lastWorkingOrders = [];
  const _seedBlocked = new Set(); // tickers/keys that failed portfolio risk this session
  const posKeyOf = c => {
    if (!c) return '';
    if (c.secType === 'FUT') {
      const digits = String(c.lastTradeDateOrContractMonth || '').replace(/\D/g, '');
      const month = digits.length >= 6 ? digits.slice(0, 6) : (digits || 'FUT');
      return `${String(c.symbol).toUpperCase()}|${month}|${c.currency || 'USD'}`;
    }
    if (c.secType === 'CRYPTO') {
      return `${String(c.symbol).toUpperCase()}|CRYPTO|${c.currency || 'USD'}`;
    }
    return `${String(c.symbol).toUpperCase()}|${c.currency}`;
  };
  function heldForContract(contract) {
    if (!contract) return null;
    const direct = posMap.get(posKeyOf(contract));
    if (direct) return direct;
    const cid = Number(contract.conId);
    if (cid > 0) {
      for (const v of posMap.values()) {
        if (v && v.contract && Number(v.contract.conId) === cid) return v;
      }
    }
    if (contract.secType === 'FUT') {
      const wantY = ibFutSymbolToYahoo(contract.symbol) || String(contract.yahooTicker || '').toUpperCase();
      const ccy = contract.currency || 'USD';
      for (const v of posMap.values()) {
        const c = v && v.contract;
        if (!c || c.secType !== 'FUT') continue;
        if ((c.currency || 'USD') !== ccy) continue;
        if (String(c.symbol || '').toUpperCase() === String(contract.symbol || '').toUpperCase()) return v;
        const haveY = ibFutSymbolToYahoo(c.symbol) || String(c.yahooTicker || '').toUpperCase();
        if (wantY && haveY && wantY === haveY) return v;
      }
    }
    return null;
  }

  // User restore: buy the lot back. Do not invent size.
  const USER_REQUESTED_RESTORES = [
    {
      key: 'SNDK|short|Tue Aug 25 2026', qty: 7,
      entry: 1493.12, sl: 1373.67, tp1: 1660.29
    },
    {
      key: 'PLTR|short|Tue Aug 25 2026', qty: 66,
      entry: 175.89, sl: 164.71, tp1: 189.72
    },
    {
      // 10 Sep restart ghost-flattened Sony while IB was already flat.
      // Remaining live lot was 700. Park OPG for the next TSE cash open.
      // Rebase SL/TP off the re-entry print — old 3625 is through today's 3640.
      key: '6758.T|short|Mon Sep 07 2026', qty: 700,
      entry: 3768, sl: 3625, tp1: 3935, tp2: 4000,
      modelEntry: 3768, modelSl: 3625, modelTp1: 3935, modelTp2: 4000,
      reentryPx: 3640, rebaseOnReentry: true,
      market: 'JP', restoreMustPrint: true,
      reason: 'ghost-flat-restore-2026-09-10'
    }
  ];
  function restoreRefPx(ticker, spec) {
    for (const md of mktById.values()) {
      if (!md || md.ticker !== ticker) continue;
      const px = (md.last > 0 ? md.last : null) || (md.close > 0 ? md.close : null);
      if (px > 0) return Number(px);
    }
    return Number(spec.reentryPx) || Number(spec.entry) || 0;
  }
  function applyRestoreExitLevels(row, spec, ticker) {
    const modelEntry = Number(spec.modelEntry || spec.entry);
    const modelSl = Number(spec.modelSl || spec.sl);
    const modelTp1 = Number(spec.modelTp1 || spec.tp1);
    const modelTp2 = Number(spec.modelTp2 || spec.tp2 || 0);
    row.modelEntry = modelEntry;
    row.modelSl = modelSl;
    row.modelTp1 = modelTp1;
    if (modelTp2 > 0) row.modelTp2 = modelTp2;
    const refPx = restoreRefPx(ticker, spec);
    const c = row.contract;
    const isSell = row.side === 'sell';
    if (spec.rebaseOnReentry && modelEntry > 0 && refPx > 0) {
      const planned = rebaseExitsFromFill({
        modelEntry, modelTp1, modelSl, modelTp2, fillPx: refPx
      });
      if (planned) {
        row.entry = planned.fillPx;
        if (planned.sl > 0) {
          row.stopPx = c ? roundPx(planned.sl, c, isSell ? 'up' : 'down') : planned.sl;
          row.originalSl = row.stopPx;
        }
        if (planned.tp1 > 0) {
          row.tp1Px = c ? roundPx(planned.tp1, c, isSell ? 'down' : 'up') : planned.tp1;
        }
        if (planned.tp2 > 0) {
          row.tp2Px = c ? roundPx(planned.tp2, c) : planned.tp2;
        }
        return;
      }
    }
    row.entry = spec.entry;
    row.stopPx = spec.sl;
    row.originalSl = spec.sl;
    row.tp1Px = spec.tp1;
    if (Number(spec.tp2) > 0) row.tp2Px = spec.tp2;
  }
  function applyUserRequestedRestores() {
    let n = 0;
    for (const spec of USER_REQUESTED_RESTORES) {
      const [ticker, hz] = spec.key.split('|');
      let row = state.byKey[spec.key];
      if (row && row.entryFilled && !row.closed) continue;
      const contract = (row && row.contract) || toContract(ticker);
      const held = contract ? heldForContract(contract) : null;
      const posInDir = held ? ((row && row.side === 'sell') ? -held.pos : held.pos) : 0;
      if (posInDir > 0) continue;
      if (row && row.userReentry && !row.closed && !row.entryFilled) {
        if (spec.rebaseOnReentry) {
          applyRestoreExitLevels(row, spec, ticker);
          row.restoreMustPrint = spec.restoreMustPrint === true;
          row.updated = new Date().toISOString();
          n++;
          logOnce('restore-exits-' + spec.key, 'USER RESTORE: re-entry exits', spec.key,
            'ref', row.entry, 'sl', row.stopPx, 'tp1', row.tp1Px,
            'tp2', row.tp2Px, 'model', row.modelEntry);
        }
        continue;
      }
      if (!row) {
        row = { ticker, hz: hz || 'short', side: 'buy', contract };
        state.byKey[spec.key] = row;
      }
      const asia = spec.market === 'JP' || spec.market === 'HK'
        || (contract && (contract.market === 'JP' || contract.market === 'HK'));
      row.closed = false;
      row.deferred = !asia;
      row.entryFilled = false;
      row.tp1Done = false;
      row.userReentry = true;
      row.restoreMustPrint = spec.restoreMustPrint === true;
      row.parentId = null;
      row.stopId = null;
      row.tp1Id = null;
      row.tp2Id = null;
      row.entryStyle = asia ? 'OPG' : 'DEFER-US-UNTIL-PRE';
      applyRestoreExitLevels(row, spec, ticker);
      row.qtyTotal = spec.qty;
      row.qtySold = 0;
      row.qtyRunner = spec.qty;
      if (row.errorTrade) delete row.errorTrade;
      if (row.flatReason) delete row.flatReason;
      row.userRestoreReason = spec.reason || 'illegal-tsl-restore-2026-09-03';
      row.updated = new Date().toISOString();
      n++;
      log('USER RESTORE: deferred re-entry', spec.key, 'qty', spec.qty,
        'sl', row.stopPx, 'tp1', row.tp1Px,
        asia ? 'OPG-next-Asia-open' : 'US-pre');
    }
    if (n) saveState(state);
    return n;
  }
  const _flattenTried = new Map(); // pk -> last reconcile-flatten attempt ts
  const _orphanFlattenedConIds = new Set(); // conIds we sold as "IB-only orphan"
  // Persist debounce across restarts (in-memory Map was resetting to 1/2 every boot).
  if (!state.unauthStreak || typeof state.unauthStreak !== 'object') state.unauthStreak = {};
  const _cancelWaiters = new Map(); // orderId -> { resolve, timer }
  const _bridgeCancelRequestedAt = new Map(); // orderId -> monotonic-ish timestamp
  const portfolioAvgCost = new Map(); // normalized yahoo -> averageCost from IB
  const lotCache = new Map(); // posKey -> board lot
  let nextDetailsId = 900000;
  let nextExecHistId = 910000;
  let nextPnlReqId = 880001;
  // Paper account cash / equity from IB (updateAccountValue + reqPnL).
  const accountSnap = {
    account: ACCOUNT || '',
    currency: 'USD',
    at: null,
    netLiquidation: null,
    availableFunds: null,
    buyingPower: null,
    totalCashValue: null,
    previousDayEquity: null,
    startingBalance: null,
    equityWithLoan: null,
    grossPositionValue: null,
    excessLiquidity: null,
    lookAheadAvailableFunds: null,
    lookAheadExcessLiquidity: null,
    summaryAt: null,
    realizedPnl: null,
    unrealizedPnl: null,
    dailyPnl: null,
    accruedCash: null,
    accruedDividend: null,
    dividendReceivable: null,
    initMarginReq: null,
    maintMarginReq: null,
    fullInitMarginReq: null,
    fullMaintMarginReq: null,
    cushion: null,
    marginsUsed: null
  };
  const commissionByExec = new Map(); // execId -> { commission, currency, realizedPNL }
  const postedCommissionExecIds = new Set();
  // Durable charge/dividend events queued for AlphaSignal (ibkr_charges.jsonl).
  if (!Array.isArray(state.pendingCharges)) state.pendingCharges = [];
  const _lastChargeVal = Object.create(null); // tag -> last numeric value
  /** Queue a ledger line when AccruedDividend / receivable move.
   *  AccruedCash is an account-level IB tag (interest / borrow). Reconnects
   *  flip BASE vs USD and spam ±$300 Δ rows that are not per-equity fees —
   *  never queue those. Live AccruedCash is shown from the account snapshot. */
  function noteChargeMove(type, label, value, currency, signHint) {
    if (type === 'accrued_cash') return;
    const n = Number(value);
    if (!Number.isFinite(n)) return;
    const key = type;
    const prev = _lastChargeVal[key];
    // First observation: seed only (balances already shown via account snapshot).
    if (prev == null) {
      _lastChargeVal[key] = n;
      return;
    }
    const delta = +(n - prev).toFixed(6);
    _lastChargeVal[key] = n;
    if (Math.abs(delta) < 1e-6) return;
    if ((type === 'dividend' || type === 'dividend_receivable') && Math.abs(delta) < 0.05) return;
    const isIncome = type === 'dividend' || type === 'dividend_receivable'
      || (signHint === 'income');
    state.pendingCharges = state.pendingCharges || [];
    state.pendingCharges.push({
      id: (ACCOUNT || 'acct') + '-' + type + '-' + Date.now() + '-' + Math.abs(delta).toFixed(4),
      type,
      label: label + ' (Δ)',
      amount: delta,
      currency: currency || 'USD',
      income: !!isIncome,
      accountLevel: false,
      account: ACCOUNT || '',
      time: new Date().toISOString()
    });
    saveState(state);
    log('charge event', type, delta, currency || 'USD');
  }
  function takePendingCharges() {
    const raw = Array.isArray(state.pendingCharges) ? state.pendingCharges.slice() : [];
    const batch = raw.filter(c => !/accrued_cash/i.test(String(c && c.type || '')));
    if (!raw.length) return [];
    state.pendingCharges = [];
    saveState(state);
    return batch;
  }
  function restorePendingCharges(batch) {
    if (!Array.isArray(batch) || !batch.length) return;
    state.pendingCharges = (state.pendingCharges || []).concat(batch);
    saveState(state);
  }
  // Live IBKR market data for MTM (posted to AlphaSignal every ~10s).
  const mktById = new Map(); // reqId -> { ticker, last, bid, ask, close }
  const mktSubscribed = new Set(); // AlphaSignal ticker already subscribed
  // Account portfolio marks from IB (same marks TWS shows) — does NOT need a
  // separate live market-data stream (avoids error 10197 competing session).
  const portfolioMarks = new Map(); // yahooTicker -> { price, at, unrealizedPNL }
  let nextMktId = 1;
  /** Active reqExecutions id → buffer historical execs for exit recovery. */
  let _execHistReqId = null;
  let _execHistBuf = [];
  let lastExecRecoverAt = 0;

  function slotByClientId(clientId) {
    const cid = Number(clientId);
    return execSlots.find(s => s && s.clientId === cid) || null;
  }
  function pickExecSlot() {
    return pickLeastBusy(execSlots, execRr++, { workersOnly: true })
      || slotByClientId(activeClientId) || execSlots[0] || null;
  }
  function nid(clientId) {
    const slot = (clientId != null ? slotByClientId(clientId) : null) || pickExecSlot();
    if (slot) {
      const id = slot.nextOrderId++;
      rememberOrderClient(state.orderClients, id, slot.clientId);
      return id;
    }
    const id = nextOrderId++;
    rememberOrderClient(state.orderClients, id, activeClientId);
    return id;
  }
  function nidForRow(row) {
    return nid(row && (row.placeClientId || row.parentClientId));
  }
  function apiForOrderId(orderId) {
    const row = rowOwningOrder(state.byKey, orderId);
    const cid = clientForOrder(orderId, {
      orderClients: state.orderClients, row, managerId: activeClientId
    });
    const slot = slotByClientId(cid);
    if (slot && slot.api) return slot.api;
    // Do not silently place/cancel on the manager. Worker and pre-pool
    // clients (17/19/21) own live STPs; manager placeOrder is IB 103.
    if (cid === activeClientId || !(cid > 0)) return ib;
    return null;
  }
  async function connectExecSlot(cid, opts = {}) {
    const existing = slotByClientId(cid);
    if (existing && existing.ready && existing.api) return existing;
    if (!(cid > 0) || cid === activeClientId) return slotByClientId(activeClientId);
    const { createIbClient } = require('./ib-client');
    const api = createIbClient({ host: HOST, port: PORT, clientId: cid });
    for (const ev of [EventName.error, EventName.orderStatus, EventName.execDetails]) {
      for (const fn of ib.listeners(ev)) api.on(ev, fn);
    }
    let workerReady = false;
    api.on(EventName.disconnected, () => {
      const slot = slotByClientId(cid);
      if (slot) slot.ready = false;
      if (workerReady) log((opts.orphan ? 'orphan owner' : 'exec worker') + ' disconnected', cid);
    });
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('connect timeout')), 12000);
      api.once(EventName.connected, () => { clearTimeout(t); resolve(); });
      api.connect();
    });
    const ibNext = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('nextValidId timeout')), 12000);
      api.once(EventName.nextValidId, id => { clearTimeout(t); resolve(Number(id) || 1); });
      api.reqIds();
    });
    workerReady = true;
    const startId = orderIdFloor(cid, ibNext);
    const slot = {
      clientId: cid, api, nextOrderId: startId, ready: true, inflight: 0,
      manager: false, orphan: !!opts.orphan
    };
    const idx = execSlots.findIndex(s => s && s.clientId === cid);
    if (idx >= 0) execSlots[idx] = slot;
    else execSlots.push(slot);
    log(opts.orphan ? 'orphan owner connected' : 'exec worker connected', cid, 'orderId=', startId);
    return slot;
  }
  const _orphanConnectInflight = new Map();
  async function ensureOwnerSlot(clientId) {
    const cid = Number(clientId);
    if (!(cid > 0)) return null;
    const have = slotByClientId(cid);
    if (have && have.ready && have.api) return have;
    if (cid === activeClientId) return slotByClientId(activeClientId);
    if (_orphanConnectInflight.has(cid)) return _orphanConnectInflight.get(cid);
    const p = connectExecSlot(cid, { orphan: true }).catch(e => {
      log('orphan owner skipped', cid, e.message);
      return null;
    }).finally(() => { _orphanConnectInflight.delete(cid); });
    _orphanConnectInflight.set(cid, p);
    return p;
  }
  function bumpInflight(clientId, delta) {
    const slot = slotByClientId(clientId);
    if (slot) slot.inflight = Math.max(0, (Number(slot.inflight) || 0) + delta);
  }
  function releasePending(orderId) {
    const pending = pendingOrders.get(Number(orderId));
    if (pending && pending.clientId) bumpInflight(pending.clientId, -1);
    pendingOrders.delete(Number(orderId));
  }

  function ibSignedQtyForYahoo(ticker) {
    const aliases = yahooAliases(ticker);
    let total = 0;
    for (const [, { pos, contract }] of posMap) {
      const y = normalizeYahooTicker(yahooFromContract(contract) || '');
      if (!y) continue;
      if (aliases.has(y)) total += Number(pos) || 0;
    }
    return total;
  }

  function tzForContract(contract) {
    const m = (contract && (contract.market || (contract.usRth ? 'US' : ''))) || '';
    return (MARKET_CLOCKS[m] && MARKET_CLOCKS[m].timeZone) || 'UTC';
  }

  function parseIbExecTime(t, timeZone) {
    return parseIbExecTimeRaw(t, timeZone);
  }

  function ibExecIso(exec, contract) {
    const ms = parseIbExecTime(exec && (exec.time || exec.dateTime), tzForContract(contract));
    return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date().toISOString();
  }

  // Declared before IB error handler — early connect errors must not hit a TDZ.
  let mdType = Math.max(1, Math.min(4, parseInt(process.env.IBKR_MARKET_DATA_TYPE || '3', 10) || 3));
  let mdFellBack = false;
  let mdCompeteLogged = false;

  // Manager socket: env pin (run-forever = 27). Workers 30+.
  if (!process.env.IBKR_CLIENT_ID && Number(state.clientId) > 0) {
    activeClientId = Number(state.clientId);
  }


  if (!DRY) {
    const stoqey = require('@stoqey/ib');
    EventName = stoqey.EventName;
    ib = new stoqey.IBApi({ host: HOST, port: PORT, clientId: activeClientId });
    ib.on(EventName.error, (err, code, reqId) => {
      // 2104/2106/2158 are benign "market data farm OK" notices.
      // 10311 is a direct-route fee warning — the order is still live.
      if ([2104, 2106, 2107, 2158, 10311].includes(Number(code))) return;
      if (Number(code) === 10147) {
        unknownOrderIds.add(Number(reqId));
        logOnce('gone-' + reqId, 'IB 10147 — order already gone, will not re-cancel', reqId);
        noteCancelAck(Number(reqId), 'Cancelled');
        releasePending(Number(reqId));
        return;
      }
      // 10197: IB allows only one live market-data consumer per user. TWS/Gateway
      // UI often holds it — tick streams fail. Portfolio marks (updatePortfolio)
      // still work and are the primary MTM source.
      if ([10197, 354].includes(Number(code))) {
        if (mdType !== 3 && !mdFellBack) {
          mdFellBack = true;
          try {
            ib.reqMarketDataType(3);
            mdType = 3;
            log('marketDataType switched to 3 (delayed) after error', code);
            resubscribeAllMkt('delayed-fallback');
          } catch (_) {}
        } else if (!mdCompeteLogged) {
          mdCompeteLogged = true;
          log('IB error', code, '— tick stream blocked (competing live MD); using account portfolio marks for MTM');
        }
        return;
      }
      if (Number(code) === 110) {
        const oid = Number(reqId);
        releasePending(oid);
        for (const [key, row] of Object.entries(state.byKey || {})) {
          if (!row || row.closed) continue;
          if (row.tp1Id === oid) {
            row.tp1Id = null;
            row.tp1RoutingFailed = true;
            logOnce('tick110-tp1-' + key, 'IB error 110 — TP1 tick rejected, backing off', key);
          }
          if (row.tp2Id === oid) {
            row.tp2Id = null;
            row.tp2RoutingFailed = true;
            logOnce('tick110-tp2-' + key, 'IB error 110 — TP2 tick rejected, backing off', key);
          }
          if (row.stopId === oid) {
            row.stopId = null;
            const isSell = row.side === 'sell';
            const dir = isSell ? 'up' : 'down';
            let snapped = roundPx(row.stopPx, row.contract, dir);
            if (Number(row.stopPx) > 0 && Math.abs(snapped - Number(row.stopPx)) < 1e-12) {
              snapped = roundPx(isSell ? row.stopPx * 1.002 : row.stopPx * 0.998, row.contract, dir);
            }
            if (snapped > 0) row.stopPx = snapped;
            row.stopRoutingFailed = false;
            row.stopAttachAttemptAt = null;
            logOnce('tick110-stop-' + key, 'IB error 110 — stop tick rejected, will snap and repark', key, row.stopPx);
          }
        }
        saveState(state);
        return;
      }
      log('IB error', code, 'reqId=' + reqId, err && err.message ? err.message : err);
      // OCA / in-place revise refused: leave live orders untouched, stop retrying
      // that runner pair, alert once (IB 10327 loop on BRK-B / 1038.HK).
      if (isModifyRejectCode(code)) {
        const oid = Number(reqId);
        const pending = pendingOrders.get(oid);
        const label = pending && pending.label;
        const row = rowOwningOrder(state.byKey, oid);
        if (row && (isOcaRepairLabel(label) || row.runnerOcaStopId === oid || row.tp2Id === oid || row.stopId === oid)) {
          const newly = markRepairLocked(row, {
            code,
            message: err && err.message ? err.message : String(err || ''),
            orderId: oid,
          });
          releasePending(oid);
          if (newly) {
            saveState(state);
            const alert = 'IB modify reject ' + code + ' — repairLocked '
              + (row.ticker || '') + ' key=' + (Object.keys(state.byKey || {}).find(k => state.byKey[k] === row) || '')
              + ' oid=' + oid + ' — existing stop/TP2 left untouched; no more OCA repairs for this pair.';
            log('RECONCILE:', alert);
            sendTelegramAlert(alert).catch(e => log('TELEGRAM repairLocked alert failed', e.message));
          }
        }
      }
      if (Number(code) === 10289) {
        for (const [key, row] of Object.entries(state.byKey || {})) {
          if (!row || row.closed) continue;
          if (row.parentId !== Number(reqId) && row.stopId !== Number(reqId) && row.tp1Id !== Number(reqId) && row.tp2Id !== Number(reqId)) continue;
          row.contractRejected = true;
          row.cryptoCashQtyRejected = true;
          row.updated = new Date().toISOString();
          log('IB crypto cashQty reject — will not rearm', key);
        }
        saveState(state);
        return;
      }
      if (Number(code) === 103 || Number(code) === 105) {
        markChildUnparked(Number(reqId), 'error ' + code);
      }
      const msg = err && err.message ? err.message : String(err || '');
      if (isRoutingError(code) || isSessionBlockedError(code, msg) || isShortSaleReject(code, msg)) {
        retryRejectedOrder(Number(reqId), Number(code), msg);
      }
      if (Number(code) === 200 || Number(code) === 201) {
        for (const [key, row] of Object.entries(state.byKey || {})) {
          if (!row || row.closed) continue;
          const closeHit = (row.closeIds || []).includes(reqId);
          if (row.parentId !== reqId && row.stopId !== reqId && row.tp1Id !== reqId && row.tp2Id !== reqId && !closeHit) continue;
          if (!row.entryFilled && row.parentId === reqId) {
            row.contractRejected = true;
            row.updated = new Date().toISOString();
            if (Number(code) === 201 && /trading permissions/i.test(msg)) {
              row.cryptoPermissionPending = true;
              log('IB crypto permission pending — will not rearm', key);
            } else {
              forceReconcile = true;
              log('IB entry rejected — will retry', key, row.ticker, 'code=' + code);
            }
            saveState(state);
          }
          if (closeHit && row.futuresRollPending && !row.rollInId && Number(code) === 201) {
            row.rollOutRejectedExpired = true;
            const settle = futuresSettlePx(row);
            if (settle > 0) queueRollSettleReport(key, row, settle);
            saveState(state);
            log('FUTURES ROLL — cash settle (IB 201 expired)', key, 'settle=' + settle);
            void completeFuturesRollIn(key, row);
          }
        }
      }
    });
    ib.on(EventName.orderStatus, (orderId, status, filled, remaining, avgFillPrice, permId, parentId, lastFillPrice) => {
      orderFills[orderId] = Number(filled) || 0;
      const avg = Number(avgFillPrice);
      const last = Number(lastFillPrice);
      if ((Number.isFinite(avg) && avg > 0) || (Number.isFinite(last) && last > 0)) {
        orderAvgFill.set(Number(orderId), {
          avgFillPrice: Number.isFinite(avg) && avg > 0 ? avg : null,
          lastFillPrice: Number.isFinite(last) && last > 0 ? last : null,
          filled: Number(filled) || 0
        });
      }
      const st = String(status || '');
      const watched = rowOwningOrder(state.byKey, orderId);
      const statusSig = st + '|' + filled + '|' + remaining;
      if (lastOrderStatusLog.get(orderId) !== statusSig
        && (watched || st === 'Inactive' || st === 'Filled' || st === 'Cancelled' || st === 'ApiCancelled')) {
        lastOrderStatusLog.set(orderId, statusSig);
        log('orderStatus', (watched && watched.ticker) || '', 'oid=' + orderId, st,
          'filled=' + filled, 'left=' + remaining, 'avg=' + avgFillPrice);
      }
      if (st === 'Submitted' || st === 'PreSubmitted' || st === 'Filled') {
        releasePending(Number(orderId));
        for (const row of Object.values(state.byKey || {})) {
          if (!row) continue;
          if (row.tp1Id === Number(orderId)) row.tp1RoutingFailed = false;
          if (row.tp2Id === Number(orderId)) row.tp2RoutingFailed = false;
          if (row.stopId === Number(orderId)) {
            row.stopRoutingFailed = false;
            row.stopAcknowledgedAt = new Date().toISOString();
            row.stopAcknowledgedId = Number(orderId);
            row.stopAcknowledgedSource = 'orderStatus:' + st;
          }
        }
      }
      onOrderStatus(orderId, status, Number(filled) || 0, avg);
    });
    // Real executions → queue a report for the AlphaSignal site (IBKR tab).
    ib.on(EventName.execDetails, (reqId, contract, exec) => {
      try {
        const orderId = Number(exec.orderId);
        const oa = orderAvgFill.get(orderId) || {};
        const px = pickFillPrice(exec.price, oa.avgFillPrice, oa.lastFillPrice, contract);
        const coverBody = loadCoverQueue(COVER_QUEUE_FILE);
        const coverJob = recordCoverFill(coverBody, orderId, exec, px);
        if (coverJob) {
          saveCoverQueue(COVER_QUEUE_FILE, coverBody);
          const fillQty = Number(exec.shares) || 0;
          log('cover fill', coverJob.ticker, fillQty + '@' + px,
            'avgCostBefore=' + coverJob.avgCostBefore, coverJob.avgCostCcy || '');
          state.pendingReports = state.pendingReports || [];
          state.pendingReports.push({
            kind: 'exec',
            execId: String(exec.execId),
            key: coverJob.key,
            ticker: coverJob.ticker,
            hz: coverJob.hz || 'short',
            side: 'buy',
            role: 'flatten',
            orderId,
            qty: fillQty,
            price: Number(px) || 0,
            currency: coverJob.currency || 'USD',
            ccyScale: 1,
            fillOrderType: 'MKT',
            orderType: 'MKT',
            recon: 'approved-cover',
            avgCostBefore: coverJob.avgCostBefore,
            account: ACCOUNT || '',
            time: new Date().toISOString(),
          });
          saveState(state);
          return;
        }
        // Historical pull buffer (reqExecutions). IB may tag them with the
        // request id, or with -1/0; only skip live posting for the matching id.
        if (_execHistReqId != null && (
          Number(reqId) === Number(_execHistReqId) || Number(reqId) < 0 || Number(reqId) === 0
        )) {
          _execHistBuf.push({ contract, exec, price: px, orderId });
          if (Number(reqId) === Number(_execHistReqId)) return;
        }
        for (const [key, row] of Object.entries(state.byKey)) {
          const rolledOff = Number(row && (row.rolledOffConId
            || (row.rolledFrom && row.rolledFrom.conId))) || 0;
          if (rolledOff > 0 && Number(contract && contract.conId) === rolledOff) {
            log('FUTURES ROLL ignore exec on rolled-off contract', key,
              contract && (contract.localSymbol || contract.conId));
            continue;
          }
          let role = null;
          const fillOrderType = String(exec.orderType || '').toUpperCase();
          const isFlattenOrder = (row.closeIds || []).includes(orderId)
            || !!row.tp1CoverSentAt;
          if (row.parentId === orderId) role = 'entry';
          else if (row.rollInId != null && Number(row.rollInId) === orderId) role = 'entry';
          else if (row.stopId === orderId) role = 'stop';
          else if ((row.closeIds || []).includes(orderId)) role = 'flatten';
          else if (row.tp2Id === orderId) {
            const tp2Px = runnerTp2Px(row) || Number(row.tp2Px);
            role = isLimitTp2Fill({
              fillPx: px, tp1Px: tp2Px, isSellPosition: row.side === 'sell',
              orderType: fillOrderType, isFlattenOrder
            }) ? 'tp2' : 'flatten';
          }
          else if (row.tp1Id === orderId) {
            const spec = openIfAboveSpec(row.ticker);
            const tp1Px = Number(row.tp1Px) > 0
              ? Number(row.tp1Px)
              : (spec && spec.minPx) || synthesizeTp1Px(Number(row.ibAvgFill || row.entry), row.hz || 'short', row.side === 'sell');
            role = isLimitTp1Fill({
              fillPx: px, tp1Px, isSellPosition: row.side === 'sell',
              orderType: fillOrderType, isFlattenOrder
            }) ? 'tp1' : 'flatten';
            if (role === 'flatten') {
              log('TP1 fill recast to flatten (not a TP1 limit print)', key,
                'px=' + px, 'tp1=' + tp1Px, 'type=' + (fillOrderType || 'n/a'));
            }
          }
          // Side-client TP1 LMT still reports execs on client 27. Qty match is
          // not enough — the print must be at/through TP1 and not a MKT flatten.
          if (!role && row && !row.closed && row.entryFilled && !row.tp1Done && !isFlattenOrder) {
            const yExec = normalizeYahooTicker(yahooFromContract(contract));
            const yRow = normalizeYahooTicker(row.ticker);
            const cid = Number(row.contract && row.contract.conId) || 0;
            const cidExec = Number(contract && contract.conId) || 0;
            const match = (cid > 0 && cidExec === cid) || (!!yExec && yExec === yRow);
            if (match) {
              const execSide = String(exec.side || '').toUpperCase();
              const isClose = row.side === 'sell' ? execSide === 'BOT' : execSide === 'SLD';
              const shares = Number(exec.shares) || 0;
              const lot = Number(row.contract && row.contract.lotHint) || 1;
              const held = row.contract ? heldForContract(row.contract) : null;
              const posInDir = held
                ? (row.side === 'sell' ? Math.max(0, -held.pos) : Math.max(0, held.pos))
                : (Number(row.qtyTotal) || 0);
              const spec = openIfAboveSpec(row.ticker);
              const half = spec && spec.qty > 0
                ? Number(spec.qty)
                : (tp1OrderQty(posInDir || Number(row.qtyTotal) || 0, lot) || Number(row.qtySold) || 0);
              const tp1Px = Number(row.tp1Px) > 0
                ? Number(row.tp1Px)
                : (spec && spec.minPx) || synthesizeTp1Px(Number(row.ibAvgFill || row.entry), row.hz || 'short', row.side === 'sell');
              if (isClose && half > 0 && Math.abs(shares - half) < 1e-6
                && isLimitTp1Fill({
                  fillPx: px, tp1Px, isSellPosition: row.side === 'sell',
                  orderType: fillOrderType, isFlattenOrder: false
                })) {
                role = 'tp1';
                row.tp1Id = orderId;
                row.qtySold = shares;
                row.qtyRunner = Math.max(0, posInDir - shares);
                row.qtyTotal = Math.max(Number(row.qtyTotal) || 0, posInDir, shares);
              }
            }
          }
          if (!role) continue;
          if (role === 'tp1') onTp1Filled(key, row);
          if (role === 'tp2') recordTp2Fill(
            key, row, Number(exec.shares) || 0, 'execDetails',
            String(exec.execId || exec.id || `${orderId}:${exec.time || exec.timeStamp || ''}`)
          );
          if (role === 'entry') {
            const firstEntry = !row.entryFilled;
            row.entryFilled = true;
            if (row.rollInId != null && Number(row.rollInId) === orderId) {
              row.parentId = orderId;
              row.rollInId = null;
              row.rollInFlight = false;
              log('FUTURES ROLL in-fill', key, (row.contract && row.contract.localSymbol) || row.ticker, px);
            }
            if (Number.isFinite(oa.avgFillPrice) && oa.avgFillPrice > 0) {
              row.ibAvgFill = oa.avgFillPrice;
            } else if (Number(px) > 0) {
              row.ibAvgFill = px;
            }
            if (row.entryStyle === 'LMT-PRE' || row.usPremarketEntry) {
              row.usPremarketEntry = true;
              const add = Number(exec.shares) || 0;
              if (add > 0) row.qtyFilled = (Number(row.qtyFilled) || 0) + add;
              const lotNow = Number(row.contract && row.contract.lotHint) || 1;
              const shapeNow = row.setupId
                ? setupOrderShape(row.setupId, row.qtyFilled || row.qtyTotal, lotNow)
                : null;
              if (shapeNow && shapeNow.executable !== false) {
                row.qtySold = shapeNow.targetQuantity;
                row.qtyRunner = shapeNow.runnerQuantity;
              }
            }
            applyFillRebase(key, row, row.ibAvgFill);
            scheduleProtectiveBracket(key);
            if (firstEntry) notifyFillTelegram('entry', key, row, row.ibAvgFill || px, exec.shares);
          }
          if (role === 'stop') {
            notifyFillTelegram('stop', key, row, px, exec.shares);
          }
          const fillAt = new Date().toISOString();
          const cMeta = enrichSessionMeta(row.contract || contract || toContract(row.ticker));
          const phase = sessionPhase(cMeta || {}, Date.parse(fillAt));
          if (role === 'entry' && row.usPremarketEntry) {
            if (phase === 'pre' && Number(row.ibAvgFill) > 0) {
              row.premarketFillPx = Number(row.ibAvgFill);
              row.premarketFillAt = fillAt;
              log('US pre-market fill', row.ticker,
                'px=' + row.premarketFillPx, 'at=' + fillAt, 'qty=' + (row.qtyFilled || exec.shares));
            }
            if (phase !== 'pre' && Number(px) > 0) {
              state.usPremarketVsOpen = state.usPremarketVsOpen || [];
              const noted = noteOfficialOpen(state.usPremarketVsOpen, row, px);
              if (noted) {
                log(noted.entryLine);
                log(noted.statusLine);
              }
            }
          }
          state.pendingReports = state.pendingReports || [];
          const comm = commissionByExec.get(String(exec.execId));
          const report = {
            kind: 'exec', execId: exec.execId, key,
            ticker: row.ticker, hz: row.hz, side: row.side, role,
            orderId, qty: Number(exec.shares), price: px,
            decisionId: row.decisionId || null,
            rulesVersion: row.rulesVersion || null,
            modelEntry: Number(row.entry) || null,
            arrivalPrice: Number(row.arrivalPrice) || null,
            quoteSource: row.quoteSource || null,
            orderType: row.entryStyle || null,
            fillOrderType: fillOrderType || null,
            orderSubmittedAt: row.orderSubmittedAt || null,
            implementationShortfallBps: role === 'entry' && Number(row.entry) > 0
              ? +(((row.side === 'sell' ? Number(row.entry) - px : px - Number(row.entry))
                / Number(row.entry)) * 10000).toFixed(2)
              : null,
            currency: row.contract && row.contract.currency || 'USD',
            ccyScale: row.contract && row.contract.penceQuoted ? 100 : 1,
            multiplier: row.contract && row.contract.secType === 'FUT'
              ? (Number(row.contract.multiplier) || null) : null,
            ibSymbol: row.contract && row.contract.symbol || null,
            errorTrade: !!(row.errorTrade || isForceErrorKey(key)
              || ERROR_TRADE_TICKERS.has(String(row.ticker || '').toUpperCase())),
            userReentry: row.userReentry === true,
            setupId: row.setupId || null,
            setupTag: row.setupTag || null,
            session: phase,
            sessionLabel: sessionLabel(phase),
            time: fillAt
          };
          if (role === 'entry' && row.oneLotRunner === true) report.setupOneLot = true;
          if (row.rolledFrom && role === 'entry') report.recon = 'futures-roll';
          if (comm) {
            report.commission = comm.commission;
            report.commissionCcy = comm.currency;
            if (comm.realizedPNL != null) report.ibRealizedPnl = comm.realizedPNL;
          }
          state.pendingReports.push(report);
          saveState(state);
          if (role === 'flatten' && row.futuresRollPending && !row.rollInId) {
            void completeFuturesRollIn(key, row);
          }
          if (role === 'flatten' && row.correctiveReentry) {
            row.correctiveExitFilled = (Number(row.correctiveExitFilled) || 0) + (Number(exec.shares) || 0);
            const expected = Number(row.correctiveExitQty) || Number(row.qtyTotal) || 0;
            if (!row.correctiveReentryTriggered && row.correctiveExitFilled >= expected) {
              row.correctiveReentryTriggered = true;
              saveState(state);
              const reports = state.pendingReports.filter(r => r && r.key === key);
              postJson('/api/ibkr/report', { reports }).then(() => {
                state.pendingReports = state.pendingReports.filter(r => !reports.includes(r));
                saveState(state);
                return postJson('/api/ibkr/rearm', { key, force: true });
              }).then(r => {
                log('corrective re-entry emitted after confirmed flatten', key, JSON.stringify(r));
              }).catch(e => {
                row.correctiveReentryTriggered = false;
                saveState(state);
                log('corrective re-entry failed — retained for retry', key, e.message);
              });
            }
          }
          if (Number(exec.price) !== px) {
            log('exec captured', role, key, exec.shares + '@' + px,
              '(IB exec.price=' + exec.price + ' avgFill=' + (oa.avgFillPrice || 'n/a') + ')');
          } else {
            log('exec captured', role, key, exec.shares + '@' + px);
          }
          break;
        }
      } catch (e) { log('execDetails error', e.message); }
    });
    // Only exit on disconnect AFTER a full handshake. Early "disconnected"
    // during connect usually means clientId is already taken by a zombie.
    let ibReady = false;
    let clientIdConflict = false;
    ib.on(EventName.disconnected, () => {
      if (!ibReady) {
        clientIdConflict = true;
        log('IB disconnected during connect — is clientId', activeClientId, 'already in use?');
        return;
      }
      const meta = state.alertMeta || (state.alertMeta = {});
      if (!meta.gatewayDownSince) {
        meta.gatewayDownSince = Date.now();
        saveState(state);
      }
      log('IB disconnected — exiting so run-forever can restart');
      process.exit(2);
    });
    try {
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('IB connect timeout — is TWS/Gateway paper running with API enabled?')), 20000);
        ib.once(EventName.connected, () => { clearTimeout(t); resolve(); });
        ib.connect();
      });
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('IB nextValidId timeout — is another API client using clientId ' + activeClientId + '?')), 20000);
        ib.once(EventName.nextValidId, id => { clearTimeout(t); nextOrderId = id; resolve(); });
        ib.reqIds();
      });
    } catch (e1) {
      // Probe-increment persisted clientId so run-forever restart avoids the zombie.
      if (!process.env.IBKR_CLIENT_ID) {
        state.clientId = activeClientId + 1;
        saveState(state);
        log('IB handshake failed on clientId', activeClientId, '— next launch will try', state.clientId);
      }
      try {
        const decided = gatewayDownDecision(state.alertMeta, Date.now(), {
          alertAfterMs: GATEWAY_DOWN_ALERT_MIN_MS,
          remindAfterMs: GATEWAY_DOWN_REMIND_MS
        });
        state.alertMeta = decided.meta;
        saveState(state);
        if (decided.send && telegramConfigured() && !DRY) {
          await sendTelegramAlert(formatGatewayDownAlert({
            host: HOST,
            port: PORT,
            account: ACCOUNT,
            downMs: decided.downMs,
            remind: decided.remind,
            reason: e1 && e1.message
          }));
          log(decided.remind ? 'TELEGRAM: gateway-down reminder sent' : 'TELEGRAM: gateway-down sent');
        }
      } catch (te) {
        log('TELEGRAM: gateway-down failed', te.message);
      }
      const clientTaken = clientIdConflict
        || /nextValidId timeout|already in use/i.test(String(e1 && e1.message || ''));
      if (clientTaken) {
        log('clientId', activeClientId, 'in use — exiting 75 so the supervisor backs off');
        e1.exitCode = 75;
      }
      throw e1;
    }
    state.clientId = activeClientId;
    saveState(state);
    log('IB connected with clientId', activeClientId,
      Number(process.env.IBKR_MASTER_CLIENT_ID) === Number(activeClientId)
        ? '(Gateway master)' : '');
    ibReady = true;
    try {
      const rec = gatewayRecoverDecision(state.alertMeta, Date.now());
      state.alertMeta = rec.meta;
      saveState(state);
      if (rec.send && telegramConfigured() && !DRY) {
        await sendTelegramAlert(formatGatewayRecoveredAlert({
          host: HOST,
          port: PORT,
          account: ACCOUNT,
          downMs: rec.downMs
        }));
        log('TELEGRAM: gateway-recovered sent');
      }
    } catch (e) {
      log('TELEGRAM: gateway-recovered failed', e.message);
    }
    // TWS's nextValidId can lag behind ids burned by other API clients in the
    // same TWS session (e.g. flatten-all), causing "Duplicate order id" (103).
    // Floor the counter to seconds-since-2025 so every run starts above any
    // previous session's range.
    const timeFloor = Math.floor((Date.now() - Date.UTC(2025, 0, 1)) / 1000);
    nextOrderId = Math.max(nextOrderId, timeFloor);
    execSlots.push({
      clientId: activeClientId,
      api: ib,
      nextOrderId,
      ready: true,
      inflight: 0,
      manager: true
    });
    log('Connected to IB', (process.argv.includes('live') || process.env.IBKR_BRIDGE_ROLE === 'live') ? 'LIVE' : 'paper',
      'account=' + (ACCOUNT || '(default)'),
      'manager clientId=', activeClientId, 'starting orderId=', nextOrderId);

    const poolIds = buildExecPoolIds(activeClientId, EXEC_POOL_SIZE, EXEC_POOL_START);
    for (const cid of poolIds) {
      if (cid === activeClientId) continue;
      try { await connectExecSlot(cid); }
      catch (e) { log('exec worker skipped', cid, e.message); }
    }
    log('exec pool ready', execSlots.filter(s => s.ready).map(s => s.clientId).join(',')
      || String(activeClientId));
    try { ib.reqMarketDataType(mdType); log('marketDataType=' + mdType + (mdType === 1 ? ' (live)' : mdType === 3 ? ' (delayed)' : '')); } catch (_) {}
    // Subscribe to positions — the source of truth for how many shares are
    // actually held (orderFills is in-memory only and dies with each restart).
    ib.on(EventName.position, (account, contract, pos) => {
      if (ACCOUNT && account !== ACCOUNT) return;
      const key = posKeyOf(contract);
      const quantity = Number(pos) || 0;
      if (!quantity) posMap.delete(key);
      else posMap.set(key, { pos: quantity, contract: enrichSessionMeta(contract) });
    });
    ib.on(EventName.positionEnd, () => {
      const first = !positionsReady;
      positionsReady = true;
      if (first) {
        forceReconcile = true;
        log('IB position snapshot ready —', posMap.size, 'symbol(s)');
      }
    });
    ib.reqPositions();
    // Account values (cash, equity, available) — same numbers TWS Account window shows.
    const ACCOUNT_VALUE_TAGS = {
      NetLiquidation: 'netLiquidation',
      AvailableFunds: 'availableFunds',
      FullAvailableFunds: 'availableFunds',
      BuyingPower: 'buyingPower',
      TotalCashValue: 'totalCashValue',
      PreviousDayEquityWithLoanValue: 'previousDayEquity',
      EquityWithLoanValue: 'equityWithLoan',
      GrossPositionValue: 'grossPositionValue',
      ExcessLiquidity: 'excessLiquidity',
      FullExcessLiquidity: 'excessLiquidity',
      LookAheadAvailableFunds: 'lookAheadAvailableFunds',
      LookAheadExcessLiquidity: 'lookAheadExcessLiquidity',
      InitMarginReq: 'initMarginReq',
      MaintMarginReq: 'maintMarginReq',
      FullInitMarginReq: 'fullInitMarginReq',
      FullMaintMarginReq: 'fullMaintMarginReq',
      RealizedPnL: 'realizedPnl',
      UnrealizedPnL: 'unrealizedPnl',
      AccruedCash: 'accruedCash',
      AccruedDividend: 'accruedDividend',
      DividendReceivable: 'dividendReceivable'
    };
    function refreshAccountDerived() {
      if (accountSnap.netLiquidation != null) accountSnap.currentBalance = accountSnap.netLiquidation;
      if (accountSnap.availableFunds != null) accountSnap.netLiquidityAvailable = accountSnap.availableFunds;
      // Prefer IB initial margin as "margin used"; fall back to NLV − available.
      const initM = accountSnap.fullInitMarginReq != null
        ? accountSnap.fullInitMarginReq
        : accountSnap.initMarginReq;
      if (initM != null && Number.isFinite(Number(initM))) {
        accountSnap.marginsUsed = +Number(initM).toFixed(2);
      } else if (accountSnap.netLiquidation != null && accountSnap.availableFunds != null) {
        accountSnap.marginsUsed = +(accountSnap.netLiquidation - accountSnap.availableFunds).toFixed(2);
      }
      refreshStartingBalance();
    }
    function maybeAlertExcessLiquidity() {
      if (!capitalPoolEnabled()) return;
      const excess = Number(accountSnap.excessLiquidity);
      const nlv = Number(accountSnap.netLiquidation);
      if (!(nlv > 0) || !Number.isFinite(excess)) return;
      if (excess / nlv >= 0.10) {
        accountSnap._excessAlerted = false;
        return;
      }
      if (accountSnap._excessAlerted) return;
      accountSnap._excessAlerted = true;
      const text = `MARGIN ALERT ExcessLiquidity ${excess.toFixed(0)} is ${(100 * excess / nlv).toFixed(1)}% of net liquidation ${nlv.toFixed(0)}, below 10%.`;
      log(text);
      sendTelegram(text).catch(error => log('TELEGRAM excess liquidity alert failed', error.message));
    }
    function refreshStartingBalance() {
      if (accountSnap.previousDayEquity != null) {
        accountSnap.startingBalance = accountSnap.previousDayEquity;
      } else if (accountSnap.netLiquidation != null && accountSnap.dailyPnl != null) {
        accountSnap.startingBalance = +(accountSnap.netLiquidation - accountSnap.dailyPnl).toFixed(2);
      }
    }
    ib.on(EventName.updateAccountValue, (key, value, currency, accountName) => {
      try {
        if (ACCOUNT && accountName && accountName !== ACCOUNT) return;
        if (!accountSnap._tagLog) accountSnap._tagLog = 0;
        if (accountSnap._tagLog < 40) {
          accountSnap._tagLog++;
          log('acctVal', key, value, currency || '(blank)', accountName || '');
        }
        const field = ACCOUNT_VALUE_TAGS[key];
        if (!field) return;
        const ccy = String(currency || '').toUpperCase();
        const prefer = !ccy || ccy === 'BASE' || ccy === 'USD';
        const n = parseFloat(value);
        if (!Number.isFinite(n)) return;
        const prev = accountSnap[field];
        if (prev != null && !prefer) return;
        if (!(prev != null && prefer && accountSnap['_' + field + 'Ccy'] === 'BASE' && ccy === 'USD')) {
          accountSnap[field] = n;
          accountSnap['_' + field + 'Ccy'] = ccy || 'BASE';
        }
        accountSnap.currency = (!ccy || ccy === 'BASE') ? 'USD' : (prefer ? ccy : (accountSnap.currency || 'USD'));
        accountSnap.account = accountName || ACCOUNT || accountSnap.account;
        accountSnap.at = new Date().toISOString();
        refreshAccountDerived();
        maybeAlertExcessLiquidity();
        if (field === 'accruedDividend') {
          noteChargeMove('dividend', 'Accrued dividend (IB)', n, accountSnap.currency, 'income');
        } else if (field === 'dividendReceivable') {
          noteChargeMove('dividend_receivable', 'Dividend receivable (IB)', n, accountSnap.currency, 'income');
        }
        if (accountSnap.netLiquidation != null && !accountSnap._loggedOnce) {
          accountSnap._loggedOnce = true;
          log('account values live',
            'NLV=' + accountSnap.netLiquidation,
            'Avail=' + accountSnap.availableFunds,
            'Margin=' + accountSnap.marginsUsed,
            'Cash=' + accountSnap.totalCashValue);
        }
        if (field === 'netLiquidation') accountSnap.summaryAt = accountSnap.at;
      } catch (_) { /* ignore */ }
    });
    // AccountSummary is a second path — some Gateway sessions only fill this.
    try {
      ib.reqAccountSummary(ACC_SUMMARY_REQ, 'All', ACC_SUMMARY_TAGS);
      log('reqAccountSummary subscribed');
    } catch (e) { log('reqAccountSummary failed', e.message); }
    ib.on(EventName.accountSummary, (reqId, account, tag, value, currency) => {
      try {
        if (ACCOUNT && account && account !== ACCOUNT) return;
        if (!accountSnap._sumLog) accountSnap._sumLog = 0;
        if (accountSnap._sumLog < 30) {
          accountSnap._sumLog++;
          log('acctSum', tag, value, currency || '(blank)', account || '');
        }
        const field = ACCOUNT_VALUE_TAGS[tag];
        if (!field) {
          if (tag === 'Cushion') accountSnap.cushion = parseFloat(value);
          else return;
        } else {
          const ccy = String(currency || '').toUpperCase();
          const prefer = !ccy || ccy === 'BASE' || ccy === 'USD';
          const n = parseFloat(value);
          if (!Number.isFinite(n)) return;
          const prev = accountSnap[field];
          if (prev != null && !prefer) return;
          accountSnap[field] = n;
          if (field === 'netLiquidation') accountSnap.summaryAt = new Date().toISOString();
          if (field === 'accruedDividend') {
            noteChargeMove('dividend', 'Accrued dividend (IB)', n, ccy || 'USD', 'income');
          } else if (field === 'dividendReceivable') {
            noteChargeMove('dividend_receivable', 'Dividend receivable (IB)', n, ccy || 'USD', 'income');
          }
        }
        accountSnap.account = account || ACCOUNT || accountSnap.account;
        accountSnap.at = new Date().toISOString();
        refreshAccountDerived();
        if (accountSnap.netLiquidation != null && !accountSnap._loggedOnce) {
          accountSnap._loggedOnce = true;
          log('account values live (summary)',
            'NLV=' + accountSnap.netLiquidation,
            'Avail=' + accountSnap.availableFunds,
            'Margin=' + accountSnap.marginsUsed);
        }
      } catch (_) { /* ignore */ }
    });
    try {
      ib.reqPnL(nextPnlReqId++, ACCOUNT || '', '');
      log('reqPnL subscribed for daily account PnL', ACCOUNT || '(default)');
    } catch (e) { log('reqPnL failed', e.message); }
    ib.on(EventName.pnl, (reqId, dailyPnL, unrealizedPnL, realizedPnL) => {
      if (Number.isFinite(Number(dailyPnL))) accountSnap.dailyPnl = Number(dailyPnL);
      if (unrealizedPnL != null && Number.isFinite(Number(unrealizedPnL))) {
        accountSnap.unrealizedPnl = Number(unrealizedPnL);
      }
      if (realizedPnL != null && Number.isFinite(Number(realizedPnL))) {
        accountSnap.realizedPnl = Number(realizedPnL);
      }
      accountSnap.at = new Date().toISOString();
      refreshStartingBalance();
    });
    // Brokerage — attach to the matching exec report (or patch later).
    ib.on(EventName.commissionReport, (cr) => {
      try {
        if (!cr || !cr.execId) return;
        const commission = Number(cr.commission);
        if (!Number.isFinite(commission)) return;
        const payload = {
          commission,
          currency: cr.currency || 'USD',
          realizedPNL: cr.realizedPNL != null && Number.isFinite(Number(cr.realizedPNL))
            ? Number(cr.realizedPNL) : null
        };
        commissionByExec.set(String(cr.execId), payload);
        // Patch any queued exec report waiting for commission.
        let patched = false;
        for (const r of (state.pendingReports || [])) {
          if (r && String(r.execId) === String(cr.execId)) {
            r.commission = payload.commission;
            r.commissionCcy = payload.currency;
            if (payload.realizedPNL != null) r.ibRealizedPnl = payload.realizedPNL;
            patched = true;
          }
        }
        if (!patched) {
          state.pendingReports = state.pendingReports || [];
          state.pendingReports.push({
            kind: 'commission',
            execId: String(cr.execId),
            commission: payload.commission,
            commissionCcy: payload.currency,
            ibRealizedPnl: payload.realizedPNL,
            time: new Date().toISOString()
          });
        }
        saveState(state);
        log('commission', cr.execId, payload.commission, payload.currency);
      } catch (e) { log('commissionReport error', e.message); }
    });
    // Account portfolio stream — IB's own mark + averageCost (true fill avg).
    ib.on(EventName.updatePortfolio, (contract, position, marketPrice, marketValue, averageCost) => {
      const pos = Number(position) || 0;
      const px = Number(marketPrice);
      const avgCost = Number(averageCost);
      if (!contract) return;
      if (!pos) {
        posMap.delete(posKeyOf(contract));
        return;
      }
      if (!(px > 0)) return;
      posMap.set(posKeyOf(contract), {
        pos,
        contract: enrichSessionMeta(contract),
        marketPrice: px,
        marketValue: Number(marketValue),
        averageCost: avgCost
      });
      const now = Date.now();
      const aliases = new Set();
      const y = yahooFromContract(contract);
      if (y) aliases.add(y);
      // Dual-listed names (e.g. AIR on IBIS vs SBF) — AlphaSignal may use AIR.DE
      // while IB portfolio reports AIR.PA. Alias via conId / open bridge keys.
      const conId = contract.conId != null ? Number(contract.conId) : null;
      for (const row of Object.values(state.byKey)) {
        if (!row || row.closed || !row.ticker) continue;
        if (conId && row.contract && Number(row.contract.conId) === conId) aliases.add(row.ticker);
        else if (String(row.contract && row.contract.symbol || '') === String(contract.symbol || '')
          && String(row.contract && row.contract.currency || '') === String(contract.currency || '')) {
          aliases.add(row.ticker);
        }
      }
      // Venue-correct Yahoo only. Do not stamp both .DE (GY) and .PA (FP) —
      // that made a Xetra name look Paris-listed (and the reverse). Dual-list
      // names still alias via conId / LISTING_ALIASES above.
      // HK padded aliases (5.HK ↔ 0005.HK)
      for (const a of [...aliases]) {
        aliases.add(normalizeYahooTicker(a));
        const m = String(a).match(/^0*(\d+)\.HK$/i);
        if (m) aliases.add(m[1] + '.HK');
      }
      if (Number.isFinite(avgCost) && avgCost > 0) {
        for (const t of aliases) portfolioAvgCost.set(normalizeYahooTicker(t), avgCost);
      }
      for (const t of aliases) {
        const prev = portfolioMarks.get(t);
        const keep = preferLiveFuturesContract(prev && prev.contract, contract);
        if (keep && keep !== contract && prev && Number(prev.price) > 0) continue;
        // Only bump `at` when price moves — sticky portfolio reprints must not
        // look like fresh ticks on the AlphaSignal server.
        const moved = !prev || Math.abs(Number(prev.price) - px) > 1e-9;
        portfolioMarks.set(t, {
          price: px, at: moved ? now : (prev.at || now), contract,
          avgCost: Number.isFinite(avgCost) && avgCost > 0 ? avgCost : (prev && prev.avgCost)
        });
      }
    });
    try {
      ib.reqAccountUpdates(true, ACCOUNT || '');
      log('accountUpdates subscribed for portfolio marks', ACCOUNT || '(default)');
    } catch (e) { log('accountUpdates failed', e.message); }
    // Streaming ticks (secondary) — may be blocked by competing live MD (10197).
    // Live: 1=bid 2=ask 4=last 9=close | Delayed: 66/67/68/75
    ib.on(EventName.tickPrice, (tickerId, field, price) => {
      const row = mktById.get(Number(tickerId));
      if (!row || !(Number(price) > 0)) return;
      const px = Number(price);
      const now = Date.now();
      row.lastTickAt = now;
      if (field === 4 || field === 66) { row.last = px; row.lastAt = now; }
      else if (field === 1 || field === 67) row.bid = px;
      else if (field === 2 || field === 68) row.ask = px;
      else if (field === 9 || field === 75) row.close = px;
    });
  } else {
    log('DRY RUN — orders are logged only. Set IBKR_DRY_RUN=0 to place paper orders.');
  }

  function yahooFromContract(c) {
    if (!c) return null;
    if (c.yahooTicker) return String(c.yahooTicker).toUpperCase();
    if (c.secType === 'FUT') {
      const sym = String(c.symbol || '').toUpperCase();
      return ibFutSymbolToYahoo(sym);
    }
    if (c.secType === 'CRYPTO') {
      const sym = String(c.symbol || '').toUpperCase();
      for (const [y, meta] of Object.entries(YAHOO_CRYPTO)) {
        if (meta.symbol === sym) return y;
      }
      return sym ? sym + '-USD' : null;
    }
    const sym = String(c.symbol || '');
    const ccy = c.currency;
    if (ccy === 'HKD') {
      // Pad numeric HK codes so IB "5" matches AlphaSignal "0005.HK"
      if (/^\d+$/.test(sym)) return sym.padStart(4, '0') + '.HK';
      return sym + '.HK';
    }
    if (ccy === 'JPY') return sym + '.T';
    if (ccy === 'GBP') return String(sym).replace(/\.$/, '') + '.L';
    if (ccy === 'EUR') {
      const suf = yahooSuffixFromIbPrimary(c.primaryExch)
        || yahooSuffixFromIbPrimary(c.exchange);
      if (suf) return String(sym).toUpperCase() + suf;
      // IB often omits primaryExch. Do not invent GY vs FP — match the open
      // model ticker by conId, else return the bare symbol (aliases still hit).
      const conId = Number(c.conId);
      if (conId > 0) {
        for (const row of Object.values(state.byKey || {})) {
          if (!row || !row.ticker) continue;
          if (row.contract && Number(row.contract.conId) === conId) {
            const yt = normalizeYahooTicker(row.ticker);
            if (/\.(DE|PA|AS|MI)$/.test(yt)) return yt;
          }
        }
      }
      return String(sym || '').toUpperCase();
    }
    return sym;
  }

  /** Board lot from IB contract details (critical for HK — 0005 is 400, not 100). */
  function resolveLot(contract) {
    if (!contract) return Promise.resolve(1);
    if (contract.secType === 'FUT') return Promise.resolve(1);
    if (contract.secType === 'CRYPTO') {
      return Promise.resolve(Math.max(1e-8, Number(contract.lotHint) || 0.0001));
    }
    const key = posKeyOf(contract);
    if (lotCache.has(key)) return Promise.resolve(lotCache.get(key));
    const fallback = Math.max(1, Number(contract.lotHint) || 1);
    if (DRY || !ib || !EventName) {
      lotCache.set(key, fallback);
      return Promise.resolve(fallback);
    }
    return new Promise(resolve => {
      const reqId = nextDetailsId++;
      let done = false;
      const finish = (lot) => {
        if (done) return;
        done = true;
        try { ib.off(EventName.contractDetails, onDet); } catch (_) {}
        try { ib.off(EventName.contractDetailsEnd, onEnd); } catch (_) {}
        const out = Math.max(1, Number(lot) || fallback);
        lotCache.set(key, out);
        if (out !== fallback) log('lot size', contract.symbol, contract.currency, '→', out);
        resolve(out);
      };
      const t = setTimeout(() => finish(fallback), 5000);
      const onDet = (id, details) => {
        if (Number(id) !== reqId) return;
        clearTimeout(t);
        const d = details || {};
        const c = d.contract || {};
        const minSize = Number(d.minSize || d.orderMinSize || c.minSize || 0);
        // Prefer IB minSize; else keep exchange hint
        finish(minSize > 0 ? minSize : fallback);
        // Stash conId for cleaner subsequent orders
        const conId = Number(c.conId || d.conId);
        if (conId > 0) contract.conId = conId;
        if (c.localSymbol) contract.localSymbol = String(c.localSymbol);
      };
      const onEnd = (id) => {
        if (Number(id) !== reqId) return;
        clearTimeout(t);
        finish(fallback);
      };
      ib.on(EventName.contractDetails, onDet);
      ib.on(EventName.contractDetailsEnd, onEnd);
      try {
        ib.reqContractDetails(reqId, {
          symbol: String(contract.symbol),
          secType: contract.secType || 'STK',
          exchange: 'SMART',
          currency: contract.currency,
          primaryExch: contract.primaryExch
        });
      } catch (e) {
        clearTimeout(t);
        finish(fallback);
      }
    });
  }

  /**
   * Resolve stocks, futures front-month, or crypto via IB contract details.
   * International stocks must have a conId before an order is submitted:
   * symbol-only stubs can be ambiguous (BA = Boeing vs BA. = BAE Systems).
   * Mutates and returns the contract stub.
   */
  const _stockContractCache = new Map(); // yahooTicker -> qualified fields
  const _futFrontCache = new Map(); // yahooTicker -> { at, contract }
  async function resolveInstrument(contract) {
    if (!contract) return null;
    enrichSessionMeta(contract);
    if ((contract.secType || 'STK') === 'STK') {
      if (contract.conId > 0 || DRY || !ib || !EventName) return contract;
      const yKey = String(contract.yahooTicker || '').toUpperCase();
      const cached = _stockContractCache.get(yKey);
      if (cached && (Date.now() - cached.at) < 24 * 3600 * 1000) {
        Object.assign(contract, cached.contract);
        delete contract.contractResolutionFailed;
        return contract;
      }
      const symbols = [];
      const cleanLocal = ibLocalSymbol(contract.localSymbol);
      if (cleanLocal) symbols.push(cleanLocal);
      if (contract.symbol) symbols.push(String(contract.symbol));
      // Controlled LSE punctuation fallback. Keep the normal symbol first so
      // MNDI.L/HSBA.L continue to resolve exactly as before.
      if (contract.market === 'LSE' && yKey === 'BA.L' && !symbols.includes('BA.')) symbols.push('BA.');
      if (contract.market === 'LSE' && contract.symbol && !String(contract.symbol).endsWith('.')) {
        symbols.push(String(contract.symbol) + '.');
      }
      const uniqueSymbols = [...new Set(symbols.filter(Boolean))];
      const tryCandidate = (symbol) => new Promise(resolve => {
        const reqId = nextDetailsId++;
        const matches = [];
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          try { ib.off(EventName.contractDetails, onDet); } catch (_) {}
          try { ib.off(EventName.contractDetailsEnd, onEnd); } catch (_) {}
          const wantedCcy = String(contract.currency || '').toUpperCase();
          const wantedPrimary = String(contract.primaryExch || '').toUpperCase();
          const pick = matches.find(c => {
            const ccyOk = !wantedCcy || String(c.currency || '').toUpperCase() === wantedCcy;
            const exch = String(c.primaryExch || c.exchange || '').toUpperCase();
            const venueOk = !wantedPrimary || exch === wantedPrimary || String(c.validExchanges || '').toUpperCase().split(',').includes(wantedPrimary);
            return ccyOk && venueOk;
          }) || matches.find(c => !wantedCcy || String(c.currency || '').toUpperCase() === wantedCcy);
          resolve(pick || null);
        };
        const timer = setTimeout(finish, 4500);
        const onDet = (id, details) => {
          if (Number(id) !== reqId) return;
          const c = (details && details.contract) || {};
          if (Number(c.conId) > 0) matches.push({ ...c, validExchanges: details && details.validExchanges });
        };
        const onEnd = (id) => {
          if (Number(id) !== reqId) return;
          finish();
        };
        ib.on(EventName.contractDetails, onDet);
        ib.on(EventName.contractDetailsEnd, onEnd);
        try {
          ib.reqContractDetails(reqId, {
            symbol,
            localSymbol: symbol.endsWith('.') ? symbol : undefined,
            secType: 'STK',
            exchange: 'SMART',
            currency: contract.currency,
            primaryExch: contract.primaryExch
          });
        } catch (_) { finish(); }
      });
      let pick = null;
      for (const symbol of uniqueSymbols) {
        pick = await tryCandidate(symbol);
        if (pick) break;
      }
      if (pick && Number(pick.conId) > 0) {
        const qualified = {
          conId: Number(pick.conId),
          symbol: String(pick.symbol || contract.symbol),
          localSymbol: ibLocalSymbol(pick.localSymbol) || ibLocalSymbol(contract.localSymbol),
          primaryExch: pick.primaryExch || contract.primaryExch,
          tradingClass: pick.tradingClass || contract.tradingClass
        };
        Object.assign(contract, qualified);
        delete contract.contractResolutionFailed;
        _stockContractCache.set(yKey, { at: Date.now(), contract: qualified });
        log('stock contract', yKey || contract.symbol, '→',
          (contract.localSymbol || contract.symbol), 'conId=' + contract.conId,
          'primary=' + (contract.primaryExch || '?'));
      } else {
        contract.contractResolutionFailed = true;
        log('stock contract NOT FOUND for', yKey || contract.symbol,
          'candidates=' + uniqueSymbols.join(','));
      }
      return contract;
    }
    if (contract.secType === 'CRYPTO') {
      if (contract.conId > 0 || DRY || !ib || !EventName) return contract;
      return new Promise(resolve => {
        const reqId = nextDetailsId++;
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          try { ib.off(EventName.contractDetails, onDet); } catch (_) {}
          try { ib.off(EventName.contractDetailsEnd, onEnd); } catch (_) {}
          resolve(contract);
        };
        const t = setTimeout(finish, 6000);
        const onDet = (id, details) => {
          if (Number(id) !== reqId) return;
          const c = (details && details.contract) || {};
          const conId = Number(c.conId);
          if (conId > 0) contract.conId = conId;
          if (c.localSymbol) contract.localSymbol = String(c.localSymbol);
        };
        const onEnd = (id) => {
          if (Number(id) !== reqId) return;
          clearTimeout(t);
          finish();
        };
        ib.on(EventName.contractDetails, onDet);
        ib.on(EventName.contractDetailsEnd, onEnd);
        try {
          ib.reqContractDetails(reqId, {
            symbol: String(contract.symbol),
            secType: 'CRYPTO',
            exchange: contract.exchange || 'PAXOS',
            currency: contract.currency || 'USD'
          });
        } catch (e) {
          clearTimeout(t);
          finish();
        }
      });
    }
    if (contract.secType !== 'FUT' || !contract.needsFrontMonth) return contract;
    const yKey = contract.yahooTicker || contract.symbol;
    const cached = _futFrontCache.get(yKey);
    if (cached && !contract.rollExcludeConId && (Date.now() - cached.at) < 6 * 3600 * 1000 && cached.contract) {
      Object.assign(contract, cached.contract);
      contract.needsFrontMonth = false;
      return contract;
    }
    const specs = orderedCommoditySpecs(yKey, contract.entryPx);
    if (specs.length && specFields(specs[0]) && !contract.rollKeepSpec) {
      Object.assign(contract, specFields(specs[0]), { yahooTicker: contract.yahooTicker, secType: 'FUT' });
    }
    if (DRY || !ib || !EventName) {
      const d = new Date();
      d.setUTCMonth(d.getUTCMonth() + 1);
      const yyyymm = String(d.getUTCFullYear()) + String(d.getUTCMonth() + 1).padStart(2, '0');
      contract.lastTradeDateOrContractMonth = yyyymm;
      contract.needsFrontMonth = false;
      return contract;
    }
    const reqOneFutFront = (spec) => new Promise(resolvePick => {
      const reqId = nextDetailsId++;
      const cands = [];
      let done = false;
      const wantMult = Number(spec.multiplier);
      const wantClass = spec.tradingClass ? String(spec.tradingClass).toUpperCase() : '';
      const finish = () => {
        if (done) return;
        done = true;
        try { ib.off(EventName.contractDetails, onDet); } catch (_) {}
        try { ib.off(EventName.contractDetailsEnd, onEnd); } catch (_) {}
        const today = new Date();
        const matched = cands.filter(x => {
          if (wantClass && String(x.tradingClass || '').toUpperCase() !== wantClass
            && String(x.symbol || '').toUpperCase() !== String(spec.symbol).toUpperCase()) {
            return false;
          }
          if (wantMult > 0 && Number(x.multiplier) > 0
            && Math.abs(Number(x.multiplier) - wantMult) > 1e-6) return false;
          return true;
        });
        const pool = matched.length ? matched : cands;
        const excludeId = Number(contract.rollExcludeConId) || 0;
        const excludeMonth = String(contract.rollExcludeMonth || '').replace(/\D/g, '').slice(0, 8);
        const live = pool
          .filter(x => futuresStillTradable(x.month, today))
          .filter(x => !(excludeId > 0 && Number(x.conId) === excludeId))
          .filter(x => {
            if (!excludeMonth) return true;
            return String(x.month || '').replace(/\D/g, '').slice(0, 8) !== excludeMonth;
          })
          .sort((a, b) => String(a.month).localeCompare(String(b.month)));
        resolvePick(live[0] || pool.sort((a, b) => String(a.month).localeCompare(String(b.month)))[0] || null);
      };
      const t = setTimeout(finish, 5000);
      const onDet = (id, details) => {
        if (Number(id) !== reqId) return;
        const d = details || {};
        const c = d.contract || {};
        const month = String(c.lastTradeDateOrContractMonth || '');
        if (!month) return;
        cands.push({
          month,
          conId: Number(c.conId) || 0,
          symbol: c.symbol ? String(c.symbol) : spec.symbol,
          localSymbol: c.localSymbol ? String(c.localSymbol) : null,
          tradingClass: c.tradingClass ? String(c.tradingClass) : null,
          multiplier: Number(c.multiplier || d.multiplier || spec.multiplier) || spec.multiplier,
          exchange: c.exchange || spec.exchange,
          tick: spec.tick
        });
      };
      const onEnd = (id) => {
        if (Number(id) !== reqId) return;
        clearTimeout(t);
        finish();
      };
      ib.on(EventName.contractDetails, onDet);
      ib.on(EventName.contractDetailsEnd, onEnd);
      try {
        const req = {
          symbol: String(spec.symbol),
          secType: 'FUT',
          exchange: spec.exchange,
          currency: spec.currency || 'USD'
        };
        if (spec.tradingClass) req.tradingClass = spec.tradingClass;
        ib.reqContractDetails(reqId, req);
      } catch (e) {
        clearTimeout(t);
        log('reqContractDetails FUT failed', spec.symbol, spec.exchange, e.message);
        finish();
      }
    });
    const trySpecs = (contract.rollKeepSpec && contract.symbol)
      ? [{
          symbol: contract.symbol,
          exchange: contract.exchange,
          currency: contract.currency || 'USD',
          multiplier: contract.multiplier,
          tick: contract.tick,
          tradingClass: contract.tradingClass
        }]
      : (specs.length ? specs : [{
      symbol: contract.symbol, exchange: contract.exchange, currency: contract.currency,
      multiplier: contract.multiplier, tick: contract.tick, tradingClass: contract.tradingClass
    }]);
    for (const spec of trySpecs) {
      const pick = await reqOneFutFront(spec);
      if (!pick || !(pick.conId > 0 || pick.month)) {
        log('futures route miss', yKey, spec.symbol, spec.exchange, 'mult=' + spec.multiplier);
        continue;
      }
      contract.symbol = spec.symbol;
      contract.exchange = pick.exchange || spec.exchange;
      contract.currency = spec.currency || 'USD';
      contract.tick = spec.tick != null ? spec.tick : contract.tick;
      if (spec.tradingClass) contract.tradingClass = spec.tradingClass;
      contract.lastTradeDateOrContractMonth = pick.month;
      if (pick.conId > 0) contract.conId = pick.conId;
      if (pick.localSymbol) contract.localSymbol = pick.localSymbol;
      if (pick.tradingClass) contract.tradingClass = pick.tradingClass;
      if (pick.multiplier > 0) contract.multiplier = pick.multiplier;
      else if (spec.multiplier > 0) contract.multiplier = spec.multiplier;
      contract.needsFrontMonth = false;
      _futFrontCache.set(yKey, {
        at: Date.now(),
        contract: {
          lastTradeDateOrContractMonth: contract.lastTradeDateOrContractMonth,
          conId: contract.conId,
          localSymbol: contract.localSymbol,
          tradingClass: contract.tradingClass,
          multiplier: contract.multiplier,
          exchange: contract.exchange,
          tick: contract.tick,
          symbol: contract.symbol,
          secType: 'FUT',
          currency: contract.currency,
          market: 'GLOBE',
          yahooTicker: contract.yahooTicker
        }
      });
      log('futures front month', contract.yahooTicker || contract.symbol,
        '→', spec.symbol, contract.lastTradeDateOrContractMonth,
        'mult=' + contract.multiplier, 'conId=' + (contract.conId || 'n/a'),
        'exch=' + contract.exchange);
      return contract;
    }
    log('futures front month NOT FOUND for', contract.yahooTicker || contract.symbol,
      '(tried', trySpecs.map(s => s.symbol + '@' + s.exchange).join(', ') + ')');
    return contract;
  }

  /** Subscribe to IB market data for an AlphaSignal ticker (idempotent). */
  function ensureMktData(ticker, contract) {
    if (DRY || !ib || !ticker || !contract) return;
    const existing = [...mktById.values()].find(r => r && r.ticker === ticker);
    if (existing) {
      const keep = preferLiveFuturesContract(existing.contract, contract);
      if (keep === existing.contract) return;
      for (const [id, row] of mktById) {
        if (!row || row.ticker !== ticker) continue;
        try { ib.cancelMktData(id); } catch (_) {}
        mktById.delete(id);
      }
      mktSubscribed.delete(ticker);
    } else if (mktSubscribed.has(ticker)) {
      return;
    }
    const id = nextMktId++;
    mktById.set(id, {
      ticker, last: null, bid: null, ask: null, close: null,
      lastTickAt: null, lastAt: null, contract
    });
    mktSubscribed.add(ticker);
    const oc = (contract.secType === 'FUT' || contract.secType === 'CRYPTO')
      ? placeableContract(contract)
      : (orderContractFromPos(contract) || {
        symbol: contract.symbol, secType: contract.secType || 'STK',
        exchange: 'SMART', currency: contract.currency,
        primaryExch: contract.primaryExch, conId: contract.conId
      });
    try {
      ib.reqMktData(id, oc, '', false, false);
      log('mktData subscribed', ticker, 'reqId=' + id,
        contract.localSymbol || contract.lastTradeDateOrContractMonth || '');
    } catch (e) { log('mktData subscribe failed', ticker, e.message); }
  }

  /** After marketDataType change, IB keeps old streams mute — cancel & re-req. */
  function resubscribeAllMkt(reason) {
    if (DRY || !ib) return;
    const saved = [];
    for (const row of mktById.values()) {
      if (row && row.ticker && row.contract) saved.push({ ticker: row.ticker, contract: row.contract });
    }
    for (const id of [...mktById.keys()]) {
      try { ib.cancelMktData(id); } catch (_) {}
    }
    mktById.clear();
    mktSubscribed.clear();
    for (const s of saved) ensureMktData(s.ticker, s.contract);
    log('mktData resubscribed', saved.length, 'symbol(s) reason=' + (reason || ''));
  }

  let _openTickersCache = { at: 0, rows: [] };
  async function syncMktSubscriptions() {
    // Open AlphaSignal trades that have (or may have) a live position
    for (const row of Object.values(state.byKey)) {
      if (row.closed || !row.contract || !row.ticker) continue;
      ensureMktData(row.ticker, row.contract);
    }
    // Any non-zero IB position (covers orphans / missed state keys)
    for (const { pos, contract } of posMap.values()) {
      if (!pos) continue;
      const y = yahooFromContract(contract);
      if (y) ensureMktData(y, contract);
    }
    // Rarely refresh from the IBKR tab open list — /api/ibkr/trades is heavy
    // (FMP/Yahoo fallbacks) and was stalling the bridge every 10s.
    if (Date.now() - _openTickersCache.at > 120000) {
      try {
        const t = await fetchJson('/api/ibkr/trades?view=positions');
        _openTickersCache = { at: Date.now(), rows: (t && t.trades) || [] };
      } catch (_) { _openTickersCache.at = Date.now(); }
    }
    for (const row of _openTickersCache.rows) {
      if (!row || row.openQty <= 0 || !row.ticker) continue;
      // Generic toContract(BZ=F) is the ICE mini — do not replace a live BZX6 sub.
      if ([...mktById.values()].some(r => r && r.ticker === row.ticker)) continue;
      const c = toContract(row.ticker);
      if (c) ensureMktData(row.ticker, c);
    }
  }

  async function flushMarks() {
    if (DRY) return;
    await syncMktSubscriptions();
    const byTicker = new Map(); // ticker -> mark row
    // 1) Primary: IB account portfolio marks (same as TWS paper MTM).
    for (const [ticker, pm] of portfolioMarks) {
      if (!(pm.price > 0)) continue;
      byTicker.set(ticker, {
        ticker, price: pm.price,
        bid: null, ask: null, last: pm.price,
        lastTickAt: pm.at || Date.now(),
        src: 'ibkr', at: new Date().toISOString()
      });
    }
    // 2) Secondary: tick stream when available (may be empty under 10197).
    for (const row of mktById.values()) {
      const spreadOk = row.bid > 0 && row.ask > 0 && row.ask >= row.bid
        && ((row.ask - row.bid) / ((row.ask + row.bid) / 2) < 0.02);
      const mid = spreadOk ? (row.bid + row.ask) / 2 : null;
      const px = (row.last > 0 ? row.last : null) || mid || (row.close > 0 ? row.close : null);
      if (!(px > 0)) continue;
      const y = normalizeYahooTicker(row.ticker);
      // Expired dated futures: delayed ticks often print the *next* Yahoo continuous
      // month over the IB portfolio last. Keep the portfolio mark — unless a live
      // next-month lot is already on the book (BZ Oct ghost + Nov live).
      const heldLive = Object.values(state.byKey || {}).find(r =>
        r && !r.closed && normalizeYahooTicker(r.ticker) === y && r.contract
        && !futuresExpired(r.contract));
      const heldExp = Object.values(state.byKey || {}).find(r =>
        r && !r.closed && normalizeYahooTicker(r.ticker) === y && r.contract
        && futuresExpired(r.contract));
      if (!heldLive && heldExp) continue;
      const prev = byTicker.get(row.ticker);
      // Prefer fresher tick over a stale portfolio print.
      if (!prev || (row.lastTickAt && row.lastTickAt >= (prev.lastTickAt || 0))) {
        byTicker.set(row.ticker, {
          ticker: row.ticker, price: px,
          bid: row.bid, ask: row.ask, last: row.last,
          lastTickAt: row.lastTickAt || null,
          src: 'ibkr', at: new Date().toISOString()
        });
      }
    }
    for (const row of Object.values(state.byKey || {})) {
      if (!row || row.closed || !row.contract || row.contract.secType !== 'FUT') continue;
      if (futuresExpired(row.contract)) {
        const live = Object.values(state.byKey || {}).find(r =>
          r && !r.closed && r !== row && r.ticker === row.ticker && r.contract
          && !futuresExpired(r.contract));
        if (live) continue;
      }
      const y = row.ticker;
      const mark = byTicker.get(y);
      if (!mark) continue;
      mark.localSymbol = row.contract.localSymbol || null;
      mark.lastTradeDateOrContractMonth = row.contract.lastTradeDateOrContractMonth || null;
      mark.futLabel = futuresLocalMonthLabel(row.contract.localSymbol)
        || String(row.contract.lastTradeDateOrContractMonth || '').slice(0, 8);
      mark.futExpired = futuresExpired(row.contract);
    }
    const marks = [...byTicker.values()];
    if (!marks.length && accountSnap.netLiquidation == null && accountSnap.availableFunds == null
        && !(state.pendingCharges && state.pendingCharges.length)) return;
    const charges = takePendingCharges();
    try {
      const body = {
        marks,
        charges,
        accountSnapshot: {
          ...accountSnap,
          startingBalance: accountSnap.startingBalance,
          availableFunds: accountSnap.availableFunds,
          netLiquidation: accountSnap.netLiquidation,
          marginsUsed: accountSnap.marginsUsed,
          initMarginReq: accountSnap.initMarginReq,
          maintMarginReq: accountSnap.maintMarginReq,
          fullInitMarginReq: accountSnap.fullInitMarginReq,
          fullMaintMarginReq: accountSnap.fullMaintMarginReq,
          accruedCash: accountSnap.accruedCash,
          accruedDividend: accountSnap.accruedDividend,
          dividendReceivable: accountSnap.dividendReceivable
        }
      };
      const resp = await postJson('/api/ibkr/marks', body);
      if (resp && resp.ok) {
        if (marks.length) {
          log('marks posted', marks.length, '→', marks.map(m => m.ticker + '=' + m.price).join(' '));
        }
        if (charges.length) log('charges posted', charges.length);
      } else if (charges.length) {
        restorePendingCharges(charges);
      }
    } catch (e) {
      if (charges.length) restorePendingCharges(charges);
      log('marks flush failed:', e.message);
    }
  }

  function ocaGroupForKey(key) {
    const s = String(key || 'lot').replace(/[^A-Za-z0-9]+/g, '').slice(0, 48);
    return ('AS1L-' + s).slice(0, 64);
  }

  function baseOrder(extra) {
    // eTradeOnly/firmQuoteOnly default true on newer IB API and reject cash-venue orders.
    return {
      tif: 'GTC',
      eTradeOnly: false,
      firmQuoteOnly: false,
      outsideRth: ORDER_OUTSIDE_RTH,
      ...(ACCOUNT ? { account: ACCOUNT } : {}),
      ...extra
    };
  }

  function remapPendingOrderId(oldId, newId) {
    const cid = state.orderClients[oldId] != null
      ? state.orderClients[oldId]
      : state.orderClients[String(oldId)];
    if (Number(cid) > 0) rememberOrderClient(state.orderClients, newId, cid);
    for (const row of Object.values(state.byKey || {})) {
      if (!row) continue;
      if (row.parentId === oldId) row.parentId = newId;
      if (row.stopId === oldId) row.stopId = newId;
      if (row.tp1Id === oldId) row.tp1Id = newId;
      if (row.tp2Id === oldId) row.tp2Id = newId;
      if (row.rollInId === oldId) row.rollInId = newId;
      if (Array.isArray(row.closeIds)) {
        row.closeIds = row.closeIds.map(id => id === oldId ? newId : id);
      }
    }
  }

  function markChildUnparked(orderId, reason) {
    const oid = Number(orderId);
    let changed = false;
    for (const [key, row] of Object.entries(state.byKey || {})) {
      if (!row || row.closed) continue;
      if (row.tp1Id === oid && !row.tp1Done) {
        row.tp1Id = null;
        row.tp1AttachAttemptAt = null;
        row.tp1RoutingFailed = true;
        changed = true;
        log('IB reject — TP1 not parked', key, reason || '');
      }
      if (row.tp2Id === oid && !row.tp2Done) {
        row.tp2Id = null;
        row.tp2AttachAttemptAt = null;
        row.tp2RoutingFailed = true;
        changed = true;
        log('IB reject — TP2 not parked', key, reason || '');
      }
      if (row.stopId === oid && row.entryFilled) {
        row.stopId = null;
        row.stopAttachAttemptAt = null;
        row.stopRoutingFailed = true;
        changed = true;
        log('IB reject — stop not parked', key, reason || '');
      }
      if (row.parentId === oid && !row.entryFilled) {
        row.contractRejected = true;
        changed = true;
        forceReconcile = true;
      }
    }
    if (changed) saveState(state);
  }

  function retryRejectedOrder(orderId, code, message) {
    const pending = pendingOrders.get(Number(orderId));
    if (!pending || !ib) return;
    const oid = Number(orderId);
    if (isShortSaleReject(code, message)) {
      releasePending(oid);
      for (const [key, row] of Object.entries(state.byKey || {})) {
        if (!row) continue;
        if (row.tp1Id === oid) {
          row.tp1Id = null;
          row.tp1RoutingFailed = true;
          row.tp1ThroughMarket = true;
          log('IB short-sale reject — will park a resting TP1', key, 'code=' + code);
        }
        if (row.tp2Id === oid) {
          row.tp2Id = null;
          row.tp2RoutingFailed = true;
          log('IB short-sale reject — will park a resting TP2', key, 'code=' + code);
        }
        if (row.stopId === oid) {
          row.stopId = null;
          row.stopRoutingFailed = true;
          log('IB short-sale reject — stop not parked', key, 'code=' + code);
        }
      }
      saveState(state);
      return;
    }
    if (isSessionBlockedError(code, message)) {
      releasePending(oid);
      for (const [key, row] of Object.entries(state.byKey || {})) {
        if (!row) continue;
        if (row.tp1Id === oid) {
          row.tp1Id = null;
          row.tp1SessionBlocked = true;
          log('IB session reject — TP1 deferred to cash RTH', key, 'code=' + code);
        }
        if (row.tp2Id === oid) {
          row.tp2Id = null;
          row.tp2SessionBlocked = true;
          log('IB session reject — TP2 deferred to cash RTH', key, 'code=' + code);
        }
        if (row.stopId === oid) {
          row.stopId = null;
          row.stopSessionBlocked = true;
          log('IB session reject — stop deferred to cash RTH', key, 'code=' + code);
        }
        if (row.parentId === oid && !row.entryFilled) {
          row.contractRejected = true;
          forceReconcile = true;
        }
      }
      saveState(state);
      forceReconcile = true;
      return;
    }
    if (!isRoutingError(code)) return;
    if (pending.retried) {
      releasePending(oid);
      markChildUnparked(oid, pending.exchange + ' and fallback both error 200');
      return;
    }
    const nextEx = fallbackExchange(pending.exchange, pending.contract);
    if (!nextEx || nextEx === pending.exchange) {
      releasePending(oid);
      markChildUnparked(oid, 'error 200 no fallback from ' + pending.exchange);
      return;
    }
    const clientId = pending.clientId || clientForOrder(oid, {
      orderClients: state.orderClients,
      row: rowOwningOrder(state.byKey, oid),
      managerId: activeClientId
    });
    const newId = nid(clientId);
    pending.retried = true;
    releasePending(oid);
    remapPendingOrderId(oid, newId);
    const oc = placeableContract(pending.contract, nextEx);
    const order = { ...pending.order, orderId: newId };
    pendingOrders.set(newId, {
      contract: pending.contract,
      order,
      label: pending.label,
      exchange: nextEx,
      retried: true,
      clientId
    });
    bumpInflight(clientId, 1);
    const retryApi = (slotByClientId(clientId) && slotByClientId(clientId).api) || ib;
    retryApi.placeOrder(newId, oc, order);
    log('IB error 200 — retry', pending.label, pending.exchange, '→', nextEx,
      'oid=' + oid, '→', newId, 'client=' + clientId, oc.symbol || '');
    saveState(state);
    forceReconcile = true;
  }

  /** Place / replace an order. Always venue-routes the contract (SEHK vs SMART). */
  function transmitOrder(orderId, contract, order, label, exchangeOverride) {
    if (LIVE_ROLE && !liveOrdersAllowed()) {
      log('LIVE LOCK refuse order', label, JSON.stringify({ orderId, contract: contract && contract.symbol, ...order }));
      return;
    }
    if (DRY || !ib) { log('DRY order', label, JSON.stringify({ orderId, contract: contract && contract.symbol, ...order })); return; }
    const oc = placeableContract(contract, exchangeOverride);
    const clientId = clientForOrder(orderId, {
      orderClients: state.orderClients,
      row: rowOwningOrder(state.byKey, orderId),
      managerId: activeClientId
    });
    rememberOrderClient(state.orderClients, orderId, clientId);
    pendingOrders.set(Number(orderId), {
      contract,
      order: { ...order, orderId },
      label,
      exchange: oc && oc.exchange,
      retried: false,
      clientId
    });
    bumpInflight(clientId, 1);
    const api = apiForOrderId(orderId);
    if (!api) {
      log('order skipped — no socket for client', clientId, label, 'oid=' + orderId);
      releasePending(Number(orderId));
      return;
    }
    api.placeOrder(orderId, oc, order);
    log('order sent', label, oc && oc.symbol, 'exch=' + (oc && oc.exchange),
      order.action, order.orderType, 'qty=' + order.totalQuantity,
      order.lmtPrice != null ? 'lmt=' + order.lmtPrice : '', order.auxPrice != null ? 'stp=' + order.auxPrice : '',
      'tif=' + (order.tif || ''), 'outsideRth=' + !!order.outsideRth, 'client=' + clientId);
  }

  function cancelOrder(orderId, label) {
    if (orderId == null) return;
    if (unknownOrderIds.has(Number(orderId))) return;
    if (DRY || !ib) { log('DRY cancel', label, orderId); return; }
    const api = apiForOrderId(orderId);
    if (!api) {
      log('cancel skipped — no socket for client',
        clientForOrder(orderId, { orderClients: state.orderClients, row: rowOwningOrder(state.byKey, orderId), managerId: activeClientId }),
        label, orderId);
      return;
    }
    try {
      _bridgeCancelRequestedAt.set(Number(orderId), Date.now());
      api.cancelOrder(orderId);
      log('cancel sent', label, orderId, 'client=' + clientForOrder(orderId, { orderClients: state.orderClients, row: rowOwningOrder(state.byKey, orderId), managerId: activeClientId }));
    } catch (e) {
      _bridgeCancelRequestedAt.delete(Number(orderId));
      log('cancel failed', label, orderId, e.message);
    }
  }

  function bridgeRequestedCancel(orderId) {
    const at = Number(_bridgeCancelRequestedAt.get(Number(orderId)) || 0);
    if (!(at > 0)) return false;
    if (Date.now() - at > 10 * 60 * 1000) {
      _bridgeCancelRequestedAt.delete(Number(orderId));
      return false;
    }
    return true;
  }

  /** Wait until IB acks cancel (or timeout). Used to close the place-then-cancel double-fill window. */
  function waitCancel(orderId, timeoutMs = 3000) {
    if (orderId == null || DRY || !ib) return Promise.resolve('skip');
    return new Promise(resolve => {
      const prev = _cancelWaiters.get(orderId);
      if (prev) { try { clearTimeout(prev.timer); prev.resolve('superseded'); } catch (_) {} }
      const timer = setTimeout(() => {
        _cancelWaiters.delete(orderId);
        resolve('timeout');
      }, timeoutMs);
      _cancelWaiters.set(orderId, { resolve, timer });
    });
  }

  function noteCancelAck(orderId, status) {
    const w = _cancelWaiters.get(orderId);
    if (!w) return;
    clearTimeout(w.timer);
    _cancelWaiters.delete(orderId);
    w.resolve(status || 'Cancelled');
  }

  function ibQuoteForTicker(ticker) {
    const pm = portfolioMarks.get(ticker);
    if (pm && pm.price > 0) return Number(pm.price);
    for (const row of mktById.values()) {
      if (!row || row.ticker !== ticker) continue;
      const spreadOk = row.bid > 0 && row.ask > 0 && row.ask >= row.bid;
      const mid = spreadOk ? (row.bid + row.ask) / 2 : null;
      const px = (row.last > 0 ? row.last : null) || mid || (row.close > 0 ? row.close : null);
      if (px > 0) return Number(px);
    }
    return null;
  }

  /** Live IB tick for US pre/post — bid/ask/last, never yesterday's close alone. */
  function ibLiveExtQuote(ticker) {
    for (const row of mktById.values()) {
      if (!row || row.ticker !== ticker) continue;
      const bid = Number(row.bid) || 0;
      const ask = Number(row.ask) || 0;
      const last = Number(row.last) || 0;
      const close = Number(row.close) || 0;
      const tickAt = row.lastTickAt || row.lastAt;
      const fresh = tickAt && (Date.now() - tickAt) < 20 * 60 * 1000;
      const lastIsClose = close > 0 && last > 0 && Math.abs(last - close) < 1e-6;
      const lastOk = last > 0 && fresh && !(lastIsClose && bid <= 0 && ask <= 0);
      const px = lastOk ? last
        : (ask > 0 && bid > 0 ? (ask + bid) / 2
          : (ask || bid || 0));
      if (px > 0 || bid > 0 || ask > 0) {
        return { px: px || ask || bid || last, bid, ask, last, src: 'ibkr' };
      }
    }
    return null;
  }

  function ibExtTradePx(side, q) {
    if (!q) return null;
    const sell = String(side || '').toLowerCase() === 'sell';
    if (sell && q.bid > 0) return q.bid;
    if (!sell && q.ask > 0) return q.ask;
    const px = Number(q.px) || Number(q.last) || 0;
    return px > 0 ? px : null;
  }

  async function waitIbExtQuote(ticker, timeoutMs = 1800) {
    const t0 = Date.now();
    for (;;) {
      const q = ibLiveExtQuote(ticker);
      if (q && (q.ask > 0 || q.bid > 0 || q.px > 0)) return q;
      if (Date.now() - t0 >= timeoutMs) return ibLiveExtQuote(ticker);
      await new Promise(r => setTimeout(r, 200));
    }
  }

  /** US extended quote: IBKR bid/ask/last first; Yahoo only if IB has no tick. */
  async function fetchEntryQuote(ticker, phase, side) {
    const waitMs = (phase === 'pre' || phase === 'post') ? 5000 : 1800;
    const ib = await waitIbExtQuote(ticker, waitMs);
    const ibPx = ibExtTradePx(side, ib);
    if ((phase === 'pre' || phase === 'post') && ibPx > 0) {
      log('IBKR ext quote', ticker, 'phase=' + phase,
        'last=' + ((ib && ib.last) || 'n/a'),
        'bid=' + ((ib && ib.bid) || 'n/a'),
        'ask=' + ((ib && ib.ask) || 'n/a'),
        'trade=' + ibPx);
      return { px: ibPx, src: 'ibkr', bid: ib && ib.bid, ask: ib && ib.ask };
    }
    try {
      const j = await fetchJson('/api/prices?symbols=' + encodeURIComponent(ticker));
      const v = j && j[ticker];
      const pre = Number(v && (v.preMarketPrice ?? v.preMarket));
      const post = Number(v && (v.postMarketPrice ?? v.postMarket));
      const last = Number(v && (v.price ?? v.regularMarketPrice ?? v.last ?? v));
      const state = String((v && v.marketState) || '').toUpperCase();
      let prePx = pre, postPx = post, mktState = state;
      if ((phase === 'pre' || phase === 'post') && !(prePx > 0) && !(postPx > 0)) {
        const y = await fetchYahooExtQuote(ticker);
        if (y) {
          if (y.pre > 0) prePx = y.pre;
          if (y.post > 0) postPx = y.post;
          if (y.state) mktState = y.state;
          log('yahoo ext fallback', ticker, y.state || '', 'pre=' + (y.pre || 'n/a'), 'post=' + (y.post || 'n/a'));
        }
      }
      if ((phase === 'pre' || mktState === 'PRE') && prePx > 0) {
        return { px: prePx, src: 'pre', bid: ib && ib.bid, ask: ib && ib.ask };
      }
      if ((phase === 'post' || mktState === 'POST') && postPx > 0) {
        return { px: postPx, src: 'post', bid: ib && ib.bid, ask: ib && ib.ask };
      }
      if (phase === 'pre' || phase === 'post') {
        return { px: null, src: null };
      }
      if (ibPx > 0) return { px: ibPx, src: 'ibkr', bid: ib && ib.bid, ask: ib && ib.ask };
      if (last > 0) return { px: last, src: 'last' };
    } catch (e) { log('entry quote fetch failed', ticker, e.message); }
    if (ibPx > 0) return { px: ibPx, src: 'ibkr' };
    const stale = ibQuoteForTicker(ticker);
    if (phase !== 'pre' && phase !== 'post' && stale > 0) return { px: stale, src: 'ibkr' };
    return { px: null, src: null };
  }

  // ── Entry: full bracket ────────────────────────────────────────────────────
  async function placeBracket(evt) {
    // Hard choke: poll, seed, and re-arm all go through here. A 02:10 SGT emit
    // must not place even if reconcile thinks state is missing.
    const releaseBlock = entryReleaseBlock(evt);
    if (releaseBlock && !evt.carryUnfilled) {
      log('placeBracket blocked (' + releaseBlock + '):', evt && (evt.key || evt.ticker),
        'entryDate=', evt && (evt.entryDate || evt.t) || 'missing',
        'releaseHour=', ENTRY_RELEASE_HOUR_SGT);
      return null;
    }
    if (!isManualEntryBypass(evt) && !evt.carryUnfilled && !momentumNoStopEntry(evt) && !evt.setupId) {
      try {
        const picks = await fetchJson('/api/dashboard/picks');
        if (!boardPublishedAtRelease(picks && picks.dashTs)) {
          log('placeBracket blocked (board is not the 06:00 SGT publish):',
            evt && (evt.key || evt.ticker), 'dashTs=', picks && picks.dashTs);
          return null;
        }
        if (picks && picks.dashData
          && !publishedBoardHasPick(picks.dashData, evt.ticker, evt.hz || 'short', evt.side)) {
          log('placeBracket blocked (not on published board):', evt && (evt.key || evt.ticker));
          return null;
        }
      } catch (e) {
        log('placeBracket blocked (board check failed closed):', evt && (evt.key || evt.ticker), e.message);
        return null;
      }
    }
    if (evt.setupId && EVIDENCE_SETUPS[evt.setupId]?.signalsOnly) {
      log('signals-only setup, not sent to IBKR:', evt.ticker, evt.setupId);
      return null;
    }
    let contract = toContract(evt.ticker);
    if (evt.setupId && contract) {
      const mapped = instrumentFor(evt.ticker, evt.entry);
      if (mapped.kind === 'micro_future') {
        log(`setup-book instrument ${evt.ticker} -> ${mapped.instrument} x${mapped.multiplier}`);
        contract = {
          ...contract,
          symbol: mapped.instrument,
          multiplier: mapped.multiplier,
          secType: 'FUT',
        };
      } else if (mapped.kind === 'etf' && mapped.instrument) {
        log(`setup-book instrument ${evt.ticker} -> ETF ${mapped.instrument}`);
        contract = toContract(mapped.instrument) || contract;
      } else if (mapped.kind === 'unmapped_future') {
        log(`setup-book instrument ${evt.ticker} has no micro or ETF; using ${contract.symbol}`);
      }
    }
    if (!contract) {
      log('skip entry (unsupported instrument for IB paper):', evt.ticker);
      return null;
    }
    if (contract.secType === 'FUT') contract.entryPx = Number(evt.entry) || undefined;
    if (isCommodityYahoo(evt.ticker) && !evt.userReentry) {
      const wantY = normalizeYahooTicker(evt.ticker);
      for (const held of posMap.values()) {
        if (!held || !held.pos || !held.contract || held.contract.secType !== 'FUT') continue;
        const haveY = normalizeYahooTicker(yahooFromContract(held.contract));
        if (haveY !== wantY) continue;
        const sameDir = evt.side === 'sell' ? held.pos < 0 : held.pos > 0;
        if (sameDir) {
          log('skip entry — already holding', evt.ticker, 'via',
            held.contract.symbol, 'qty=' + held.pos, '(will not stack a mini on the live lot)');
          return null;
        }
      }
    }
    contract = await resolveInstrument(contract);
    if (contract.secType === 'FUT' && !contract.lastTradeDateOrContractMonth && !contract.conId) {
      log('skip entry (futures front month unresolved):', evt.ticker);
      return null;
    }
    const isSell = evt.side === 'sell';
    const lot = await resolveLot(contract);
    contract.lotHint = lot;
    const rawStop = initialProtectiveStop(evt);
    const nlv = Number(accountSnap.netLiquidation || evt.accountNlv);
    ensureMktData(evt.ticker, contract);
    const sizingQuote = DRY ? null : await waitIbExtQuote(evt.ticker, 800);
    const sizingMid = sizingQuote && sizingQuote.bid > 0 && sizingQuote.ask > 0
      ? (sizingQuote.bid + sizingQuote.ask) / 2 : 0;
    const liveSpreadBps = sizingMid > 0
      ? ((sizingQuote.ask - sizingQuote.bid) / sizingMid) * 10000 : null;
    const boardEntry = (scheduledEntryReleaseAllowed(evt) || !!evt.carryUnfilled) && !evt.userReentry;
    const availLiq = Number(accountSnap.netLiquidityAvailable != null
      ? accountSnap.netLiquidityAvailable : accountSnap.availableFunds);
    const momentumTicket = EVIDENCE_SETUPS[evt.setupId]?.kind === 'momentum'
      || EVIDENCE_SETUPS[evt.setupId]?.kind === 'tom';
    const ticketUsd = setupTicketUsd(evt.setupId);
    const split = await shareSplit(evt.entry, contract, lot, {
      nlv,
      stop: rawStop > 0 ? rawStop : (momentumTicket ? Number(evt.entry) * 0.99 : rawStop),
      advShares: evt.advShares,
      spreadBps: Number.isFinite(liveSpreadBps) ? liveSpreadBps : evt.spreadBps,
      drawdownPct: Number(evt.drawdownPct) || 0,
      capitalScale: evt.capitalScale,
      allowMinLot: boardEntry || !!evt.setupId,
      ticketNotionalUsd: evt.setupId ? ticketUsd : undefined,
      setupBook: !!evt.setupId,
      netLiquidityAvailable: availLiq,
      liquidityFloorPct: 1 - MAX_CAPITAL_UTILIZATION_PCT
    });
    if (evt.userReentry) {
      const forceQty = Number(evt.qtyTotal || evt.sharesTotal);
      if (forceQty > 0) {
        const sold = tp1OrderQty(forceQty, lot) || 0;
        split.total = forceQty;
        split.sold = Math.min(sold, forceQty);
        split.runner = Math.max(0, forceQty - split.sold);
      }
    }
    let setupShape = null;
    if (evt.setupId && !evt.userReentry) {
      setupShape = setupOrderShape(evt.setupId, split.total, lot);
      const shape = setupShape;
      if (!shape || shape.executable === false) {
        log('skip setup-book entry (unexecutable tested split):',
          evt.ticker, evt.setupId, shape?.reason || 'invalid-shape');
        return null;
      }
      split.sold = shape.targetQuantity;
      split.runner = shape.runnerQuantity;
    }
    if (Number(evt.remainderQty) > 0 && split.total > 0) {
      const ordered = Number(evt.remainderQty);
      const base = Number(evt.positionQty) > 0 ? Number(evt.positionQty) : split.total;
      if (split.risk && Number(split.risk.notionalUsd) > 0 && base > 0) {
        split.risk.notionalUsd = Number(split.risk.notionalUsd) * (ordered / base);
      }
      split.total = ordered;
      if (evt.setupId && !evt.userReentry) {
        setupShape = setupOrderShape(evt.setupId, ordered, lot);
        if (setupShape && setupShape.executable !== false) {
          split.sold = setupShape.targetQuantity;
          split.runner = setupShape.runnerQuantity;
        }
      }
    }
    if (!(split.total > 0)) {
      log('skip entry — zero size for', evt.ticker, 'entry', evt.entry, 'lot', lot);
      postJson('/api/ibkr/risk-decision', {
        decisionId: evt.decisionId || null,
        ticker: evt.ticker,
        allowed: false,
        reasons: [split.risk && split.risk.reason || 'zero-size'],
        sizing: split.risk || null
      }).catch(error => log('risk-decision report failed', error.message));
      return null;
    }
    if (evt.setupId) {
      const lotUsd = Number(split.risk?.notionalUsd) && split.total > 0
        ? Number(split.risk.notionalUsd) / (split.total / Math.max(1, lot))
        : 0;
      if (split.risk?.exceedsTicket) {
        log('setup ticket exceeded by minimum lot', evt.ticker, evt.setupId,
          `notional=${split.risk.notionalUsd} ticket=${ticketUsd}`);
      }
      const setupCapacity = evaluateSetupCapacity(
        evt.setupId,
        Object.values(state.byKey || {}),
        split.risk?.notionalUsd,
        nlv,
        { minimumLot: split.risk?.exceedsTicket === true || (lotUsd > ticketUsd) },
      );
      const capitalRows = Object.entries(state.byKey || {}).map(([rowKey, capitalRow]) => (
        capitalRow ? { ...capitalRow, key: rowKey } : capitalRow
      ));
      const pool = evaluateCapitalPool(evt.setupId, capitalRows, split.risk?.notionalUsd, {
        availableFunds: accountSnap.availableFunds,
        buyingPower: accountSnap.buyingPower,
        excessLiquidity: accountSnap.excessLiquidity,
        netLiquidation: accountSnap.netLiquidation,
        grossPositionValue: accountSnap.grossPositionValue,
        lookAheadAvailableFunds: accountSnap.lookAheadAvailableFunds,
        lookAheadExcessLiquidity: accountSnap.lookAheadExcessLiquidity,
        summaryAt: accountSnap.summaryAt,
      }, { ticker: evt.ticker, key: evt.key, session: contract && contract.usRth ? 'US' : undefined });
      if (pool.applied && !pool.allowed) {
        log(pool.log, evt.ticker, evt.setupId, pool.detail || pool.reason,
          `open=${pool.plan?.open ?? 0}/${pool.plan?.slots ?? 0}`);
        postJson('/api/setup-book/skip', {
          ticker: evt.ticker,
          setupId: evt.setupId,
          reason: pool.reason,
          detail: pool.detail || pool.reason,
        }).catch(error => log('skip report failed', error.message));
        return null;
      }
      if (!setupCapacity.allowed) {
        log('skipped: capacity', evt.ticker, evt.setupId,
          setupCapacity.reason,
          `positions=${setupCapacity.openPositions ?? 0}/${setupCapacity.capacity?.maxPositions ?? 0}`,
          `notional=${setupCapacity.openNotionalUsd ?? 0}+${setupCapacity.candidateNotionalUsd ?? 0}`
            + `/${setupCapacity.maxNotionalUsd ?? 0}`);
        postJson('/api/ibkr/risk-decision', {
          decisionId: evt.decisionId || null,
          ticker: evt.ticker,
          setupId: evt.setupId,
          allowed: false,
          reasons: ['skipped: capacity', setupCapacity.reason],
          setupCapacity,
        }).catch(error => log('risk-decision report failed', error.message));
        return null;
      }
    }
    // Admission is governed solely by available-capital utilization. Position
    // sizing still enforces per-trade stop risk, liquidity, spread and lot size.
    const portfolioGate = evt.setupId
      ? { allowed: true, reasons: [], setupBookPool: true }
      : evaluateAvailableCapitalAddition({
        nlv,
        availableFunds: availLiq,
        // Charge the full order notional against available capital. This is more
        // conservative than IB margin impact while honoring the sole 75% cap.
        candidateCapitalUsd: split.risk.notionalUsd
      });
        if (!portfolioGate.allowed) {
      logOnce('risk-' + String(evt.ticker || ''), 'capital utilization rejected', evt.ticker, portfolioGate.reasons.join(','),
        'projected=' + ((portfolioGate.projected && portfolioGate.projected.projectedUtilizationPct || 0) * 100).toFixed(2) + '%',
        'limit=' + (MAX_CAPITAL_UTILIZATION_PCT * 100).toFixed(0) + '%');
      if (evt.key) _seedBlocked.add(String(evt.key));
      if (evt.ticker) _seedBlocked.add(String(evt.ticker).toUpperCase());
      postJson('/api/ibkr/risk-decision', {
        decisionId: evt.decisionId || null,
        ticker: evt.ticker,
        allowed: false,
        reasons: portfolioGate.reasons,
        sizing: split.risk,
        projected: portfolioGate.projected
      }).catch(error => log('risk-decision report failed', error.message));
      return null;
    }
    postJson('/api/ibkr/risk-decision', {
      decisionId: evt.decisionId || null,
      ticker: evt.ticker,
      allowed: true,
      reasons: [],
      sizing: split.risk,
      projected: portfolioGate.projected
    }).catch(error => log('risk-decision report failed', error.message));
    const openAction = isSell ? 'SELL' : 'BUY';
    const closeAction = isSell ? 'BUY' : 'SELL';
    // Stops: round away from the market so STP is valid on SEHK tick grid.
    // Nudge one extra HK tick — IB rejected 44.65 (error 110) even though it
    // sits on the 0.05 band; child reject leaves parent transmit=false.
    let stopPx = roundPx(rawStop, contract, isSell ? 'up' : 'down');
    if (contract.market === 'HK' && stopPx > 0) {
      const tick = hkTickSize(stopPx);
      stopPx = roundPx(isSell ? stopPx + tick : stopPx - tick, contract);
    }
    let rawTp1 = Number(evt.tp1);
    if (!(rawTp1 > 0)) rawTp1 = synthesizeTp1Px(Number(evt.entry), evt.hz || 'short', isSell);
    const tp1Px = roundPx(rawTp1, contract, isSell ? 'down' : 'up');
    let rawTp2 = Number(evt.tp2);
    if (!(rawTp2 > 0)) rawTp2 = synthesizeTp2Px(Number(evt.entry), evt.hz || 'short', isSell);
    const tp2Px = rawTp2 > 0 ? roundPx(rawTp2, contract, isSell ? 'down' : 'up') : 0;
    const setupState = evt.setupId ? {
      setupId: evt.setupId,
      setupTag: evt.setupTag || `SETUP_BOOK:${evt.setupId}`,
      ledgerNamespace: evt.ledgerNamespace || `SETUP_BOOK:${evt.setupId}`,
      setupAtr: Number(evt.setupAtr) || null,
      setupStopAtr: Number(evt.setupStopAtr) || null,
      setupPartial: evt.setupPartial === true,
      setupOneLot: setupShape?.oneLotRunner === true,
      setupAmendedExits: EVIDENCE_SETUPS[evt.setupId]?.amendedExits === true,
      setupTimeStopBars: EVIDENCE_SETUPS[evt.setupId]?.amendedExits ? null : (Number(evt.setupTimeStopBars) || null),
      setupNotionalUsd: Number(split.risk?.notionalUsd) || null,
      momentumNoStop: EVIDENCE_SETUPS[evt.setupId]?.kind === 'momentum',
    } : {};
    const momentumNoStop = setupState.momentumNoStop === true;
    if (!momentumNoStop && !(stopPx > 0)) { log('skip entry — no stop level for', evt.ticker); return null; }
    if (!DRY && contract.secType === 'STK' && !(Number(contract.conId) > 0)) {
      // Never manufacture order IDs for a contract IB could not qualify. This
      // row remains recoverable by reconcile, but no phantom "Placed bracket"
      // or order-not-found cancellations are produced.
      log('defer entry — IB stock contract unresolved:', evt.ticker);
      return {
        parentId: null, stopId: null, tp1Id: null, tp2Id: null,
        ticker: evt.ticker, hz: evt.hz, side: evt.side,
        entry: evt.entry, stopPx, originalSl: stopPx, tp1Px, tp2Px, modelTp2: tp2Px, entryStyle: 'CONTRACT-RETRY',
        extLmt: null, qtyTotal: split.total, qtySold: split.sold, qtyRunner: split.runner,
        contract, tp1Done: false, closed: false, deferred: true,
        contractRejected: true, entryFilled: false,
        decisionId: evt.decisionId || null, rulesVersion: evt.rulesVersion || null,
        admittedAt: evt.admittedAt || evt.t || new Date().toISOString(),
        sector: evt.sector || null, country: evt.country || contract.market,
        correlationCluster: evt.correlationCluster || evt.sector || contract.market,
        riskSizing: split.risk,
        portfolioAdmission: portfolioGate,
        ...setupState,
        updated: evt.t || new Date().toISOString(), dry: DRY
      };
    }
    // TSE / SEHK / LSE STP children often 110/201 and never ack. Parent stays
    // transmit:false and the entry never prints (SGRO.L 4 Sep, 6098.T). Transmit
    // the parent alone; park SL/TP1 after fill via ensureWorkingStops.
    const asiaStandalone = parentStandalone(contract);

    // US pre/extended + RTH chase: gate on live quote vs recommended entry.
    // JP RTH: 1% through-limit needs last/quote (native MKT is not a TSE order).
    let quotePx = null;
    let quoteSrc = null;
    const usPhase = contract.usRth ? sessionPhase(contract) : null;
    const jpPhase = contract.market === 'JP' ? sessionPhase(contract) : null;
    const lsePhase = contract.market === 'LSE' ? sessionPhase(contract) : null;
    if (contract.usRth && (usPhase === 'pre' || usPhase === 'post' || usPhase === 'rth')) {
      ensureMktData(evt.ticker, contract);
      const q = await fetchEntryQuote(evt.ticker, usPhase, evt.side);
      quotePx = q.px;
      quoteSrc = q.src;
      if (!(quotePx > 0) && usPhase === 'pre' && String(evt.reason || '') === 'rearm-model-entry') {
        const mark = ibQuoteForTicker(evt.ticker);
        const entryCap = Number(evt.entry) || 0;
        quotePx = mark > 0
          ? (evt.side === 'sell'
            ? Math.max(entryCap, mark * 0.98)
            : Math.min(entryCap, mark * 1.02))
          : entryCap;
        if (quotePx > 0) quoteSrc = mark > 0 ? 'portfolio-cap' : 'recommendation-cap';
      }
    } else if (jpPhase === 'rth' || lsePhase === 'rth') {
      ensureMktData(evt.ticker, contract);
      const q = await fetchEntryQuote(evt.ticker, 'rth', evt.side);
      quotePx = q.px;
      quoteSrc = q.src;
      if (!(quotePx > 0)) {
        const mark = ibQuoteForTicker(evt.ticker);
        quotePx = mark > 0 ? mark : (Number(evt.entry) || 0);
        quoteSrc = mark > 0 ? 'ib-last' : 'recommendation';
      }
    } else if (contract.secType === 'CRYPTO' || contract.market === 'CRYPTO') {
      ensureMktData(evt.ticker, contract);
      const q = await fetchEntryQuote(evt.ticker, 'rth', evt.side);
      quotePx = Number(q && q.px) || Number(ibQuoteForTicker(evt.ticker)) || Number(evt.entry) || 0;
      quoteSrc = (q && q.src) || (quotePx ? 'entry' : null);
    }
    let officialOpen = null;
    let minutesSinceOpen = null;
    if (evt.setupId) {
      minutesSinceOpen = minutesSinceCashOpen(contract);
      if (sessionPhase(contract) === 'rth' && minutesSinceOpen > LATE_AFTER_MIN) {
        const bars = await fetchYahooDailyBars(evt.ticker);
        officialOpen = latestSessionOpen(bars, Date.now());
      }
    }
    const parentSpec = parentEntrySpec(contract, openAction, split.total, {
      side: evt.side, entryPx: evt.entry, quotePx,
      setupId: evt.setupId,
      usSetupPremarket: isUsSetupBookBuy(evt),
      nowMs: Date.now(),
      minutesSinceOpen,
      officialOpen,
      forceOpg: !!evt.forceOpg,
      momentumOpen: !!evt.momentumOpen,
      forceExt: String(evt.reason || '') === 'rearm-model-entry',
      skipChase: !!evt.skipChase || (!!evt.userReentry && !evt.restoreMustPrint),
      throughPct: Number(evt.throughPct) > 0 ? Number(evt.throughPct) : undefined,
      prevExtLmt: Number(evt.prevExtLmt) > 0 ? Number(evt.prevExtLmt) : undefined
    });
    if (parentSpec.defer) {
      log('defer entry', evt.ticker, parentSpec.entryStyle, 'phase=', sessionPhase(contract));
      // Keep a stub so lunch/closed names re-arm at the next session instead of
      // vanishing (0669.HK 17 Aug: DEFER-LUNCH returned null → no row → no 13:00 fire).
      return {
        parentId: null, stopId: null, tp1Id: null, tp2Id: null,
        ticker: evt.ticker, hz: evt.hz, side: evt.side,
        entry: evt.entry, stopPx, originalSl: stopPx, tp1Px, tp2Px, modelTp2: tp2Px, entryStyle: parentSpec.entryStyle,
        extLmt: null, qtyTotal: split.total, qtySold: split.sold, qtyRunner: split.runner,
        contract, tp1Done: false, closed: false, deferred: true,
        entryFilled: false, decisionId: evt.decisionId || null,
        rulesVersion: evt.rulesVersion || null,
        admittedAt: evt.admittedAt || evt.t || new Date().toISOString(),
        sector: evt.sector || null, country: evt.country || contract.market,
        correlationCluster: evt.correlationCluster || evt.sector || contract.market,
        riskSizing: split.risk, portfolioAdmission: portfolioGate,
        ...setupState,
        userReentry: evt.userReentry === true,
        updated: evt.t || new Date().toISOString(), dry: DRY
      };
    }
    const execSlot = pickExecSlot();
    const execClientId = execSlot ? execSlot.clientId : activeClientId;
    const parentId = nid(execClientId);
    const oneLotRunner = setupShape?.oneLotRunner === true;
    const children = entryChildFlags({
      asiaStandalone, momentumNoStop, oneLotRunner, tp1Px, tp2Px,
      sold: split.sold, runner: split.runner,
    });
    const stopId = children.stop ? nid(execClientId) : null;
    const tp1Id = children.tp1 ? nid(execClientId) : null;
    const initialTp2Id = children.tp2 ? nid(execClientId) : null;
    const { entryStyle, defer, ...parentFields } = parentSpec;
    const usPremarketAlone = entryStyle === 'LMT-PRE' || evt.usPremarketEntry === true;
    const parent = baseOrder({ orderId: parentId, ...parentFields });
    if (asiaStandalone || momentumNoStop || usPremarketAlone) parent.transmit = true;
    const fullTp1 = !oneLotRunner && split.sold > 0 && !(split.runner > 0);
    const oca = (fullTp1 || oneLotRunner) ? { ocaGroup: ocaGroupForKey(evt.key || evt.ticker), ocaType: 1 } : {};
    // Stop child: FULL quantity — pre-TP1 an SL hit closes the whole position
    // (identical to the simulator's sl_hit). GTC so it survives sessions.
    // 1-lot / 1-contract: OCA with TP1 so a TP1 fill cannot leave a live STP.
    const stopOrder = (!asiaStandalone && !usPremarketAlone && stopId != null) ? baseOrder({
      orderId: stopId, action: closeAction, orderType: 'STP',
      auxPrice: stopPx, totalQuantity: split.total,
      parentId, transmit: tp1Id == null,
      outsideRth: ORDER_OUTSIDE_RTH,
      ...oca
    }) : null;
    // TP1 child: 50% on splittable names; 100% (OCA with stop) when unsplittable.
    const tp1Order = (!asiaStandalone && !usPremarketAlone && tp1Id != null) ? baseOrder({
      orderId: tp1Id, action: closeAction, orderType: 'LMT',
      lmtPrice: tp1Px, totalQuantity: split.sold,
      parentId, outsideRth: ORDER_OUTSIDE_RTH, transmit: true,
      ...oca
    }) : null;
    const initialTp2Order = (!asiaStandalone && !usPremarketAlone && initialTp2Id != null) ? baseOrder({
      orderId: initialTp2Id, action: closeAction, orderType: 'LMT',
      lmtPrice: tp2Px, totalQuantity: split.runner,
      parentId, outsideRth: ORDER_OUTSIDE_RTH, transmit: true,
      ...oca
    }) : null;
    const placeEx = String(evt.placeExchange || '').toUpperCase() || undefined;

    if (DRY || !ib) {
      log('DRY bracket', evt.ticker, evt.side, JSON.stringify({ contract, parent, stopOrder, tp1Order, split, entryStyle, phase: sessionPhase(contract), quotePx, quoteSrc, asiaStandalone, placeEx }, null, 1));
    } else {
      const oc = placeableContract(contract, placeEx);
      transmitOrder(parentId, contract, parent, 'entry ' + evt.ticker, placeEx);
      if (stopOrder) transmitOrder(stopId, contract, stopOrder, 'stop ' + evt.ticker, placeEx);
      if (tp1Order) transmitOrder(tp1Id, contract, tp1Order, 'tp1 ' + evt.ticker, placeEx);
      if (initialTp2Order) transmitOrder(initialTp2Id, contract, initialTp2Order, 'setup tp2 ' + evt.ticker, placeEx);
      const gateNote = (contract.usRth && (sessionPhase(contract) === 'pre' || sessionPhase(contract) === 'post'))
        || ((contract.market === 'JP' || contract.market === 'LSE') && sessionPhase(contract) === 'rth')
        ? ` quote=${quotePx != null ? quotePx : 'n/a'}(${quoteSrc || 'none'}) vs entry=${roundPx(evt.entry, contract)} lmt=${parent.lmtPrice != null ? parent.lmtPrice : 'n/a'} → ${entryStyle}`
        : '';
      const sizeNote = contract.secType === 'FUT'
        ? ` futMonth=${contract.lastTradeDateOrContractMonth} mult=${contract.multiplier}`
        : (contract.secType === 'CRYPTO' ? ' crypto' : '');
      const bb = contract.bloomberg || bloombergTicker(evt.ticker);
      const listingNote = bb ? ` ${bb}` : '';
      const jpNote = asiaStandalone ? ' asiaStandalone=1' : '';
      log('Placed bracket', evt.ticker + listingNote, evt.side,
        `exch=${(oc && oc.exchange) || contract.primaryExch || contract.market || ''} style=${entryStyle} phase=${sessionPhase(contract)} qty=${split.total} sizePx=${roundPx(evt.entry, contract)} stop=${stopPx}(full) tp1=${tp1Px}x${split.sold} runner=${split.runner}${sizeNote}${gateNote}${jpNote}`);
    }
    const parkedStopId = usPremarketAlone ? null : stopId;
    const parkedTp1Id = usPremarketAlone ? null : tp1Id;
    const parkedTp2Id = usPremarketAlone ? null : initialTp2Id;
    return {
      parentId, stopId: parkedStopId, tp1Id: parkedTp1Id, tp2Id: parkedTp2Id,
      ticker: evt.ticker, hz: evt.hz, side: evt.side,
      entry: evt.entry, stopPx, originalSl: stopPx, tp1Px, tp2Px, modelTp2: tp2Px, entryStyle,
      extLmt: parent.lmtPrice != null ? Number(parent.lmtPrice) : null,
      qtyTotal: split.total, qtySold: split.sold, qtyRunner: split.runner,
      contract, tp1Done: false, closed: false,
      oneLotRunner,
      tp1Touched: false,
      ocaLinked: oneLotRunner || !!(split.sold > 0 && !(split.runner > 0)),
      decisionId: evt.decisionId || null,
      rulesVersion: evt.rulesVersion || null,
      admittedAt: evt.admittedAt || evt.t || new Date().toISOString(),
      sector: evt.sector || null, country: evt.country || contract.market,
      correlationCluster: evt.correlationCluster || evt.sector || contract.market,
      arrivalPrice: quotePx || Number(evt.entry) || null,
      quoteSource: quoteSrc || null,
      orderSubmittedAt: new Date().toISOString(),
      placeClientId: execClientId,
      parentClientId: execClientId,
      stopClientId: stopId != null ? execClientId : null,
      tp1ClientId: tp1Id != null ? execClientId : null,
      placeExchange: (placeEx || preferredExchange(contract) || '').toUpperCase() || null,
      riskSizing: split.risk,
      portfolioAdmission: portfolioGate,
      ...setupState,
      userReentry: evt.userReentry === true,
      usPremarketEntry: usPremarketAlone,
      updated: evt.t || new Date().toISOString(), dry: DRY
    };
  }

  // ── TP1 fill → resize stop to runner; SL shifts by the entry→TP1 % ───────
  function runnerStopPx(row, trail) {
    if (row?.setupId && row.oneLotRunner && row.tp1Touched) {
      const entryPx = Number(row.ibAvgFill || row.entry) || 0;
      const raw = Number(trail) || entryPx;
      return roundPx(Math.max(raw, entryPx), row.contract);
    }
    if (row?.setupId && EVIDENCE_SETUPS[row.setupId]?.kind !== 'current_engine') {
      return roundPx(Number(row.ibAvgFill || row.entry), row.contract);
    }
    const raw = Number(trail != null ? trail : row.stopPx) || 0;
    const entryPx = Number(row.ibAvgFill || row.entry) || 0;
    if (!(raw > 0) && !(entryPx > 0)) return 0;
    const rounded = roundPx(raw || entryPx, row.contract);
    if (!(entryPx > 0)) return rounded;
    return row.side === 'sell'
      ? Math.min(rounded, roundPx(entryPx, row.contract))
      : Math.max(rounded, roundPx(entryPx, row.contract));
  }

  // Post-TP1 TP2 and TSL are one reducing OCA pair. Use type 2 so an
  // intentionally partial TP2 fill reduces, rather than cancels, the runner
  // stop and TP2 remainder. Type 1 would cancel the sibling on the first
  // partial fill and leave the residual runner unprotected.
  function runnerOcaGroupForKey(key, row) {
    if (!row.runnerOcaGroup) row.runnerOcaGroup = `${ocaGroupForKey(key)}-runner`;
    return row.runnerOcaGroup;
  }

  function runnerStopOrder(row, key, fields) {
    const order = {
      ...fields,
      action: fields.action || (row.side === 'sell' ? 'BUY' : 'SELL'),
      orderType: 'STP',
      tif: 'GTC',
      outsideRth: fields.outsideRth == null ? ORDER_OUTSIDE_RTH : fields.outsideRth,
      transmit: fields.transmit !== false
    };
    if (row.tp1Done === true) {
      order.ocaGroup = runnerOcaGroupForKey(key, row);
      // Prefer an explicit type from the caller (live repair must not revise
      // IB ocaType in place — error 10327). New parks default to type 2.
      order.ocaType = fields.ocaType != null ? Number(fields.ocaType) : 2;
    }
    return baseOrder(order);
  }

  function protectiveStopOrder(row, key, fields) {
    const stopFields = row && row.usPremarketEntry ? { ...fields, outsideRth: false } : fields;
    return row.tp1Done === true
      ? runnerStopOrder(row, key, stopFields)
      : baseOrder({ ...stopFields, orderType: 'STP' });
  }

  const RUNNER_STOP_ACK_GRACE_MS = 10 * 60 * 1000;
  function runnerStopRecentlyAcknowledged(row) {
    const at = Date.parse(row && row.stopAcknowledgedAt || '');
    return row && row.stopId != null
      && Number(row.stopAcknowledgedId) === Number(row.stopId)
      && Number.isFinite(at) && Date.now() - at >= 0 && Date.now() - at <= RUNNER_STOP_ACK_GRACE_MS;
  }

  function sameContractAndSide(a, b) {
    if (!a || !b || String(a.side || 'buy') !== String(b.side || 'buy')) return false;
    const aConId = Number(a.contract && a.contract.conId) || 0;
    const bConId = Number(b.contract && b.contract.conId) || 0;
    if (aConId > 0 && bConId > 0) return aConId === bConId;
    return normalizeYahooTicker(a.ticker) === normalizeYahooTicker(b.ticker);
  }

  // IB reports one net position per contract, but the bridge can hold multiple
  // model rows for it. Never size an exit from the net position alone.
  function attributedRunnerQty(key, row, posInDir) {
    const desired = Math.max(0, (Number(row.qtyRunner) || 0) - (Number(row.tp2FilledQty) || 0));
    if (!(desired > 0) || !(posInDir > 0)) return { qty: 0, ambiguous: false };
    let siblingQty = 0;
    for (const [otherKey, other] of Object.entries(state.byKey || {})) {
      if (otherKey === key || !other || other.closed || !other.entryFilled || !sameContractAndSide(row, other)) continue;
      const claimed = other.tp1Done
        ? Math.max(0, Number(other.qtyRunner) - Number(other.tp2FilledQty || 0))
        : Math.max(0, Number(other.qtyTotal));
      if (!(claimed > 0)) {
        return { qty: 0, ambiguous: true, reason: `sibling ${otherKey} has no attributable quantity` };
      }
      siblingQty += claimed;
    }
    const available = posInDir - siblingQty;
    if (!(available > 0)) {
      return { qty: 0, ambiguous: true, reason: `siblings claim ${siblingQty} of ${posInDir}` };
    }
    return { qty: Math.min(desired, available), ambiguous: false, siblingQty };
  }

  /** Remaining shares are the runner: no TP1 child, STP at TSL (BE floor). */
  function restoreRunnerStop(key, row, qty) {
    if (!row || !(qty > 0) || !row.contract) return false;
    if (!row.tp1Done) {
      log('runner TSL restore skipped — no real TP1 print', key);
      return false;
    }
    const stp = runnerStopPx(row, row.stopPx);
    if (!(stp > 0)) return false;
    const y = normalizeYahooTicker(row.ticker);
    const lastPx = Number(portfolioMarks.get(y) && portfolioMarks.get(y).price)
      || Number(portfolioMarks.get(row.ticker) && portfolioMarks.get(row.ticker).price)
      || 0;
    const through = lastPx > 0 && (row.side === 'sell' ? lastPx >= stp : lastPx <= stp);
    if (through) {
      log('runner TSL restore skipped — stop through last', key, 'stp', stp, 'last', lastPx);
      return false;
    }
    if (row.tp1Id != null) {
      cancelOrder(row.tp1Id, 'runner resume — no TP1 ' + key);
      row.tp1Id = null;
    }
    const sid = nidForRow(row);
    row.stopId = sid;
    row.stopClientId = state.orderClients[sid] || row.placeClientId;
    row.stopPx = stp;
    row.qtyRunner = qty;
    row.qtySold = Math.max(0, (Number(row.qtyTotal) || qty) - qty);
    transmitOrder(sid, row.contract, runnerStopOrder(row, key, {
      orderId: sid, auxPrice: stp, totalQuantity: qty
    }), 'runner TSL restore ' + key);
    return true;
  }

  /** Rebase setup rows by frozen ATR distances; legacy rows by percentages. */
  function applyFillRebase(key, row, fillPx) {
    if (!row || row.closed || row.tp1Done) return false;
    if (!(Number(fillPx) > 0) || !row.contract) return false;
    if (!(Number(row.modelEntry) > 0)) row.modelEntry = Number(row.entry);
    if (!(Number(row.modelTp1) > 0) && Number(row.tp1Px) > 0) row.modelTp1 = Number(row.tp1Px);
    if (!(Number(row.modelSl) > 0)) row.modelSl = Number(row.originalSl || row.stopPx);
    if (!(Number(row.modelTp2) > 0) && Number(row.tp2Px) > 0) row.modelTp2 = Number(row.tp2Px);
    const setupLevels = row.setupId
      ? setupFillLevels(row.setupId, fillPx, row.setupAtr)
      : null;
    const planned = setupLevels
      ? {
        fillPx: setupLevels.entry,
        tp1: setupLevels.target1,
        tp2: setupLevels.target2,
        sl: setupLevels.stop,
      }
      : rebaseExitsFromFill({
        modelEntry: row.modelEntry,
        modelTp1: row.modelTp1,
        modelSl: row.modelSl,
        modelTp2: row.modelTp2,
        fillPx
      });
    if (!planned) return false;
    const isSell = row.side === 'sell';
    const tp1 = planned.tp1 > 0
      ? roundPx(planned.tp1, row.contract, isSell ? 'down' : 'up')
      : 0;
    const sl = planned.sl > 0
      ? roundPx(planned.sl, row.contract, isSell ? 'up' : 'down')
      : 0;
    if (!(sl > 0) && !(tp1 > 0)) return false;
    const tp1Same = !(tp1 > 0) || Math.abs(tp1 - Number(row.tp1Px || 0)) < 1e-9;
    const slSame = !(sl > 0) || Math.abs(sl - Number(row.stopPx || 0)) < 1e-9;
    const filledQty = Number(row.qtyFilled) || 0;
    const stopQty = row.usPremarketEntry && filledQty > 0
      ? filledQty
      : (Number(row.qtyTotal) || 0);
    const qtyChanged = row.usPremarketEntry && Number(row.stopQtyLive) !== stopQty;
    if (tp1Same && slSame && !qtyChanged) return false;
    if (tp1 > 0) row.tp1Px = tp1;
    if (sl > 0) {
      row.stopPx = sl;
      row.originalSl = sl;
    }
    if (planned.tp2 > 0) row.tp2Px = roundPx(planned.tp2, row.contract);
    row.ibAvgFill = Number(planned.fillPx || fillPx);
    const closeAction = isSell ? 'BUY' : 'SELL';
    const oca = (!(Number(row.qtyRunner) > 0) && Number(row.qtySold) > 0)
      ? { ocaGroup: ocaGroupForKey(key), ocaType: 1 } : {};
    if ((!tp1Same || qtyChanged) && Number(row.qtySold) > 0) {
      if (row.tp1Id != null) cancelOrder(row.tp1Id, 'TP1 rebase replace ' + key);
      const tp1Id = nidForRow(row);
      row.tp1Id = tp1Id;
      row.tp1ClientId = state.orderClients[tp1Id] || row.placeClientId;
      transmitOrder(tp1Id, row.contract, baseOrder({
        orderId: tp1Id, action: closeAction, orderType: 'LMT',
        lmtPrice: tp1, totalQuantity: row.qtySold, transmit: true, ...oca
      }), 'TP1 rebase ' + key);
    }
    if ((!slSame || qtyChanged) && stopQty > 0) {
      if (row.stopId != null) cancelOrder(row.stopId, 'SL rebase replace ' + key);
      const sid = nidForRow(row);
      row.stopId = sid;
      row.stopClientId = state.orderClients[sid] || row.placeClientId;
      row.stopQtyLive = stopQty;
      const stopFields = {
        orderId: sid, action: closeAction, orderType: 'STP',
        auxPrice: sl, totalQuantity: stopQty, transmit: true, ...oca
      };
      if (row.usPremarketEntry) stopFields.outsideRth = false;
      transmitOrder(sid, row.contract, baseOrder(stopFields), 'SL rebase ' + key);
    }
    log(row.setupId ? 'REBASE setup ATR exits from fill' : 'REBASE exits from fill',
      key, 'fill=' + fillPx,
      'model=' + row.modelEntry, 'tp1=' + (tp1 || row.tp1Px), 'sl=' + (sl || row.stopPx));
    saveState(state);
    return true;
  }

  function rebaseOpenLotsFromFill() {
    const cutoff = Date.now() - 48 * 3600 * 1000;
    for (const [key, row] of Object.entries(state.byKey || {})) {
      if (!row || row.closed || !row.entryFilled || row.tp1Done) continue;
      if (row.userReentry || row.openExitWidenDone) continue;
      const y = normalizeYahooTicker(row.ticker);
      if (row.setupId) {
        const setupFill = Number(row.ibAvgFill) || Number(portfolioAvgCost.get(y)) || 0;
        if (setupFill > 0) applyFillRebase(key, row, setupFill);
        continue;
      }
      if (y === 'FAST' || y === 'DASH') continue;
      const submitted = Date.parse(row.orderSubmittedAt || 0);
      const recovered = !!row.recoveredFromPosition;
      const recent = submitted > cutoff;
      if (Number(row.modelTp1) > 0 && !recovered && !recent) {
        row.tp1Px = row.modelTp1;
        if (Number(row.modelSl) > 0) {
          row.stopPx = row.modelSl;
          row.originalSl = row.modelSl;
        }
        delete row.modelTp1;
        delete row.modelSl;
        delete row.modelEntry;
        log('REBASE revert older lot to model exits', key);
        saveState(state);
        continue;
      }
      if (!recovered && !recent) continue;
      const fill = Number(row.ibAvgFill) || Number(portfolioAvgCost.get(y)) || 0;
      if (!(fill > 0)) continue;
      applyFillRebase(key, row, fill);
    }
  }

  /**
   * Enforce revised bracket floors on every pre-TP1 equity lot. Legacy lots on
   * or before 15 Sep also receive the approved extra 1.5pt stop widening.
   * Prefer the live IB stop aux when state drifted (Sony 3625 vs fill 3587).
   */
  function liveAuxForRow(row, working, type) {
    if (!row || !Array.isArray(working) || !working.length) return 0;
    const y = normalizeYahooTicker(row.ticker);
    const cid = Number(row.contract && row.contract.conId) || 0;
    const want = row.side === 'sell' ? 'BUY' : 'SELL';
    const matches = working.filter(o =>
      o && o.type === type && o.action === want
      && (cid > 0 ? o.conId === cid : normalizeYahooTicker(o.yahoo) === y));
    if (!matches.length) return 0;
    const wantId = type === 'STP' ? row.stopId : row.tp1Id;
    const hit = (wantId != null && matches.find(o => o.orderId === wantId))
      || (type === 'LMT' && Number(row.qtySold) > 0 && matches.find(o => Math.abs(o.qty - row.qtySold) < 1e-6))
      || matches[0];
    if (!hit) return 0;
    if (type === 'STP') return Number(hit.aux) || 0;
    return Number(hit.lmt) || 0;
  }

  const BRACKET_FLOOR_STAMP = '2026-09-22-v1';
  function applyOpenLotExitWiden(workingOrders) {
    if (DRY || !ib) return 0;
    const working = workingOrders || lastWorkingOrders || [];
    let n = 0;
    for (const [key, row] of Object.entries(state.byKey || {})) {
      if (!row || row.closed || !row.entryFilled || row.tp1Done) continue;
      if (row.setupId) continue;
      if (row.bracketFloorDone === BRACKET_FLOOR_STAMP) continue;
      const legacyWiden = recDayOnOrBeforeWidenCutoff(key)
        && row.openExitWidenDone !== OPEN_EXIT_WIDEN_STAMP;
      if (!row.contract) continue;
      if (String(row.contract.secType || '').toUpperCase() !== 'STK') continue;
      const held = heldForContract(row.contract);
      const posInDir = held ? (row.side === 'sell' ? -held.pos : held.pos) : 0;
      if (!(posInDir > 0)) continue;
      const entry = Number(row.ibAvgFill) || Number(row.entry) || 0;
      if (!(entry > 0)) continue;
      const liveSl = liveAuxForRow(row, working, 'STP');
      const liveTp1 = liveAuxForRow(row, working, 'LMT');
      const slNow = liveSl > 0 ? liveSl : Number(row.stopPx) || 0;
      const tp1Now = liveTp1 > 0 ? liveTp1 : Number(row.tp1Px) || 0;
      const planned = widenOpenExits({
        entry,
        sl: slNow,
        tp1: tp1Now,
        tp2: Number(row.tp2Px || row.modelTp2) || 0,
        isSell: row.side === 'sell',
        hz: row.hz || 'short',
        addLegacyWiden: legacyWiden
      });
      if (!planned || !planned.changed) {
        row.openExitWidenDone = OPEN_EXIT_WIDEN_STAMP;
        row.bracketFloorDone = BRACKET_FLOOR_STAMP;
        row.updated = new Date().toISOString();
        n++;
        continue;
      }
      const isSell = row.side === 'sell';
      const sl = planned.sl > 0
        ? roundPx(planned.sl, row.contract, isSell ? 'up' : 'down')
        : 0;
      const tp1 = planned.tp1 > 0
        ? roundPx(planned.tp1, row.contract, isSell ? 'down' : 'up')
        : 0;
      const tp2 = planned.tp2 > 0 ? roundPx(planned.tp2, row.contract) : 0;
      const y = normalizeYahooTicker(row.ticker);
      let lastPx = Number(portfolioMarks.get(y) && portfolioMarks.get(y).price)
        || Number(portfolioMarks.get(row.ticker) && portfolioMarks.get(row.ticker).price)
        || 0;
      if (lastPx > 0 && entry > 0) lastPx = alignFillToModel(lastPx, entry);
      if (sl > 0 && lastPx > 0) {
        const through = isSell ? lastPx >= sl : lastPx <= sl;
        if (through) {
          log('SL bounce-widen skip — new stop through last', key, 'sl', sl, 'last', lastPx);
          continue;
        }
      }
      const closeAction = isSell ? 'BUY' : 'SELL';
      const oca = (!(Number(row.qtyRunner) > 0) && Number(row.qtySold) > 0)
        ? { ocaGroup: ocaGroupForKey(key), ocaType: 1 } : {};
      if (tp1 > 0 && Number(row.qtySold) > 0 && Math.abs(tp1 - tp1Now) > 1e-8) {
        if (row.tp1Id != null) cancelOrder(row.tp1Id, 'TP1 bounce-widen replace ' + key);
        const tp1Id = nidForRow(row);
        row.tp1Id = tp1Id;
        row.tp1ClientId = state.orderClients[tp1Id] || row.placeClientId;
        row.tp1Px = tp1;
        transmitOrder(tp1Id, row.contract, baseOrder({
          orderId: tp1Id, action: closeAction, orderType: 'LMT',
          lmtPrice: tp1, totalQuantity: row.qtySold, transmit: true, ...oca
        }), 'TP1 bounce-widen ' + key);
      } else if (tp1 > 0) {
        row.tp1Px = tp1;
      }
      const stopQty = posInDir > 0 ? posInDir : (Number(row.qtyTotal) || 0);
      if (sl > 0 && stopQty > 0 && Math.abs(sl - slNow) > 1e-8) {
        if (row.stopId != null) {
          row.stopPx = sl;
          row.originalSl = sl;
          transmitOrder(row.stopId, row.contract, baseOrder({
            orderId: row.stopId, action: closeAction, orderType: 'STP',
            auxPrice: sl, totalQuantity: stopQty, transmit: true
          }), 'SL bounce-widen in-place ' + key);
        } else {
          const sid = nidForRow(row);
          row.stopId = sid;
          row.stopClientId = state.orderClients[sid] || row.placeClientId;
          row.stopPx = sl;
          row.originalSl = sl;
          transmitOrder(sid, row.contract, baseOrder({
            orderId: sid, action: closeAction, orderType: 'STP',
            auxPrice: sl, totalQuantity: stopQty, transmit: true, ...oca
          }), 'SL bounce-widen ' + key);
        }
      } else if (sl > 0) {
        row.stopPx = sl;
        row.originalSl = sl;
      }
      if (tp2 > 0) row.tp2Px = tp2;
      row.openExitWidenDone = OPEN_EXIT_WIDEN_STAMP;
      row.bracketFloorDone = BRACKET_FLOOR_STAMP;
      row.updated = new Date().toISOString();
      n++;
      log('Bracket floor sync', key, 'entry', entry, 'sl', slNow, '→', sl,
        'tp1', tp1Now, '→', tp1, tp2 > 0 ? ('tp2→' + tp2) : '');
    }
    if (n) saveState(state);
    return n;
  }

  function onTp1Filled(key, row) {
    if (row.tp1Done || row.closed) return;
    row.tp1Done = true;
    if (!(Number(row.originalSl) > 0)) row.originalSl = Number(row.stopPx) || 0;
    const isSell = row.side === 'sell';
    const fillEntry = Number(row.ibAvgFill) || Number(row.entry);
    const freezeSetupStop = row.setupId
      && EVIDENCE_SETUPS[row.setupId]?.kind !== 'current_engine';
    const tsl = freezeSetupStop
      ? fillEntry
      : tslAfterTp1({
        entry: fillEntry,
        tp1: Number(row.tp1Px),
        sl: Number(row.originalSl) || Number(row.stopPx),
        isSell
      });
    const beStop = isSell
      ? Math.min(row.stopPx, roundPx(fillEntry, row.contract))
      : Math.max(row.stopPx, roundPx(fillEntry, row.contract));
    const runnerStop = roundPx(tsl > 0 ? tsl : beStop, row.contract);
    row.stopPx = runnerStop;
    if (row.setupId && !(Number(row.qtyRunner) > 0)) {
      if (row.stopId != null) cancelOrder(row.stopId, 'stop after setup full target ' + key);
      row.stopId = null;
      row.closed = true;
      row.setupTargetFilled = true;
      row.tp1FilledAt = row.tp1FilledAt || new Date().toISOString();
      log('Setup full target filled', key, '— position closed, no runner/TSL');
      saveState(state);
      return;
    }
    if (row.qtyRunner > 0) {
      const fold = foldAddonOnTp1({
        positionRemaining: row.qtyRunner,
        addonStopQty: Number(row.addonStopId) > 0 ? 1 : 0,
      });
      if (fold.cancelAddon && row.addonStopId != null) {
        const addonOid = row.addonStopId;
        const master = Number(process.env.IBKR_MASTER_CLIENT_ID) || 0;
        if (master > 0 && master === activeClientId && ib) {
          try {
            _bridgeCancelRequestedAt.set(Number(addonOid), Date.now());
            ib.cancelOrder(addonOid);
            log('cancel sent', 'fold addon stop after TP1 ' + key, addonOid,
              'client=' + master, '(master)');
          } catch (e) {
            log('cancel failed', 'fold addon stop after TP1 ' + key, addonOid, e.message);
          }
        } else {
          cancelOrder(addonOid, 'fold addon stop after TP1 ' + key);
        }
        row.addonStopId = null;
        row.addonFoldedAt = new Date().toISOString();
      }
      transmitOrder(row.stopId, row.contract, runnerStopOrder(row, key, {
        orderId: row.stopId, auxPrice: runnerStop, totalQuantity: fold.primaryStopQty,
        parentId: row.parentId
      }), 'stop→runner/TSL ' + key);
    } else {
      cancelOrder(row.stopId, 'stop (no runner) ' + key);
    }
    row.tp1FilledAt = row.tp1FilledAt || new Date().toISOString();
    log('TP1 filled', key, '— stop resized to runner', row.qtyRunner,
      row.setupId ? '@ ENTRY' : '@ TSL', runnerStop);
    cancelExtraStopsAfterTp1(key, row).catch(e => log('extra-stop cancel failed', key, e.message));
    // Consult the live order book before placing. This adopts an existing TP2
    // after reconnect/restart rather than creating a duplicate runner exit.
    if (row.qtyRunner > 0) {
      ensureWorkingTp2Children(null, { onlyKey: key })
        .catch(e => log('TP2 post-TP1 attach failed', key, e.message));
    }
    if (!DRY && telegramConfigured()) {
      const side = isSell ? 'SHORT' : 'LONG';
      const msg = '🟢 <b>TP1 hit</b>\n'
        + String(row.ticker || key) + ' · ' + (row.hz || 'short') + ' ' + side + '\n'
        + 'Banked ' + (row.qtySold || '') + ' · runner ' + (row.qtyRunner || '')
        + (runnerStop ? (' · TSL ' + runnerStop) : '');
      sendTelegramAlert(msg, { html: true })
        .then(() => log('TELEGRAM: TP1 hit sent', key))
        .catch(e => log('TELEGRAM: TP1 hit failed', e.message));
    }
  }

  function runnerTp2Px(row) {
    const isSell = row.side === 'sell';
    const raw = resolveRunnerTp2Px(row);
    if (!(raw > 0) || !row.contract) return 0;
    return roundPx(raw, row.contract, isSell ? 'down' : 'up');
  }

  function parkRunnerTp2(key, row, qty) {
    const runnerQty = Number(qty) || Math.max(0, Number(row && row.qtyRunner) - Number(row && row.tp2FilledQty || 0));
    if (!row || row.closed || row.tp2Done || !(runnerQty > 0)) return false;
    if (!row.contract || (row.contract.secType && row.contract.secType !== 'STK' && row.contract.secType !== 'FUT')) return false;
    const tp2Px = runnerTp2Px(row);
    if (!(tp2Px > 0)) {
      log('TP2 skip (no price)', key);
      return false;
    }
    row.tp2Px = tp2Px;
    if (!(Number(row.modelTp2) > 0)) row.modelTp2 = tp2Px;
    const y = normalizeYahooTicker(row.ticker);
    const lastPx = Number(portfolioMarks.get(y) && portfolioMarks.get(y).price)
      || Number(portfolioMarks.get(row.ticker) && portfolioMarks.get(row.ticker).price)
      || 0;
    const isSell = row.side === 'sell';
    let lmt = row.setupId
      ? tp2Px
      : (passiveCloseLimit(tp2Px, lastPx, isSell) || tp2Px);
    lmt = roundPx(lmt, row.contract, isSell ? 'down' : 'up');
    if (row.tp2Id != null) cancelOrder(row.tp2Id, 'TP2 replace ' + key);
    const oid = nidForRow(row);
    row.tp2Id = oid;
    row.tp2ClientId = state.orderClients[oid] || row.placeClientId || row.stopClientId;
    row.tp2AttachAttemptAt = new Date().toISOString();
    row.tp2RoutingFailed = false;
    const closeAction = isSell ? 'BUY' : 'SELL';
    const runnerOca = { ocaGroup: runnerOcaGroupForKey(key, row), ocaType: 2 };
    transmitOrder(oid, row.contract, baseOrder({
      orderId: oid, action: closeAction, orderType: 'LMT',
      lmtPrice: lmt, totalQuantity: runnerQty,
      tif: 'GTC', outsideRth: ORDER_OUTSIDE_RTH, transmit: true, ...runnerOca
    }), 'tp2 runner ' + key);
    log('TP2 parked', key, closeAction, 'LMT', lmt, 'x' + runnerQty,
      lastPx > 0 ? ('last=' + lastPx) : '');
    return true;
  }

  function onTp2Filled(key, row) {
    if (!row || row.closed || row.tp2Done) return;
    row.tp2Done = true;
    row.tp2FilledAt = row.tp2FilledAt || new Date().toISOString();
    if (row.stopId != null) cancelOrder(row.stopId, 'stop after TP2 ' + key);
    row.stopId = null;
    row.qtyRunner = 0;
    row.closed = true;
    log('TP2 filled', key, '— runner closed');
    if (!DRY && telegramConfigured()) {
      const side = row.side === 'sell' ? 'SHORT' : 'LONG';
      sendTelegramAlert(
        '🟢 <b>TP2 hit</b>\n' + String(row.ticker || key) + ' · ' + (row.hz || 'short') + ' ' + side + '\n'
        + 'Runner closed at TP2 ' + (row.tp2Px || ''),
        { html: true }
      ).then(() => log('TELEGRAM: TP2 hit sent', key))
        .catch(e => log('TELEGRAM: TP2 hit failed', e.message));
    }
  }

  function recordTp2Fill(key, row, shares, source, execId) {
    if (!row || row.closed || row.tp2Done) return;
    const total = Math.max(0, Number(row.qtyRunner) || 0);
    if (!(total > 0)) return;
    if (execId) {
      const seen = Array.isArray(row.tp2ExecIds) ? row.tp2ExecIds : [];
      if (seen.includes(execId)) return;
      row.tp2ExecIds = [...seen.slice(-31), execId];
    }
    const qty = Math.max(0, Number(shares) || 0);
    if (!(qty > 0)) return;
    if (row.tp2ExecFilledQty == null && row.tp2OrderStatusFilled == null && Number(row.tp2FilledQty) > 0) {
      row.tp2OrderStatusFilled = Number(row.tp2FilledQty);
    }
    if (source === 'orderStatus') {
      row.tp2OrderStatusFilled = Math.max(Number(row.tp2OrderStatusFilled) || 0, qty);
    } else {
      row.tp2ExecFilledQty = Math.min(total, (Number(row.tp2ExecFilledQty) || 0) + qty);
    }
    row.tp2FilledQty = Math.min(total, Math.max(
      Number(row.tp2ExecFilledQty) || 0,
      Number(row.tp2OrderStatusFilled) || 0,
    ));
    const remaining = Math.max(0, total - Number(row.tp2FilledQty || 0));
    if (!(remaining > 0)) {
      onTp2Filled(key, row);
      return;
    }
    // OCA type 2 should reduce both live children. Reassert the precise
    // remainder immediately so a delayed/partial broker update cannot leave
    // an oversized stop or a stale TP2 quantity.
    if (row.stopId != null && Number(row.stopPx) > 0) {
      transmitOrder(row.stopId, row.contract, runnerStopOrder(row, key, {
        orderId: row.stopId, auxPrice: row.stopPx, totalQuantity: remaining
      }), 'runner stop partial-TP2 resize ' + key);
    }
    ensureWorkingTp2Children(null, { onlyKey: key })
      .catch(e => log('partial TP2 runner repair failed', key, e.message));
    log('TP2 partial fill', key, Number(row.tp2FilledQty) + '/' + total,
      'remaining=' + remaining);
  }

  /**
   * After a real IB TP1 print, the live STP must ratchet from daily opens.
   * Paper History `tsl_update` is not the authority — it almost never arrives
   * with tp1Done, so runners sat at the original SL until they were stopped out.
   */
  function armSetupOneLotTargets() {
    for (const [key, row] of Object.entries(state.byKey || {})) {
      if (!row || row.closed || row.oneLotRunner !== true || row.tp1Touched || !row.entryFilled) continue;
      const y = normalizeYahooTicker(row.ticker);
      const last = Number(portfolioMarks.get(y) && portfolioMarks.get(y).price) || 0;
      const trigger = Number(row.tp1Px);
      if (!(last > 0) || !(trigger > 0) || last < trigger) continue;
      const entryPx = roundPx(Number(row.ibAvgFill || row.entry), row.contract);
      row.tp1Touched = true;
      row.tp1FilledAt = row.tp1FilledAt || new Date().toISOString();
      row.stopPx = entryPx;
      if (row.stopId != null) {
        transmitOrder(row.stopId, row.contract, runnerStopOrder(row, key, {
          orderId: row.stopId,
          auxPrice: entryPx,
          totalQuantity: row.qtyRunner || row.qtyTotal,
        }), 'setup one-lot stop to entry ' + key);
      }
      log('setup one-lot TP1 touch', key, 'last', last, 'trigger', trigger, 'stop', entryPx);
      saveState(state);
    }
  }

  const _tslCatchUpAt = new Map();
  async function applyLiveRunnerTsl() {
    armSetupOneLotTargets();
    const now = Date.now();
    let n = 0;
    for (const [key, row] of Object.entries(state.byKey || {})) {
      if (!row || row.closed || !row.entryFilled) continue;
      const oneLotArmed = row.oneLotRunner === true && row.tp1Touched === true;
      if (!(row.tp1Done === true || oneLotArmed)) continue;
      const engineRunner = row.setupId
        && EVIDENCE_SETUPS[row.setupId]?.kind === 'current_engine'
        && row.oneLotRunner !== true;
      if (row.setupId && !oneLotArmed && !engineRunner) continue;
      if (!row.contract) continue;
      if (row.stopId == null) {
        const y = normalizeYahooTicker(row.ticker);
        const hit = (lastLiveStops || []).find(s =>
          s && normalizeYahooTicker(s.ticker) === y && Number(s.orderId) > 0);
        if (hit) {
          row.stopId = hit.orderId;
          if (Number(hit.clientId) > 0) {
            rememberOrderClient(state.orderClients, hit.orderId, hit.clientId);
            row.stopClientId = hit.clientId;
          }
          log('TSL catch-up adopted live stop', key, 'oid=' + hit.orderId, 'client=' + hit.clientId);
        }
      }
      if (row.stopId == null) continue;
      if (Number(row.stopClientId) > 0) {
        rememberOrderClient(state.orderClients, row.stopId, row.stopClientId);
        const tslSlot = await ensureOwnerSlot(row.stopClientId);
        if (!tslSlot || !tslSlot.ready) {
          log('TSL catch-up deferred — no socket for client', row.stopClientId, key);
          continue;
        }
      }
      const held = heldForContract(row.contract);
      const posInDir = held
        ? (row.side === 'sell' ? -held.pos : held.pos)
        : 0;
      if (!(posInDir > 0)) continue;
      const lastAt = _tslCatchUpAt.get(key) || 0;
      if (lastAt > 0 && now - lastAt < 55 * 60 * 1000) continue;

      const isSell = row.side === 'sell';
      const entryPx = Number(row.ibAvgFill || row.entry) || 0;
      const floorTsl = oneLotArmed ? entryPx : tslAfterTp1({
        entry: entryPx,
        tp1: Number(row.tp1Px),
        sl: Number(row.originalSl || row.stopPx),
        isSell
      });
      const y = normalizeYahooTicker(row.ticker);
      let bars = [];
      try { bars = await fetchYahooDailyBars(y || row.ticker); } catch (_) {}
      let caught = 0;
      if (bars.length >= 2) {
        const tp1At = Date.parse(row.tp1FilledAt || row.tp1AttachAttemptAt || 0);
        let after = bars;
        if (Number.isFinite(tp1At) && tp1At > 0) {
          const cut = bars.findIndex((b, i) => i > 0 && b.t >= tp1At - 86400000);
          if (cut > 0) after = bars.slice(Math.max(0, cut - 1));
        } else {
          after = bars.slice(-20);
        }
        caught = catchUpTslFromDailyBars(
          floorTsl > 0 ? floorTsl : Number(row.stopPx),
          after,
          isSell,
          entryPx
        );
      }
      let lastPx = Number(portfolioMarks.get(y) && portfolioMarks.get(y).price)
        || Number(portfolioMarks.get(row.ticker) && portfolioMarks.get(row.ticker).price)
        || 0;
      if (!(lastPx > 0) && bars.length) {
        lastPx = Number(bars[bars.length - 1].c) || 0;
      }
      if (lastPx > 0 && entryPx > 0) lastPx = alignFillToModel(lastPx, entryPx);
      if (!(lastPx > 0)) {
        log('TSL catch-up deferred — no last print', key);
        continue;
      }
      _tslCatchUpAt.set(key, now);
      const raw = pickLiveTslCatchUp({
        current: Number(row.stopPx) || 0,
        floorTsl,
        caught,
        lastPx,
        isSell,
        minGapPct: 0.006
      });
      if (!(raw > 0)) {
        log('TSL catch-up skipped — through/tight last', key, 'floor', floorTsl, 'last', lastPx);
        continue;
      }
      const attribution = attributedRunnerQty(key, row, posInDir);
      if (attribution.ambiguous || !(attribution.qty > 0)) {
        log('TSL catch-up skipped — runner attribution ambiguous', key, attribution.reason || '');
        continue;
      }
      const want = runnerStopPx(row, raw);
      const improves = isSell ? want < Number(row.stopPx) : want > Number(row.stopPx);
      if (!improves || !(want > 0)) continue;
      row.stopPx = want;
      row.lastTslRatchetAt = new Date().toISOString();
      transmitOrder(row.stopId, row.contract, runnerStopOrder(row, key, {
        orderId: row.stopId, auxPrice: want, totalQuantity: attribution.qty
      }), 'tsl live-catchup ' + key);
      n++;
      log('TSL live catch-up', key, 'stp', want, 'qty', attribution.qty,
        'oca=' + runnerOcaGroupForKey(key, row));
    }
    if (n) saveState(state);
    return n;
  }

  /** IB already printed TP1 on a worker; manager never saw orderStatus Filled. */
  function latchMissedTp1FromExecs() {
    let n = 0;
    for (const [key, row] of Object.entries(state.byKey || {})) {
      if (!row || row.closed || row.tp1Done || !row.entryFilled || !row.contract) continue;
      const tp1Px = Number(row.tp1Px) || 0;
      if (!(tp1Px > 0)) continue;
      const yRow = normalizeYahooTicker(row.ticker);
      const cid = Number(row.contract.conId) || 0;
      const wantClose = row.side === 'sell' ? 'BOT' : 'SLD';
      const lot = Number(row.contract.lotHint) || 1;
      const half = Number(row.qtySold) > 0
        ? Number(row.qtySold)
        : (tp1OrderQty(Number(row.qtyTotal) || 0, lot) || 0);
      const match = (_execHistBuf || []).find((e) => {
        if (!e || !e.exec) return false;
        if (row.tp1Id != null && Number(e.orderId) === Number(row.tp1Id)) {
          return isLimitTp1Fill({
            fillPx: Number(e.price), tp1Px, isSellPosition: row.side === 'sell',
            orderType: String(e.exec.orderType || 'LMT').toUpperCase(),
            isFlattenOrder: false
          });
        }
        const ey = normalizeYahooTicker(yahooFromContract(e.contract) || '');
        const cidExec = Number(e.contract && e.contract.conId) || 0;
        const same = (cid > 0 && cidExec === cid) || (!!ey && ey === yRow);
        if (!same) return false;
        const side = String(e.exec.side || '').toUpperCase();
        const okSide = side === wantClose
          || side === (wantClose === 'SLD' ? 'SELL' : 'BUY')
          || side === (wantClose === 'SLD' ? 'S' : 'B');
        if (!okSide) return false;
        const qty = Number(e.exec.shares) || 0;
        if (half > 0 && Math.abs(qty - half) > 1e-6) return false;
        return isLimitTp1Fill({
          fillPx: Number(e.price), tp1Px, isSellPosition: row.side === 'sell',
          orderType: String(e.exec.orderType || 'LMT').toUpperCase(),
          isFlattenOrder: false
        });
      });
      if (!match) continue;
      const shares = Number(match.exec.shares) || half || 0;
      const held = heldForContract(row.contract);
      const posInDir = held
        ? (row.side === 'sell' ? Math.max(0, -held.pos) : Math.max(0, held.pos))
        : 0;
      if (shares > 0) row.qtySold = shares;
      if (!(Number(row.qtyRunner) > 0) && Number(row.qtyTotal) > shares) {
        row.qtyRunner = Number(row.qtyTotal) - shares;
      }
      if (match.orderId) row.tp1Id = Number(match.orderId);
      onTp1Filled(key, row);
      n++;
      log('TSL latch: missed TP1 print recovered from IB execs', key,
        shares + '@' + Number(match.price));
    }
    if (n) saveState(state);
    return n;
  }

  function onOrderStatus(orderId, status, filled, avgFillPrice) {
    const st = String(status || '');
    const ownCancel = (st === 'Cancelled' || st === 'ApiCancelled') && bridgeRequestedCancel(orderId);
    if (st === 'Cancelled' || st === 'ApiCancelled' || st === 'Inactive') {
      noteCancelAck(orderId, st);
    }
    // Keep pendingOrders on Inactive so a following error 200 can still retry
    // the other venue. Unpark only when IB has already dropped the pending row.
    if (st === 'Inactive' && !pendingOrders.has(Number(orderId))) {
      markChildUnparked(orderId, 'Inactive');
    }
    if (st === 'Cancelled' || st === 'ApiCancelled') {
      pendingOrders.delete(Number(orderId));
      _bridgeCancelRequestedAt.delete(Number(orderId));
    }
    for (const [key, row] of Object.entries(state.byKey)) {
      if (row.closed) continue;
      // A broker-side cancellation of a stop invalidates its LSE "ack" proof.
      // Bridge-initiated cancel/replace keeps the id until its replacement path
      // updates it, so it must not be mistaken for an externally lost stop.
      if ((st === 'Cancelled' || st === 'ApiCancelled')
        && !ownCancel && Number(row.stopId) === Number(orderId)) {
        delete row.stopAcknowledgedAt;
        delete row.stopAcknowledgedId;
        delete row.stopAcknowledgedSource;
        row.stopId = null;
        row.stopRoutingFailed = true;
        row.updated = new Date().toISOString();
        log('external stop cancellation — clearing acknowledgement', key, 'oid=' + orderId);
      }
      // Persist the parent-fill fact — entry_finalized's safety guard reads it
      // after restarts, when the in-memory orderFills counters are gone.
      if (row.parentId === orderId && filled > 0 && !row.entryFilled) {
        row.entryFilled = true;
        if (Number.isFinite(avgFillPrice) && avgFillPrice > 0) row.ibAvgFill = avgFillPrice;
        applyFillRebase(key, row, row.ibAvgFill);
        scheduleProtectiveBracket(key);
        notifyFillTelegram('entry', key, row, row.ibAvgFill || avgFillPrice, filled);
        saveState(state);
      } else if (row.parentId === orderId && Number.isFinite(avgFillPrice) && avgFillPrice > 0) {
        row.ibAvgFill = avgFillPrice;
        applyFillRebase(key, row, avgFillPrice);
      }
      if (row.tp1Id === orderId && (status === 'Filled' || filled >= row.qtySold) && filled > 0) {
        const spec = openIfAboveSpec(row.ticker);
        const tp1Px = Number(row.tp1Px) > 0
          ? Number(row.tp1Px)
          : (spec && spec.minPx) || synthesizeTp1Px(Number(row.ibAvgFill || row.entry), row.hz || 'short', row.side === 'sell');
        if (!isLimitTp1Fill({
          fillPx: avgFillPrice, tp1Px, isSellPosition: row.side === 'sell',
          orderType: 'LMT',
          isFlattenOrder: !!(row.closeIds || []).includes(orderId) || !!row.tp1CoverSentAt
        })) {
          log('orderStatus ignored as TP1 (price/flatten)', key, 'px=' + avgFillPrice, 'tp1=' + tp1Px);
        } else {
          onTp1Filled(key, row);
          saveState(state);
        }
      }
      if (row.tp2Id === orderId && filled > 0) {
        recordTp2Fill(key, row, filled, 'orderStatus');
        saveState(state);
      }
      if (row.stopId === orderId && status === 'Filled') {
        // Stop filled → position flat; cancel a still-open TP1 / TP2 (no orphan limit).
        if (row.tp1Id != null && !row.tp1Done) cancelOrder(row.tp1Id, 'tp1 after stop-out ' + key);
        if (row.tp2Id != null && !row.tp2Done) cancelOrder(row.tp2Id, 'tp2 after stop-out ' + key);
        row.closed = true;
        notifyFillTelegram('stop', key, row, avgFillPrice, filled);
        log('Stop filled — trade closed at IB', key);
        saveState(state);
      }
    }
  }

  // ── Exit: cancel children + flatten remainder ─────────────────────────────
  function closeOut(key, row, reason) {
    if (!row || row.closed) return;
    cancelOrder(row.stopId, 'stop @exit ' + key);
    if (row.tp1Id != null && !row.tp1Done) cancelOrder(row.tp1Id, 'tp1 @exit ' + key);
    if (row.tp2Id != null && !row.tp2Done) cancelOrder(row.tp2Id, 'tp2 @exit ' + key);
    // Flatten whatever is still held. Prefer the LIVE IB position (survives
    // bridge restarts); orderFills is only a fallback for the first seconds
    // before the position snapshot arrives. The old fills-only math flattened
    // ZERO shares after a restart and left positions running forever.
    const held = row.contract ? heldForContract(row.contract) : null;
    let remaining;
    if (!DRY && held) {
      remaining = row.side === 'sell' ? Math.max(0, -held.pos) : Math.max(0, held.pos);
      // Cap at what THIS trade can still hold: after TP1 banked the partial,
      // only the runner remains. posMap is per-SYMBOL, so when two trades
      // (e.g. medium + long) share a symbol, capping at qtyTotal would eat
      // the sibling trade's shares (audit finding B2).
      remaining = Math.min(remaining, row.tp1Done ? row.qtyRunner : row.qtyTotal);
    } else {
      const parentFilled = DRY ? row.qtyTotal : (orderFills[row.parentId] || 0);
      const soldAtTp1 = row.tp1Done ? row.qtySold : (row.tp1Id != null ? (orderFills[row.tp1Id] || 0) : 0);
      remaining = Math.max(0, parentFilled - soldAtTp1);
    }
    if (remaining > 0) {
      const fid = nidForRow(row);
      row.closeIds = [...(row.closeIds || []), fid];
      const phase = sessionPhase(row.contract);
      const openingCorrection = !!(row.correctiveReentry && row.contract.usRth && phase !== 'rth');
      if (row.correctiveReentry) row.correctiveExitQty = remaining;
      const lseMomentum = !!(row.contract && row.contract.market === 'LSE'
        && (row.momentumNoStop === true || row.setupId === 'UK_LONG_MOMENTUM'));
      let flatten;
      if (lseMomentum) {
        const ref = Number(row.ibAvgFill) > 0 ? Number(row.ibAvgFill) : Number(row.entry);
        const action = row.side === 'sell' ? 'BUY' : 'SELL';
        const spec = parentEntrySpec(row.contract, action, remaining, {
          side: action.toLowerCase(),
          entryPx: ref,
          quotePx: ref,
          momentumOpen: true,
          phaseOverride: phase,
        });
        const { entryStyle, defer, ...fields } = spec;
        flatten = baseOrder({ orderId: fid, ...fields, transmit: spec.transmit !== false });
        if (defer) flatten = null;
      } else {
        flatten = baseOrder({
          orderId: fid,
          action: row.side === 'sell' ? 'BUY' : 'SELL',
          orderType: 'MKT', totalQuantity: remaining,
          tif: openingCorrection ? 'OPG' : 'DAY',
          outsideRth: ORDER_OUTSIDE_RTH, transmit: true
        });
      }
      if (flatten) transmitOrder(fid, row.contract, flatten, 'flatten @exit ' + key);
    }
    row.closed = true;
    row.updated = new Date().toISOString();
    log('Exit handled', key, reason || '', '— children cancelled, flattened', remaining, 'share(s)');
  }

  // ── Event dispatcher ───────────────────────────────────────────────────────
  async function handleEvent(evt) {
    const key = evt.key || `${evt.ticker}|${evt.hz}|${evt.entryDate}`;
    if (evt.type === 'entry') {
      const prior = state.byKey[key];
      // Friday 06:00 board must not stack on Thursday's dead unfilled bag
      // (6098.T would have been bought twice at the TSE open).
      const yNew = normalizeYahooTicker(evt.ticker);
      const hzNew = String(evt.hz || 'short');
      const sideNew = String(evt.side || '').toLowerCase();
      for (const [oldKey, oldRow] of Object.entries(state.byKey || {})) {
        if (!oldRow || oldRow.closed || oldRow.entryFilled) continue;
        if (oldKey === key) continue;
        if (normalizeYahooTicker(oldRow.ticker) !== yNew) continue;
        if (String(oldRow.hz || 'short') !== hzNew) continue;
        if (String(oldRow.side || '').toLowerCase() !== sideNew) continue;
        log('cancel unfilled prior rec — new board', oldKey, '→', key);
        if (oldRow.parentId != null) cancelOrder(oldRow.parentId, 'superseded parent ' + oldKey);
        if (oldRow.stopId != null) cancelOrder(oldRow.stopId, 'superseded stop ' + oldKey);
        if (oldRow.tp1Id != null) cancelOrder(oldRow.tp1Id, 'superseded tp1 ' + oldKey);
        oldRow.closed = true;
        oldRow.supersededByNewBoard = true;
        oldRow.updated = new Date().toISOString();
        saveState(state);
      }
      // Allow re-entry after a closed row (orphan flatten / error close). Same-day
      // key must not be blocked forever by a leftover parentId.
      if (prior && prior.contractRejected && !prior.entryFilled && !prior.closed) {
        log('retry entry after IB contract reject', key, prior.ticker);
        delete state.byKey[key];
        saveState(state);
      } else if (prior && prior.parentId && !prior.closed) {
        log('skip duplicate entry', key);
        return;
      } else if (prior && prior.deferred && !prior.closed) {
        log('skip duplicate entry (deferred stub)', key);
        return;
      }
      if (prior && prior.closed) {
        log('re-entry after closed state row', key, 'priorReason=', prior.flatReason || prior.holdCancelledUnfilled || 'closed');
        delete state.byKey[key];
        saveState(state);
      }
      const setupBookOrder = !!(evt.setupId
        || (evt.setupTag && String(evt.setupTag).startsWith('SETUP_BOOK:'))
        || (evt.ledgerNamespace && String(evt.ledgerNamespace).startsWith('SETUP_BOOK:')));
      if (setupBookOrder) {
        if (LIVE_ROLE || liveOrdersAllowed() || !/^DU/i.test(String(ACCOUNT || ''))) {
          log('LIVE REFUSE: setup-book order blocked on real-money path', key, evt.setupId || evt.setupTag);
          return;
        }
        try {
          const { setupBookPaperExecutionEnabled } = require('../lib/strategy/feature-flags');
          if (!setupBookPaperExecutionEnabled()) {
            log('skip setup-book entry (paper execution flag off)', key);
            return;
          }
        } catch (e) {
          log('LIVE REFUSE: setup-book flag check failed', e.message);
          return;
        }
      }
      // Hard gate: only real Buy/Sell with levels. Hold must never trade
      // (server used to default Hold→buy and paper-bought FSLR/BMY/…).
      const side = String(evt.side || '').toLowerCase();
      if (side !== 'buy' && side !== 'sell') {
        log('skip entry (not Buy/Sell):', key, 'side=', evt.side);
        return;
      }
      if (ERROR_TRADE_TICKERS.has(String(evt.ticker || '').toUpperCase())) {
        log('skip entry (error-trade ticker blocklist):', key);
        return;
      }
      if (isForceErrorKey(key)) {
        log('skip entry (error-trade key):', key);
        return;
      }
      const releaseBlock = entryReleaseBlock(evt);
      if (releaseBlock) {
        log('skip entry (' + releaseBlock + '):', key,
          'entryDate=', evt.entryDate || evt.t || 'missing',
          'releaseHour=', ENTRY_RELEASE_HOUR_SGT);
        return;
      }
      if (!(Number(evt.entry) > 0) || (!(Number(evt.trailSl != null ? evt.trailSl : evt.sl) > 0) && !momentumNoStopEntry(evt))) {
        log('skip entry (missing entry/SL):', key);
        return;
      }
      // Board history Hold is a legacy-pick gate. Setup-book entries are not
      // board picks; the backtest did not consult the published board.
      if (!setupBookOrder) {
      try {
        const hist = await fetchJson('/api/history?view=actions');
        const rows = Array.isArray(hist) ? hist : [];
        const hz = evt.hz || 'short';
        const keyDay = String(key.split('|')[2] || '');
        const keyDayMs = Date.parse(keyDay);
        const h = rows.find(x => {
          if (!x || x.ticker !== evt.ticker) return false;
          if (String(x.hz || 'short') !== String(hz)) return false;
          const ms = Date.parse(x.entryDate || x.timestamp || 0);
          if (!Number.isFinite(ms)) return false;
          if (singaporeToDateString(ms) === keyDay) return true;
          return Number.isFinite(keyDayMs) && Math.abs(ms - keyDayMs) <= 2 * 3600 * 1000
            && singaporeToDateString(ms) === singaporeToDateString(keyDayMs);
        });
        if (h) {
          const act = String((h[hz + 'Action'] || h.action) || '').toLowerCase();
          if (act !== 'buy' && act !== 'sell') {
            if (isForceCashOpenTicker(evt.ticker)) {
              log('entry history Hold ignored — force cash open', key);
            } else {
              log('skip entry (history not Buy/Sell):', key, 'action=', act || 'missing');
              return;
            }
          }
        } else {
          log('entry history row missing — trusting event side', key, 'side=', side);
        }
      } catch (e) { log('entry history check failed (continuing with event side):', e.message); }
      }
      // Age gate on the TRADE's entry date (not the event emit time). A stale
      // history re-save can emit a fresh evt.t for a months-old trade — that
      // must NEVER place a live order (AZN.L Jun-09 incident).
      const tradeTs = Date.parse(evt.entryDate || 0);
      const emitTs = Date.parse(evt.t || 0);
      const tradeAge = Date.now() - (Number.isFinite(tradeTs) ? tradeTs : emitTs);
      if (Number.isFinite(tradeAge) && tradeAge > MAX_EVENT_AGE_MS) {
        log('skip stale entry', key, '(trade age h:', (tradeAge / 3600000).toFixed(1) + ' — entryDate=', evt.entryDate || 'n/a', ')');
        return;
      }
      const emitAge = Date.now() - (Number.isFinite(emitTs) ? emitTs : 0);
      if (Number.isFinite(emitAge) && emitAge > MAX_EVENT_AGE_MS) {
        log('skip stale entry', key, '(emit age h:', (emitAge / 3600000).toFixed(1) + ')');
        return;
      }
      const placed = await placeBracket(evt);
      if (placed) state.byKey[key] = placed;
      return;
    }
    let row = state.byKey[key];
    if (evt.type === 'entry_finalized') {
      // Entries are MOO / MKT (outsideRth) — there is no parent limit to re-price.
      // Keep the finalized open on the row for analytics / slippage vs model only.
      if (row && evt.entry > 0) {
        row.entry = evt.entry;
        row.updated = evt.t || new Date().toISOString();
        saveState(state);
      }
      return;
    }
    if (evt.type === 'tsl_update') {
      if (!row || row.closed) { log('tsl_update for unknown/closed key', key); return; }
      if (row.setupId && (row.oneLotRunner === true
        || EVIDENCE_SETUPS[row.setupId]?.kind !== 'current_engine')) {
        log('tsl_update ignored (setup-book stop is frozen)', key, row.setupId);
        return;
      }
      if (!shouldApplyLiveTslUpdate(row)) {
        log('tsl_update ignored (runner TSL not active yet)', key);
        return;
      }
      const newStop = roundPx(evt.trailSl, row.contract);
      if (!(newStop > 0)) return;
      const entryPx = Number(row.ibAvgFill || row.entry) || 0;
      const floored = entryPx > 0
        ? (row.side === 'sell'
          ? Math.min(newStop, roundPx(entryPx, row.contract))
          : Math.max(newStop, roundPx(entryPx, row.contract)))
        : newStop;
      const improves = row.side === 'sell' ? floored < row.stopPx : floored > row.stopPx;
      if (!improves) return;
      row.stopPx = floored;
      const held = row.contract ? heldForContract(row.contract) : null;
      const liveQty = held
        ? (row.side === 'sell' ? Math.max(0, -held.pos) : Math.max(0, held.pos))
        : 0;
      const attributed = liveQty > 0
        ? attributedRunnerQty(key, row, liveQty)
        : { qty: Number(row.qtyRunner) || Number(row.qtyTotal) || 0, ambiguous: false };
      const qty = attributed.qty;
      if (attributed.ambiguous) {
        log('tsl_update skipped — runner attribution ambiguous', key, attributed.reason || '');
        return;
      }
      if (!(qty > 0) || row.stopId == null) {
        log('tsl_update skipped — no live qty/stop', key);
        return;
      }
      transmitOrder(row.stopId, row.contract, runnerStopOrder(row, key, {
        orderId: row.stopId, auxPrice: floored, totalQuantity: qty
      }), 'tsl ratchet ' + key);
      const liveOrders = await listWorkingOrders();
      const liveStop = liveOrders.find(o => o.orderId === row.stopId);
      const liveTp2 = liveOrders.find(o => o.orderId === row.tp2Id);
      const expectedGroup = runnerOcaGroupForKey(key, row);
      log('tsl ratchet OCA check', key,
        'stop=' + (liveStop && liveStop.ocaGroup || 'missing'),
        'tp2=' + (liveTp2 && liveTp2.ocaGroup || 'missing'),
        'expected=' + expectedGroup,
        liveStop && liveTp2 && liveStop.ocaGroup === expectedGroup && liveTp2.ocaGroup === expectedGroup
          ? 'MATCH' : 'PENDING_RECONCILE');
      row.updated = evt.t;
      saveState(state);
      return;
    }
    if (evt.type === 'tp1_partial') {
      // Server paper sim used to mark TP1 done without an IB fill (DSY.PA).
      // Real TP1 is orderStatus on row.tp1Id only.
      log('tp1_partial ignored (IB TP1 fill is the live authority)', key);
      return;
    }
    if (evt.type === 'exit') {
      if (!isLiveAuthorizedServerExit(evt)) {
        log('exit ignored (not live-authorized)', key,
          evt.status || evt.reason || evt.exitReason || '');
        return;
      }
      if (row && ignoreServerExitForUnfilledForcePrint(row, evt, {
        asiaCarry: asiaUnfilledCarryActive(row, key),
        forcePrint: forceCashOpenActive(row)
      })) {
        log('exit ignored — unfilled must print next cash', key,
          evt.status || evt.reason || evt.exitReason || '');
        return;
      }
      // A restart can prune a closed/error state row while IB still physically
      // holds the shares. Re-adopt that live position so a durable server exit
      // cannot become a no-op merely because the local row is missing.
      if (!row && evt.ticker) {
        const baseContract = toContract(evt.ticker);
        let held = posMap.get(posKeyOf(baseContract));
        if (!held) {
          const wanted = normalizeYahooTicker(evt.ticker);
          for (const candidate of posMap.values()) {
            if (!candidate || !candidate.pos || !candidate.contract) continue;
            const actual = normalizeYahooTicker(yahooFromContract(candidate.contract));
            if (setHasYahooAlias(yahooAliases(wanted), actual)) {
              held = candidate;
              break;
            }
          }
        }
        if (held && held.pos) {
          const liveContract = orderContractFromPos(held.contract || baseContract) || {};
          row = {
            ticker: evt.ticker,
            hz: evt.hz || 'short',
            side: evt.side === 'sell' ? 'sell' : 'buy',
            contract: { ...baseContract, ...liveContract },
            qtyTotal: Math.abs(Number(held.pos) || 0),
            qtySold: 0,
            qtyRunner: Math.abs(Number(held.pos) || 0),
            entryFilled: true,
            closed: false,
            errorTrade: evt.errorTrade === true,
            correctiveReentry: evt.correctiveReentry === true,
            updated: new Date().toISOString()
          };
          state.byKey[key] = row;
          saveState(state);
          log('exit adopted live IB position for missing state row', key, 'qty=' + row.qtyTotal);
        }
      }
      if (row && evt.errorTrade === true) row.errorTrade = true;
      if (row && evt.correctiveReentry === true) row.correctiveReentry = true;
      closeOut(key, row, 'server exit: ' + (evt.status || evt.exitReason || ''));
      return;
    }
    log('event (ignored)', evt.type, key);
  }

  // ── Orphan sweep: no order may outlive its trade ───────────────────────────
  function sweepOrphans() {
    if (DRY || !ib) return;
    try {
      const openIds = new Set();
      const onOpen = (orderId) => { openIds.add(orderId); };
      const onEnd = () => {
        ib.off(EventName.openOrder, onOpen);
        ib.off(EventName.openOrderEnd, onEnd);
        let dirty = false;
        for (const [key, row] of Object.entries(state.byKey)) {
          if (!row.closed) continue;
          const liveClaim = (oid) => Object.values(state.byKey || {}).some(other =>
            other && other !== row && !other.closed
            && (other.stopId === oid || other.tp1Id === oid || other.tp2Id === oid || other.parentId === oid));
          for (const [label, oid] of [['stop', row.stopId], ['tp1', row.tp1Id], ['tp2', row.tp2Id], ['parent', row.parentId]]) {
            if (oid == null) continue;
            const dropPtr = () => {
              if (label === 'stop') row.stopId = null;
              else if (label === 'tp1') row.tp1Id = null;
              else if (label === 'tp2') row.tp2Id = null;
              else row.parentId = null;
              dirty = true;
            };
            if (liveClaim(oid)) {
              dropPtr();
              log('ORPHAN sweep: dropped closed-row', label, oid, '— live sibling still owns it', key);
              continue;
            }
            if (!openIds.has(oid)) {
              dropPtr();
              continue;
            }
            const liveSameTicker = Object.values(state.byKey || {}).some(other =>
              other && other !== row && !other.closed
              && String(other.ticker || '').toUpperCase() === String(row.ticker || '').toUpperCase());
            if (liveSameTicker) {
              dropPtr();
              log('ORPHAN sweep: skip cancel — live row still exists for', row.ticker, label, oid);
              continue;
            }
            log('ORPHAN sweep: cancelling', label, 'order', oid, 'for closed', key);
            cancelOrder(oid, 'orphan ' + key);
            dropPtr();
          }
        }
        if (dirty) saveState(state);
      };
      ib.on(EventName.openOrder, onOpen);
      ib.on(EventName.openOrderEnd, onEnd);
      ib.reqAllOpenOrders();
    } catch (e) { log('sweep error', e.message); }
  }

  /**
   * Site open + IB flat: pull IB execution history for real exit VWAP.
   * Always also backfill commissions + replace recover-entry stamps (PH/NTAP
   * recovered overnight with no commissionReport and a false After-hours label).
   */
  async function recoverMissingExitFills() {
    if (DRY || !ib || !EventName || !positionsReady) return;
    if (Date.now() - lastExecRecoverAt < 8 * 60 * 1000) return;
    lastExecRecoverAt = Date.now();
    let serverTrades = null;
    try { serverTrades = await fetchJson('/api/ibkr/trades?view=positions'); }
    catch (e) { log('exec-history: trades fetch failed', e.message); return; }
    const need = (serverTrades.trades || []).filter(t => {
      if (!t || !(t.openQty > 0) || !t.key) return false;
      return ibSignedQtyForYahoo(t.ticker) === 0;
    });
    const fromMs = Date.now() - 21 * 86400000;
    _execHistBuf = [];
    const reqId = nextExecHistId++;
    _execHistReqId = reqId;
    await new Promise((resolve) => {
      let done = false;
      let timer = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        _execHistReqId = null;
        try { ib.off(EventName.execDetailsEnd, onEnd); } catch (_) {}
        resolve();
      };
      const onEnd = (id) => {
        if (Number(id) !== reqId) return;
        finish();
      };
      timer = setTimeout(finish, 20000);
      try {
        ib.on(EventName.execDetailsEnd, onEnd);
        const filter = execHistoryFilter({ fromMs, account: ACCOUNT });
        log('exec-history: filter', JSON.stringify(filter));
        ib.reqExecutions(reqId, filter);
      } catch (e) {
        log('exec-history: reqExecutions failed', e.message);
        finish();
      }
    });
    _execHistReqId = null;
    await new Promise(r => setTimeout(r, 1500));

    if (!_execHistBuf.length) {
      // Timed window can still 10314; empty filter = current IB day only.
      const reqId2 = nextExecHistId++;
      _execHistReqId = reqId2;
      await new Promise((resolve) => {
        let done = false;
        let timer = null;
        const finish = () => {
          if (done) return;
          done = true;
          if (timer) clearTimeout(timer);
          _execHistReqId = null;
          try { ib.off(EventName.execDetailsEnd, onEnd); } catch (_) {}
          resolve();
        };
        const onEnd = (id) => {
          if (Number(id) !== reqId2) return;
          finish();
        };
        timer = setTimeout(finish, 12000);
        try {
          ib.on(EventName.execDetailsEnd, onEnd);
          const filter = execHistoryFilter({ account: ACCOUNT });
          log('exec-history: retry empty filter', JSON.stringify(filter));
          ib.reqExecutions(reqId2, filter);
        } catch (e) {
          log('exec-history: empty reqExecutions failed', e.message);
          finish();
        }
      });
      _execHistReqId = null;
      await new Promise(r => setTimeout(r, 1500));
    }

    // Side-client fills (PH/NTAP) are invisible unless clientId=0. Pull that
    // separately so a failed all-clients request cannot wipe this-client execs.
    {
      const reqId3 = nextExecHistId++;
      _execHistReqId = reqId3;
      await new Promise((resolve) => {
        let done = false;
        let timer = null;
        const finish = () => {
          if (done) return;
          done = true;
          if (timer) clearTimeout(timer);
          _execHistReqId = null;
          try { ib.off(EventName.execDetailsEnd, onEnd); } catch (_) {}
          resolve();
        };
        const onEnd = (id) => {
          if (Number(id) !== reqId3) return;
          finish();
        };
        timer = setTimeout(finish, 12000);
        try {
          ib.on(EventName.execDetailsEnd, onEnd);
          const filter = execHistoryFilter({ fromMs, account: ACCOUNT, allClients: true });
          log('exec-history: all-clients filter', JSON.stringify(filter));
          ib.reqExecutions(reqId3, filter);
        } catch (e) {
          log('exec-history: all-clients reqExecutions failed', e.message);
          finish();
        }
      });
      _execHistReqId = null;
      await new Promise(r => setTimeout(r, 1500));
    }

    if (need.length) {
      log('exec-history: recovering exits for', need.map(t => t.ticker).join(','));
    }
    const thesisOpen = new Set();
    try {
      const ev = await fetchJson('/api/ibkr/events?since=0&limit=4000&tail=1');
      const last = new Map();
      for (const e of (ev.events || [])) {
        if (!e || !e.key || (e.type !== 'entry' && e.type !== 'exit')) continue;
        last.set(e.key, e.type);
      }
      for (const [k, typ] of last) if (typ === 'entry') thesisOpen.add(k);
    } catch (e) { log('exec-history: events fetch failed', e.message); }

    if (!_execHistBuf.length) {
      log('exec-history: no IB executions returned in window');
    }

    let queued = 0;
    const usedExecIds = new Set(); // dual-list (AIR.DE/PA) must not reuse the same IB exit
    // Prefer non-error / model listing first so AIR.DE claims fills before AIR.PA.
    need.sort((a, b) => Number(!!a.errorTrade) - Number(!!b.errorTrade));
    for (const t of need) {
      const aliases = yahooAliases(t.ticker);
      const wantClose = t.side === 'sell' ? 'BOT' : 'SLD'; // close long → SELL
      const entryMs = Date.parse(t.entryTime || 0) || 0;
      const matches = _execHistBuf.filter((e) => {
        const eid = String(e.exec.execId || '');
        if (eid && usedExecIds.has(eid)) return false;
        const ey = normalizeYahooTicker(yahooFromContract(e.contract) || '');
        if (!ey || !aliases.has(ey)) {
          // bare symbol match (IB AIR vs AIR.DE)
          const sym = String((e.contract && e.contract.symbol) || '').toUpperCase();
          const bare = String(t.ticker || '').toUpperCase().split('.')[0];
          if (!(sym && bare && sym === bare)) return false;
        }
        const side = String(e.exec.side || '').toUpperCase();
        const okSide = side === wantClose
          || side === (wantClose === 'SLD' ? 'SELL' : 'BUY')
          || side === (wantClose === 'SLD' ? 'S' : 'B');
        if (!okSide) return false;
        const ets = parseIbExecTime(e.exec.time || e.exec.dateTime || '');
        if (Number.isFinite(ets) && entryMs && ets + 120000 < entryMs) return false;
        return Number(e.exec.shares) > 0 && Number(e.price) > 0;
      });
      if (!matches.length) {
        log('exec-history: no closing fills for', t.ticker, t.key);
        continue;
      }
      // Live model thesis still open: an IB sell is a false orphan flatten
      // (DSY.PA vs DSY.DE), not a model exit. Do not close the model key.
      if (!t.errorTrade && thesisOpen.has(t.key)) {
        log('exec-history: skip model close — thesis still open', t.key,
          '(IB exit belongs on Error book, not model realised)');
        const cid = Number((state.byKey[t.key] && state.byKey[t.key].contract
          && state.byKey[t.key].contract.conId) || 0);
        if (cid > 0) _orphanFlattenedConIds.add(cid);
        if (state.byKey[t.key]) {
          state.byKey[t.key].restoreAfterFalseOrphan = true;
          state.byKey[t.key].entryFilled = false;
          state.byKey[t.key].closed = false;
          saveState(state);
        }
        continue;
      }
      let qSum = 0, vSum = 0;
      let lastTs = null;
      let lastExecId = null;
      for (const m of matches) {
        const q = Number(m.exec.shares) || 0;
        const p = Number(m.price) || 0;
        if (!(q > 0) || !(p > 0)) continue;
        qSum += q;
        vSum += q * p;
        lastTs = m.exec.time || m.exec.dateTime || lastTs;
        lastExecId = m.exec.execId || lastExecId;
        if (m.exec.execId) usedExecIds.add(String(m.exec.execId));
      }
      if (!(qSum > 0) || !(vSum > 0)) continue;
      const vwap = vSum / qSum;
      const closeQty = Math.min(Number(t.openQty), qSum);
      const fillAt = ibExecIso({ time: lastTs }, cMeta);
      const cMeta = enrichSessionMeta(
        (state.byKey[t.key] && state.byKey[t.key].contract)
          || toContract(t.ticker)
      );
      const phase = sessionPhase(cMeta || {}, Date.parse(fillAt));
      state.pendingReports = state.pendingReports || [];
      state.pendingReports.push({
        kind: 'exec',
        execId: 'ibhist-flat-' + t.key + '-' + String(lastExecId || Date.now()),
        key: t.key,
        ticker: t.ticker,
        hz: t.hz || 'short',
        side: t.side === 'sell' ? 'sell' : 'buy',
        role: 'flatten',
        orderId: matches[0].orderId || null,
        qty: closeQty,
        price: +vwap.toFixed(6),
        currency: (cMeta && cMeta.currency) || t.currency || 'USD',
        ccyScale: cMeta && cMeta.penceQuoted ? 100 : 1,
        errorTrade: !!(t.errorTrade || isForceErrorKey(t.key)),
        session: phase,
        sessionLabel: sessionLabel(phase),
        recon: 'ib-exec-history',
        markSrc: 'ibkr-exec',
        time: fillAt
      });
      if (state.byKey[t.key]) {
        state.byKey[t.key].closed = true;
        state.byKey[t.key].updated = new Date().toISOString();
      }
      queued++;
      log('exec-history: queued flatten', t.key, closeQty + '@' + vwap.toFixed(4),
        '(' + matches.length + ' IB exec(s))');
    }

    // Site still shows a full open lot while IB already sold TP1 (the 3-day
    // phantom-key filter used to drop GTC prints on older recommendation days).
    const pendingIds = new Set((state.pendingReports || [])
      .map(r => String(r && r.execId || '')).filter(Boolean));
    const tp1Need = (serverTrades.trades || []).filter(t => {
      if (!t || t.errorTrade || !(t.openQty > 0) || Number(t.exitQty) > 0) return false;
      const row = state.byKey[t.key];
      if (!row || !row.tp1Done || row.closed) return false;
      const ibAbs = Math.abs(ibSignedQtyForYahoo(t.ticker) || 0);
      const runner = Number(row.qtyRunner) || 0;
      return runner > 0 && Math.abs(ibAbs - runner) < 1;
    });
    for (const t of tp1Need) {
      const row = state.byKey[t.key];
      const aliases = yahooAliases(t.ticker);
      const wantClose = t.side === 'sell' ? 'BOT' : 'SLD';
      const spec = openIfAboveSpec(row.ticker);
      const tp1Px = Number(row.tp1Px) > 0
        ? Number(row.tp1Px)
        : (spec && spec.minPx) || 0;
      const sold = Number(row.qtySold) || 0;
      const matches = _execHistBuf.filter((e) => {
        const eid = String(e.exec.execId || '');
        if (!eid || usedExecIds.has(eid) || pendingIds.has(eid)) return false;
        const ey = normalizeYahooTicker(yahooFromContract(e.contract) || '');
        if (!ey || !aliases.has(ey)) {
          const sym = String((e.contract && e.contract.symbol) || '').toUpperCase();
          const bare = String(t.ticker || '').toUpperCase().split('.')[0];
          if (!(sym && bare && sym === bare)) return false;
        }
        const side = String(e.exec.side || '').toUpperCase();
        const okSide = side === wantClose
          || side === (wantClose === 'SLD' ? 'SELL' : 'BUY')
          || side === (wantClose === 'SLD' ? 'S' : 'B');
        if (!okSide) return false;
        const px = Number(e.price) || 0;
        const qty = Number(e.exec.shares) || 0;
        if (!(qty > 0) || !(px > 0)) return false;
        if (sold > 0 && Math.abs(qty - sold) > 1e-6) return false;
        return isLimitTp1Fill({
          fillPx: px, tp1Px, isSellPosition: row.side === 'sell',
          orderType: String(e.exec.orderType || 'LMT').toUpperCase(),
          isFlattenOrder: false
        });
      });
      if (!matches.length) {
        log('exec-history: no TP1 fills to restore', t.ticker, t.key);
        continue;
      }
      for (const m of matches) {
        const eid = String(m.exec.execId);
        const px = Number(m.price);
        const qty = Number(m.exec.shares);
        const cMeta = enrichSessionMeta(row.contract || toContract(t.ticker));
        const fillAt = ibExecIso({ time: m.exec.time || m.exec.dateTime }, cMeta);
        const phase = sessionPhase(cMeta || {}, Date.parse(fillAt));
        const comm = commissionByExec.get(eid);
        const report = {
          kind: 'exec', execId: eid, key: t.key,
          ticker: t.ticker, hz: t.hz || row.hz || 'short',
          side: t.side === 'sell' ? 'sell' : 'buy',
          role: 'tp1', orderId: m.orderId || row.tp1Id || null,
          qty, price: px, fillOrderType: 'LMT',
          currency: (cMeta && cMeta.currency) || t.currency || 'USD',
          ccyScale: cMeta && cMeta.penceQuoted ? 100 : 1,
          session: phase, sessionLabel: sessionLabel(phase),
          time: fillAt
        };
        if (comm) {
          report.commission = comm.commission;
          report.commissionCcy = comm.currency;
          if (comm.realizedPNL != null) report.ibRealizedPnl = comm.realizedPNL;
        }
        state.pendingReports = state.pendingReports || [];
        state.pendingReports.push(report);
        usedExecIds.add(eid);
        pendingIds.add(eid);
        queued++;
        log('exec-history: queued missing TP1', t.key, qty + '@' + px);
      }
    }

    const backfilled = backfillRealEntriesFromHistory(serverTrades, usedExecIds);
    queueCommissionPatchesFromMap();
    queueMissingCommissionPatches(serverTrades);
    const latched = latchMissedTp1FromExecs();
    if (queued || backfilled || latched) saveState(state);
    await flushReports();
  }

  function queueCommissionPatchesFromMap() {
    for (const [execId, comm] of commissionByExec) {
      if (!comm || postedCommissionExecIds.has(String(execId))) continue;
      state.pendingReports = state.pendingReports || [];
      if ((state.pendingReports || []).some(r => r && String(r.execId) === String(execId)
        && (r.kind === 'commission' || r.commission != null))) continue;
      state.pendingReports.push({
        kind: 'commission',
        execId: String(execId),
        commission: comm.commission,
        commissionCcy: comm.currency,
        ibRealizedPnl: comm.realizedPNL,
        time: new Date().toISOString()
      });
    }
  }

  /** IB executed the lot — Brokerage cannot stay $0 because we recovered via a pad. */
  function queueMissingCommissionPatches(serverTrades) {
    state.pendingReports = state.pendingReports || [];
    for (const t of (serverTrades && serverTrades.trades) || []) {
      for (const f of t.fills || []) {
        if (!fillNeedsEstimatedCommission(f)) continue;
        const est = estimateIbkrCommission({
          ticker: t.ticker || f.ticker,
          qty: f.qty,
          price: f.price,
          currency: t.currency || f.currency,
          ccyScale: t.ccyScale || f.ccyScale,
          side: t.side
        });
        if (!est) continue;
        const execId = String(f.execId || '');
        if (!execId || postedCommissionExecIds.has(execId)) continue;
        if (state.pendingReports.some(r => r && String(r.execId) === execId
          && (r.kind === 'commission' || Number(r.commission) > 0))) continue;
        state.pendingReports.push({
          kind: 'commission',
          execId,
          ticker: t.ticker,
          key: t.key,
          qty: f.qty,
          role: f.role || 'entry',
          commission: est.commission,
          commissionCcy: est.commissionCcy,
          commissionSrc: est.commissionSrc,
          estimated: true,
          time: new Date().toISOString()
        });
        log('commission backfill', t.ticker, execId, est.commission, est.commissionCcy);
      }
    }
  }

  function fillLooksSynthetic(t) {
    if (!t) return true;
    return (t.fills || []).some(f => f && (
      String(f.execId || '').startsWith('recover-entry-')
      || String(f.execId || '').startsWith('recon-entry-')
      || f.synthetic === true
    ));
  }

  function backfillRealEntriesFromHistory(serverTrades, alreadyUsed) {
    if (!_execHistBuf.length) return 0;
    const used = alreadyUsed || new Set();
    const byKey = {};
    for (const t of (serverTrades && serverTrades.trades) || []) {
      if (t && t.key) byKey[t.key] = t;
    }
    let n = 0;
    for (const [key, row] of Object.entries(state.byKey || {})) {
      if (!row || !row.entryFilled || !row.ticker) continue;
      const site = byKey[key];
      const needs = !!(row.recoveredFromPosition) || fillLooksSynthetic(site);
      if (!needs) continue;
      const y = normalizeYahooTicker(row.ticker);
      const wantOpen = row.side === 'sell' ? 'SLD' : 'BOT';
      const recDay = Date.parse(String(key.split('|')[2] || '')) || 0;
      const matches = _execHistBuf.filter((e) => {
        const eid = String(e.exec.execId || '');
        if (!eid || used.has(eid)) return false;
        const ey = normalizeYahooTicker(yahooFromContract(e.contract) || '');
        const sym = String((e.contract && e.contract.symbol) || '').toUpperCase();
        const bare = String(row.ticker || '').toUpperCase().split('.')[0];
        const tickMatch = (ey && ey === y) || !!(sym && bare && sym === bare);
        if (!tickMatch) return false;
        const side = String(e.exec.side || '').toUpperCase();
        const isOpen = side === wantOpen
          || side === (wantOpen === 'SLD' ? 'SELL' : 'BUY')
          || side === (wantOpen === 'SLD' ? 'S' : 'B');
        if (!isOpen || !(Number(e.exec.shares) > 0)) return false;
        const ets = parseIbExecTime(e.exec.time || e.exec.dateTime, tzForContract(row.contract));
        if (Number.isFinite(recDay) && recDay > 0 && Number.isFinite(ets) && ets + 18 * 3600000 < recDay) {
          return false;
        }
        return true;
      });
      if (!matches.length) {
        log('exec-history: no IB entry exec for recovered', key);
        continue;
      }
      const cMeta = enrichSessionMeta(row.contract || toContract(row.ticker));
      let remaining = Math.abs(Number(row.qtyTotal) || 0) || Infinity;
      for (const m of matches) {
        if (!(remaining > 0)) break;
        const eid = String(m.exec.execId);
        const qty = Number(m.exec.shares) || 0;
        const px = Number(m.price) || 0;
        if (!(qty > 0) || !(px > 0)) continue;
        used.add(eid);
        remaining -= qty;
        const fillAt = ibExecIso(m.exec, cMeta);
        const phase = sessionPhase(cMeta || {}, Date.parse(fillAt));
        const comm = commissionByExec.get(eid);
        const report = {
          kind: 'exec', execId: eid, key,
          ticker: row.ticker, hz: row.hz || 'short',
          side: row.side === 'sell' ? 'sell' : 'buy', role: 'entry',
          orderId: Number(m.exec.orderId) || null, qty, price: px,
          currency: (cMeta && cMeta.currency) || 'USD',
          ccyScale: cMeta && cMeta.penceQuoted ? 100 : 1,
          errorTrade: false, time: fillAt,
          session: phase, sessionLabel: sessionLabel(phase),
          setupOneLot: row.oneLotRunner === true ? true : undefined
        };
        if (comm) {
          report.commission = comm.commission;
          report.commissionCcy = comm.currency;
          if (comm.realizedPNL != null) report.ibRealizedPnl = comm.realizedPNL;
        }
        state.pendingReports = state.pendingReports || [];
        if (state.pendingReports.some(r => r && String(r.execId) === eid)) continue;
        state.pendingReports.push(report);
        n++;
        log('exec-history: backfill entry', key, qty + '@' + px, 'sess=' + phase,
          comm ? ('comm=' + comm.commission) : 'no-comm');
        if (Number(px) > 0) {
          row.ibAvgFill = (Number(row.ibAvgFill) > 0 ? row.ibAvgFill : px);
          applyFillRebase(key, row, row.ibAvgFill || px);
        }
      }
    }
    return n;
  }

  // ── IB ↔ AlphaSignal ledger sync ───────────────────────────────────────────
  // Posts paper positions + avgCost so the site open qty / entry avg / ghost
  // opens match DU1764495. Untracked IB leftovers are reported, not invented.
  let lastIbReconAt = 0;
  let lastIbReconResp = null;
  let reconFailureSince = 0;
  async function postIbRecon() {
    if (DRY || !ib || !positionsReady) return null;
    const positions = [];
    const marks = {};
    const seenCon = new Set();
    for (const [, { pos, contract }] of posMap) {
      if (!pos) continue;
      const conId = contract && contract.conId != null ? Number(contract.conId) : null;
      if (conId && seenCon.has(conId)) continue;
      if (conId) seenCon.add(conId);
      const y = normalizeYahooTicker(yahooFromContract(contract) || '');
      if (!y) continue;
      const avgCost = Number(portfolioAvgCost.get(y))
        || Number(portfolioMarks.get(y) && portfolioMarks.get(y).avgCost)
        || null;
      const futMult = contract.secType === 'FUT'
        ? (Number(contract.multiplier) || (YAHOO_FUTURES[y] && YAHOO_FUTURES[y].multiplier) || null)
        : null;
      positions.push({
        ticker: y,
        qty: pos,
        avgCost: avgCost > 0 ? avgCost : null,
        currency: contract.currency || null,
        conId: conId || null,
        symbol: contract.symbol || null,
        secType: contract.secType || null,
        multiplier: futMult,
        localSymbol: contract.localSymbol || null,
        lastTradeDateOrContractMonth: contract.lastTradeDateOrContractMonth || null,
        futExpired: contract.secType === 'FUT' && futuresExpired(contract)
      });
      const mk = portfolioMarks.get(y);
      if (mk && Number(mk.price) > 0) marks[y] = Number(mk.price);
    }
    const charges = takePendingCharges();
    lastLiveBrackets = Object.entries(state.byKey || {}).filter(([, row]) =>
      row && !row.closed && row.entryFilled
    ).map(([key, row]) => ({
      key,
      ticker: row.ticker,
      sl: Number(row.stopPx) || 0,
      tp1: Number(row.tp1Px) || 0,
      tp2: Number(row.tp2Px) || Number(row.modelTp2) || 0
    }));
    try {
      const resp = await postJson('/api/ibkr/recon', {
        positions,
        marks,
        charges,
        liveStops: lastLiveStops,
        liveBrackets: lastLiveBrackets,
        account: ACCOUNT || accountSnap.account || '',
        accountSnapshot: {
          ...accountSnap,
          startingBalance: accountSnap.startingBalance,
          availableFunds: accountSnap.availableFunds,
          netLiquidation: accountSnap.netLiquidation,
          marginsUsed: accountSnap.marginsUsed,
          initMarginReq: accountSnap.initMarginReq,
          maintMarginReq: accountSnap.maintMarginReq,
          fullInitMarginReq: accountSnap.fullInitMarginReq,
          fullMaintMarginReq: accountSnap.fullMaintMarginReq,
          accruedCash: accountSnap.accruedCash,
          accruedDividend: accountSnap.accruedDividend,
          dividendReceivable: accountSnap.dividendReceivable
        },
        ...(capitalPoolEnabled() ? {
          capitalPlan: {
            at: new Date().toISOString(),
            plan: capitalSlotPlan(Object.values(state.byKey || {})),
            fit: capitalEntryFit(Object.values(state.byKey || {}), accountSnap),
            account: {
              netLiquidation: accountSnap.netLiquidation,
              grossPositionValue: accountSnap.grossPositionValue,
              buyingPower: accountSnap.buyingPower,
              excessLiquidity: accountSnap.excessLiquidity,
              availableFunds: accountSnap.availableFunds,
              lookAheadAvailableFunds: accountSnap.lookAheadAvailableFunds,
              lookAheadExcessLiquidity: accountSnap.lookAheadExcessLiquidity,
              summaryAt: accountSnap.summaryAt,
            },
          },
        } : {}),
      });
      if (!(resp && resp.ok) && charges.length) restorePendingCharges(charges);
      lastIbReconAt = Date.now();
      lastIbReconResp = resp;
      if (resp && resp.ok) {
        reconFailureSince = 0;
        const bits = [
          'matched=' + (resp.matched || 0),
          'adjusted=' + (resp.adjusted || 0),
          'pending=' + (resp.pendingIssues || 0),
          'untracked=' + (resp.untrackedIb || 0)
        ];
        if (resp.storedFills) bits.push('fills+' + resp.storedFills);
        if (resp.avgFixed) bits.push('avgFix=' + resp.avgFixed);
        log('RECONCILE: IB↔AS', bits.join(' '), resp.inSync ? '✓' : '…');
        if (Array.isArray(resp.adjustedRows) && resp.adjustedRows.length) {
          log('RECONCILE: adjustments',
            resp.adjustedRows.map(a => a.action + ':' + a.ticker
              + (a.qty != null ? '×' + a.qty : '')
              + (a.to != null ? '@' + a.to : (a.price != null ? '@' + a.price : ''))
            ).join(' '));
        }
      }
      return resp;
    } catch (e) {
      if (charges.length) restorePendingCharges(charges);
      log('RECONCILE: IB↔AS recon failed', e.message);
      const now = Date.now();
      if (!reconFailureSince) reconFailureSince = now;
      const transient = /^HTTP 5\d\d$/i.test(String(e.message || ''))
        || /timeout|ECONNRESET|EAI_AGAIN|socket hang up/i.test(String(e.message || ''));
      lastIbReconResp = {
        ok: false,
        error: e.message,
        inSync: false,
        transient,
        failureMs: now - reconFailureSince
      };
      return lastIbReconResp;
    }
  }

  /**
   * Risk digest for Telegram: untracked IB lots, ledger errors, and model
   * entries still unfilled during RTH (order not executed).
   */
  function collectRiskFindings(keyState, reconResp) {
    const findings = [];
    const resp = reconResp || lastIbReconResp;
    const isLocallyAuthorizedPosition = (ibRow) => {
      if (!ibRow || !ibRow.ticker) return false;
      const ibTicker = normalizeYahooTicker(ibRow.ticker);
      const ibConId = Number(ibRow.conId) || 0;
      const ibQty = Number(ibRow.qty) || 0;
      for (const [key, row] of Object.entries(state.byKey || {})) {
        if (!row || !row.entryFilled) continue;
        const correctiveClosePending = !!(row.errorTrade && (row.closeIds || []).length);
        if (row.closed && !correctiveClosePending) continue;
        // A known error-cycle position with a submitted corrective close is
        // tracked until that close fills; it is not an unknown IB orphan.
        if (row.errorTrade && !correctiveClosePending) continue;
        const modelTicker = normalizeYahooTicker(row.ticker || key.split('|')[0]);
        const aliasesMatch = setHasYahooAlias(yahooAliases(modelTicker), ibTicker);
        const modelConId = Number(row.contract && row.contract.conId) || 0;
        const conIdMatch = ibConId > 0 && modelConId > 0 && ibConId === modelConId;
        if (!aliasesMatch && !conIdMatch) continue;
        const sideMatches = row.side === 'sell' ? ibQty < 0 : ibQty > 0;
        if (sideMatches) return true;
      }
      return false;
    };
    if (!positionsReady) {
      findings.push({ sev: 'warn', code: 'positions-not-ready', text: 'IB position snapshot not ready — reconcile deferred' });
    }
    if (shouldAlertReconFailure(resp)) {
      findings.push({ sev: 'error', code: 'recon-http', text: 'IB↔AS recon failed: ' + resp.error });
    }
    if (resp && resp.ok !== false) {
      if ((resp.untrackedIb || 0) > 0) {
        // The deployed server can briefly retain an older symbol/provenance
        // snapshot. Never alert or flatten when the live bridge state proves
        // the same conId/ticker, side and filled model key are still open.
        const untrackedRows = (resp.untrackedIbRows || [])
          .filter(r => !isLocallyAuthorizedPosition(r));
        const rows = untrackedRows.slice(0, 8)
          .map(r => `${r.ticker || '?'}×${r.qty != null ? r.qty : '?'}`).join(', ');
        if (untrackedRows.length || !(resp.untrackedIbRows || []).length) {
          const count = untrackedRows.length || Number(resp.untrackedIb) || 0;
          findings.push({
            sev: 'error',
            code: 'untracked',
            text: `Untracked IB position(s): ${count}${rows ? ' (' + rows + ')' : ''}`
          });
        }
      }
      if ((resp.errors || 0) > 0) {
        const errs = (resp.issues || []).filter(i => i && i.severity === 'error').slice(0, 6)
          .map(i => `${i.ticker || '?'}: ${i.detail || i.message || i.code || 'error'}`).join('; ');
        findings.push({
          sev: 'error',
          code: 'recon-errors',
          text: `Recon errors: ${resp.errors}${errs ? ' — ' + errs : ''}`
        });
      }
      if ((resp.pendingIssues || 0) > 0) {
        const pend = (resp.issues || []).filter(i => i && i.severity === 'pending').slice(0, 6)
          .map(i => `${i.ticker || '?'}: ${i.message || i.code || 'pending'}`).join('; ');
        findings.push({
          sev: 'warn',
          code: 'recon-pending',
          text: `Pending execution / drift: ${resp.pendingIssues}${pend ? ' — ' + pend : ''}`
        });
      }
      if ((resp.adjusted || 0) > 0) {
        const adj = (resp.adjustedRows || []).slice(0, 6)
          .map(a => `${a.action || 'adj'}:${a.ticker || '?'}`
            + (a.qty != null ? '×' + a.qty : '')).join(', ');
        findings.push({
          sev: 'warn',
          code: 'recon-adjusted',
          text: `Ledger adjustments: ${resp.adjusted}${adj ? ' (' + adj + ')' : ''}`
        });
      }
    }

    // Model-open entries still not filled while the market is in RTH.
    const now = Date.now();
    for (const [key, row] of Object.entries(state.byKey || {})) {
      if (!row || row.closed || row.entryFilled) continue;
      if (keyState && keyState.get(key) !== 'open') continue;
      if (!row.contract) continue;
      if (row.cryptoCashQtyRejected) continue;
      if (row.contract.secType === 'CRYPTO' || row.contract.market === 'CRYPTO') continue;
      const phase = sessionPhase(row.contract);
      if (phase !== 'rth') continue;
      const market = row.contract.market;
      const eu = market === 'XETRA' || market === 'EURONEXT' || market === 'LSE';
      // Opening-auction working orders are supposed to fill at the bell. Do not
      // page Telegram until the auction hold has elapsed (NWG.L LMT-OPEN).
      if (isAuctionEntryStyle(row.entryStyle) && !row.contractRejected) {
        if (eu && minutesSinceEuRth(now) < AUCTION_HOLD_MIN) continue;
        if (row.contract.usRth && minutesSinceUsRth(now) < AUCTION_HOLD_MIN) continue;
        if ((market === 'JP' || market === 'HK')
          && minutesSinceMarketRth(market, now) < AUCTION_HOLD_MIN) continue;
      }
      const rthMins = eu ? minutesSinceEuRth(now)
        : (row.contract.usRth ? minutesSinceUsRth(now) : null);
      const ageMs = row.updated ? (now - Date.parse(row.updated)) : (row.placedAt ? (now - Date.parse(row.placedAt)) : 0);
      const ageOk = Number.isFinite(ageMs) ? ageMs : 0;
      const rearmTs = row.lastRearmAt ? Date.parse(row.lastRearmAt) : NaN;
      const rearmAge = Number.isFinite(rearmTs) ? (now - rearmTs) : ageOk;
      const waitMs = Number.isFinite(rthMins) && rthMins >= 0 ? rthMins * 60000 : Math.max(ageOk, rearmAge || 0);
      if (waitMs < UNFILLED_ALERT_MIN_MS) continue;
      const mins = Math.round(waitMs / 60000);
      const parentWorking = row.parentId != null && (lastWorkingOrders || []).some(o =>
        Number(o && o.orderId) === Number(row.parentId));
      if (parentWorking && String(row.entryStyle || '').includes('LMT')) {
        findings.push({
          sev: 'warn',
          code: 'unfilled-working-lmt',
          fingerprint: `unfilled-working-lmt:${key}:${row.entryStyle || '?'}`,
          text: `Working ${row.entryStyle} still unfilled (RTH ${mins}m): ${key}`
        });
        continue;
      }
      findings.push({
        sev: 'error',
        code: row.contractRejected ? 'contract-rejected' : 'unfilled-rth',
        fingerprint: `${row.contractRejected ? 'contract-rejected' : 'unfilled-rth'}:${key}:${row.entryStyle || '?'}:${row.side || '?'}`,
        text: row.contractRejected
          ? `IB contract rejected (RTH ${mins}m): ${key} style=${row.entryStyle || '?'} side=${row.side || '?'}`
          : `Order NOT executed (RTH ${mins}m): ${key} style=${row.entryStyle || '?'} side=${row.side || '?'}`
      });
    }

    // Filled model lot with no protective stop id (bracket missing).
    // Don't page while the venue is shut — LSE STP before 08:00 BST is IB 200.
    for (const [key, row] of Object.entries(state.byKey || {})) {
      if (!row || row.closed || !row.entryFilled) continue;
      if (keyState && keyState.get(key) !== 'open') continue;
      if (row.stopId != null || row.momentumNoStop === true) continue;
      const yStop = normalizeYahooTicker(row.ticker);
      if ((lastLiveStops || []).some(s => s && normalizeYahooTicker(s.ticker) === yStop && Number(s.orderId) > 0)) continue;
      const phase = row.contract ? sessionPhase(row.contract) : 'closed';
      if (!row.contract || phase === 'closed') continue;
      if (asiaCashBlocksRestingOrders(row.contract, phase)) continue;
      const pos = row.contract ? (heldForContract(row.contract) || {}).pos : 0;
      if (!pos) continue;
      findings.push({
        sev: 'error',
        code: 'missing-stop',
        text: `Risk: filled but no stop order id — ${key} IB pos=${pos}`
      });
    }

    // Filled lot with no live TP1 LMT while the venue can rest a GTC.
    for (const [key, row] of Object.entries(state.byKey || {})) {
      if (!row || row.closed || row.errorTrade || !row.entryFilled || row.tp1Done || row.momentumNoStop === true) continue;
      if (keyState && keyState.get(key) !== 'open') continue;
      if (!row.contract || (row.contract.secType && row.contract.secType !== 'STK' && row.contract.secType !== 'FUT')) continue;
      if (ERROR_TRADE_TICKERS.has(String(row.ticker || '').toUpperCase())) continue;
      if (futuresDueForRoll(row.contract)) {
        logOnce('fut-exp-prot-' + key, 'skip protective attach — rolling expired futures',
          row.contract.localSymbol || row.ticker, row.contract.lastTradeDateOrContractMonth);
        continue;
      }
      const phase = sessionPhase(row.contract);
      if (phase === 'closed') continue;
      if (row.contract.secType === 'STK' && phase !== 'rth') continue;
      if (asiaCashBlocksRestingOrders(row.contract, phase)) continue;
      const held = row.contract ? heldForContract(row.contract) : null;
      const posInDir = held ? (row.side === 'sell' ? -held.pos : held.pos) : 0;
      const lot = Math.max(boardLotHint(row.ticker, row.contract.lotHint), 1);
      const half = tp1OrderQty(posInDir, lot);
      if (!(half >= lot) || half > posInDir + 1e-9) continue;
      if (row.tp1Id != null && !row.tp1RoutingFailed && !row.tp1SessionBlocked) continue;
      const yTp1 = normalizeYahooTicker(row.ticker);
      const closeAct = row.side === 'sell' ? 'BUY' : 'SELL';
      if ((lastWorkingOrders || []).some(o =>
        o && o.type === 'LMT' && o.action === closeAct
        && normalizeYahooTicker(o.yahoo) === yTp1)) continue;
      const attachAge = row.tp1AttachAttemptAt ? Date.now() - Date.parse(row.tp1AttachAttemptAt) : Infinity;
      // LSE GTC children are often omitted from reqOpenOrders. A just-sent
      // attach (or an assigned tp1Id) is not a missing-TP1 page.
      if (Number.isFinite(attachAge) && attachAge < 15 * 60 * 1000) continue;
      if (row.ocaLinked && Number.isFinite(attachAge) && attachAge < 30 * 60 * 1000) continue;
      if (row.tp1Id != null && row.contract && row.contract.market === 'LSE') continue;
      findings.push({
        sev: 'error',
        code: 'missing-tp1',
        text: `Risk: filled but TP1 LMT not parked — ${key} IB pos=${posInDir}`
      });
    }
    return findings;
  }

  function listWorkingOrdersDetailed() {
    return new Promise(resolve => {
      const byId = new Map();
      let finished = false;
      if (DRY || !EventName) return resolve({ orders: [], complete: true });
      const slots = (execSlots || []).filter(s => s && s.ready && s.api);
      const apis = slots.length ? slots : (ib ? [{ api: ib, clientId: activeClientId, manager: true }] : []);
      if (!apis.length) return resolve({ orders: [], complete: true });
      let pending = apis.length;
      const t = setTimeout(() => finish(false), 5000);
      const cleanups = [];
      const upsert = (orderId, contract, order, orderState, slot) => {
        const st = String((orderState && orderState.status) || '');
        if (st === 'Cancelled' || st === 'Filled' || st === 'Inactive') return;
        const cid = tagOpenOrderClientId(order, slot, activeClientId);
        const row = {
          orderId,
          conId: Number(contract && contract.conId) || 0,
          action: String(order.action || '').toUpperCase(),
          type: String(order.orderType || '').toUpperCase(),
          qty: Number(order.totalQuantity) || 0,
          lmt: Number(order.lmtPrice) || 0,
          aux: Number(order.auxPrice) || 0,
          tif: String(order.tif || '').toUpperCase(),
          ocaGroup: String(order.ocaGroup || ''),
          ocaType: Number(order.ocaType) || 0,
          yahoo: yahooFromContract(contract),
          status: st,
          clientId: cid
        };
        for (const stateRow of Object.values(state.byKey || {})) {
          if (stateRow && Number(stateRow.stopId) === Number(orderId)) {
            stateRow.stopAcknowledgedAt = new Date().toISOString();
            stateRow.stopAcknowledgedId = Number(orderId);
            stateRow.stopAcknowledgedSource = 'openOrder';
          }
        }
        byId.set(orderId, preferWorkerOpenOrder(byId.get(orderId), row, activeClientId));
      };
      const finish = (allEnded) => {
        if (finished) return;
        finished = true;
        clearTimeout(t);
        for (const fn of cleanups) {
          try { fn(); } catch (_) {}
        }
        resolve({ orders: [...byId.values()], complete: !!allEnded });
      };
      for (const slot of apis) {
        const onOpen = (orderId, contract, order, orderState) =>
          upsert(orderId, contract, order, orderState, slot);
        const onEnd = () => {
          pending -= 1;
          if (pending <= 0) finish(true);
        };
        try {
          slot.api.on(EventName.openOrder, onOpen);
          slot.api.on(EventName.openOrderEnd, onEnd);
        } catch (_) {}
        cleanups.push(() => {
          try { slot.api.off(EventName.openOrder, onOpen); } catch (_) {}
          try { slot.api.off(EventName.openOrderEnd, onEnd); } catch (_) {}
        });
        try {
          if (slot.manager) slot.api.reqAllOpenOrders();
          else slot.api.reqOpenOrders();
        } catch (_) {
          pending -= 1;
          if (pending <= 0) finish(true);
        }
      }
    });
  }
  function listWorkingOrders() {
    return listWorkingOrdersDetailed().then(r => {
      lastWorkingOrders = r.orders || [];
      lastLiveStops = lastWorkingOrders
        .filter(o => o && o.type === 'STP')
        .map(o => ({
          ticker: o.yahoo, aux: o.aux, qty: o.qty,
          orderId: o.orderId, clientId: o.clientId
        }));
      lastLiveBrackets = Object.entries(state.byKey || {}).filter(([, row]) =>
        row && !row.closed && row.entryFilled
      ).map(([key, row]) => ({
        key,
        ticker: row.ticker,
        sl: Number(row.stopPx) || 0,
        tp1: Number(row.tp1Px) || 0,
        tp2: Number(row.tp2Px) || Number(row.modelTp2) || 0
      }));
      return r.orders;
    });
  }

  /** Bind an already-working IB STP onto a recovered fill so Telegram does not
   *  page "no stop order id" for brackets placed on a side client. */
  function listWorkingStops() {
    return listWorkingOrders().then(os => os.filter(o => o.type === 'STP'));
  }

  async function adoptWorkingStops(workingOrders) {
    const stops = (workingOrders || await listWorkingStops()).filter(o => o.type === 'STP');
    if (!stops.length) return 0;
    let n = 0;
    for (const [key, row] of Object.entries(state.byKey || {})) {
      if (!row || row.closed || !row.entryFilled || row.stopId != null) continue;
      const wantAction = row.side === 'sell' ? 'BUY' : 'SELL';
      const y = normalizeYahooTicker(row.ticker);
      const cid = Number(row.contract && row.contract.conId) || 0;
      const qty = Math.abs(Number(row.qtyTotal) || 0);
      const hit = stops.find(s =>
        s.action === wantAction
        && (cid > 0 ? s.conId === cid : normalizeYahooTicker(s.yahoo) === y)
        && (!(qty > 0) || Math.abs(s.qty - qty) < 1e-6)
      );
      if (!hit) continue;
      row.stopId = hit.orderId;
      if (hit.aux > 0) row.stopPx = hit.aux;
      row.stopRoutingFailed = false;
      row.stopSessionBlocked = false;
      row.updated = new Date().toISOString();
      n++;
      log('RECONCILE: adopted working stop', key, 'orderId=' + hit.orderId, 'stp=' + hit.aux);
    }
    if (n) saveState(state);
    return n;
  }

  async function cancelExtraStopsAfterTp1(key, row) {
    if (!row || !row.tp1Done) return;
    const working = await listWorkingOrders();
    const want = row.side === 'sell' ? 'BUY' : 'SELL';
    const stps = working.filter(o => o.type === 'STP' && o.action === want && rowMatchesWorking(row, o));
    for (const s of stps) {
      if (row.stopId != null && s.orderId === row.stopId) continue;
      cancelOrder(s.orderId, 'extra stop after TP1 ' + key);
    }
  }

  function rowMatchesWorking(row, order) {
    if (!row || !order) return false;
    const cid = Number(row.contract && row.contract.conId) || 0;
    const y = normalizeYahooTicker(row.ticker);
    if (cid > 0 && order.conId === cid) return true;
    return !!y && normalizeYahooTicker(order.yahoo) === y;
  }

  function childNotYetWorking(rowId, workingHit, attemptAt, failedFlag) {
    if (workingHit) return false;
    if (rowId != null && pendingOrders.has(Number(rowId))) {
      const age = attemptAt ? Date.now() - Date.parse(attemptAt) : Infinity;
      return !(Number.isFinite(age) && age < 20000);
    }
    if (failedFlag) return true;
    if (rowId == null) return true;
    const age = attemptAt ? Date.now() - Date.parse(attemptAt) : Infinity;
    return !Number.isFinite(age) || age > 20000;
  }

  function attachRetryWaitMs(failedFlag) {
    return failedFlag ? 10 * 60 * 1000 : 45 * 1000;
  }

  /** Place a live STP when the filled lot has none. Adopt existing first. */
  async function ensureWorkingStops(workingOrders, opts = {}) {
    if (DRY || !ib) return 0;
    const onFill = !!(opts && opts.onFill);
    const onlyKey = opts && opts.onlyKey;
    const working = workingOrders || await listWorkingOrders();
    await adoptWorkingStops(working);
    let n = 0;
    for (const [key, row] of Object.entries(state.byKey || {})) {
      if (onlyKey && key !== onlyKey) continue;
      if (!row || row.closed || row.errorTrade || !row.entryFilled || row.momentumNoStop === true) continue;
      if (!row.contract || (row.contract.secType && row.contract.secType !== 'STK' && row.contract.secType !== 'FUT')) continue;
      if (ERROR_TRADE_TICKERS.has(String(row.ticker || '').toUpperCase())) continue;
      if (futuresDueForRoll(row.contract)) {
        logOnce('fut-exp-prot-' + key, 'skip protective attach — rolling expired futures',
          row.contract.localSymbol || row.ticker, row.contract.lastTradeDateOrContractMonth);
        continue;
      }
      const phase = sessionPhase(row.contract);
      if (shouldDeferProtectiveChildren(row.contract, phase, opts)) continue;
      if (row.stopSessionBlocked) row.stopSessionBlocked = false;
      const held = heldForContract(row.contract);
      let posInDir = held ? (row.side === 'sell' ? -held.pos : held.pos) : 0;
      if (!(posInDir > 0)) {
        const yq = ibSignedQtyForYahoo(row.ticker);
        posInDir = row.side === 'sell' ? -yq : yq;
      }
      if (!(posInDir > 0)) continue;
      const latch = reconcileTp1LatchFromPosition(row, posInDir,
        Math.max(boardLotHint(row.ticker, row.contract && row.contract.lotHint), 1));
      if (latch.changed) {
        log('RECONCILE: TP1 latch', latch.reason, key, 'pos', posInDir,
          'sold', row.qtySold, 'tp1Done', row.tp1Done);
      }
      const closeAction = row.side === 'sell' ? 'BUY' : 'SELL';
      const stps = working.filter(o =>
        o.type === 'STP' && o.action === closeAction && rowMatchesWorking(row, o)
      );
      const tp1WorkingRaw = (!row.tp1Done)
        ? working.filter(o =>
          o.type === 'LMT' && o.action === closeAction && rowMatchesWorking(row, o)
        ).reduce((s, o) => s + (Number(o.qty) || 0), 0)
        : 0;
      const tp1WorkingQty = Math.min(
        tp1WorkingRaw,
        Number(row.qtySold) > 0 ? Number(row.qtySold) : tp1WorkingRaw,
        posInDir
      );
      const lot = Math.max(boardLotHint(row.ticker, row.contract && row.contract.lotHint), 1);
      const fullTp1 = !row.tp1Done && isFullQtyTp1(posInDir, lot);
      const closeLimits = working.filter(o =>
        o.type === 'LMT' && o.action === closeAction && rowMatchesWorking(row, o)
      );
      const adopted = adoptAddonIds(row, stps, closeLimits);
      if (adopted.stop || adopted.tp1) {
        if (adopted.stop) rememberOrderClient(state.orderClients, row.addonStopId, row.addonStopClientId);
        if (adopted.tp1) rememberOrderClient(state.orderClients, row.addonTp1Id, row.addonTp1ClientId);
        row.updated = new Date().toISOString();
        log('RECONCILE: adopted addon orders', key,
          'stop=' + (row.addonStopId || ''), 'tp1=' + (row.addonTp1Id || ''));
      }
      const addonStop = row.addonStopId != null
        ? stps.find(o => Number(o.orderId) === Number(row.addonStopId)) : null;
      const addonQty = addonStop ? (Number(addonStop.qty) || 0) : 0;
      const fullCoverQty = protectiveStopQty({
        posInDir, tp1WorkingQty, tp1Done: row.tp1Done, fullTp1
      });
      // A working addon already covers part of the position. Do not grow the
      // primary stop up to the full size on top of it.
      const plannedStopQty = (!row.tp1Done && addonQty > 0)
        ? primaryStopTargetQty({ positionQty: posInDir, addonStopQty: addonQty })
        : fullCoverQty;
      const runnerAttribution = row.tp1Done ? attributedRunnerQty(key, row, posInDir) : null;
      if (runnerAttribution && (runnerAttribution.ambiguous || !(runnerAttribution.qty > 0))) {
        log('RECONCILE: skip runner stop — attribution ambiguous', key, runnerAttribution.reason || '');
        continue;
      }
      const stopQty = row.tp1Done ? runnerAttribution.qty : plannedStopQty;
      // A post-TP1 runner must never adopt a same-contract sibling's stop.
      // Before TP1 the legacy fallback is safe; after TP1 only its tracked ID
      // can identify the per-row protective order.
      const existing = (row.stopId != null ? stps.find(o => o.orderId === row.stopId) : null)
        || (!row.tp1Done ? stps.find(o => !isAddonOrder(row, o.orderId)) : null);
      if (existing) {
        const ownerCid = Number(existing.clientId) || Number(state.orderClients[existing.orderId]) || 0;
        if (ownerCid > 0) {
          rememberOrderClient(state.orderClients, existing.orderId, ownerCid);
          row.stopClientId = ownerCid;
        }
        const canModify = ownerCid > 0;
        const wantSl = Number(row.stopPx);
        const slack = Math.max(Math.abs(wantSl) * 0.001, 0.01);
        if (wantSl > 0 && existing.aux > 0 && Math.abs(existing.aux - wantSl) > slack) {
          // Modify the live worker STP in place. Cancel-from-manager never
          // reaches client 30–48, so 9988 sat at 123.8 while state wanted 115.
          if (!canModify) {
            row.stopId = existing.orderId;
            log('RECONCILE: cannot in-place stop — missing worker clientId', key,
              'oid=' + existing.orderId, 'have', existing.aux, 'want', wantSl);
            continue;
          }
          const ownerSlot = await ensureOwnerSlot(ownerCid);
          if (!ownerSlot || !ownerSlot.ready) {
            row.stopId = existing.orderId;
            log('RECONCILE: cannot in-place stop — no socket for client', ownerCid, key,
              'oid=' + existing.orderId);
            continue;
          }
          const qty = stopQty > 0 ? stopQty : existing.qty;
          transmitOrder(existing.orderId, row.contract, protectiveStopOrder(row, key, {
            orderId: existing.orderId,
            action: closeAction,
            auxPrice: wantSl,
            totalQuantity: qty,
            transmit: true
          }), 'stop px in-place ' + key);
          row.stopId = existing.orderId;
          row.stopPx = wantSl;
          row.stopRoutingFailed = false;
          row.updated = new Date().toISOString();
          n++;
          log('RECONCILE: stop px updated in place', key, existing.aux, '→', wantSl, 'qty', qty);
          continue;
        }
        if (row.stopId !== existing.orderId) {
          row.stopId = existing.orderId;
          if (existing.aux > 0 && !(Number(row.modelSl) > 0)) row.stopPx = existing.aux;
          row.stopRoutingFailed = false;
          row.updated = new Date().toISOString();
          n++;
          log('RECONCILE: adopted working stop', key, 'orderId=' + existing.orderId, 'stp=' + existing.aux);
        }
        if (stopQty > 0 && Math.abs(existing.qty - stopQty) > 1e-6) {
          if (refusePrimaryEnlarge({
            currentQty: existing.qty, targetQty: stopQty, addonStopQty: addonQty,
          })) {
            log('RECONCILE: refuse primary enlarge while addon stop exists', key,
              existing.qty, '→', stopQty, 'addon', addonQty);
          } else if (!canModify) {
            log('RECONCILE: cannot resize stop — missing worker clientId', key,
              existing.qty, '→', stopQty);
          } else {
            const resizeSlot = await ensureOwnerSlot(ownerCid);
            if (!resizeSlot || !resizeSlot.ready) {
              log('RECONCILE: cannot resize stop — no socket for client', ownerCid, key);
            } else {
              transmitOrder(existing.orderId, row.contract, protectiveStopOrder(row, key, {
                orderId: existing.orderId,
                action: closeAction,
                auxPrice: existing.aux > 0 ? existing.aux : roundPx(row.stopPx, row.contract),
                totalQuantity: stopQty,
                transmit: true
              }), 'stop qty in-place ' + key);
              log('RECONCILE: stop qty updated in place', key, existing.qty, '→', stopQty,
                '(TP1 working', tp1WorkingQty + ')');
            }
          }
        }
        for (const extra of stps) {
          if (extra.orderId === existing.orderId) continue;
          if (isAddonOrder(row, extra.orderId)) continue;
          cancelOrder(extra.orderId, 'duplicate stop ' + key);
        }
        continue;
      }
      // LSE often omits GTC children from reqOpenOrders. Cap our own STP from state.
      if (row.stopId != null && stopQty > 0 && stopQty < posInDir - 1e-6) {
        transmitOrder(row.stopId, row.contract, protectiveStopOrder(row, key, {
          orderId: row.stopId,
          action: closeAction,
          auxPrice: roundPx(row.stopPx, row.contract),
          totalQuantity: stopQty,
          transmit: true
        }), 'shrink stop for TP1 ' + key);
        log('RECONCILE: stop qty capped (by id)', key, posInDir, '→', stopQty, '(TP1 working', tp1WorkingQty + ')');
        continue;
      }
      // Do not mint a second STP just because the working-order snapshot missed
      // the last one — that left dozens of 157-share DHL sell-stops at IB.
      // 9988: a 103-duplicate catch-up parked a new 115 while 123.8 was still live.
      if (!onFill && row.stopRoutingFailed) {
        const yFail = normalizeYahooTicker(row.ticker);
        const liveStp = stps.length > 0 || (lastLiveStops || []).some(s =>
          s && normalizeYahooTicker(s.ticker) === yFail);
        if (liveStp) {
          logOnce('stop-no-mint-failed-' + key,
            'stop attach skip — live STP already at IB; in-place when client tagged', key);
          continue;
        }
      }
      if (!onFill && row.stopId != null && !row.stopRoutingFailed) {
        const lastSent = row.stopAttachAttemptAt ? Date.parse(row.stopAttachAttemptAt) : NaN;
        if (Number.isFinite(lastSent) && Date.now() - lastSent < 15 * 60 * 1000) continue;
      }
      if (!onFill && !childNotYetWorking(row.stopId, null, row.stopAttachAttemptAt, row.stopRoutingFailed)) continue;
      const wait = attachRetryWaitMs(row.stopRoutingFailed);
      const last = row.stopAttachAttemptAt ? Date.parse(row.stopAttachAttemptAt) : NaN;
      const nakedStop = row.stopId == null && stps.length === 0;
      if (!onFill && !nakedStop && Number.isFinite(last) && Date.now() - last < wait) continue;
      if (!(Number(row.contract.conId) > 0)) {
        try { row.contract = await resolveInstrument(row.contract) || row.contract; }
        catch (e) { log('stop attach resolve failed', key, e.message); continue; }
      }
      const qty = row.tp1Done ? runnerAttribution.qty : stopQty;
      const stp = row.tp1Done ? runnerStopPx(row, row.stopPx) : roundPx(row.stopPx, row.contract);
      if (!(stp > 0) || !(qty > 0)) {
        logOnce('stop-skip-qty-' + key, 'stop attach skip', key, 'qty', qty, 'stp', stp, 'pos', posInDir, 'tp1Working', tp1WorkingQty);
        continue;
      }
      const oid = nidForRow(row);
      row.stopId = oid;
      row.stopClientId = state.orderClients[oid] || row.placeClientId;
      row.stopPx = stp;
      row.stopRoutingFailed = false;
      row.stopAttachAttemptAt = new Date().toISOString();
      row.updated = row.stopAttachAttemptAt;
      transmitOrder(oid, row.contract, protectiveStopOrder(row, key, {
        orderId: oid,
        action: closeAction,
        auxPrice: stp,
        totalQuantity: qty,
        transmit: true
      }), (row.tp1Done ? 'stop attach runner ' : 'stop attach ') + key);
      n++;
      log('RECONCILE: attached stop', key, closeAction, 'STP', stp, 'x' + qty);
    }
    if (n) saveState(state);
    return n;
  }

  /** Park a live TP1 LMT: 50% on splittable names, 100% OCA with the stop on
   *  1-lot / 1-contract names (including BZ=F). HK/JP wait for cash RTH on
   *  the sweep; a parent fill parks immediately except during HK/JP lunch. */
  async function ensureWorkingTp1Children(workingOrders, opts = {}) {
    if (DRY || !ib) return 0;
    const onFill = !!(opts && opts.onFill);
    const onlyKey = opts && opts.onlyKey;
    const working = workingOrders || await listWorkingOrders();
    let n = 0;
    for (const [key, row] of Object.entries(state.byKey || {})) {
      if (onlyKey && key !== onlyKey) continue;
      if (!row || row.closed || row.errorTrade || !row.entryFilled || row.tp1Done) continue;
      if (!row.contract || (row.contract.secType && row.contract.secType !== 'STK' && row.contract.secType !== 'FUT')) continue;
      if (ERROR_TRADE_TICKERS.has(String(row.ticker || '').toUpperCase())) continue;
      if (futuresDueForRoll(row.contract)) {
        logOnce('fut-exp-prot-' + key, 'skip protective attach — rolling expired futures',
          row.contract.localSymbol || row.ticker, row.contract.lastTradeDateOrContractMonth);
        continue;
      }
      const held = heldForContract(row.contract);
      const posInDir = held ? (row.side === 'sell' ? -held.pos : held.pos) : 0;
      if (!(posInDir > 0)) continue;
      const lot = Math.max(boardLotHint(row.ticker, row.contract.lotHint), 1);
      row.contract.lotHint = lot;
      const closeAction = row.side === 'sell' ? 'BUY' : 'SELL';
      const isSell = row.side === 'sell';
      const spec = openIfAboveSpec(row.ticker);
      const phase = sessionPhase(row.contract);
      if (shouldDeferProtectiveChildren(row.contract, phase, opts)) continue;
      if (row.tp1SessionBlocked) row.tp1SessionBlocked = false;
      const half = spec
        ? Math.min(Number(spec.qty) || 0, tp1OrderQty(posInDir, lot) || Number(spec.qty) || 0)
        : tp1OrderQty(posInDir, lot);
      if (!(half >= lot) || half > posInDir + 1e-9) continue;
      const fullExit = Math.abs(half - posInDir) < 1e-9;
      const lmts = working.filter(o =>
        o.type === 'LMT' && o.action === closeAction && rowMatchesWorking(row, o)
      );
      const adoptStops = working.filter(o =>
        o.type === 'STP' && o.action === closeAction && rowMatchesWorking(row, o)
      );
      adoptAddonIds(row, adoptStops, lmts);
      const existing = (row.tp1Id != null ? lmts.find(o => o.orderId === row.tp1Id) : null)
        || lmts.find(o => !isAddonOrder(row, o.orderId) && Math.abs(o.qty - half) < 1e-6)
        || lmts.find(o => !isAddonOrder(row, o.orderId));
      if (existing) {
        const wantTp1 = Number(row.tp1Px);
        const slack = Math.max(Math.abs(wantTp1) * 0.001, 0.01);
        if (wantTp1 > 0 && existing.lmt > 0 && Math.abs(existing.lmt - wantTp1) > slack) {
          cancelOrder(existing.orderId, 'TP1 fill-rebase replace ' + key);
          log('RECONCILE: waiting to replace TP1', key, 'have', existing.lmt, 'want', wantTp1);
          continue;
        }
        if (row.tp1Id !== existing.orderId || row.qtySold !== half) {
          row.tp1Id = existing.orderId;
          row.qtyTotal = posInDir;
          row.qtySold = half;
          row.qtyRunner = Math.max(0, posInDir - half);
          if (existing.lmt > 0 && !(Number(row.modelTp1) > 0)) row.tp1Px = existing.lmt;
          row.tp1RoutingFailed = false;
          row.tp1ThroughMarket = false;
          row.updated = new Date().toISOString();
          n++;
          log('RECONCILE: adopted working TP1', key, 'orderId=' + existing.orderId,
            'lmt=' + existing.lmt, 'qty=' + existing.qty, 'tif=' + existing.tif);
        }
        if (existing.qty > half + 1e-6) {
          cancelOrder(existing.orderId, 'TP1 shrink replace ' + key);
          log('RECONCILE: waiting to replace oversized TP1', key, existing.qty, '→', half);
          await waitCancel(existing.orderId, 4000);
          continue;
        }
        for (const extra of lmts) {
          if (extra.orderId === existing.orderId) continue;
          if (isAddonOrder(row, extra.orderId)) continue;
          cancelOrder(extra.orderId, 'duplicate TP1 ' + key);
        }
        continue;
      }
      const stps = working.filter(o =>
        o.type === 'STP' && o.action === closeAction && rowMatchesWorking(row, o)
      );
      const stpQty = stps.reduce((s, o) => s + (Number(o.qty) || 0), 0);
      if (!fullExit && stpQty + half > posInDir + 1e-6 && stps.length > 1) {
        const keep = (row.stopId != null ? stps.find(o => o.orderId === row.stopId) : null) || stps[0];
        let cancelled = 0;
        for (const o of stps) {
          if (!keep || o.orderId === keep.orderId) continue;
          if (isAddonOrder(row, o.orderId)) continue;
          cancelOrder(o.orderId, 'free locates for TP1 ' + key);
          cancelled++;
        }
        if (cancelled) {
          log('TP1 — cancelled extra stops to free locates', key, 'n=' + cancelled);
          for (const o of stps) {
            if (!keep || o.orderId === keep.orderId) continue;
            if (isAddonOrder(row, o.orderId)) continue;
            await waitCancel(o.orderId, 4000);
          }
        }
      }
      if (!onFill && row.tp1Id != null && !row.tp1RoutingFailed) {
        const lastSent = row.tp1AttachAttemptAt ? Date.parse(row.tp1AttachAttemptAt) : NaN;
        if (Number.isFinite(lastSent) && Date.now() - lastSent < 15 * 60 * 1000) continue;
      }
      if (fullExit && row.ocaLinked && row.tp1Id != null && row.stopId != null) {
        const ocaAge = row.tp1AttachAttemptAt ? Date.now() - Date.parse(row.tp1AttachAttemptAt) : Infinity;
        if (Number.isFinite(ocaAge) && ocaAge < 30 * 60 * 1000) {
          logOnce('oca-grace-' + key, '1-lot OCA still in grace — not rebuilding', key,
            'tp1=' + row.tp1Id, 'stop=' + row.stopId);
          continue;
        }
      }
      if (!onFill && !childNotYetWorking(row.tp1Id, null, row.tp1AttachAttemptAt, row.tp1RoutingFailed)) continue;
      const wait = attachRetryWaitMs(row.tp1RoutingFailed);
      const lastAttempt = row.tp1AttachAttemptAt ? Date.parse(row.tp1AttachAttemptAt) : NaN;
      if (!onFill && Number.isFinite(lastAttempt) && Date.now() - lastAttempt < wait) continue;
      if (row.tp1Id != null && !pendingOrders.has(Number(row.tp1Id)) && !row.ocaLinked) {
        log('TP1 id not working — treating as missed', key, 'oid=' + row.tp1Id);
        row.tp1Id = null;
      }
      let tp1Px;
      let tif = 'GTC';
      if (spec) {
        tp1Px = roundPx(spec.minPx, row.contract, isSell ? 'down' : 'up');
        tif = spec.tif || 'GTC';
      } else {
        const raw = Number(row.tp1Px) > 0
          ? Number(row.tp1Px)
          : synthesizeTp1Px(Number(row.ibAvgFill || row.entry), row.hz || 'short', isSell);
        tp1Px = roundPx(raw, row.contract, isSell ? 'down' : 'up');
        if (row.contract.market === 'HK' && tp1Px >= 49.5 && tp1Px < 50) tp1Px = 50;
      }
      const y = normalizeYahooTicker(row.ticker);
      const lastPx = Number(portfolioMarks.get(y) && portfolioMarks.get(y).price)
        || Number(portfolioMarks.get(row.ticker) && portfolioMarks.get(row.ticker).price)
        || 0;
      const parked = passiveCloseLimit(tp1Px, lastPx, isSell);
      if (parked > 0 && parked !== tp1Px) {
        log('TP1 resting (through market)', key, 'tp1=' + tp1Px, 'last=' + lastPx, 'lmt=' + parked);
        tp1Px = parked;
      }
      tp1Px = roundPx(tp1Px, row.contract, isSell ? 'down' : 'up');
      if (row.tp1ThroughMarket) {
        const tick = row.contract.market === 'HK' ? hkTickSize(tp1Px) : 0.01;
        tp1Px = roundPx(tp1Px + (isSell ? -tick : tick), row.contract, isSell ? 'down' : 'up');
      }
      if (!(tp1Px > 0)) {
        log('TP1 skip (no price)', key);
        continue;
      }
      if (fullExit) {
        for (const o of stps) {
          cancelOrder(o.orderId, '1-lot OCA rebuild stop ' + key);
        }
        for (const o of stps) await waitCancel(o.orderId, 4000);
        const group = ocaGroupForKey(key);
        const stpPx = roundPx(row.stopPx, row.contract);
        const ocaSlot = pickExecSlot();
        const ocaClient = row.placeClientId || row.parentClientId || row.tp1ClientId
          || row.stopClientId || (ocaSlot && ocaSlot.clientId);
        const sid = nid(ocaClient);
        row.stopId = sid;
        row.stopClientId = state.orderClients[sid] || ocaClient;
        row.placeClientId = row.stopClientId;
        const oid = nid(row.stopClientId);
        row.tp1Id = oid;
        row.tp1ClientId = state.orderClients[oid] || row.stopClientId;
        row.tp1Px = tp1Px;
        row.qtyTotal = posInDir;
        row.qtySold = half;
        row.qtyRunner = 0;
        row.ocaLinked = true;
        row.tp1AttachAttemptAt = new Date().toISOString();
        row.stopAttachAttemptAt = row.tp1AttachAttemptAt;
        row.tp1RoutingFailed = false;
        row.updated = row.tp1AttachAttemptAt;
        if (stpPx > 0) {
          transmitOrder(sid, row.contract, baseOrder({
            orderId: sid, action: closeAction, orderType: 'STP',
            auxPrice: stpPx, totalQuantity: posInDir, tif: 'GTC',
            ocaGroup: group, ocaType: 1, transmit: true
          }), '1-lot OCA stop ' + key);
        }
        transmitOrder(oid, row.contract, baseOrder({
          orderId: oid, action: closeAction, orderType: 'LMT',
          lmtPrice: tp1Px, totalQuantity: half, tif,
          ocaGroup: group, ocaType: 1, transmit: true
        }), '1-lot OCA tp1 ' + key);
        n++;
        log('RECONCILE: attached 1-lot OCA TP1+SL', key, closeAction, 'LMT', tp1Px, 'x' + half,
          'STP', stpPx, 'tif=' + tif);
        continue;
      }
      const oid = nidForRow(row);
      row.tp1Id = oid;
      row.tp1ClientId = state.orderClients[oid] || row.placeClientId;
      row.tp1Px = tp1Px;
      row.qtyTotal = posInDir;
      row.qtySold = half;
      row.qtyRunner = posInDir - half;
      row.tp1AttachAttemptAt = new Date().toISOString();
      row.tp1RoutingFailed = false;
      row.updated = row.tp1AttachAttemptAt;
      transmitOrder(oid, row.contract, baseOrder({
        orderId: oid,
        action: closeAction,
        orderType: 'LMT',
        lmtPrice: tp1Px,
        totalQuantity: half,
        tif,
        outsideRth: ORDER_OUTSIDE_RTH,
        transmit: true
      }), (spec ? 'tp1 open-if-above ' : 'tp1 attach ') + key);
      n++;
      log('RECONCILE: attached TP1', key, closeAction, 'LMT', tp1Px, 'x' + half,
        'tif=' + tif, 'exch=' + preferredExchange(row.contract));
    }
    if (n) saveState(state);
    return n;
  }

  /** After TP1, park a live TP2 LMT for remaining shares. TSL stays as backup. */
  async function ensureWorkingTp2Children(workingOrders, opts = {}) {
    if (DRY || !ib) return 0;
    const onlyKey = opts && opts.onlyKey;
    const working = workingOrders || await listWorkingOrders();
    let n = 0;
    for (const [key, row] of Object.entries(state.byKey || {})) {
      if (onlyKey && key !== onlyKey) continue;
      if (!row || row.closed || row.errorTrade || !row.entryFilled || row.tp1Done !== true || row.tp2Done) continue;
      if (!row.contract || (row.contract.secType && row.contract.secType !== 'STK' && row.contract.secType !== 'FUT')) continue;
      if (ERROR_TRADE_TICKERS.has(String(row.ticker || '').toUpperCase())) continue;
      const held = heldForContract(row.contract);
      const posInDir = held ? (row.side === 'sell' ? -held.pos : held.pos) : 0;
      if (!(posInDir > 0)) continue;
      const attribution = attributedRunnerQty(key, row, posInDir);
      if (attribution.ambiguous || !(attribution.qty > 0)) {
        log('RECONCILE: skip TP2 — runner attribution ambiguous', key, attribution.reason || '');
        continue;
      }
      const runnerQty = attribution.qty;
      const closeAction = row.side === 'sell' ? 'BUY' : 'SELL';
      const want = runnerTp2Px(row);
      if (!(want > 0)) continue;
      row.tp2Px = want;
      const lmts = working.filter(o =>
        o.type === 'LMT' && o.action === closeAction && rowMatchesWorking(row, o)
      );
      const stps = working.filter(o =>
        o.type === 'STP' && o.action === closeAction && rowMatchesWorking(row, o)
      );
      const stop = (row.stopId != null ? stps.find(o => o.orderId === row.stopId) : null) || null;
      const stopAcknowledged = !stop && row.stopId != null && runnerStopRecentlyAcknowledged(row);
      if (!stop && !stopAcknowledged) {
        log('RECONCILE: skip TP2 — live runner stop not visible', key);
        continue;
      }
      if (stopAcknowledged) {
        log('RECONCILE: runner stop acknowledged but absent from open-order snapshot', key,
          'oid=' + row.stopId, 'source=' + (row.stopAcknowledgedSource || 'unknown'));
      }
      const tp2FilledQty = Math.max(0, Number(row.tp2FilledQty) || 0);
      const tp2TotalQty = tp2FilledQty + runnerQty;
      const existing = (row.tp2Id != null ? lmts.find(o => o.orderId === row.tp2Id) : null)
        || lmts.find(o => Math.abs(o.qty - tp2TotalQty) < 1e-6 && Math.abs((o.lmt || 0) - want) < Math.max(Math.abs(want) * 0.002, 0.01))
        || null;
      if (existing) {
        if (row.tp2Id !== existing.orderId) {
          row.tp2Id = existing.orderId;
          row.tp2RoutingFailed = false;
          n++;
          log('RECONCILE: adopted working TP2', key, 'orderId=' + existing.orderId, 'lmt=' + existing.lmt);
        }
        // Verify the LIVE open-order pair on every reconciliation. A local
        // marker is not proof: a TSL modify may otherwise silently drop OCA.
        // An IB LMT's totalQuantity includes its cumulative fills. Compare the
        // remaining quantity to the runner, and preserve those fills on modify.
        const existingUnfilledQty = Math.max(0, Number(existing.qty) - tp2FilledQty);
        const group = runnerOcaGroupForKey(key, row);
        if (!stop) {
          // LSE can omit a live GTC stop from reqOpenOrders. The acknowledged
          // ID is enough to retain/adopt this TP2, but not enough to modify a
          // missing stop; wait for a later complete snapshot to repair it.
          log('RECONCILE: TP2 retained — deferred OCA stop verification', key,
            'tp2=' + existing.orderId, 'stop=' + row.stopId);
          continue;
        }
        // IB error 10327: OCA group type revision is not allowed on a live
        // order. Keep the working pair's ocaType; never upgrade 1→2 in place.
        // New runner pairs still park with ocaType 2 (see parkRunnerTp2).
        // After any modify reject, repairLocked stops the retry loop.
        if (shouldSkipPairRepair(row)) {
          logOnce('repair-locked-' + key, 'RECONCILE: skip OCA repair — repairLocked', key,
            'code=' + (row.repairLockedCode || ''), 'at=' + (row.repairLockedAt || ''));
          continue;
        }
        const liveOcaType = Number(stop.ocaType) === 2 && Number(existing.ocaType) === 2
          ? 2
          : (Number(stop.ocaType) || Number(existing.ocaType) || 1);
        if ((Number(stop.ocaType) !== 2 || Number(existing.ocaType) !== 2)
          && !row.ocaTypeLocked) {
          row.ocaTypeLocked = true;
          log('RECONCILE: skip OCA type revision (IB 10327)', key,
            'stopType=' + stop.ocaType, 'tp2Type=' + existing.ocaType,
            'keeping=' + liveOcaType);
        }
        const stopRepairQty = safeRepairStopQty({
          runnerQty,
          positionQty: posInDir,
          currentStopQty: stop.qty,
        });
        const needsPairRepair = stop.ocaGroup !== group || existing.ocaGroup !== group
          || Number(stop.qty) !== stopRepairQty || existingUnfilledQty !== runnerQty
          || row.runnerOcaStopId !== stop.orderId;
        if (needsPairRepair && Number(row.stopPx) > 0) {
          if (stopRepairQty + 1e-9 < Number(stop.qty)) {
            log('RECONCILE: refuse stop qty reduce on OCA repair', key,
              Number(stop.qty), '→', stopRepairQty);
          }
          transmitOrder(stop.orderId, row.contract, runnerStopOrder(row, key, {
            orderId: stop.orderId, action: closeAction, auxPrice: row.stopPx,
            totalQuantity: stopRepairQty, ocaType: liveOcaType
          }), 'runner stop OCA repair ' + key);
          transmitOrder(existing.orderId, row.contract, baseOrder({
            orderId: existing.orderId, action: closeAction, orderType: 'LMT',
            lmtPrice: want, totalQuantity: tp2TotalQty, tif: 'GTC',
            outsideRth: ORDER_OUTSIDE_RTH, transmit: true,
            ocaGroup: group, ocaType: liveOcaType
          }), 'runner TP2 OCA repair ' + key);
          row.stopId = stop.orderId;
          row.runnerOcaStopId = stop.orderId;
          n++;
          log('RECONCILE: linked runner TP2+TSL OCA', key, 'orderId=' + existing.orderId,
            'stop=' + stop.orderId, 'qty=' + stopRepairQty, 'group=' + group,
            'ocaType=' + liveOcaType);
        }
        continue;
      }
      const lastAttempt = row.tp2AttachAttemptAt ? Date.parse(row.tp2AttachAttemptAt) : NaN;
      if (Number.isFinite(lastAttempt) && Date.now() - lastAttempt < 2 * 60 * 1000 && !row.tp2RoutingFailed) continue;
      if (parkRunnerTp2(key, row, runnerQty)) n++;
    }
    if (n) saveState(state);
    return n;
  }

  /** After a parent fill, park TP1+SL now if they were not sent with the bag. */
  function scheduleProtectiveBracket(key) {
    if (!key || DRY || !ib) return;
    if (_bracketParkPending.has(key)) return;
    _bracketParkPending.add(key);
    setImmediate(() => {
      parkProtectiveBracket(key)
        .catch(e => log('on-fill bracket park failed', key, e.message))
        .finally(() => _bracketParkPending.delete(key));
    });
  }

  function notifyFillTelegram(role, key, row, px, qty) {
    if (DRY || !telegramConfigured() || !row) return;
    const flag = role === 'entry' ? 'entryTelegramSent'
      : role === 'stop' ? 'stopTelegramSent' : null;
    if (flag && row[flag]) return;
    if (flag) row[flag] = true;
    const side = row.side === 'sell' ? 'SHORT' : 'LONG';
    const title = role === 'entry' ? 'Entry filled'
      : role === 'stop' ? 'Stop filled' : 'Fill';
    const emoji = role === 'stop' ? '🔴' : '🟢';
    const qtyBit = qty != null && qty !== '' ? String(qty) : String(row.qtyTotal || '');
    const pxBit = px != null && Number(px) > 0 ? String(px) : String(row.ibAvgFill || '');
    const exch = String(row.placeExchange || (row.contract && row.contract.exchange) || '').toUpperCase();
    const msg = emoji + ' <b>' + title + '</b>\n'
      + String(row.ticker || key) + ' · ' + (row.hz || 'short') + ' ' + side + '\n'
      + qtyBit + (pxBit ? (' @ ' + pxBit) : '')
      + (exch ? (' · ' + exch) : '');
    sendTelegramAlert(msg, { html: true })
      .then(() => log('TELEGRAM:', title, 'sent', key))
      .catch(e => {
        if (flag) row[flag] = false;
        log('TELEGRAM:', title, 'failed', e.message);
      });
  }
  async function parkProtectiveBracket(key) {
    const row = state.byKey[key];
    if (!row || row.closed || !row.entryFilled) return;
    // Native 3-leg already submitted with the parent — do not mint a second bag.
    if (row.stopId != null && (row.tp1Done || row.tp1Id != null)) {
      log('on-fill bracket already submitted with parent', key,
        'stop=' + row.stopId, 'tp1=' + row.tp1Id);
      return;
    }
    const working = await listWorkingOrders();
    const nStop = await ensureWorkingStops(working, { onFill: true, onlyKey: key });
    const working2 = await listWorkingOrders();
    const nTp1 = await ensureWorkingTp1Children(working2, { onFill: true, onlyKey: key });
    log('on-fill bracket park', key, 'stops=' + nStop, 'tp1=' + nTp1);
  }

  async function maybeSendRiskAlert(findings, { force = false } = {}) {
    if (!telegramConfigured() || DRY) return;
    const list = Array.isArray(findings) ? findings : [];
    const errors = list.filter(f => f.sev === 'error');
    const warns = list.filter(f => f.sev !== 'error');
    // Warnings (working LMT-THROUGH, etc.) stay in the log. Telegram only
    // pages when a protective child is actually missing or an entry is dead.
    const fp = riskFindingsFingerprint(errors);
    const now = Date.now();
    const meta = state.alertMeta || (state.alertMeta = {});
    const hadIssues = errors.length > 0;
    const sameFp = meta.lastFp === fp;

    // All-clear once when we recover from a prior alert state.
    if (!hadIssues) {
      if (meta.lastHadIssues) {
        try {
          await sendTelegramAlert(
            '✅ AlphaSignal IBKR risk check OK\n'
            + `Account: ${ACCOUNT || 'paper'}\n`
            + `Time: ${new Date().toISOString()}\n`
            + 'All trades matched — no untracked / unfilled RTH / recon errors.'
          );
          log('TELEGRAM: all-clear sent');
        } catch (e) { log('TELEGRAM: all-clear failed', e.message); }
        meta.lastHadIssues = false;
        meta.lastFp = 'ok';
        meta.lastAt = now;
        saveState(state);
      }
      return;
    }

    // Same incident must not re-page every reconcile sweep. Alert once until
    // the fingerprint changes (fill, cancel, new name) or an all-clear fires.
    if (!force && sameFp) return;

    const lines = [
      '🚨 AlphaSignal IBKR risk alert',
      `Account: ${ACCOUNT || 'paper'}`,
      `Time: ${new Date().toISOString()}`,
      `Reconcile cadence: every ${(SWEEP_MS / 60000).toFixed(0)} min`,
      ''
    ];
    if (errors.length) {
      lines.push('ERRORS:');
      for (const f of errors.slice(0, 12)) lines.push('• ' + f.text);
    }
    if (warns.length) {
      lines.push('WARNINGS:');
      for (const f of warns.slice(0, 12)) lines.push('• ' + f.text);
    }
    lines.push('');
    lines.push('Bridge will keep reconciling / re-arming / flattening orphans. Check TWS + History if this repeats.');

    try {
      await sendTelegramAlert(lines.join('\n'));
      log('TELEGRAM: risk alert sent (', list.length, 'finding(s))');
      meta.lastFp = fp;
      meta.lastAt = now;
      meta.lastHadIssues = true;
      saveState(state);
    } catch (e) {
      log('TELEGRAM: send failed', e.message);
    }
  }

  /** US post-market ends 20:00 ET ≈ 00:00 UTC (EDT). Return ET session date if we should send. */
  function usEodSummaryDayKey(nowMs = Date.now()) {
    const d = new Date(nowMs);
    const utcMin = d.getUTCHours() * 60 + d.getUTCMinutes();
    const dow = d.getUTCDay(); // 0=Sun … 6=Sat
    // Tue–Sat UTC: session that ended at this UTC midnight (Mon–Fri ET).
    if (!(dow >= 2 && dow <= 6)) return null;
    // Primary window: first EOD_WINDOW_MIN after post-close.
    // Catch-up until 12:00 UTC (20:00 SGT) if the bridge was down overnight.
    const catchUpUntil = Math.max(EOD_WINDOW_MIN, 12 * 60);
    if (!(utcMin >= 0 && utcMin < catchUpUntil)) return null;
    const midnightUtc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const et = new Date(midnightUtc - 4 * 3600 * 1000);
    return et.toISOString().slice(0, 10);
  }

  function fmtUsdSigned(n) {
    if (n == null || !Number.isFinite(Number(n))) return '—';
    const v = Number(n);
    const sign = v > 0 ? '+' : (v < 0 ? '-' : '');
    return sign + '$' + Math.abs(v).toFixed(2);
  }

  function fmtUsdPlain(n) {
    if (n == null || !Number.isFinite(Number(n))) return '—';
    return '$' + Number(n).toFixed(2);
  }

  async function buildEodPerformancePayload(dayKey) {
    let tradesPayload = null;
    try { tradesPayload = await fetchJson('/api/ibkr/trades'); }
    catch (e) { log('TELEGRAM EOD: trades fetch failed', e.message); }
    const tt = (tradesPayload && tradesPayload.totals) || {};
    const acct = (tradesPayload && tradesPayload.account) || {};
    const daily = Array.isArray(tradesPayload && tradesPayload.daily) ? tradesPayload.daily : [];
    let dayRow = daily.find(x => x && x.date === dayKey) || null;
    if (!dayRow && daily.length) dayRow = daily[daily.length - 1];
    const dayReal = dayRow && dayRow.realizedUsd != null ? Number(dayRow.realizedUsd) : null;
    const dayLabel = (dayRow && dayRow.date) || dayKey;

    const closedToday = ((tradesPayload && tradesPayload.trades) || [])
      .filter(t => {
        if (!t || t.errorTrade) return false;
        if (t.status !== 'closed' && t.status !== 'tp1_open') return false;
        const exitDay = String(t.exitTime || t.exitTs || t.closedAt || t.updatedAt || '').slice(0, 10);
        const entryDay = String(t.entryTime || t.entryDate || '').slice(0, 10);
        return exitDay === dayLabel || (!exitDay && entryDay === dayLabel && Number(t.realizedUsd));
      })
      .sort((a, b) => Math.abs(Number(b.realizedUsd) || 0) - Math.abs(Number(a.realizedUsd) || 0))
      .slice(0, 8);

    const openN = Number(tt.openCount) || 0;
    const closedN = Number(tt.closedCount) || 0;
    const netPnl = (Number(tt.realizedUsd) || 0) + (Number(tt.unrealizedUsd) || 0)
      - (Number(tt.openCommissionUsd) || 0);
    const snapshot = {
      date: dayLabel,
      session: 'us-post-close',
      account: acct.account || ACCOUNT || null,
      at: new Date().toISOString(),
      todayRealizedUsd: dayReal,
      realizedUsd: tt.realizedUsd != null ? Number(tt.realizedUsd) : null,
      unrealizedUsd: tt.unrealizedUsd != null ? Number(tt.unrealizedUsd) : null,
      netPnlUsd: +netPnl.toFixed(2),
      winRate: tt.winRate != null ? Number(tt.winRate) : null,
      wins: tt.wins != null ? Number(tt.wins) : null,
      losses: tt.losses != null ? Number(tt.losses) : null,
      openCount: openN,
      closedCount: closedN,
      currentBalance: acct.currentBalance != null ? Number(acct.currentBalance)
        : (acct.netLiquidation != null ? Number(acct.netLiquidation) : null),
      netLiquidityAvailable: acct.netLiquidityAvailable != null ? Number(acct.netLiquidityAvailable)
        : (acct.availableFunds != null ? Number(acct.availableFunds) : null),
      marginsUsed: acct.marginsUsed != null ? Number(acct.marginsUsed) : null,
      liquidityPct: acct.liquidityPct != null ? Number(acct.liquidityPct) : null,
      ibDailyPnl: accountSnap.dailyPnl != null ? Number(accountSnap.dailyPnl) : null,
      notableCloses: closedToday.map(t => ({
        ticker: t.ticker || null,
        side: t.side || null,
        hz: t.hz || null,
        realizedUsd: t.realizedUsd != null ? Number(t.realizedUsd) : null
      }))
    };
    const lines = [
      '📊 AlphaSignal IBKR — end of day',
      `Session: ${dayLabel} (after US post-market close)`,
      `Account: ${snapshot.account || 'paper'}`,
      `Sent: ${snapshot.at}`,
      '',
      '— Performance —',
      `Today realised (fills): ${fmtUsdSigned(dayReal)}`,
      `Commissions (open lots): ${fmtUsdSigned(-(Number(tt.openCommissionUsd) || 0))}`,
      `Total realised (net): ${fmtUsdSigned(tt.realizedUsd)}`,
      `Unrealised: ${fmtUsdSigned(tt.unrealizedUsd)}`,
      `Net PnL: ${fmtUsdSigned(netPnl)}`,
      `Win rate: ${tt.winRate != null ? tt.winRate + '%' : '—'} (${tt.wins || 0}W / ${tt.losses || 0}L)`,
      `Trades: ${openN} open · ${closedN} closed`,
      '',
      '— Account —',
      `Balance: ${fmtUsdPlain(snapshot.currentBalance)}`,
      `Net liquidity avail: ${fmtUsdPlain(snapshot.netLiquidityAvailable)}`,
      `Margin used: ${fmtUsdPlain(snapshot.marginsUsed)}`,
      `Liquidity: ${snapshot.liquidityPct != null ? Number(snapshot.liquidityPct).toFixed(1) + '%' : '—'}`
        + (acct.liquidityRiskOff ? ' · NEW ENTRIES PAUSED' : '')
    ];
    if (snapshot.ibDailyPnl != null && Number.isFinite(snapshot.ibDailyPnl)) {
      lines.push(`IB account MTM today: ${fmtUsdSigned(snapshot.ibDailyPnl)} (open marks; not fill PnL)`);
    }
    if (closedToday.length) {
      lines.push('');
      lines.push('— Notable closes —');
      for (const t of closedToday) {
        lines.push(
          `• ${t.ticker || '?'} ${t.side || ''} ${t.hz || ''}: ${fmtUsdSigned(t.realizedUsd)}`
        );
      }
    }
    return { text: lines.join('\n'), snapshot };
  }

  async function maybeSendEodPerformanceSummary() {
    if (DRY || !EOD_ALERTS) return;
    const dayKey = usEodSummaryDayKey();
    if (!dayKey) return;
    const meta = state.alertMeta || (state.alertMeta = {});
    if (meta.eodSentDay === dayKey) return;
    try {
      const { text, snapshot } = await buildEodPerformancePayload(dayKey);
      // Durable analysis store on AlphaSignal (Render disk).
      try {
        const saved = await postJson('/api/ibkr/eod-performance', snapshot);
        if (saved && saved.ok) log('EOD performance persisted for', dayKey);
        else log('EOD performance persist soft-fail', saved && saved.error);
      } catch (e) {
        log('EOD performance persist failed:', e.message);
      }
      if (telegramConfigured()) {
        await sendTelegramAlert(text);
        log('TELEGRAM: EOD performance summary sent for', dayKey);
      } else {
        log('EOD recorded (Telegram off) for', dayKey);
      }
      meta.eodSentDay = dayKey;
      meta.eodSentAt = new Date().toISOString();
      saveState(state);
    } catch (e) {
      log('TELEGRAM: EOD summary failed', e.message);
    }
  }

  // ── Position reconciliation ─────────────────────────────────────────────────
  // The account is the source of truth for SHARES; AlphaSignal events are the
  // source of truth for which trades are model-authorized. Every sweep:
  //   1. Flatten ONLY error-tagged unauthorized names (Hold→Buy bugs, dual-list
  function heldForConId(conId) {
    const cid = Number(conId);
    if (!(cid > 0)) return null;
    for (const v of posMap.values()) {
      if (v && v.contract && Number(v.contract.conId) === cid) return v;
    }
    return null;
  }

  function futuresSettlePx(row) {
    const y = normalizeYahooTicker(row && row.ticker);
    const official = officialFuturesSettlePx(y,
      row && row.contract && row.contract.lastTradeDateOrContractMonth);
    if (official > 0) return official;
    const cid = Number(row && row.contract && row.contract.conId);
    if (cid > 0 && !futuresExpired(row && row.contract)) {
      for (const pm of portfolioMarks.values()) {
        if (pm && pm.contract && Number(pm.contract.conId) === cid && Number(pm.price) > 0) {
          return Number(pm.price);
        }
      }
    }
    const pm = y && portfolioMarks.get(y);
    return (pm && Number(pm.price) > 0 && !futuresExpired(row && row.contract))
      ? Number(pm.price) : Number(row && row.ibAvgFill) || 0;
  }

  function queueRollSettleReport(key, row, settlePx) {
    if (row.rollSettleReported) return;
    const qty = Math.max(1, Number(row.qtyRunner) > 0 && row.tp1Done
      ? Number(row.qtyRunner) : Number(row.qtyTotal) || 1);
    const fillAt = new Date().toISOString();
    const cMeta = enrichSessionMeta(row.contract);
    const phase = sessionPhase(cMeta || {}, Date.parse(fillAt));
    state.pendingReports = state.pendingReports || [];
    state.pendingReports.push({
      kind: 'exec',
      execId: 'roll-settle-' + key + '-' + (row.contract && row.contract.conId || 'x'),
      key,
      ticker: row.ticker,
      hz: row.hz || 'short',
      side: row.side === 'sell' ? 'sell' : 'buy',
      role: 'flatten',
      orderId: null,
      qty,
      price: +Number(settlePx).toFixed(6),
      currency: (row.contract && row.contract.currency) || 'USD',
      ccyScale: 1,
      multiplier: Number(row.contract && row.contract.multiplier) || null,
      ibSymbol: row.contract && row.contract.symbol || null,
      session: phase,
      sessionLabel: sessionLabel(phase),
      recon: 'futures-roll',
      markSrc: 'settlement',
      time: fillAt
    });
    row.rollSettleReported = true;
    row.rollSettlePx = Number(settlePx);
  }

  async function completeFuturesRollIn(key, row) {
    if (!row || row.closed || row.rollInId || row.rollInFlight) return;
    const old = row.contract;
    if (!old || old.secType !== 'FUT') return;
    const expired = futuresExpired(old) || row.rollOutRejectedExpired;
    const oldHeld = heldForConId(old.conId);
    if (!expired && oldHeld && Math.abs(Number(oldHeld.pos) || 0) > 0) return;
    row.rolledOffConId = Number(old.conId) || row.rolledOffConId;
    const official = officialFuturesSettlePx(normalizeYahooTicker(row.ticker),
      old.lastTradeDateOrContractMonth);
    const settlePx = official || Number(row.rollSettlePx) || futuresSettlePx(row);
    if (settlePx > 0) queueRollSettleReport(key, row, settlePx);
    if (!(Number(row.modelEntry) > 0)) row.modelEntry = Number(row.entry);
    if (!(Number(row.modelTp1) > 0) && Number(row.tp1Px) > 0) row.modelTp1 = Number(row.tp1Px);
    if (!(Number(row.modelSl) > 0)) row.modelSl = Number(row.originalSl || row.stopPx);
    if (!(Number(row.modelTp2) > 0) && Number(row.tp2Px) > 0) row.modelTp2 = Number(row.tp2Px);
    row.rollInFlight = true;
    saveState(state);
    _futFrontCache.delete(old.yahooTicker || row.ticker);
    const rollPx = Number(row.entry) || Number(old.ibAvgFill) || Number(settlePx) || undefined;
    const keepSpec = keepHeldSpecOnRoll(row.ticker, old, rollPx);
    if (!keepSpec) {
      log('FUTURES ROLL downsize to mini', key,
        (old.localSymbol || old.symbol) + '×' + (old.multiplier || '?'),
        'notional~' + Math.round((Number(rollPx) || 0) * (Number(old.multiplier) || 0)));
    }
    const stub = {
      yahooTicker: row.ticker,
      symbol: old.symbol,
      secType: 'FUT',
      exchange: old.exchange,
      currency: old.currency || 'USD',
      multiplier: old.multiplier,
      tick: old.tick,
      tradingClass: old.tradingClass,
      market: old.market || 'GLOBE',
      lotHint: 1,
      needsFrontMonth: true,
      usRth: false,
      rollKeepSpec: keepSpec,
      rollExcludeConId: old.conId,
      rollExcludeMonth: String(old.lastTradeDateOrContractMonth || '').replace(/\D/g, '').slice(0, 8),
      entryPx: rollPx
    };
    const next = await resolveInstrument(stub);
    if (!next || !(next.conId > 0) || Number(next.conId) === Number(old.conId)) {
      log('FUTURES ROLL in failed — no next month', key, next && next.localSymbol);
      row.rollInFlight = false;
      saveState(state);
      return;
    }
    row.rolledFrom = {
      localSymbol: old.localSymbol,
      conId: old.conId,
      lastTradeDateOrContractMonth: old.lastTradeDateOrContractMonth,
      settlePx
    };
    row.contract = next;
    row.stopId = null;
    row.tp1Id = null;
    const qty = Math.max(1, Number(row.qtyTotal) || 1);
    const oid = nidForRow(row);
    row.rollInId = oid;
    row.parentId = oid;
    row.futuresRollPending = false;
    row.rollInFlight = true;
    row.orderSubmittedAt = new Date().toISOString();
    saveState(state);
    transmitOrder(oid, next, baseOrder({
      orderId: oid,
      action: row.side === 'sell' ? 'SELL' : 'BUY',
      orderType: 'MKT',
      totalQuantity: qty,
      tif: 'DAY',
      outsideRth: true,
      transmit: true
    }), 'futures roll-in ' + key + ' ' + (next.localSymbol || next.symbol));
    log('FUTURES ROLL in', key, old.localSymbol, '→', next.localSymbol,
      'settle=' + settlePx, 'qty=' + qty);
  }

  async function maybeRollExpiredFutures(key, row) {
    if (!row || row.closed || !row.entryFilled || row.errorTrade) return;
    if (!futuresDueForRoll(row.contract)) return;
    if (row.rollInId) return;
    if (row.rollInFlight) {
      const age = Date.now() - Date.parse(row.rollAttemptAt || 0);
      if (Number.isFinite(age) && age < 120 * 1000) return;
      row.rollInFlight = false;
    }
    const last = row.rollAttemptAt ? Date.parse(row.rollAttemptAt) : NaN;
    if (Number.isFinite(last) && Date.now() - last < 90 * 1000) return;
    row.rollAttemptAt = new Date().toISOString();
    row.futuresRollPending = true;
    if (!(Number(row.modelEntry) > 0)) row.modelEntry = Number(row.entry);
    if (!(Number(row.modelTp1) > 0) && Number(row.tp1Px) > 0) row.modelTp1 = Number(row.tp1Px);
    if (!(Number(row.modelSl) > 0)) row.modelSl = Number(row.originalSl || row.stopPx);
    if (row.stopId != null) { cancelOrder(row.stopId, 'roll cancel stop ' + key); row.stopId = null; }
    if (row.tp1Id != null) { cancelOrder(row.tp1Id, 'roll cancel tp1 ' + key); row.tp1Id = null; }
    if (row.tp2Id != null) { cancelOrder(row.tp2Id, 'roll cancel tp2 ' + key); row.tp2Id = null; }
    const oldCid = Number(row.contract && row.contract.conId);
    const held = heldForConId(oldCid);
    const posInDir = held
      ? (row.side === 'sell' ? Math.max(0, -held.pos) : Math.max(0, held.pos))
      : 0;
    const expired = futuresExpired(row.contract) || row.rollOutRejectedExpired;
    const settlePx = futuresSettlePx(row);
    // Last-day financials cannot be MKT'd after last trade (IB 201). Book the
    // official settle and buy the next month even if IB still shows ghost qty.
    if (!(posInDir > 0) || expired) {
      row.rolledOffConId = oldCid || row.rolledOffConId;
      row.rollSettlePx = settlePx;
      if (settlePx > 0) queueRollSettleReport(key, row, settlePx);
      saveState(state);
      log('FUTURES ROLL — cash settle', key,
        row.contract && row.contract.localSymbol, 'settle=' + settlePx,
        expired ? 'expired' : 'already-flat');
      await completeFuturesRollIn(key, row);
      return;
    }
    const fid = nidForRow(row);
    row.closeIds = [...(row.closeIds || []), fid];
    row.rollSettlePx = settlePx;
    saveState(state);
    transmitOrder(fid, row.contract, baseOrder({
      orderId: fid,
      action: row.side === 'sell' ? 'BUY' : 'SELL',
      orderType: 'MKT',
      totalQuantity: posInDir,
      tif: 'DAY',
      outsideRth: true,
      transmit: true
    }), 'futures roll-out ' + key);
    log('FUTURES ROLL out', key, row.contract.localSymbol, 'qty=' + posInDir, 'settle~' + settlePx);
  }

  async function rollExpiredFutures() {
    for (const [key, row] of Object.entries(state.byKey || {})) {
      try {
        await maybeRollExpiredFutures(key, row);
      } catch (e) {
        log('FUTURES ROLL failed', key, e.message);
      }
    }
  }

  //      duplicates). NEVER flatten a live model recommendation (e.g. 9988 short).
  //      Untagged IB leftovers are left alone until the model exits or manual close.
  //   2. State rows flat at IB with no model-open key are marked closed; if the
  //      server still shows open qty, a synthetic stop exec is reported.
  async function reconcilePositions() {
    if (DRY || !ib) return;
    if (!positionsReady) { log('reconcile skipped — waiting for IB position snapshot'); return; }
    try {
      // Local protection must not wait on AlphaSignal. A 502 used to abort
      // this function before the 6758 cancel and the 6501 reopen.
      const liveOrders = await listWorkingOrdersDetailed();
      if (!state.wrongSide6758Cancelled) {
        const wrongSide = (liveOrders.orders || []).find(o => Number(o.orderId) === 59148332);
        if (!wrongSide && liveOrders.complete) {
          state.wrongSide6758Cancelled = true;
          saveState(state);
          log('6758 wrong-side stop already gone', 59148332);
        } else if (wrongSide) {
          try {
            ib.cancelOrder(59148332);
            log('cancel sent wrong-side 6758 SELL STP', 59148332,
              'qty=' + wrongSide.qty, 'client=' + activeClientId, '(master)');
            state.wrongSide6758Cancelled = true;
            saveState(state);
          } catch (e) {
            log('6758 master cancel failed', e.message);
            const cid = Number(wrongSide.clientId) || 30;
            const slot = await ensureOwnerSlot(cid);
            if (slot && slot.api) {
              slot.api.cancelOrder(59148332);
              log('cancel sent wrong-side 6758 SELL STP', 59148332, 'client=' + cid);
              state.wrongSide6758Cancelled = true;
              saveState(state);
            }
          }
        }
      }
      for (const [key, row] of Object.entries(state.byKey)) {
        if (!row || !row.closed || !row.staleUnfilledAbandoned || !row.ticker) continue;
        const reopenContract = row.contract || toContract(row.ticker);
        const reopenHeld = heldForContract(reopenContract);
        const reopenPos = reopenHeld
          ? (row.side === 'sell' ? -reopenHeld.pos : reopenHeld.pos) : 0;
        const reopenPlan = planReopenAbandonedRow({
          row,
          posInDir: reopenPos,
          otherOpenOwns: otherOpenRowOwnsConId(state.byKey, reopenContract && reopenContract.conId, key),
          orders: liveOrders.orders || [],
          conId: reopenContract && reopenContract.conId,
        });
        if (!reopenPlan.reopen) continue;
        row.closed = false;
        row.staleUnfilledAbandoned = false;
        row.entryFilled = true;
        if (reopenPlan.stopId) {
          row.stopId = reopenPlan.stopId;
          row.stopClientId = reopenPlan.stopClientId;
          rememberOrderClient(state.orderClients, reopenPlan.stopId, reopenPlan.stopClientId);
        }
        if (reopenPlan.tp1Id) {
          row.tp1Id = reopenPlan.tp1Id;
          row.tp1ClientId = reopenPlan.tp1ClientId;
          rememberOrderClient(state.orderClients, reopenPlan.tp1Id, reopenPlan.tp1ClientId);
        }
        row.updated = new Date().toISOString();
        saveState(state);
        log('RECONCILE: reopened held row', key, 'pos', reopenPos,
          'stop=' + (row.stopId || ''), 'tp1=' + (row.tp1Id || ''));
      }
      const row6501 = state.byKey['6501.T|short|Wed Aug 19 2026'];
      if (row6501 && !state.restored6501OriginalChildren) {
        const origStop = (liveOrders.orders || []).find(o => Number(o.orderId) === 1);
        const origTp = (liveOrders.orders || []).find(o => Number(o.orderId) === 2);
        const widenTp = (liveOrders.orders || []).find(o => Number(o.orderId) === 60669125);
        if (widenTp) {
          const cid = Number(widenTp.clientId) || 30;
          const slot = await ensureOwnerSlot(cid);
          if (slot && slot.api) {
            slot.api.cancelOrder(60669125);
            log('cancel sent 6501 widen TP', 60669125, 'client=' + cid);
          } else {
            ib.cancelOrder(60669125);
            log('cancel sent 6501 widen TP', 60669125, 'client=' + activeClientId, '(master)');
          }
        }
        if (origStop && origTp) {
          row6501.stopId = 1;
          row6501.stopClientId = 93;
          row6501.stopPx = Number(origStop.aux) || 4966;
          row6501.tp1Id = 2;
          row6501.tp1ClientId = 93;
          row6501.tp1Px = Number(origTp.lmt) || 5744;
          rememberOrderClient(state.orderClients, 1, 93);
          rememberOrderClient(state.orderClients, 2, 93);
          state.restored6501OriginalChildren = true;
          row6501.updated = new Date().toISOString();
          saveState(state);
          log('6501 original children restored', 'stop=1', 'tp1=2',
            'stp=' + row6501.stopPx, 'tp=' + row6501.tp1Px);
        }
      }
      applyUserRequestedRestores();
      await rollExpiredFutures();
      // tail=1 → NEWEST 2000 events (oldest-first truncation went stale past
      // the limit). Old keys whose entries fall outside the window fail closed:
      // unknown tickers are never flattened.
      const feed = await fetchJson('/api/ibkr/events?since=0&limit=2000&tail=1');
      const events = (feed && feed.events) || [];
      if (!events.length) return;
      const keyState = new Map(); // key -> 'open' | 'closed'
      for (const e of events) {
        if (!e.key) continue;
        // Chronological state machine: a confirmed corrective re-entry after an
        // exit must reopen the same-day key instead of remaining closed forever.
        if (e.type === 'entry') keyState.set(e.key, 'open');
        else if (e.type === 'exit') keyState.set(e.key, 'closed');
      }
      // Open model lots by normalized Yahoo ticker (not SYM|CCY — that merged
      // dual listings and dropped padded HK codes from orphan eligibility).
      const openYahoo = new Set();
      const openQtyByYahoo = new Map(); // normalized yahoo -> model open qty
      for (const [key, st] of keyState) {
        if (st !== 'open') continue;
        const ticker = normalizeYahooTicker(key.split('|')[0]);
        if (!ticker) continue;
        openYahoo.add(ticker);
        const row = state.byKey[key];
        const q = row && (Number(row.qtyRunner) > 0 && row.tp1Done
          ? Number(row.qtyRunner)
          : Number(row.qtyTotal) || Number(row.qtySold) || 0);
        if (q > 0) openQtyByYahoo.set(ticker, (openQtyByYahoo.get(ticker) || 0) + q);
      }
      // Prefer live openQty from site fills when available (more accurate).
      try {
        const tr = await fetchJson('/api/ibkr/trades?view=positions');
        for (const t of (tr && tr.trades) || []) {
          if (!t || !(t.openQty > 0) || t.errorTrade) continue;
          const y = normalizeYahooTicker(t.ticker);
          // Don't shrink below event-open presence
          openYahoo.add(y);
          const prev = openQtyByYahoo.get(y) || 0;
          // Use max of state estimate vs reported open (avoid under-protecting)
          openQtyByYahoo.set(y, Math.max(prev, Number(t.openQty) || 0));
        }
      } catch (_) { /* keep state-based qtys */ }

      // 0a. Cancel working orders for ANCIENT keys only (e.g. Jun-09 re-emits).
      // Do NOT use the 24h entry-event age here — open trades routinely live
      // multi-day; a 24h cut wrongly closed VTR/FANG/9988 and dropped their
      // market-data subscriptions. Only cancel if the key day is >7d old AND
      // IB holds no position for that contract.
      const STALE_ORDER_MS = 7 * 24 * 3600 * 1000;
      for (const [key, row] of Object.entries(state.byKey)) {
        if (row.closed || row.staleCancelled || !row.contract) continue;
        const dayPart = key.split('|')[2];
        const keyTs = Date.parse(dayPart || 0);
        if (!Number.isFinite(keyTs) || (Date.now() - keyTs) <= STALE_ORDER_MS) continue;
        if (row.userReentry && !row.entryFilled) continue;
        const held = heldForContract(row.contract);
        const posInDir = held ? (row.side === 'sell' ? -held.pos : held.pos) : 0;
        if (posInDir > 0) continue; // still live long/short in thesis direction — leave alone
        if (held && held.pos && posInDir < 0) {
          log('RECONCILE: skip stale-cancel — IB flipped against thesis', key, 'ibPos=' + held.pos);
          continue;
        }
        log('RECONCILE: cancelling ANCIENT trade orders', key, '(key age h:', ((Date.now() - keyTs) / 3600000).toFixed(1) + ')');
        cancelOrder(row.parentId, 'stale parent ' + key);
        cancelOrder(row.stopId, 'stale stop ' + key);
        if (row.tp1Id != null) cancelOrder(row.tp1Id, 'stale tp1 ' + key);
        if (row.tp2Id != null) cancelOrder(row.tp2Id, 'stale tp2 ' + key);
        row.closed = true;
        row.staleCancelled = true;
        row.updated = new Date().toISOString();
        saveState(state);
      }

      // 0a2. Re-open rows wrongly marked closed while IB still holds the shares
      // (recovery from the old 24h stale-cancel bug).
      for (const [key, row] of Object.entries(state.byKey)) {
        if (!row.closed || !row.staleCancelled || !row.contract) continue;
        const held = heldForContract(row.contract);
        const posInDir = held ? (row.side === 'sell' ? -held.pos : held.pos) : 0;
        if (posInDir <= 0) continue;
        row.closed = false;
        row.staleCancelled = false;
        row.entryFilled = true;
        log('RECONCILE: re-opened', key, '— IB still holds', posInDir, 'shares');
        saveState(state);
      }

      // 0a2b. Never bank TP1 with a market flatten. TP1 is a resting LMT only.
      for (const [key, row] of Object.entries(state.byKey)) {
        if (!row || !(Number(row.pendingTp1MarketCover) > 0)) continue;
        log('RECONCILE: refusing TP1 market cover — TP1 is limit-only', key,
          'cover', row.pendingTp1MarketCover);
        delete row.pendingTp1MarketCover;
        delete row.tp1CoverSentAt;
        saveState(state);
      }

      // 0a3. Paper TSL flattened the runner on the site, but IB still holds it.
      // Resume TSL only after a real limit TP1. A half-size IB book is not a
      // TP1 print — that dumped the PLTR/SNDK remainder at the cash open.
      for (const [key, row] of Object.entries(state.byKey)) {
        if (!row || !row.closed || !row.contract) continue;
        if (row.errorTrade || row.preReleaseCancelled || row.holdCancelledUnfilled
          || row.staleUnfilledAbandoned) continue;
        if (!row.tp1Done) continue;
        const held = heldForContract(row.contract);
        const posInDir = held ? (row.side === 'sell' ? -held.pos : held.pos) : 0;
        if (!(posInDir > 0)) continue;
        const total = Number(row.qtyTotal) || 0;
        const attribution = attributedRunnerQty(key, row, posInDir);
        if (attribution.ambiguous || !(attribution.qty > 0)) {
          log('RECONCILE: runner resume skipped — attribution ambiguous', key, attribution.reason || '');
          continue;
        }
        row.closed = false;
        row.entryFilled = true;
        row.qtySold = Math.max(0, total - attribution.qty);
        restoreRunnerStop(key, row, attribution.qty);
        log('RECONCILE: resume runner TSL', key, 'qty', attribution.qty, 'stp', row.stopPx);
        saveState(state);
      }

      // Latest entry levels from the feed (state may have tp1=0 / stale stops).
      const entryByKey = new Map();
      for (const e of events) {
        if (e && e.type === 'entry' && e.key) entryByKey.set(e.key, e);
      }

      // Force-error keys (FDS / WDAY Sep 9): Error-trades PnL only.
      // Keep the lot and its SL/TP until they print. Do not flatten.
      for (const [key, row] of Object.entries(state.byKey || {})) {
        if (!row || !isForceErrorKey(key)) continue;
        const hadFlattenTag = !!(row.errorTrade || row.flatReason === 'unauthorized-non-recommendation');
        row.errorPnlOnly = true;
        if (row.errorTrade) delete row.errorTrade;
        if (row.flatReason === 'unauthorized-non-recommendation') delete row.flatReason;
        if (hadFlattenTag) {
          row.updated = new Date().toISOString();
          saveState(state);
          log('RECONCILE: force-error key stays open with SL/TP — error PnL only', key);
        }
      }

      // Dropped from the 06:00 published board → cancel unfilled only.
      // Filled lots stay and keep SL/TP (including force-error PnL keys).
      try {
        const picks = await fetchJson('/api/dashboard/picks');
        const dashData = picks && picks.dashData;
        if (dashData) {
          for (const [key, row] of Object.entries(state.byKey || {})) {
            if (!shouldCancelUnfilledOffBoard(row, dashData, key)) continue;
            const contract = row.contract || toContract(row.ticker);
            const held = contract ? posMap.get(posKeyOf(contract)) : null;
            const posInDir = held ? (row.side === 'sell' ? -held.pos : held.pos) : 0;
            if (posInDir > 0) {
              log('RECONCILE: off board but filled — keep until server exit', key);
              continue;
            }
            log('RECONCILE: not on published board — cancelling unfilled', key);
            if (row.parentId != null) cancelOrder(row.parentId, 'off-board-cancel parent ' + key);
            if (row.stopId != null) cancelOrder(row.stopId, 'off-board-cancel stop ' + key);
            if (row.tp1Id != null) cancelOrder(row.tp1Id, 'off-board-cancel tp1 ' + key);
            if (row.tp2Id != null) cancelOrder(row.tp2Id, 'off-board-cancel tp2 ' + key);
            row.closed = true;
            row.holdCancelledUnfilled = true;
            row.offBoardCancelled = true;
            row.updated = new Date().toISOString();
            saveState(state);
          }
        }
      } catch (e) { log('RECONCILE: off-board cancel failed', e.message); }

      for (const [key, row] of Object.entries(state.byKey || {})) {
        if (!missedOpenDue(row, sessionPhase(row.contract || toContract(row.ticker)))) continue;
        log('missed-open', row.ticker, key);
        if (row.parentId != null) cancelOrder(row.parentId, 'missed-open ' + key);
        if (row.stopId != null) cancelOrder(row.stopId, 'missed-open stop ' + key);
        if (row.tp1Id != null) cancelOrder(row.tp1Id, 'missed-open tp1 ' + key);
        if (row.tp2Id != null) cancelOrder(row.tp2Id, 'missed-open tp2 ' + key);
        row.closed = true;
        row.holdCancelledUnfilled = true;
        row.flatReason = 'missed-open';
        row.updated = new Date().toISOString();
        saveState(state);
      }

      // History Hold-check: ONLY cancel *unfilled* parents.
      // Never flatten a filled position because history was rewritten to Hold
      // (conf demote / board refresh). That bug closed live Asia fills as
      // "signal/time exit". Filled trades exit via TP/SL or an explicit server
      // `exit` event only.
      try {
        const hist = await fetchJson('/api/history?view=actions');
        const rows = Array.isArray(hist) ? hist : [];
        for (const [key, row] of Object.entries(state.byKey)) {
          if (row.closed || !row.ticker) continue;
          const hz = row.hz || 'short';
          const keyDay = String(key.split('|')[2] || '');
          const keyDayMs = Date.parse(keyDay);
          let h = rows.find(x => {
            if (!x || x.ticker !== row.ticker) return false;
            if (String(x.hz || 'short') !== String(hz)) return false;
            const ms = Date.parse(x.entryDate || x.timestamp || 0);
            if (!Number.isFinite(ms)) return false;
            if (singaporeToDateString(ms) === keyDay) return true;
            return Number.isFinite(keyDayMs) && Math.abs(ms - keyDayMs) <= 2 * 3600 * 1000
              && singaporeToDateString(ms) === singaporeToDateString(keyDayMs);
          });
          if (!h) {
            // Fall back to latest history row for ticker+hz (weekend re-keys
            // like BP.L Aug-09/10 never match key-day and kept re-arming forever).
            const same = rows.filter(x => x && x.ticker === row.ticker
              && String(x.hz || 'short') === String(hz))
              .sort((a, b) => Date.parse(b.entryDate || b.timestamp || 0)
                - Date.parse(a.entryDate || a.timestamp || 0));
            h = same[0] || null;
          }
          if (!h) continue;
          const act = String(h[hz + 'Action'] || h.action || '').toLowerCase();
          if (act === 'buy' || act === 'sell') continue;
          const live = entryByKey.get(key);
          const liveSide = live ? String(live.side || '').toLowerCase() : '';
          if (liveSide === 'buy' || liveSide === 'sell') {
            log('RECONCILE: skip hold-cancel — live entry still', liveSide, key, '(history=', act || 'Hold', ')');
            continue;
          }
          if (keepUnfilledWorking(row, key)) {
            log('RECONCILE: skip hold-cancel — unfilled must print next cash', key);
            continue;
          }
          const contract = row.contract || toContract(row.ticker);
          const held = contract ? posMap.get(posKeyOf(contract)) : null;
          const posInDir = held ? (row.side === 'sell' ? -held.pos : held.pos) : 0;
          if (row.entryFilled || posInDir > 0) {
            log('RECONCILE: history is', act || 'Hold', 'but filled — keep until server exit', key);
            continue;
          }
          log('RECONCILE: history is', act || 'Hold', '— cancelling unfilled parent', key);
          if (row.parentId != null) cancelOrder(row.parentId, 'hold-cancel parent ' + key);
          if (row.stopId != null) cancelOrder(row.stopId, 'hold-cancel stop ' + key);
          if (row.tp1Id != null) cancelOrder(row.tp1Id, 'hold-cancel tp1 ' + key);
          if (row.tp2Id != null) cancelOrder(row.tp2Id, 'hold-cancel tp2 ' + key);
          row.closed = true;
          row.holdCancelledUnfilled = true;
          row.updated = new Date().toISOString();
          saveState(state);
        }
      } catch (e) { log('RECONCILE: history Hold-check failed', e.message); }

      // 0z0. Cancel unfilled parents that were seeded from a pre-6am SGT emit
      // (NWG.L 21 Aug: poll correctly skipped, then seed placed LMT-OPEN anyway).
      for (const [key, row] of Object.entries(state.byKey || {})) {
        if (!row || row.closed || row.entryFilled) continue;
        if (row.userReentry || row.correctiveReentry) continue;
        if (keepUnfilledWorking(row, key)) continue;
        const src = entryByKey.get(key);
        if (!src) continue;
        if (scheduledEntryReleaseAllowed(src)) continue;
        log('RECONCILE: cancelling unfilled pre-release entry', key,
          'entryDate=', src.entryDate || src.t || 'missing');
        if (row.parentId != null) cancelOrder(row.parentId, 'pre-release-cancel parent ' + key);
        if (row.stopId != null) cancelOrder(row.stopId, 'pre-release-cancel stop ' + key);
        if (row.tp1Id != null) cancelOrder(row.tp1Id, 'pre-release-cancel tp1 ' + key);
        if (row.tp2Id != null) cancelOrder(row.tp2Id, 'pre-release-cancel tp2 ' + key);
        row.closed = true;
        row.preReleaseCancelled = true;
        row.updated = new Date().toISOString();
        saveState(state);
      }

      // 0z. Seed missing state for open entry events (state loss / cursor past
      // entry / history-gate false skip). Recent entries, all markets.
      const SEED_MAX_AGE_MS = MAX_EVENT_AGE_MS; // same 24h gate as live entries
      for (const [key, stOpen] of keyState) {
        if (stOpen !== 'open') continue;
        const existing = state.byKey[key];
        // Re-seed rows that were Hold-cancelled while a live Buy/Sell event
        // was still open (NVDA 13 Aug: history fallback matched an old Hold).
        if (existing && existing.supersededByNewBoard) continue;
        if (existing && !(existing.closed && existing.holdCancelledUnfilled)) continue;
        if (existing && existing.holdCancelledUnfilled) {
          const lastSeed = existing.holdReseedAt ? Date.parse(existing.holdReseedAt) : 0;
          if (lastSeed && Date.now() - lastSeed < 2 * 60 * 1000) continue;
          existing.holdReseedAt = new Date().toISOString();
          log('RECONCILE: re-seeding hold-cancelled unfilled', key);
          saveState(state);
        }
        const src = entryByKey.get(key);
        if (!src || !src.ticker) continue;
        const side = String(src.side || '').toLowerCase();
        if (side !== 'buy' && side !== 'sell') continue;
        if (!(Number(src.entry) > 0) || !(Number(src.sl || src.trailSl) > 0)) continue;
        const c = toContract(src.ticker);
        if (!c) continue;
        const tradeTs = Date.parse(src.entryDate || src.t || 0);
        const keyDayTs = Date.parse(String(key.split('|')[2] || ''));
        const oldest = Math.min(
          Number.isFinite(tradeTs) ? tradeTs : Infinity,
          Number.isFinite(keyDayTs) ? keyDayTs : Infinity
        );
        if (!Number.isFinite(oldest) || oldest === Infinity || (Date.now() - oldest) > SEED_MAX_AGE_MS) {
          logOnce('stale-seed-' + key, 'RECONCILE: skip seed (stale key)', key);
          continue;
        }
        if (!scheduledEntryReleaseAllowed(src)) {
          log('RECONCILE: skip seed (before configured SGT recommendation release)', key,
            'entryDate=', src.entryDate || src.t || 'missing',
            'releaseHour=', ENTRY_RELEASE_HOUR_SGT);
          continue;
        }
        try {
          const picks = await fetchJson('/api/dashboard/picks');
          if (picks && picks.dashData
            && !publishedBoardHasPick(picks.dashData, src.ticker, src.hz || 'short', src.side)) {
            log('RECONCILE: skip seed (not on published board)', key);
            continue;
          }
        } catch (e) {
          log('RECONCILE: skip seed (board check failed closed)', key, e.message);
          continue;
        }
        // If IB already holds this symbol in the trade direction, assume the
        // original fill survived state loss — mark filled, do not double-enter.
        const held = posMap.get(posKeyOf(c));
        const posInDir = held ? (src.side === 'sell' ? -held.pos : held.pos) : 0;
        if (posInDir > 0) {
          state.byKey[key] = {
            ticker: src.ticker, hz: src.hz, side: src.side,
            entry: src.entry, stopPx: src.sl || src.trailSl, tp1Px: src.tp1 || 0,
            entryStyle: 'MKT', entryFilled: true, closed: false,
            contract: c, qtyTotal: posInDir, updated: new Date().toISOString(),
            recoveredFromPosition: true
          };
          const avg = Number(portfolioAvgCost.get(normalizeYahooTicker(src.ticker)))
            || Number(src.entry) || 0;
          if (avg > 0) {
            state.pendingReports = state.pendingReports || [];
            state.pendingReports.push(applyEstimatedCommission({
              kind: 'exec',
              execId: `recover-entry-${key}-q${posInDir}`,
              key, ticker: src.ticker, hz: src.hz || 'short',
              side: src.side === 'sell' ? 'sell' : 'buy', role: 'entry',
              orderId: null, qty: posInDir, price: avg,
              currency: c.currency || 'USD',
              ccyScale: c.penceQuoted ? 100 : 1,
              errorTrade: false, synthetic: true, recon: 'recover-entry',
              session: 'unknown', sessionLabel: '—',
              time: src.t || src.entryDate || new Date().toISOString()
            }));
          }
          log('RECONCILE: recovered filled row from IB position', key, 'qty', posInDir);
          saveState(state);
          continue;
        }
        if (_seedBlocked.has(key) || _seedBlocked.has(String(src.ticker || '').toUpperCase())) continue;
        log('RECONCILE: seeding missing entry from open event', key);
        try {
          const placed = await placeBracket(src);
          if (placed) {
            state.byKey[key] = placed;
            saveState(state);
          }
        } catch (e) {
          log('RECONCILE: seed place failed', key, e.message);
        }
      }

      // 0z2. Any market: model-open + IB holds shares but site has no fill →
      // report synthetic entry (fixes KHC "import/fill lag" untracked).
      try {
        const trFill = await fetchJson('/api/ibkr/trades?view=positions');
        const siteOpen = new Set();
        for (const t of (trFill && trFill.trades) || []) {
          if (t && t.openQty > 0 && t.ticker) siteOpen.add(normalizeYahooTicker(t.ticker));
        }
        for (const [key, stOpen] of keyState) {
          if (stOpen !== 'open') continue;
          const src = entryByKey.get(key);
          if (!src || !src.ticker) continue;
          // Already filled live this session — never invent a second entry fill
          // (SU.PA: real 28@309.25 + recover-entry 28@302.25 → fake flatten×56).
          const live = state.byKey[key];
          if (live && (live.entryFilled || live.recoveredFromPosition)) continue;
          if ((state.pendingReports || []).some(r => r && r.key === key && r.role === 'entry')) continue;
          const y = normalizeYahooTicker(src.ticker);
          if (setHasYahooAlias(siteOpen, y)) continue;
          const c0 = toContract(src.ticker);
          if (!c0) continue;
          const held0 = posMap.get(posKeyOf(c0));
          const posInDir0 = held0 ? (src.side === 'sell' ? -held0.pos : held0.pos) : 0;
          if (!(posInDir0 > 0)) continue;
          const avg0 = alignFillToModel(
            Number(portfolioAvgCost.get(y)) || Number(src.entry) || 0,
            src.entry
          );
          if (!(avg0 > 0)) continue;
          if (!state.byKey[key]) {
            state.byKey[key] = {
              ticker: src.ticker, hz: src.hz, side: src.side,
              entry: src.entry, stopPx: src.sl || src.trailSl, tp1Px: src.tp1 || 0,
              entryStyle: 'MKT', entryFilled: true, closed: false,
              contract: c0, qtyTotal: posInDir0, updated: new Date().toISOString(),
              recoveredFromPosition: true
            };
          } else {
            state.byKey[key].entryFilled = true;
            state.byKey[key].qtyTotal = posInDir0;
            state.byKey[key].recoveredFromPosition = true;
          }
          const execId0 = `recover-entry-${key}-q${posInDir0}`;
          state.pendingReports = state.pendingReports || [];
          if (!state.pendingReports.some(r => r.execId === execId0)) {
            state.pendingReports.push(applyEstimatedCommission({
              kind: 'exec', execId: execId0, key, ticker: src.ticker, hz: src.hz || 'short',
              side: src.side === 'sell' ? 'sell' : 'buy', role: 'entry',
              orderId: null, qty: posInDir0, price: avg0,
              currency: c0.currency || 'USD', ccyScale: c0.penceQuoted ? 100 : 1,
              errorTrade: false, synthetic: true, recon: 'recover-entry',
              session: 'unknown', sessionLabel: '—',
              time: src.t || src.entryDate || new Date().toISOString()
            }));
            log('RECONCILE: import missing entry fill from IB', key, 'qty', posInDir0, '@', avg0);
          }
          saveState(state);
        }
      } catch (e) { log('RECONCILE: recover-entry import failed', e.message); }

      // Corrective US exits should not wait for the opening auction once
      // extended hours are available. Modify the existing held MKT/OPG order
      // in place to a marketable LMT-EXT, then re-enter only after its fill.
      for (const [key, row] of Object.entries(state.byKey)) {
        if (!row || !row.errorTrade || !row.correctiveReentry || !row.ticker) continue;
        const contract = row.contract || toContract(row.ticker);
        if (!contract || !contract.usRth || sessionPhase(contract) !== 'pre') continue;
        const held = posMap.get(posKeyOf(contract));
        const posInDir = held ? (row.side === 'sell' ? -held.pos : held.pos) : 0;
        if (!(posInDir > 0)) continue;
        const lastExtAt = Date.parse(row.correctiveExtAt || 0);
        if (Number.isFinite(lastExtAt) && Date.now() - lastExtAt < 60 * 1000) continue;
        ensureMktData(row.ticker, contract);
        const exitSide = row.side === 'sell' ? 'buy' : 'sell';
        const q = await fetchEntryQuote(row.ticker, 'pre', exitSide);
        const portfolioMark = ibQuoteForTicker(row.ticker);
        const fallbackPx = portfolioMark > 0
          ? portfolioMark * (row.side === 'sell' ? 1.02 : 0.98)
          : null;
        const quotePx = q.px > 0 ? q.px : fallbackPx;
        const spec = correctiveExtExitSpec(contract, row.side, Math.abs(posInDir), quotePx);
        if (!spec) {
          log('RECONCILE: corrective pre-market exit waiting for live quote', key);
          continue;
        }
        if (!(q.px > 0)) {
          log('RECONCILE: corrective pre-market exit using portfolio-mark limit',
            key, 'mark=' + portfolioMark, 'limit=' + spec.lmtPrice);
        }
        let exitId = row.correctiveExtOrderId;
        if (exitId == null) {
          const priorExitId = (row.closeIds || [])[row.closeIds.length - 1];
          if (priorExitId != null) {
            const cancelled = waitCancel(priorExitId, 5000);
            cancelOrder(priorExitId, 'replace corrective OPG with LMT-EXT ' + key);
            const cancelStatus = await cancelled;
            if (cancelStatus === 'timeout') {
              log('RECONCILE: corrective OPG cancel not confirmed; deferring replacement', key, priorExitId);
              continue;
            }
          }
          exitId = nidForRow(row);
          row.closeIds = [...(row.closeIds || []), exitId];
          row.correctiveExtOrderId = exitId;
        }
        transmitOrder(exitId, contract, baseOrder(spec), 'corrective LMT-EXT ' + key);
        row.correctiveExitStyle = 'LMT-EXT';
        row.correctiveExtLmt = spec.lmtPrice;
        row.correctiveExtAt = new Date().toISOString();
        row.correctiveExitQty = Math.abs(posInDir);
        row.updated = row.correctiveExtAt;
        saveState(state);
      }

      // 0. Re-arm unfilled parents still open on the model.
      //   • HK / JP: OPG before open; hold through the auction; then one
      //     LMT-THROUGH / MKT that sits until fill (do not 2-min cancel-loop).
      //   • EU / UK: LMT-OPEN before open; hold through the auction; then
      //     LMT-THROUGH (LSE native MKT sits at last). Walk the through-limit
      //     like JP when last has crossed it or it sits marketable 10 min.
      //   • US: OPG overnight; in pre/extended upgrade to LMT-EXT immediately
      //     when the live quote is at/better than the AlphaSignal entry; else
      //     stay OPG through 09:30. Never MKT-EXT (IB queues those until RTH).
      const listedParents = await listWorkingOrdersDetailed();
      const workingParentIds = new Set(
        (listedParents.orders || []).map(o => Number(o.orderId)).filter(n => n > 0)
      );
      const rearmJobs = [];
      async function executeUnfilledRearm(key, reason) {
        const row = state.byKey[key];
        if (!row || row.closed) return;
        try {
          const src = entryByKey.get(key) || {};
          const oldParent = row.parentId, oldStop = row.stopId, oldTp1 = row.tp1Id;
          const cancelWaits = [];
          if (oldParent != null) {
            cancelWaits.push(waitCancel(oldParent, 3500));
            cancelOrder(oldParent, 'rearm parent ' + key);
          }
          const keepChildren = reason === 'us-setup-pre-to-open' && Number(row.qtyFilled) > 0;
          if (oldStop != null && !keepChildren) {
            cancelWaits.push(waitCancel(oldStop, 3500));
            cancelOrder(oldStop, 'rearm stop ' + key);
          }
          if (oldTp1 != null && !keepChildren) {
            cancelWaits.push(waitCancel(oldTp1, 3500));
            cancelOrder(oldTp1, 'rearm tp1 ' + key);
          }
          const cancelStatuses = cancelWaits.length ? await Promise.all(cancelWaits) : [];
          if (cancelStatuses.some(status => status === 'timeout')) {
            const replaceDeadAsiaBag = reason === 'asia-rth' || reason === 'asia-rth-retry'
              || reason === 'asia-rth-reprice'
              || reason === 'asia-to-opg' || reason === 'asia-missing-style'
              || reason === 'asia-opg-refresh'
              || reason === 'eu-rth-after-opg' || reason === 'eu-rth-mkt-unfilled';
            if (!replaceDeadAsiaBag) {
              row.lastRearmAt = new Date().toISOString();
              row.rearmBlocked = 'cancel-timeout';
              saveState(state);
              log('RECONCILE: rearm aborted — cancellation not confirmed', key, reason);
              return;
            }
            log('RECONCILE: cancel timeout — replacing dead Asia bag', key, reason,
              'oids=', oldParent, oldStop, oldTp1);
            row.parentId = null;
            row.stopId = null;
            row.tp1Id = null;
            row.rearmBlocked = null;
            saveState(state);
          }
          const placed = await placeBracket(rearmBracketEvent(key, row, src, reason));
          if (placed) {
            placed.lastRearmAt = new Date().toISOString();
            placed.rearmReason = reason;
            placed.rearmCount = (Number(row.rearmCount) || 0) + 1;
            placed.entryFilled = false;
            if (reason === 'us-setup-pre-to-open') {
              placed.usPremarketEntry = true;
              placed.qtyFilled = Number(row.qtyFilled) || 0;
              placed.premarketFillPx = row.premarketFillPx;
              placed.premarketFillAt = row.premarketFillAt;
              placed.officialOpen = row.officialOpen;
              if (Number(row.qtyTotal) > Number(placed.qtyTotal)) placed.qtyTotal = Number(row.qtyTotal);
              if (keepChildren) {
                placed.stopId = row.stopId;
                placed.tp1Id = row.tp1Id;
                placed.tp2Id = row.tp2Id;
                placed.stopQtyLive = row.stopQtyLive;
                placed.qtySold = row.qtySold;
                placed.qtyRunner = row.qtyRunner;
                placed.entryFilled = placed.qtyFilled > 0;
              }
            }
            if (row.userReentry) placed.userReentry = true;
            state.byKey[key] = placed;
            log('RECONCILE: re-armed', key, 'reason=' + reason, '→', placed.entryStyle,
              'lot=' + (placed.contract && placed.contract.lotHint),
              'client=' + (placed.placeClientId || ''),
              placed.placeExchange ? ('exch=' + placed.placeExchange) : '');
          } else {
            row.lastRearmAt = new Date().toISOString();
            log('RECONCILE: rearm place skipped (after cancel)', key, reason);
          }
          saveState(state);
        } catch (e) { log('RECONCILE: rearm failed', key, e.message); }
      }
      for (const [key, row] of Object.entries(state.byKey)) {
        if (row && row.closed && row.staleUnfilledAbandoned && row.ticker) {
          const reopenContract = row.contract || toContract(row.ticker);
          const reopenHeld = heldForContract(reopenContract);
          const reopenPos = reopenHeld
            ? (row.side === 'sell' ? -reopenHeld.pos : reopenHeld.pos) : 0;
          const reopenPlan = planReopenAbandonedRow({
            row,
            posInDir: reopenPos,
            otherOpenOwns: otherOpenRowOwnsConId(state.byKey, reopenContract && reopenContract.conId, key),
            orders: listedParents.orders || [],
            conId: reopenContract && reopenContract.conId,
          });
          if (reopenPlan.reopen) {
            row.closed = false;
            row.staleUnfilledAbandoned = false;
            row.entryFilled = true;
            if (reopenPlan.stopId) {
              row.stopId = reopenPlan.stopId;
              row.stopClientId = reopenPlan.stopClientId;
              rememberOrderClient(state.orderClients, reopenPlan.stopId, reopenPlan.stopClientId);
            }
            if (reopenPlan.tp1Id) {
              row.tp1Id = reopenPlan.tp1Id;
              row.tp1ClientId = reopenPlan.tp1ClientId;
              rememberOrderClient(state.orderClients, reopenPlan.tp1Id, reopenPlan.tp1ClientId);
            }
            row.updated = new Date().toISOString();
            saveState(state);
            log('RECONCILE: reopened held row', key, 'pos', reopenPos,
              'stop=' + (row.stopId || ''), 'tp1=' + (row.tp1Id || ''),
              '— orders left as they are');
          }
        }
        if (row.closed || !row.ticker) continue;
        if (keyState.get(key) !== 'open' && !row.userReentry && !keepUnfilledWorking(row, key)) continue;
        const srcEvt = entryByKey.get(key);
        if (srcEvt && !scheduledEntryReleaseAllowed(srcEvt)) {
          logOnce('rearm-prerelease-' + key, 'RECONCILE: skip re-arm of pre-release entry', key);
          continue;
        }
        const contract = row.contract || toContract(row.ticker);
        if (!contract) continue;
        if (row.cryptoCashQtyRejected || row.cryptoPermissionPending) continue;
        if (contract.secType === 'CRYPTO' && row.contractRejected) continue;
        const market = contract.market || (contract.usRth ? 'US' : '');
        const phase = sessionPhase(contract);
        const asia = market === 'HK' || market === 'JP';
        const held = heldForContract(contract);
        const posInDir = held ? (row.side === 'sell' ? -held.pos : held.pos) : 0;
        // Only attribute fills to THIS parent — sibling horizons share a symbol
        // (e.g. 2914.T short filled must not mark 2914.T long filled).
        const parentFilledQty = orderFills[row.parentId] || 0;
        const handoffPartial = row.entryStyle === 'LMT-PRE'
          && isUsSetupBookBuy(row)
          && parentFilledQty > 0
          && parentFilledQty + 1e-9 < (Number(row.qtyTotal) || 0)
          && usPremarketParentDecision(Date.now()) !== 'limit';
        if (handoffPartial) {
          row.qtyFilled = parentFilledQty;
          row.usPremarketEntry = true;
          if (!(Number(row.premarketFillPx) > 0) && Number(row.ibAvgFill) > 0) {
            row.premarketFillPx = Number(row.ibAvgFill);
          }
          if (!row.premarketFillAt) row.premarketFillAt = new Date().toISOString();
        }
        // False fill: sibling horizon stamped entryFilled while this OPG never
        // filled. Only clear when THIS parent has zero fills — otherwise we
        // re-arm and double-buy (2914.T long entered twice today).
        if (asia && phase === 'rth' && shouldClearFalseOpgFill({
          entryFilled: row.entryFilled,
          entryStyle: row.entryStyle,
          parentFilledQty,
          posInDir,
          ibAvgFill: row.ibAvgFill,
        })) {
          log('RECONCILE: clearing false entryFilled on OPG Asia row', key);
          row.entryFilled = false;
          saveState(state);
        }
        const cid = Number(contract.conId) || 0;
        const falseOrphanFlat = posInDir <= 0
          && !(row.errorTrade)
          && (row.restoreAfterFalseOrphan
            || (cid > 0 && _orphanFlattenedConIds.has(cid)));
        if (falseOrphanFlat && (row.entryFilled || parentFilledQty > 0) && phase === 'rth') {
          log('RECONCILE: restoring model lot after false orphan flatten', key, 'conId=' + cid);
          row.entryFilled = false;
          row.restoreAfterFalseOrphan = true;
          row.entryStyle = 'OPG';
          saveState(state);
        } else if ((row.entryFilled || parentFilledQty > 0) && !handoffPartial) {
          if (!row.entryFilled && parentFilledQty > 0) {
            row.entryFilled = true;
            notifyFillTelegram('entry', key, row, row.ibAvgFill, parentFilledQty);
            saveState(state);
          }
          continue;
        }
        if (posInDir > 0 && !handoffPartial) {
          if (!row.entryFilled) {
            row.entryFilled = true;
            notifyFillTelegram('entry', key, row, row.ibAvgFill, posInDir);
            saveState(state);
            log('RECONCILE: entryFilled from IB position', key, 'qty', posInDir);
          }
          continue;
        }
        // Never chase keys older than the event-age gate (prevents Aug 05
        // shorts / BP.L weekend re-keys being MKT-bought days later).
        // Explicit user re-entry (e.g. Friday BRK-B missed on error 200) is exempt.
        if (!row.userReentry && !keepUnfilledWorking(row, key)) {
          const srcAge = entryByKey.get(key);
          const tradeTs = Date.parse((srcAge && (srcAge.entryDate || srcAge.t)) || 0);
          const keyDayTs = Date.parse(String(key.split('|')[2] || ''));
          const oldest = Math.min(
            Number.isFinite(tradeTs) ? tradeTs : Infinity,
            Number.isFinite(keyDayTs) ? keyDayTs : Infinity
          );
          if (shouldAbandonStaleUnfilled({
            posInDir,
            ibAvgFill: row.ibAvgFill,
            ageExceeded: Number.isFinite(oldest) && oldest !== Infinity
              && (Date.now() - oldest) > MAX_EVENT_AGE_MS,
            positionsReady,
          })) {
            log('RECONCILE: abandon stale unfilled key', key);
            if (row.parentId != null) cancelOrder(row.parentId, 'stale-unfilled parent ' + key);
            if (row.stopId != null) cancelOrder(row.stopId, 'stale-unfilled stop ' + key);
            if (row.tp1Id != null) cancelOrder(row.tp1Id, 'stale-unfilled tp1 ' + key);
            if (row.tp2Id != null) cancelOrder(row.tp2Id, 'stale-unfilled tp2 ' + key);
            row.closed = true;
            row.staleUnfilledAbandoned = true;
            row.updated = new Date().toISOString();
            saveState(state);
            continue;
          }
        }
        const eu = market === 'XETRA' || market === 'EURONEXT' || market === 'LSE';
        const us = !!contract.usRth;

        let reason = null;
        if (asia) {
          const minsSinceRth = minutesSinceMarketRth(market);
          let quotePx = 0;
          if (phase === 'rth' && row.entryStyle === 'LMT-THROUGH' && !row.entryFilled) {
            ensureMktData(row.ticker, contract);
            const q = await fetchEntryQuote(row.ticker, 'rth', row.side);
            quotePx = Number(q && q.px) || Number(ibQuoteForTicker(row.ticker)) || 0;
          }
          reason = asiaUnfilledRearmReason({
            phase,
            entryStyle: row.entryStyle,
            stopId: row.stopId,
            tp1Id: row.tp1Id,
            rearmBlocked: row.rearmBlocked,
            contractRejected: row.contractRejected,
            deferred: row.deferred,
            parentId: row.parentId,
            parentWorking: row.parentId != null && workingParentIds.has(Number(row.parentId)),
            parentGone: row.parentId != null && unknownOrderIds.has(Number(row.parentId)),
            openOrdersComplete: listedParents.complete === true,
            lastRearmAt: row.lastRearmAt,
            orderSubmittedAt: row.orderSubmittedAt,
            now: Date.now(),
            minutesSinceRth: minsSinceRth,
            auctionHoldMin: AUCTION_HOLD_MIN,
            side: row.side,
            quotePx,
            extLmt: Number(row.extLmt) || 0,
            userReentry: !!row.userReentry
          });
          if (reason === 'asia-rth-reprice') {
            log('RECONCILE: JP/HK through-limit stale', key,
              'quote=', quotePx, 'lmt=', row.extLmt, 'side=', row.side);
          } else if (reason === 'asia-rth-retry' && quotePx > 0) {
            log('RECONCILE: JP/HK through-limit still unfilled', key,
              'quote=', quotePx, 'lmt=', row.extLmt, 'side=', row.side);
          }
          if (phase === 'rth' && isAuctionEntryStyle(row.entryStyle) && !row.contractRejected
            && Number.isFinite(minsSinceRth) && minsSinceRth < AUCTION_HOLD_MIN) {
            log('RECONCILE: hold JP/HK opening order through auction', key,
              'style=', row.entryStyle, 'minsSinceRth=', minsSinceRth);
          }
        } else if (eu && phase === 'rth' && (isAuctionEntryStyle(row.entryStyle) || row.restoreAfterFalseOrphan)) {
          if (row.restoreAfterFalseOrphan) {
            reason = 'eu-restore-after-orphan';
          } else if (minutesSinceEuRth() < AUCTION_HOLD_MIN) {
            log('RECONCILE: hold EU/UK opening order through auction', key,
              'style=', row.entryStyle, 'minsSinceRth=', minutesSinceEuRth());
          } else {
            reason = 'eu-rth-after-opg';
          }
        } else if (eu && phase === 'rth' && row.entryStyle === 'LMT-THROUGH' && !row.entryFilled) {
          // Same walk as JP: delayed LSE last left SHEL.L sitting at 3586 on 8 Sep.
          ensureMktData(row.ticker, contract);
          const q = await fetchEntryQuote(row.ticker, 'rth', row.side);
          const quotePx = Number(q && q.px) || Number(ibQuoteForTicker(row.ticker)) || 0;
          reason = asiaUnfilledRearmReason({
            phase,
            entryStyle: row.entryStyle,
            stopId: row.stopId,
            tp1Id: row.tp1Id,
            rearmBlocked: row.rearmBlocked,
            contractRejected: row.contractRejected,
            deferred: row.deferred,
            parentId: row.parentId,
            parentWorking: row.parentId != null && workingParentIds.has(Number(row.parentId)),
            parentGone: row.parentId != null && unknownOrderIds.has(Number(row.parentId)),
            openOrdersComplete: listedParents.complete === true,
            lastRearmAt: row.lastRearmAt,
            orderSubmittedAt: row.orderSubmittedAt,
            now: Date.now(),
            minutesSinceRth: minutesSinceEuRth(),
            auctionHoldMin: AUCTION_HOLD_MIN,
            side: row.side,
            quotePx,
            extLmt: Number(row.extLmt) || 0,
            sitMs: LSE_THROUGH_SIT_MS,
            forceSitRetry: true
          });
          if (reason === 'asia-rth-reprice') {
            log('RECONCILE: LSE/EU through-limit stale', key,
              'quote=', quotePx, 'lmt=', row.extLmt, 'side=', row.side,
              'exch=', row.placeExchange || '');
          } else if (reason === 'asia-rth-retry') {
            log('RECONCILE: LSE/EU through-limit still unfilled — rotate venue', key,
              'quote=', quotePx, 'lmt=', row.extLmt, 'side=', row.side,
              'from=', row.placeExchange || preferredExchange(contract));
          }
        } else if (eu && phase === 'rth' && row.entryStyle === 'MKT' && !row.entryFilled) {
          reason = 'eu-rth-mkt-unfilled';
        } else if (eu && phase === 'rth' && row.contractRejected) {
          reason = 'contract-retry';
        } else if (us) {
          if (row.usPremarketEntry && Number(row.premarketFillPx) > 0 && !(Number(row.officialOpen) > 0)
            && phase === 'rth' && minutesSinceUsRth() >= 0 && minutesSinceUsRth() <= 15) {
            const openPx = Number(ibQuoteForTicker(row.ticker)) || 0;
            if (openPx > 0) {
              state.usPremarketVsOpen = state.usPremarketVsOpen || [];
              const noted = noteOfficialOpen(state.usPremarketVsOpen, row, openPx);
              if (noted) {
                log(noted.entryLine);
                log(noted.statusLine);
                saveState(state);
              }
            }
          }
          if (phase === 'pre' && row.entryStyle === 'LMT-PRE' && isUsSetupBookBuy(row)) {
            if (usPremarketParentDecision(Date.now()) !== 'limit') {
              const filledNow = parentFilledQty || Number(row.qtyFilled) || 0;
              const totalNow = Number(row.qtyTotal) || 0;
              if (!(filledNow > 0) || filledNow + 1e-9 < totalNow) {
                reason = 'us-setup-pre-to-open';
                log('RECONCILE: US setup pre-market handoff at 09:25 NY', key,
                  'filled=', filledNow, 'qty=', totalNow);
              }
            }
          } else if (phase === 'pre') {
            ensureMktData(row.ticker, contract);
            const sourceEntry = entryByKey.get(key) || {};
            const forceCorrectiveExt = String(sourceEntry.reason || '') === 'rearm-model-entry';
            // Last 2 minutes of US pre: park unfilled LMT-EXT into the opening
            // auction so a gap-up still fills at 09:30 even above the buy entry.
            if (phase === 'pre' && isUsExtStyle(row.entryStyle)
              && !forceCorrectiveExt && minutesUntilUsRth() <= AUCTION_HOLD_MIN) {
              reason = 'us-pre-handoff-opg';
              log('RECONCILE: US pre handoff to OPG for cash open', key, 'minsToRth=', minutesUntilUsRth());
            } else {
            const q = await fetchEntryQuote(row.ticker, phase, row.side);
            const mark = ibQuoteForTicker(row.ticker);
            const entryCap = Number(row.entry) || 0;
            const forcedPx = forceCorrectiveExt
              ? (mark > 0
                ? (row.side === 'sell'
                  ? Math.max(entryCap, mark * 0.98)
                  : Math.min(entryCap, mark * 1.02))
                : entryCap)
              : null;
            const gatePx = q.px > 0 ? q.px : forcedPx;
            const fav = premarketFavorable(row.side, row.entry, gatePx);
            if (forceCorrectiveExt && gatePx > 0 && row.entryStyle !== 'LMT-EXT') {
              reason = 'us-pre-corrective-reentry';
              log('RECONCILE: forcing confirmed corrective re-entry in extended hours',
                key, 'quote=', gatePx, '(' + (q.src || 'portfolio-cap') + ')');
            } else if (fav && row.entryStyle !== 'LMT-EXT') {
              reason = row.entryStyle === 'MKT-EXT' ? 'us-pre-mkt-to-lmt' : 'us-pre-favorable';
              log('RECONCILE: US pre/post gate OPEN', key, 'phase=' + phase, 'quote=', gatePx, '(' + (q.src || '?') + ') entry=', row.entry, 'side=', row.side, 'was=', row.entryStyle);
            } else if (fav && row.entryStyle === 'LMT-EXT') {
              const want = extendedFillLimit(row.side, row.entry, gatePx, contract);
              const have = Number(row.extLmt) || Number(row.entry) || 0;
              if (want > 0 && have > 0 && Math.abs(want - have) > 1e-6) {
                reason = 'us-pre-reprice';
                log('RECONCILE: US pre/post reprice', key, 'phase=' + phase, 'quote=', gatePx, '(' + (q.src || '?') + ') lmt', have, '→', want);
              }
            } else if (gatePx > 0 && !fav && isUsExtStyle(row.entryStyle) && !forceCorrectiveExt) {
              // Was chasing extended; quote no longer good → park at next open
              reason = 'us-pre-unfavorable-to-opg';
              log('RECONCILE: US pre/post gate CLOSED', key, 'quote=', gatePx, 'entry=', row.entry, '→ OPG');
            } else if (!reason && (row.deferred || row.parentId == null
              || String(row.entryStyle || '').startsWith('DEFER-US'))) {
              reason = fav ? 'us-pre-favorable' : 'us-pre-park-opg';
              log('RECONCILE: US pre first fire', key, 'quote=', gatePx, 'fav=', fav, '→', reason);
            }
            }
          } else if (phase === 'rth' && row.entryStyle === 'LMT-PRE' && isUsSetupBookBuy(row)) {
            const filledNow = parentFilledQty || Number(row.qtyFilled) || 0;
            const totalNow = Number(row.qtyTotal) || 0;
            if (!(filledNow > 0) || filledNow + 1e-9 < totalNow) {
              reason = 'us-setup-pre-to-open';
              log('RECONCILE: US setup pre-market limit still working after 09:25 NY', key,
                'filled=', filledNow, 'qty=', totalNow);
            }
          } else if (phase === 'rth' && (row.entryStyle === 'OPG' || isUsExtStyle(row.entryStyle))) {
            if (row.entryStyle === 'OPG' && minutesSinceUsRth() < AUCTION_HOLD_MIN) {
              log('RECONCILE: hold US OPG through auction', key, 'minsSinceRth=', minutesSinceUsRth());
            } else {
              reason = 'us-rth-after-opg';
            }
          } else if (phase === 'post' || phase === 'closed') {
            // Do not submit overnight. Cancel leftover extended parents and wait for pre.
            if (row.parentId != null && (isUsExtStyle(row.entryStyle) || row.entryStyle === 'MKT' || row.entryStyle === 'LMT-PRE')) {
              cancelOrder(row.parentId, 'US overnight wait-for-pre parent ' + key);
              if (row.stopId != null) cancelOrder(row.stopId, 'US overnight wait-for-pre stop ' + key);
              if (row.tp1Id != null) cancelOrder(row.tp1Id, 'US overnight wait-for-pre tp1 ' + key);
              if (row.tp2Id != null) cancelOrder(row.tp2Id, 'US overnight wait-for-pre tp2 ' + key);
              row.parentId = null;
              row.stopId = null;
              row.tp1Id = null;
              row.tp2Id = null;
              row.deferred = true;
              row.entryStyle = 'DEFER-US-UNTIL-PRE';
              row.updated = new Date().toISOString();
              saveState(state);
              log('RECONCILE: US overnight — cancelled working entry, wait for pre', key);
            }
          } else if (phase === 'rth' && row.contractRejected) {
            reason = 'contract-retry';
          } else if (row.userReentry && row.parentId == null) {
            if (phase === 'rth') reason = 'contract-retry';
            else if (phase === 'pre') reason = 'us-pre-park-opg';
          }
        }
        if (!reason) continue;

        const last = row.lastRearmAt ? Date.parse(row.lastRearmAt) : 0;
        const auctionNow = reason === 'us-pre-handoff-opg' || reason === 'us-rth-after-opg'
          || reason === 'eu-restore-after-orphan' || reason === 'eu-rth-after-opg'
          || reason === 'us-pre-favorable' || reason === 'us-pre-mkt-to-lmt'
          || reason === 'us-pre-corrective-reentry'
          || reason === 'us-pre-reprice' || reason === 'us-pre-unfavorable-to-opg'
              || reason === 'us-pre-park-opg'
              || reason === 'asia-rth'
              || reason === 'asia-opg-refresh'
          || reason === 'us-overnight-to-opg' || reason === 'us-post-to-opg';
        const contractRetryGap = Math.min(
          15 * 60 * 1000,
          Math.max(60 * 1000, Math.pow(2, Math.min(4, Number(row.rearmCount) || 0)) * 60 * 1000)
        );
        const minGap = reason === 'contract-retry'
          ? contractRetryGap
          : ((reason === 'asia-rth-retry' || reason === 'asia-rth-reprice'
            || reason === 'eu-rth-mkt-unfilled' || auctionNow)
            ? (auctionNow ? 0 : 2 * 60 * 1000)
            : 15 * 60 * 1000);
        if (last && Date.now() - last < minGap) continue;
        rearmJobs.push({ key, reason });
      }
      if (rearmJobs.length) {
        const poolN = Math.max(1, execSlots.filter(s => s.ready).length || 1);
        log('RECONCILE: rearming', rearmJobs.length, 'name(s) on', poolN, 'client(s)');
        await runWithConcurrency(rearmJobs, poolN, job => executeUnfilledRearm(job.key, job.reason));
      }

      // 0e. Clear error-flatten tags when provenance says authorized — except
      // force-error tickers (AIR.DE / AIR.PA dual-list stay Error trades).
      for (const k of Object.keys(state.byKey)) {
        const row = state.byKey[k];
        if (!row) continue;
        const yClear = normalizeYahooTicker(row.ticker || '');
        if (isForceErrorTicker(yClear) || isForceErrorKey(k)) continue;
        if (setHasYahooAlias(openYahoo, yClear)
          && (row.errorTrade || row.flatReason === 'unauthorized-non-recommendation' || /\|error\|/.test(k))) {
          log('RECONCILE: clearing error-flatten state (provenance-authorized)', k);
          delete state.byKey[k];
          saveState(state);
        }
      }

      // 0e2. Resume flattens for rows already tagged unauthorized in local state
      // (Hold→Buy episode). Force-error keys stay open until SL/TP print.
      for (const [key, row] of Object.entries(state.byKey)) {
        if (!row || isForceErrorKey(key)) continue;
        if (!row.errorTrade && row.flatReason !== 'unauthorized-non-recommendation'
          && row.flatReason !== 'dual-list-duplicate-accounting') continue;
        const yProt = normalizeYahooTicker(row.ticker || '');
        if (yProt && setHasYahooAlias(openYahoo, yProt) && !isForceErrorTicker(yProt)) {
          log('RECONCILE: skip state error-flatten — open MODEL entry', yProt, key);
          continue;
        }
        // Re-open if still held at IB (prior DAY MKT expired unfilled).
        if (row.closed) {
          const c0 = enrichSessionMeta(row.contract || toContract(row.ticker));
          const h0 = c0 ? posMap.get(posKeyOf(c0)) : null;
          if (!h0 || !h0.pos) continue;
          row.closed = false;
          saveState(state);
          log('RECONCILE: re-open unauthorized row still held', key, 'pos=' + h0.pos);
        }
        if (row.closed) continue;
        const contract = enrichSessionMeta(row.contract || toContract(row.ticker));
        if (!contract) continue;
        if (sessionPhase(contract) === 'lunch') continue;
        // US: only submit in true RTH — pre/closed DAY MKTs were dying unfilled
        if (contract.usRth && sessionPhase(contract) !== 'rth') continue;
        const pk = posKeyOf(contract);
        const held = posMap.get(pk);
        if (!held || !held.pos) { row.closed = true; saveState(state); continue; }
        // Dual-list: if this listing aliases an open model key, keep one model lot.
        // Skip when both sides are force-error (AIR.DE + AIR.PA → flatten all).
        let qty = Math.abs(held.pos);
        if (!isForceErrorTicker(yProt)) {
          const aliasModelOpen = [...keyState.entries()].some(([ek, st]) => {
            if (st !== 'open') return false;
            const et = normalizeYahooTicker(String(ek).split('|')[0] || '');
            return setHasYahooAlias(new Set([et]), yProt) && et !== yProt;
          });
          if (aliasModelOpen) {
            const modelLot = Number(row.qtyTotal) > 0 ? Number(row.qtyTotal)
              : (openQtyByYahoo.get([...yahooAliases(yProt)].find(a => openQtyByYahoo.has(a)) || '') || 0);
            qty = Math.max(0, Math.abs(held.pos) - (modelLot || 0));
            if (!(qty > 0)) {
              log('RECONCILE: dual-list accounting-only — keeping model lot, no flatten', key, 'pos=' + held.pos);
              row.closed = true;
              row.flatReason = 'dual-list-duplicate-accounting';
              saveState(state);
              continue;
            }
          }
        }
        const lastTry = _flattenTried.get('err|' + key) || 0;
        if (Date.now() - lastTry < 15 * 60 * 1000) continue;
        _flattenTried.set('err|' + key, Date.now());
        const fid = nidForRow(row);
        const oc = orderContractFromPos(held.contract || contract);
        if (!oc || (!oc.conId && !oc.symbol)) continue;
        row.errorTrade = true;
        row.flatReason = row.flatReason || 'unauthorized-non-recommendation';
        row.closeIds = [...(row.closeIds || []), fid];
        row.updated = new Date().toISOString();
        saveState(state);
        log('RECONCILE: unauthorized-state flatten', key, 'pos=' + held.pos, 'qty=' + qty, 'phase=' + sessionPhase(contract));
        transmitOrder(fid, oc, baseOrder({
          orderId: fid, action: held.pos > 0 ? 'SELL' : 'BUY',
          orderType: 'MKT', totalQuantity: qty, tif: 'DAY', transmit: true
        }), 'error-flatten ' + key);
      }

      // 0e3. Force-error flatten from env + error-tickers.txt (includes AIR.*).
      if (ERROR_TRADE_TICKERS.size) {
        for (const [pk, { pos, contract }] of posMap) {
          if (!pos) continue;
          const y = yahooFromContract(contract);
          const yU = String(y || '').toUpperCase();
          const symU = String(contract.symbol || '').toUpperCase();
          const isErr = isForceErrorTicker(yU) || ERROR_TRADE_TICKERS.has(symU)
            || [...ERROR_TRADE_TICKERS].some(t => t.replace(/\.(DE|PA|L|HK|T)$/i, '') === symU);
          if (!isErr) continue;
          if (y && setHasYahooAlias(openYahoo, y) && !isForceErrorTicker(y)) {
            log('RECONCILE: skip ENV error-flatten — open MODEL entry', y);
            continue;
          }
          if (sessionPhase(contract) === 'lunch') continue;
          if (contract.usRth && sessionPhase(contract) === 'closed') continue;
          const lastTry = _flattenTried.get('err|' + pk) || 0;
          if (Date.now() - lastTry < 15 * 60 * 1000) continue;
          _flattenTried.set('err|' + pk, Date.now());
          const qty = Math.abs(pos);
          const fid = nid();
          const oc = orderContractFromPos(contract);
          if (!oc || (!oc.conId && !oc.symbol)) continue;
          const ticker = y || symU;
          const errKey = `${ticker}|error|${singaporeToDateString()}`;
          state.byKey[errKey] = {
            ...(state.byKey[errKey] || {}),
            ticker, hz: 'error', side: pos > 0 ? 'buy' : 'sell',
            contract: oc, closed: false, errorTrade: true,
            flatReason: 'env-error-ticker',
            closeIds: [...((state.byKey[errKey] && state.byKey[errKey].closeIds) || []), fid],
            qtyTotal: qty, updated: new Date().toISOString()
          };
          saveState(state);
          log('RECONCILE: ENV error-ticker flatten', errKey, 'pos=' + pos);
          transmitOrder(fid, oc, baseOrder({
            orderId: fid, action: pos > 0 ? 'SELL' : 'BUY',
            orderType: 'MKT', totalQuantity: qty, tif: 'DAY', transmit: true
          }), 'error-flatten ' + errKey);
        }
      }

      // 1. ONLY flatten explicitly unauthorized (error-tagged) names.
      // NEVER flatten a live model recommendation (open entry / non-error state).
      // Rule: execute & keep what the model recommended; do not close 9988 etc.
      // Recent entry events (within MAX_EVENT_AGE_MS) also protect by provenance.
      const recentEntryYahoo = new Set();
      for (const e of events) {
        if (!e || e.type !== 'entry' || !e.key) continue;
        const emitTs = Date.parse(e.t || e.entryDate || 0);
        if (!Number.isFinite(emitTs) || (Date.now() - emitTs) > MAX_EVENT_AGE_MS) continue;
        recentEntryYahoo.add(normalizeYahooTicker(e.key.split('|')[0]));
      }

      const unauthorizedYahoo = new Set();
      for (const [key, row] of Object.entries(state.byKey)) {
        if (!row || !row.ticker) continue;
        if (isForceErrorKey(key)) continue;
        if (!(row.errorTrade || row.flatReason === 'unauthorized-non-recommendation'
          || row.flatReason === 'env-error-ticker' || /\|error\|/.test(key))) continue;
        const y = normalizeYahooTicker(row.ticker);
        // Live open entry / alias / recent entry = genuine model trade.
        if (setHasYahooAlias(openYahoo, y) || setHasYahooAlias(recentEntryYahoo, y)) {
          log('RECONCILE: skip error-flatten — open MODEL entry protects', y, key);
          continue;
        }
        unauthorizedYahoo.add(y);
      }

      const protectedYahoo = new Set(openYahoo);
      for (const a of recentEntryYahoo) protectedYahoo.add(a);
      for (const [key, row] of Object.entries(state.byKey)) {
        if (!row || row.closed || !row.ticker) continue;
        const y = normalizeYahooTicker(row.ticker);
        if (setHasYahooAlias(unauthorizedYahoo, y)) continue;
        if (row.errorTrade || /\|error\|/.test(key)) continue;
        protectedYahoo.add(y);
      }
      // Today's board protects ONLY names that also have a live model entry
      // (OPG not-yet-filled). Board/history ghosts (e.g. 0001.HK restored onto
      // the board with no open entry event) must NOT block IB-only orphan closes.
      try {
        const picks = await fetchJson('/api/dashboard/picks');
        const dd = picks && picks.dashData;
        if (dd) {
          for (const k of ['short', 'medium', 'long', 'shortSell', 'medSell', 'longSell']) {
            for (const r of (dd[k] || [])) {
              if (!r || !r.ticker) continue;
              const by = normalizeYahooTicker(r.ticker);
              if (setHasYahooAlias(openYahoo, by) || setHasYahooAlias(recentEntryYahoo, by)) {
                protectedYahoo.add(by);
              }
            }
          }
        }
      } catch (_) { /* board optional */ }
      // History-only opens (not on board / not in openYahoo) intentionally do
      // NOT protect — otherwise stale History rows blocked IB-only orphan closes.

      for (const [pk, { pos, contract }] of posMap) {
        if (!pos) {
          if (state.unauthStreak[pk]) { delete state.unauthStreak[pk]; saveState(state); }
          continue;
        }
        const cMeta = enrichSessionMeta(contract);
        const y = normalizeYahooTicker(yahooFromContract(cMeta) || '');
        if (!y) continue;
        const posConId = Number(cMeta.conId || contract.conId) || 0;
        const modelOwnsConId = posConId > 0 && Object.entries(state.byKey).some(([k, row]) => {
          if (!row || row.closed || !row.contract) return false;
          if (isForceErrorKey(k)) return Number(row.contract.conId) === posConId;
          if (row.errorTrade || /\|error\|/.test(k)) return false;
          return Number(row.contract.conId) === posConId;
        });
        if (modelOwnsConId || setHasYahooAlias(protectedYahoo, y) || setHasYahooAlias(openYahoo, y)
          || setHasYahooAlias(recentEntryYahoo, y)) {
          const aliases = [...yahooAliases(y)];
          logOnce('orphan-protect-' + y, 'RECONCILE: skip orphan flatten — alias protected', y,
            'aliases=', aliases.join(','),
            modelOwnsConId ? ('conId=' + posConId) : '');
          if (state.unauthStreak[pk]) { delete state.unauthStreak[pk]; saveState(state); }
          continue;
        }
        // Model-only book: IB position with no open model entry / history /
        // recent emit is an orphan (shows as "IB-only" on the site recon).
        // Flatten error-tagged names AND unprotected orphans — never 9988-style
        // protected model lots.
        // When the market is closed / pre-open, queue MKT+OPG so the close
        // hits tomorrow's opening auction (HK/JP/EU/US as each session opens).
        const isErrorTagged = setHasYahooAlias(unauthorizedYahoo, y);
        const isOrphanIbOnly = !isErrorTagged;
        const phase = sessionPhase(cMeta);
        // Debounce: require TWO consecutive sweeps agreeing + audit before flatten.
        const streak = (Number(state.unauthStreak[pk]) || 0) + 1;
        state.unauthStreak[pk] = streak;
        saveState(state);
        if (streak < 2) {
          log('RECONCILE: unauthorized/orphan candidate (debounce 1/2)', pk, 'pos=' + pos,
            'ticker=' + y, 'phase=' + phase, isOrphanIbOnly ? 'IB-only orphan' : 'error-tagged');
          continue;
        }
        const lastTry = _flattenTried.get(pk) || 0;
        if (Date.now() - lastTry < 15 * 60 * 1000) continue;
        _flattenTried.set(pk, Date.now());
        const qty = Math.abs(pos);
        const fid = nid();
        // Prefer conId + venue exchange — HK SMART+symbol "1" hits IB error 200
        // (0001.HK / CK Hutchison). Same shape as bracket placeOrder.
        const rawOc = orderContractFromPos(cMeta) || cMeta;
        const conId = Number(rawOc.conId || cMeta.conId) || 0;
        if (!(conId > 0)) {
          log('RECONCILE: skip orphan flatten — no conId', pk, y);
          continue;
        }
        const oc = placeableContract(Object.assign({}, cMeta, rawOc, { conId }));
        const action = pos > 0 ? 'SELL' : 'BUY';
        // RTH → market day order. Otherwise → opening auction (next session).
        const useOpg = phase !== 'rth';
        const tif = useOpg ? 'OPG' : 'DAY';
        log('RECONCILE: flattening', isOrphanIbOnly ? 'IB-ONLY ORPHAN' : 'UNAUTHORIZED',
          pk, 'pos=' + pos, 'ticker=' + y, 'streak=' + streak,
          'exch=' + (oc && oc.exchange), 'conId=' + conId,
          useOpg ? ('OPG→next open (' + phase + ')') : 'MKT RTH');
        if (conId > 0) _orphanFlattenedConIds.add(conId);
        transmitOrder(fid, Object.assign({}, cMeta, rawOc, { conId }), baseOrder({
          orderId: fid, action,
          orderType: 'MKT', totalQuantity: qty, tif, transmit: true,
          outsideRth: ORDER_OUTSIDE_RTH
        }), (isOrphanIbOnly ? 'orphan-ib-only-flatten ' : 'unauthorized-flatten ') + pk
          + (useOpg ? ' OPG' : ' MKT'));
      }

      // No excess-qty trim — never reduce a live model lot (9988/0005/2914).

      // 1c. IB↔AS ledger sync (also runs on its own 60s timer — see postIbRecon).
      let serverTrades = null;
      await postIbRecon();
      // Prefer real IB exit prices from execution history when site is open / IB flat.
      await recoverMissingExitFills().catch(e => log('exec-history error', e.message));
      rebaseOpenLotsFromFill();

      // 2. Rows flat at IB but never closed in state (exit filled while down).
      for (const [key, row] of Object.entries(state.byKey)) {
        if (!row || !row.contract) continue;
        const yahooQty = ibSignedQtyForYahoo(row.ticker);
        const inDir = row.side === 'sell' ? -yahooQty : yahooQty;
        const siblingOwns = Object.values(state.byKey || {}).some(other =>
          other && other !== row && !other.closed && other.entryFilled
          && normalizeYahooTicker(other.ticker) === normalizeYahooTicker(row.ticker)
          && String(other.side || 'buy') === String(row.side || 'buy'));
        // Futures posKey includes expiry text that often differs from IB's
        // portfolio key. Reopen only when IB still holds THIS side and no
        // other open row already owns the lot (2914 long vs 2914 short-horizon).
        if (row.closed && row.entryFilled && inDir > 0 && !siblingOwns) {
          row.closed = false;
          row.updated = new Date().toISOString();
          saveState(state);
          log('RECONCILE: reopening', key, '(IB still holds qty=' + yahooQty + ')');
        }
        if (!row.closed && row.entryFilled && (siblingOwns || (yahooQty !== 0 && !(inDir > 0)))) {
          if (siblingOwns) {
            // Closed row must not keep working-order IDs — orphan sweep would
            // cancel the live sibling's stop/TP1 (2914 long vs short-horizon).
            row.stopId = null;
            row.tp1Id = null;
            row.tp2Id = null;
            row.parentId = null;
          } else {
            const siblingNeedsStop = Object.values(state.byKey || {}).some(other =>
              other && other !== row && !other.closed
              && normalizeYahooTicker(other.ticker) === normalizeYahooTicker(row.ticker)
              && other.stopId != null && other.stopId === row.stopId);
            if (siblingNeedsStop) row.stopId = null;
          }
          row.closed = true;
          row.updated = new Date().toISOString();
          saveState(state);
          log('RECONCILE: re-closing', key, siblingOwns ? '(sibling already owns the lot)' : ('(IB qty is the other side, yahooQty=' + yahooQty + ')'));
        }
        if (row.closed || !row.contract) continue;
        // A pending or rejected parent with no fill is not a closed trade merely
        // because IB has no position yet. Re-arm logic owns these rows.
        if (!row.entryFilled) continue;
        if (row.futuresRollPending || row.rollInFlight || row.rollInId) continue;
        const held = heldForContract(row.contract);
        const flatAtIb = held ? held.pos === 0 : !held;
        if (!flatAtIb || inDir > 0) continue;
        // Still model-open + IB flat: re-arm may re-enter unless this is an
        // error trade / already recovered via exec-history. Skip re-arm block
        // only for genuine live model names still held in thesis.
        const modelOpen = keyState.get(key) === 'open';
        const isErr = !!(row.errorTrade || ERROR_TRADE_TICKERS.has(String(row.ticker || '').toUpperCase()));
        if (modelOpen && !isErr && ibSignedQtyForYahoo(row.ticker) === 0) {
          // Leave re-arm path for Asia chase — but still try to sync ledger if
          // server shows open qty (exec-history above should have closed it).
          try {
            if (!serverTrades) serverTrades = await fetchJson('/api/ibkr/trades?view=positions');
            const t = (serverTrades.trades || []).find(x => x.key === key);
            if (t && t.openQty > 0) {
              // Do not invent stopPx; wait for next exec-history / yahoo recon.
              log('RECONCILE: model-open but IB flat — waiting exec-history/recon for', key);
            }
          } catch (_) { /* ignore */ }
          continue;
        }
        if (row.userReentry && !row.entryFilled) continue;
        row.closed = true;
        row.updated = new Date().toISOString();
        log('RECONCILE: marking', key, 'closed (flat at IB, model exited)');
        try {
          if (!serverTrades) serverTrades = await fetchJson('/api/ibkr/trades?view=positions');
          const t = (serverTrades.trades || []).find(x => x.key === key);
          if (t && t.openQty > 0) {
            // Prefer portfolio / last mark over stopPx for missed fills.
            const mk = portfolioMarks.get(normalizeYahooTicker(row.ticker));
            const px = (mk && mk.price > 0) ? mk.price
              : (row.ibAvgFill > 0 ? row.ibAvgFill : row.stopPx);
            if (!(px > 0)) {
              log('RECONCILE: skip synth stop — no price for', key);
            } else {
              state.pendingReports = state.pendingReports || [];
              const fillAt = new Date().toISOString();
              const cMeta = enrichSessionMeta(row.contract || toContract(row.ticker));
              const phase = sessionPhase(cMeta || {}, Date.parse(fillAt));
              state.pendingReports.push({
                kind: 'exec', execId: `synth-${key}-${row.stopId || 'x'}`, key,
                ticker: row.ticker, hz: row.hz, side: row.side, role: 'flatten',
                orderId: row.stopId, qty: t.openQty, price: px,
                currency: row.contract.currency || 'USD',
                ccyScale: row.contract.penceQuoted ? 100 : 1,
                session: phase,
                sessionLabel: sessionLabel(phase),
                synthetic: true, recon: 'bridge-missed-exit',
                markSrc: (mk && mk.price > 0) ? 'ib-portfolio' : 'bridge-fallback',
                time: fillAt
              });
              log('RECONCILE: synthetic flatten reported for', key, t.openQty + '@' + px);
            }
          }
        } catch (e) { log('reconcile trades fetch failed:', e.message); }
        saveState(state);
      }

      // 15‑min risk digest → Telegram (untracked / unfilled RTH / recon errors).
      try {
        const working = await listWorkingOrders();
        await ensureWorkingStops(working);
        await ensureWorkingTp1Children(working);
        await ensureWorkingTp2Children(working);
        applyOpenLotExitWiden(working);
        await applyLiveRunnerTsl();
        const findings = collectRiskFindings(keyState, lastIbReconResp);
        await maybeSendRiskAlert(findings);
      } catch (e) { log('TELEGRAM: risk check failed', e.message); }
      // Once per US session after post-market close (≈20:00 ET / 00:00 UTC EDT).
      try { await maybeSendEodPerformanceSummary(); }
      catch (e) { log('TELEGRAM: EOD check failed', e.message); }
      try { await maybeRunMomentumBatch(); }
      catch (e) { log('momentum batch failed', e.message); }
    } catch (e) { log('reconcile error', e.message); }
  }

  async function maybeRunMomentumBatch() {
    if (!capitalPoolEnabled()) return;
    const held = Object.values(state.byKey || {})
      .filter(row => row && row.entryFilled === true && row.closed !== true)
      .map(row => row.ticker)
      .filter(Boolean);
    const plan = await postJson('/api/setup-book/momentum-run', { held });
    if (plan && plan.emitted && plan.emitted.length) {
      log('momentum batch emitted', plan.emitted.join(','));
    }
  }

  function marginSummaryHooks() {
    return {
      summaryEvent: EventName.accountSummary,
      endEvent: EventName.accountSummaryEnd,
      accept: () => accountSnap.netLiquidation != null,
      onAttempt: () => {
        accountSnap.lookAheadAvailableFunds = null;
        accountSnap.lookAheadExcessLiquidity = null;
      },
      alert: async () => {
        if (accountSnap._staleSummaryAlerted) return;
        accountSnap._staleSummaryAlerted = true;
        const text = 'MARGIN DATA STALE: account summary did not arrive after 2 attempts (20s each). Setup-book entries will retry until the session entry cut-off.';
        log(text);
        try { await sendTelegramAlert(text); }
        catch (error) { log('TELEGRAM margin stale alert failed', error.message); }
      },
    };
  }

  function rememberStaleEntries(skipped) {
    const queued = Array.isArray(state.staleMarginRetries) ? state.staleMarginRetries.slice() : [];
    const seen = new Set(queued.map(evt => String(evt.seq || evt.key || '')));
    for (const evt of skipped) {
      if (!evt) continue;
      const id = String(evt.seq || evt.key || `${evt.ticker}|${evt.t || ''}`);
      if (seen.has(id)) continue;
      queued.push(evt);
      seen.add(id);
    }
    const parts = partitionStaleRetries(queued, Date.now());
    for (const evt of parts.expired) {
      log('stale-margin retry expired', evt.ticker || '', evt.setupId || '');
    }
    state.staleMarginRetries = parts.retry;
  }

  function logFreshSummary() {
    accountSnap._staleSummaryAlerted = false;
    const nlv = Number(accountSnap.netLiquidation);
    const gross = Number(accountSnap.grossPositionValue);
    log('account summary fresh',
      'summaryAt=' + accountSnap.summaryAt,
      'NLV=' + accountSnap.netLiquidation,
      'Gross=' + accountSnap.grossPositionValue,
      'Leverage=' + (nlv > 0 && Number.isFinite(gross) ? (gross / nlv).toFixed(3) : 'n/a'),
      'BP=' + accountSnap.buyingPower,
      'Excess=' + accountSnap.excessLiquidity,
      'LAFunds=' + accountSnap.lookAheadAvailableFunds,
      'LAExcess=' + accountSnap.lookAheadExcessLiquidity);
  }

  async function pollOnce() {
    if (!positionsReady) {
      log('event poll deferred — waiting for IB position/open-state snapshot');
      return;
    }
    const data = await fetchJson(`/api/ibkr/events?since=${state.since}&limit=100`);
    const events = data.events || [];
    const entries = events.filter(evt => evt.type === 'entry');
    let entryEvents = entries;
    let summaryFresh = false;
    if (capitalPoolEnabled() && entries.length) {
      const decision = await admitPolledEntries(ib, accountSnap, entries, marginSummaryHooks());
      if (!decision.proceed.length) {
        log('skipped: margin data stale', entries.length, 'entry event(s); account summary did not arrive',
          'summaryAt=' + (accountSnap.summaryAt || 'none'));
        for (const evt of entries) {
          log('skipped: margin data stale', evt.ticker || '', evt.setupId || '',
            'summaryAt=' + (accountSnap.summaryAt || 'none'));
          if (!evt.setupId) continue;
          postJson('/api/setup-book/skip', {
            ticker: evt.ticker,
            setupId: evt.setupId,
            reason: 'margin-data-stale',
            detail: 'no-fresh-summary',
          }).catch(error => log('skip report failed', error.message));
        }
        rememberStaleEntries(entries);
        entryEvents = [];
      } else {
        summaryFresh = true;
        logFreshSummary();
        entryEvents = decision.proceed;
      }
    }
    // Entries skipped earlier retry once a fresh summary is in, until the
    // session close, whether or not they are on the published board.
    if (capitalPoolEnabled() && (state.staleMarginRetries || []).length && (summaryFresh || !entries.length)) {
      rememberStaleEntries([]);
      const waiting = state.staleMarginRetries || [];
      if (waiting.length) {
        const decision = await admitPolledEntries(ib, accountSnap, waiting, marginSummaryHooks());
        if (decision.proceed.length) {
          if (!summaryFresh) logFreshSummary();
          const proceeded = new Set(decision.proceed.map(evt => String(evt.seq || evt.key || '')));
          state.staleMarginRetries = waiting.filter(evt => !proceeded.has(String(evt.seq || evt.key || '')));
          const have = new Set(entryEvents.map(evt => String(evt.seq || evt.key || '')));
          for (const evt of decision.proceed) {
            const id = String(evt.seq || evt.key || '');
            if (!have.has(id)) entryEvents.push(evt);
          }
          log('stale-margin retry', decision.proceed.length, 'entry event(s)');
        }
      }
    }
    const orderedEvents = [
      ...events.filter(evt => evt.type !== 'entry'),
      ...entryEvents.slice().sort(compareSetupEntries),
    ];
    for (const evt of orderedEvents) {
      try {
        await handleEvent(evt);
        const store = getBridgeStore();
        if (store) store.appendEvent(`server-seq:${evt.seq}`, evt.type, evt);
      } catch (e) { log('event error', evt.type, evt.ticker, e.message); }
    }
    if (events.length) {
      state.since = Math.max(Number(state.since) || 0,
        ...events.map(evt => Number(evt.seq) || 0));
    }
    if (orderedEvents.length || (state.staleMarginRetries || []).length) {
      saveState(state);
      if (orderedEvents.length) log(`Processed ${orderedEvents.length} event(s); since=${state.since}`);
    }
    await flushReports();
  }

  // Push captured executions to AlphaSignal so the site's IBKR tab shows
  // real paper-account PnL. Reports stay queued until the server confirms.
  async function flushReports() {
    const pending = state.pendingReports || [];
    for (const r of pending) {
      if (!r || !r.execId || r.commission != null) continue;
      const comm = commissionByExec.get(String(r.execId));
      if (!comm) continue;
      r.commission = comm.commission;
      r.commissionCcy = comm.currency;
      if (comm.realizedPNL != null) r.ibRealizedPnl = comm.realizedPNL;
    }
    const extra = [];
    for (const [execId, comm] of commissionByExec) {
      if (!comm || postedCommissionExecIds.has(execId)) continue;
      extra.push({
        kind: 'commission',
        execId,
        commission: comm.commission,
        commissionCcy: comm.currency,
        ibRealizedPnl: comm.realizedPNL,
        time: new Date().toISOString()
      });
    }
    const reports = pending.concat(extra);
    if (!reports.length) return;
    try {
      for (const r of reports) {
        if (r && ACCOUNT && !r.account) r.account = ACCOUNT;
      }
      const resp = await postJson('/api/ibkr/report', { reports, account: ACCOUNT || '' });
      if (resp && resp.ok) {
        const accepted = new Set(resp.acceptedExecIds || []);
        const dups = new Set(resp.dupExecIds || []);
        const patched = new Set(resp.patchedExecIds || []);
        const commOk = Number(resp.commissionsPatched) > 0;
        state.pendingReports = pending.filter((r) => {
          const id = String(r && r.execId || '');
          if (!id) return false;
          if (accepted.has(id) || dups.has(id) || patched.has(id)) return false;
          if (r.kind === 'commission' && r.estimated && commOk) return false;
          return true;
        });
        for (const r of extra.concat(pending.filter(x => x && x.kind === 'commission'))) {
          const id = String(r && r.execId || '');
          if (!id) continue;
          if (accepted.has(id) || dups.has(id) || patched.has(id) || (r.estimated && commOk)) {
            postedCommissionExecIds.add(id);
          }
        }
        saveState(state);
        log(`Reported ${reports.length} execution(s) to AlphaSignal (stored=${resp.stored}, dup=${resp.skippedDup != null ? resp.skippedDup : resp.skipped}, phantom=${resp.skippedPhantom || 0}, commPatch=${resp.commissionsPatched || 0})`);
      }
    } catch (e) { log('report flush failed (will retry):', e.message); }
  }

  try {
    const st = await fetchJson('/api/ibkr/status');
    log('AlphaSignal IBKR feed OK', JSON.stringify(st));
  } catch (e) {
    log('WARN: cannot reach AlphaSignal feed:', e.message);
    log('Bridge keeps retrying. Set ALPHASIGNAL_URL to your deployed app.');
  }

  let lastSweep = 0;
  let lastMarks = 0;
  let lastCoverAttempt = 0;
  async function fireDueCovers() {
    if (!positionsReady || DRY || !ib) return;
    if (Date.now() - lastCoverAttempt < 20000) return;
    lastCoverAttempt = Date.now();
    const body = loadCoverQueue(COVER_QUEUE_FILE);
    let changed = false;
    let working = null;
    for (const job of body.jobs) {
      if (!job || job.status !== 'queued') continue;
      if (!coverSessionDue(job.session, new Date())) continue;
      if (job.blockIfOrder) {
        if (!working) working = await listWorkingOrders();
        if ((working || []).some(o => Number(o.orderId) === Number(job.blockIfOrder))) {
          log('cover hold', job.ticker, 'order', job.blockIfOrder, 'still working');
          continue;
        }
      }
      const held = heldForContract({
        conId: job.conId, symbol: job.symbol, currency: job.currency, secType: 'STK',
      });
      if (!held) {
        log('cover wait', job.ticker, 'position not in snapshot yet');
        continue;
      }
      const pos = Number(held.pos);
      if (!(pos < 0)) {
        log('cover skip', job.ticker, 'pos', pos);
        job.status = 'skipped';
        job.skipReason = 'not-short';
        changed = true;
        continue;
      }
      const qty = Math.min(Number(job.qty) || 0, Math.abs(pos));
      if (!(qty > 0)) continue;
      const orderId = nid();
      job.orderId = orderId;
      job.sentQty = qty;
      job.status = 'sent';
      job.sentAt = new Date().toISOString();
      changed = true;
      saveCoverQueue(COVER_QUEUE_FILE, body);
      transmitOrder(orderId, {
        symbol: job.symbol,
        secType: 'STK',
        exchange: 'SMART',
        primaryExch: job.primaryExch,
        currency: job.currency,
        conId: job.conId,
      }, {
        orderId,
        action: job.action || 'BUY',
        orderType: 'MKT',
        totalQuantity: qty,
        tif: 'DAY',
        outsideRth: false,
        transmit: true,
      }, 'approved cover ' + job.ticker);
      log('cover sent', job.ticker, job.action, qty, 'MKT', 'oid=' + orderId,
        'avgCostBefore=' + job.avgCostBefore, job.avgCostCcy || '');
    }
    if (changed) saveCoverQueue(COVER_QUEUE_FILE, body);
  }
  for (;;) {
    try { await pollOnce(); }
    catch (e) { log('poll error', e.message); }
    await fireDueCovers().catch(e => log('cover queue error', e.message));
    if (Date.now() - lastMarks > 10000) {
      lastMarks = Date.now();
      await flushMarks().catch(e => log('marks error', e.message));
    }
    // Ledger sync every 60s so qty/avg/PnL stay aligned without waiting for SWEEP.
    if (positionsReady && Date.now() - lastIbReconAt > 60 * 1000) {
      await postIbRecon().catch(e => log('recon error', e.message));
      await recoverMissingExitFills().catch(e => log('exec-history error', e.message));
      rebaseOpenLotsFromFill();
      await (async () => {
        const working = await listWorkingOrders();
        await ensureWorkingStops(working);
        await ensureWorkingTp1Children(working);
        await ensureWorkingTp2Children(working);
        applyOpenLotExitWiden(working);
        await applyLiveRunnerTsl();
      })().catch(e => log('ensure-exits error', e.message));
    }
    // HK afternoon reopen: chase rows that are not on a live RTH MKT yet.
    // US pre: replace IB-ignored MKT-EXT / re-seed Hold-cancelled Buys now.
    if (!forceReconcile && positionsReady) {
      for (const row of Object.values(state.byKey)) {
        if (row.closed && row.holdCancelledUnfilled) { forceReconcile = true; break; }
        if (row.restoreAfterFalseOrphan && !row.closed && !row.entryFilled) { forceReconcile = true; break; }
        if (row.userReentry && !row.closed && !row.entryFilled) { forceReconcile = true; break; }
        if (row.closed || row.entryFilled || !row.contract) continue;
        if ((row.contract.market === 'HK' || row.contract.market === 'JP')
          && sessionPhase(row.contract) === 'rth'
          && (row.entryStyle !== 'MKT' || row.deferred || row.contractRejected)) {
          forceReconcile = true;
          break;
        }
        if (row.contract.usRth) {
          const usPh = sessionPhase(row.contract);
          if ((usPh === 'pre' || usPh === 'post') && !row.entryFilled) {
            forceReconcile = true;
            break;
          }
          if (usPh === 'rth' && !row.entryFilled
            && (row.entryStyle === 'OPG' || isUsExtStyle(row.entryStyle))) {
            forceReconcile = true;
            break;
          }
        }
        const euMkt = row.contract.market;
        if ((euMkt === 'XETRA' || euMkt === 'EURONEXT' || euMkt === 'LSE')
          && sessionPhase(row.contract) === 'rth'
          && (row.entryStyle === 'OPG' || row.entryStyle === 'MKT'
            || row.entryStyle === 'LMT-THROUGH' || row.entryStyle === 'LMT-OPEN'
            || row.contractRejected)) {
          forceReconcile = true;
          break;
        }
      }
    }
    if (forceReconcile || Date.now() - lastSweep > SWEEP_MS) {
      forceReconcile = false;
      lastSweep = Date.now();
      sweepOrphans();
      await reconcilePositions().catch(e => log('reconcile error', e.message));
    }
    // EOD summary is time-gated + once-per-day; cheap to check every poll.
    try { await maybeSendEodPerformanceSummary(); }
    catch (e) { log('TELEGRAM: EOD check failed', e.message); }
    await new Promise(r => setTimeout(r, POLL_MS));
  }
}

if (require.main === module) {
  main().catch(e => {
    console.error(e);
    process.exit(e && e.exitCode || 1);
  });
}

module.exports = {
  toContract,
  boardLotHint,
  parentEntrySpec,
  momentumNoStopEntry,
  entryChildFlags,
  rearmBracketEvent,
  correctiveExtExitSpec,
  sessionPhase,
  minutesUntilUsRth,
  minutesSinceUsRth,
  shareSplit,
  scheduledEntryReleaseAllowed,
  boardPublishedAtRelease,
  publishedBoardHasPick,
  shouldCancelUnfilledOffBoard,
  isForceErrorKey,
  shouldAlertReconFailure,
  riskFindingsFingerprint,
  gatewayDownDecision,
  gatewayRecoverDecision,
  isAuctionEntryStyle,
  asiaUnfilledCarryActive,
  forceCashOpenActive,
  keepUnfilledWorking,
  minutesSinceMarketRth,
  asiaUnfilledRearmReason,
  isLiveAuthorizedServerExit: require('../lib/ibkr/live-exit-authority').isLiveAuthorizedServerExit
};
