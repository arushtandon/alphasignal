'use strict';

// Called before the live overlay: rows absent from IB are precisely the ones
// for which the bridge needs execution history. No marks or closed fill tape.
function recoveryView(trades, accountId) {
  return {
    ok: true, view: 'recovery', accountId,
    trades: trades.filter(t => t.openQty > 0).map(t => ({
      key: t.key, ticker: t.ticker, side: t.side, hz: t.hz, entryTime: t.entryTime,
      openQty: t.openQty, exitQty: t.exitQty, errorTrade: t.errorTrade,
      currency: t.currency, ccyScale: t.ccyScale,
      fills: t.fills.map(f => ({
        execId: f.execId, role: f.role, qty: f.qty, price: f.price,
        commission: f.commission, recon: f.recon
      }))
    }))
  };
}

/** Open lots only, no fill tape. The bridge uses this instead of the full book. */
function positionsView(body) {
  return {
    ok: true,
    view: 'positions',
    book: body.book || 'paper',
    era: body.era || 'all',
    trades: (body.trades || []).filter(t => t && t.openQty > 0).map(t => ({
      key: t.key,
      ticker: t.ticker,
      side: t.side,
      openQty: t.openQty,
      errorTrade: !!t.errorTrade
    }))
  };
}

/**
 * Live mark patch. The IBKR tab polls this every few seconds.
 * The full book (fills, closed lots, expense rows, daily series) stays off the wire.
 */
function mtmView(body) {
  const p = body.performance || {};
  const exp = body.expenses || {};
  const stamp = body.stampDuty || {};
  return {
    ok: true,
    view: 'mtm',
    ledgerVersion: body.ledgerVersion,
    book: body.book || 'paper',
    era: body.era || 'all',
    eraCounts: body.eraCounts || null,
    accountId: body.accountId || null,
    paperAccount: body.paperAccount || null,
    liveReady: !!body.liveReady,
    trades: (body.trades || []).filter(t => t && t.openQty > 0).map(t => ({
      key: t.key,
      ticker: t.ticker,
      openQty: t.openQty,
      errorTrade: !!t.errorTrade,
      mark: t.mark,
      markSrc: t.markSrc || null,
      unrealizedUsd: t.unrealizedUsd
    })),
    totals: body.totals || {},
    account: body.account || null,
    expenses: {
      commissionUsd: exp.commissionUsd,
      otherUsd: exp.otherUsd,
      dividendUsd: exp.dividendUsd,
      stampDutyUsd: exp.stampDutyUsd
    },
    stampDuty: { totalGbp: stamp.totalGbp },
    performance: {
      fromStartUsd: p.fromStartUsd,
      fromStartPct: p.fromStartPct,
      drawdownUsd: p.drawdownUsd,
      drawdownPct: p.drawdownPct,
      sharpe: p.sharpe,
      riskLevel: p.riskLevel,
      riskOff: p.riskOff,
      pausePct: p.pausePct
    }
  };
}

function slimTradesPayload(body, view) {
  const v = String(view || '');
  if (v === 'positions') return positionsView(body);
  if (v === 'mtm') return mtmView(body);
  return body;
}

/** Fields the bridge reads when deciding whether a history row is still Buy/Sell. */
function historyActions(rows) {
  return (rows || []).map(h => ({
    ticker: h && h.ticker,
    hz: (h && h.hz) || 'short',
    entryDate: h && h.entryDate || null,
    timestamp: h && h.timestamp || null,
    action: h && h.action || null,
    shortAction: h && h.shortAction || null,
    mediumAction: h && h.mediumAction || null,
    longAction: h && h.longAction || null
  }));
}

module.exports = { slimTradesPayload, historyActions, recoveryView };
