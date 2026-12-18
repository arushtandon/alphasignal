'use strict';

const { PAPER_ACCOUNT } = require('../ibkr/account-scope');
const { snapshotIsFresh } = require('../ibkr/reconcile-ledger');
const { SETUPS } = require('../strategy/evidence-setup-book');
const { indexFills, scoreFills, setupKey } = require('../strategy/setup-book-fills');
const { COST_MODEL_VERSION } = require('../research/cost-model');

// A new cohort starts whenever the executable rules change. Never let a
// promising exploratory variant (or the old engine) qualify this book.
const COHORT = 'mr-atr-gap-v1';
const DAY = 86400000;
const REGIMES = ['up', 'flat', 'down'];

function paperSample(history, fills, since, now) {
  const { byKey } = indexFills({ fills, account: PAPER_ACCOUNT });
  const decisions = new Map(), dates = new Set(), ids = new Set();
  let net = 0, unresolved = 0;
  for (const h of history) {
    const setup = SETUPS[h?.setupId];
    if (setup?.kind !== 'mean_reversion' || h.hz !== setup.horizon || h.lateEntryDeviation
      || h.errorTrade || (h.account && h.account !== PAPER_ACCOUNT)) continue;
    const pub = h.setupPublication;
    const snap = h.decisionSnapshots?.[h.hz];
    const id = snap?.decisionId;
    const key = setupKey(h.ticker, h.hz, h.entryDate || h.timestamp);
    if (!key || !id || snap.decision?.eligible !== true || snap.decision.action !== 'Buy'
      || !pub?.publicationId || snap.context?.publicationId !== pub.publicationId
      || pub.setupId !== setup.id || pub.ticker !== h.ticker || pub.horizon !== h.hz
      || pub.policyVersions?.cohort !== COHORT || pub.policyVersions?.setupBook !== setup.testedId
      || pub.side !== 'buy' || !/^\d{4}-\d{2}-\d{2}$/.test(pub.signalDate)
      || !(Date.parse(pub.signalDate) <= Date.parse(h.entryDate) && Date.parse(h.entryDate) >= since)) continue;
    const old = decisions.get(key);
    if (old && old.id !== id) decisions.set(key, { ambiguous: true });
    else if (!old) decisions.set(key, { id, setupId: setup.id, date: pub.signalDate });
  }
  for (const [key, group] of byKey) {
    const decision = decisions.get(key);
    const setupId = decision?.setupId || group.rows.find(f => f.setupId)?.setupId;
    const result = scoreFills(group, key, setupId);
    if (!['verifiedClosed', 'open', 'partial'].includes(result.status) || decision?.ambiguous) {
      unresolved++;
      continue;
    }
    if (!decision || result.status !== 'verifiedClosed' || ids.has(decision.id)) continue;
    if (group.rows.some(f => !(Date.parse(f.time) >= since && Date.parse(f.time) <= now)
      || (f.role === 'entry' && (f.side !== 'buy' || f.decisionId !== decision.id)))) continue;
    ids.add(decision.id);
    dates.add(decision.date);
    net += result.ret;
  }
  return { trades: ids.size, signalDates: dates.size, unresolved,
    expectancyPct: ids.size ? 100 * net / ids.size : null };
}

function strategyReadiness({ history, fills, recon, report, since, now = Date.now() }) {
  const paper = paperSample(history, fills, since, now);
  const age = now - Date.parse(report?.generatedAt);
  const oos = report?.outOfSample;
  const checks = {
    independentValidation: report?.cohort === COHORT && report.costVersion === COST_MODEL_VERSION
      && report.afterCosts === true && report.untouched === true && report.pointInTimeUniverse === true
      && age >= 0 && age <= 7 * DAY
      && Date.parse(report.frozenAt) < Date.parse(oos?.start)
      && Date.parse(oos.start) < Date.parse(oos.end) && Date.parse(oos.end) <= now - age,
    profitFactor: Number.isFinite(oos?.profitFactor) && oos.profitFactor > 1.30,
    maxDrawdown: Number.isFinite(oos?.maxDrawdownPct) && oos.maxDrawdownPct >= 0 && oos.maxDrawdownPct < 10,
    regimeExpectancy: REGIMES.every(r => Number.isFinite(oos?.expectancyPct?.[r]) && oos.expectancyPct[r] > 0),
    verifiedPaper: paper.trades >= 100 && paper.expectancyPct > 0,
    distinctSignalDates: paper.signalDates >= 20,
    brokerSnapshot: recon?.account === PAPER_ACCOUNT && snapshotIsFresh(recon, now)
      && recon.positionsComplete === true && recon.ordersChecked === true && recon.inSync === true
      && [recon.errors, recon.pendingIssues, recon.untrackedIb, recon.correctivePending].every(n => n === 0)
      && Array.isArray(recon.issues) && !recon.issues.length,
    ledger: paper.unresolved === 0 && fills.every(f => {
      if (!f?.account) return false;
      if (f.account !== PAPER_ACCOUNT) return true;
      const parts = String(f.key).split('|');
      return parts.length === 3 && !!setupKey(...parts);
    }),
  };
  return { cohort: COHORT, paper, checks, pass: Object.values(checks).every(Boolean) };
}

module.exports = { COHORT, strategyReadiness };
