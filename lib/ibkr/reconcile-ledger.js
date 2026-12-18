'use strict';

// A position confirms exposure, not the price, time or allocation of a fill.
function snapshotIsFresh(snapshot, now = Date.now()) {
  const age = now - Date.parse(snapshot?.at);
  return Array.isArray(snapshot?.positions) && age >= 0 && age <= 15 * 60000
    && (snapshot.positions.length > 0 || snapshot.positionsComplete === true);
}

function quantityIssue(ticker, ledgerQty, ibQty) {
  if (Math.abs(ledgerQty - ibQty) < 1e-8) return null;
  const reversed = ledgerQty * ibQty < 0;
  return {
    ticker, ledgerQty, ibQty, severity: reversed ? 'error' : 'pending',
    code: reversed ? 'side-mismatch' : 'quantity-mismatch',
    detail: `Ledger ${ledgerQty}, IB ${ibQty} — awaiting execution records`
  };
}

// Run after allocating the broker position across sibling keys. Keep the
// original tape available for audit; never count a missing exit as a loss.
function partitionLedger(trades) {
  const model = [], review = [];
  for (const t of trades) {
    const gap = Number(t.entryQty) - Number(t.exitQty);
    let reason;
    if (t.ibReconciled === 'side-mismatch') reason = 'Opposite direction';
    else if (gap < -1e-8) reason = 'Excess exits';
    else if (gap > Number(t.openQty) + 1e-8) reason = 'Missing exits';
    else if (gap < Number(t.openQty) - 1e-8) reason = 'Missing entries';
    else if (t.fills?.some(f => ['qty-trim', 'ghost-flat', 'bridge-missed-exit'].includes(f.recon)
      || /^(synth-|recon-trim-|recon-flat-)/.test(f.execId))) reason = 'Estimated exit';
    else if (t.fills?.some(f => f.role === 'entry' && (['qty-pad', 'recover-entry'].includes(f.recon)
      || /^(recon-entry-|recover-entry-)/.test(f.execId)))) reason = 'Estimated entry';
    else if (t.fills?.some(f => f.priceCorrectedFrom != null || f.corrected
      || ['avg-correct', 'stamp-restore'].includes(f.recon))) reason = 'Corrected price needs execution';
    else if (t.fills?.some(f => f.synthetic || /^(ibhist-|ghost-|repair-)/.test(f.execId))) reason = 'Unverified fill';
    if (!reason || t.errorTrade) {
      model.push(t);
      continue;
    }
    review.push({
      key: t.key, ticker: t.ticker, logicEra: t.logicEra, reason,
      entryQty: t.entryQty, exitQty: t.exitQty, side: t.side,
      ibQty: t.ibQty ?? null, fills: t.fills
    });
  }
  return { model, review };
}

function workingOrderIssues(positions, orders) {
  if (!Array.isArray(orders)) return [];
  const issues = [];
  const held = new Map(positions.filter(p => p.conId > 0 && p.qty).map(p => [Number(p.conId), p]));
  for (const [cid, p] of held) {
    const exits = orders.filter(o => Number(o.conId) === cid && o.action === (p.qty > 0 ? 'SELL' : 'BUY'));
    const stopQty = exits.filter(o => o.type === 'STP' && !o.locateHeld).reduce((n, o) => n + Number(o.qty), 0);
    if (stopQty !== Math.abs(p.qty)) issues.push({
      ticker: p.ticker, severity: 'error', code: 'stop-quantity',
      detail: `IB position ${p.qty}, working stop quantity ${stopQty}`
    });
    const targets = exits.filter(o => o.type === 'LMT' && !o.ocaGroup);
    if (targets.length > 1) issues.push({
      ticker: p.ticker, severity: 'pending', code: 'multiple-targets',
      detail: `Review separate exit limits: ${targets.map(o => o.orderId).join(', ')}`
    });
  }
  for (const o of orders) {
    if (o.locateHeld) issues.push({
      ticker: held.get(Number(o.conId))?.ticker || o.yahoo, severity: 'error', code: 'locate-held',
      detail: `IB holding ${o.action} ${o.type} × ${o.qty} for a securities locate (client ${o.clientId}, order ${o.orderId})`
    });
    if (!(o.conId > 0) || held.has(Number(o.conId)) || o.action !== 'SELL' || o.entry || o.parentId > 0) continue;
    issues.push({
      ticker: o.yahoo, severity: 'error', code: 'flat-sell',
      detail: `IB flat with working sell ${o.type} × ${o.qty} (client ${o.clientId}, order ${o.orderId})`
    });
  }
  return issues;
}

module.exports = { snapshotIsFresh, quantityIssue, partitionLedger, workingOrderIssues };
