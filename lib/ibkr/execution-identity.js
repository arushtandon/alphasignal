'use strict';

// IB order IDs are local to a client. A manager and its worker may also
// receive the very same execution, so never infer ownership from price/size.
const fields = [
  ['parent', 'entry'], ['rollIn', 'entry'], ['stop', 'stop'],
  ['addonStop', 'stop'], ['tp1', 'tp1'], ['addonTp1', 'tp1'], ['tp2', 'tp2'],
  ['close', 'flatten']
];

function sameContract(expected, actual) {
  if (!expected || !actual) return false;
  if (Number(expected.conId) > 0 && Number(actual.conId) > 0) {
    return Number(expected.conId) === Number(actual.conId);
  }
  // Without conId only accept an exact stock identity, never a futures root.
  return expected.secType === 'STK' && actual.secType === 'STK'
    && !!expected.symbol && expected.symbol === actual.symbol
    && !!expected.currency && expected.currency === actual.currency
    && (!expected.primaryExch || !actual.primaryExch || expected.primaryExch === actual.primaryExch);
}

function orderOwner(state, orderId, clientId, contract) {
  const id = Number(orderId);
  if (!(id > 0) || clientId == null || !(Number(clientId) > 0)) return null;
  let hit = null;
  for (const [key, row] of Object.entries(state.byKey || {})) {
    if (!row || (contract && !sameContract(row.contract, contract))) continue;
    for (const [field, role] of fields) {
      if (field === 'close' ? !(row.closeIds || []).includes(id) : Number(row[field + 'Id']) !== id) continue;
      const owner = row[field + 'ClientId'] ?? state.orderClients?.[id]
        ?? (field === 'parent' ? row.placeClientId : null);
      if (Number(owner) !== Number(clientId)) continue;
      if (hit && (hit.key !== key || hit.role !== role)) return null;
      hit = { key, row, role };
    }
  }
  return hit;
}

function executionOwner(state, contract, exec) {
  if (!contract || !exec?.execId || !(Number(exec.shares) > 0)) return null;
  const hit = orderOwner(state, exec.orderId, exec.clientId, contract);
  if (!hit) return null;
  const buy = (hit.row.side !== 'sell') === (hit.role === 'entry');
  const side = String(exec.side || '').toUpperCase();
  return (buy ? ['BOT', 'BUY', 'B'] : ['SLD', 'SELL', 'S']).includes(side) ? hit : null;
}

// Only recover uniquely owned prints that exactly explain a quantity gap.
// Retain their original execution IDs: a later live callback must dedupe.
function recoverableExits(trade, signedPosition, prints, usedIds) {
  const held = Number(signedPosition) * (trade.side === 'sell' ? -1 : 1);
  const missing = Number(trade.openQty) - held;
  const since = Date.parse(trade.entryTime);
  if (!(held >= 0 && missing > 0) || !Number.isFinite(since)) return [];
  const unique = new Map();
  for (const p of prints) {
    const id = String(p.exec.execId || '');
    if (!id || usedIds.has(id) || p.owner?.key !== trade.key || p.owner.role === 'entry') continue;
    if (p.owner.row.side !== trade.side || !(p.timeMs >= since) || !(p.price > 0)) continue;
    unique.set(id, p);
  }
  const candidates = [...unique.values()];
  const total = candidates.reduce((n, p) => n + Number(p.exec.shares), 0);
  return Math.abs(total - missing) < 1e-8 ? candidates : [];
}

// Acknowledgements apply only to the batch sent. A commission receipt is
// never evidence that a trade with the same ID made it into the ledger.
function acknowledgeBatch(state, sent, response, now = Date.now()) {
  const batch = new Set(sent);
  const accepted = new Set([...(response.acceptedExecIds || []), ...(response.dupExecIds || [])]);
  const patched = new Set(response.patchedExecIds || []);
  const rejected = new Set(response.phantomExecIds || []);
  state.pendingReports = state.pendingReports.filter(r => {
    if (!batch.has(r)) return true;
    if (r.kind === 'commission') {
      if (patched.has(r.execId)) return false;
      r.retryAt = now + 30 * 60000;
      return true;
    }
    if (accepted.has(r.execId)) return false;
    if (!rejected.has(r.execId)) return true;
    state.rejectedReports ||= [];
    if (!state.rejectedReports.some(x => x.execId === r.execId)) {
      state.rejectedReports.push({ ...r, reason: 'stale-key', rejectedAt: new Date(now).toISOString() });
    }
    return false;
  });
}

module.exports = { sameContract, orderOwner, executionOwner, recoverableExits, acknowledgeBatch };
