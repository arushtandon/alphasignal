'use strict';

const { normalizeAccountId, PAPER_ACCOUNT } = require('../ibkr/account-scope');
const { futuresMultiplierFor } = require('../ibkr/avg-cost');
const { fifoLotEconomics } = require('../ibkr/fifo-lots');
const { stampDutyLocal } = require('../ibkr/stamp-duty');

const EXIT_ROLES = new Set(['tp1', 'tp2', 'stop', 'flatten']);
const IB_EXEC = /^[0-9a-f]{8}\.[0-9a-f]{8}\.\d+\.(\d{2})$/i;
const SGT_OFFSET = 8 * 60 * 60 * 1000;

// Broker keys contain a Singapore calendar day, not an instant in the host TZ.
function singaporeDay(value) {
  const raw = String(value ?? '').trim();
  if (/^[A-Za-z]{3} [A-Za-z]{3} \d{2} \d{4}$/.test(raw)) {
    const date = new Date(`${raw} GMT`);
    if (!Number.isFinite(+date)) return null;
    const [weekday, day, month, year] = date.toUTCString().split(' ');
    if (`${weekday.slice(0, 3)} ${month} ${day} ${year}`.toUpperCase() !== raw.toUpperCase()) return null;
    return date.toISOString().slice(0, 10);
  }
  if (typeof value === 'number' || value instanceof Date) {
    const date = new Date(+value + SGT_OFFSET);
    return Number.isFinite(+date) ? date.toISOString().slice(0, 10) : null;
  }
  if (!/^\d{4}-\d{2}-\d{2}(?:T.*(?:Z|[+-]\d{2}:?\d{2}))?$/i.test(raw)) return null;
  const day = raw.slice(0, 10);
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms) || new Date(day).toISOString().slice(0, 10) !== day) return null;
  return new Date(ms + SGT_OFFSET).toISOString().slice(0, 10);
}

function setupKey(ticker, horizon, date) {
  const symbol = String(ticker || '').trim().toUpperCase();
  const hz = String(horizon || '').trim().toLowerCase();
  const day = singaporeDay(date);
  return symbol && hz && day && !symbol.includes('|') && !hz.includes('|')
    ? `${symbol}|${hz}|${day}` : null;
}

// A duplicate delivery is harmless. A print assigned to two keys or reported
// with conflicting economics must not be silently chosen by array order.
function indexFills({ fills = [], account = PAPER_ACCOUNT } = {}) {
  const scope = normalizeAccountId(account);
  const byKey = new Map();
  const seen = new Map();
  for (const fill of fills || []) {
    if (!scope || normalizeAccountId(fill?.account) !== scope) continue;
    const parts = String(fill.key || '').split('|');
    const key = parts.length === 3 ? setupKey(...parts) : null;
    if (!key) continue;
    if (!byKey.has(key)) byKey.set(key, { rows: [] });
    const group = byKey.get(key);
    const id = String(fill.execId || '').toLowerCase();
    const match = IB_EXEC.exec(id);
    if (match) {
      // IB corrections keep the same execution prefix and change the last pair.
      const prefix = id.slice(0, -2);
      const prior = seen.get(prefix);
      if (prior) {
        if (group !== prior.group || id !== prior.id
            || Object.keys({ ...fill, ...prior.fill }).some(k => fill[k] !== prior.fill[k])) {
          group.conflict = prior.group.conflict = true;
        }
        continue;
      }
      seen.set(prefix, { group, fill, id });
    }
    group.rows.push(fill);
  }
  return { account: scope, byKey };
}

function fillIssue(fill, ticker, hz, setupId) {
  const id = String(fill.execId || '');
  if (fill.errorTrade || fill.voided || fill.cancelled) return 'error';
  if (fill.corrected || fill.priceCorrectedFrom != null || fill.priceCorrectedAt
      || fill.userReentry || fill.userRestoreKept || fill.recon === 'avg-correct'
      || fill.recon === 'stamp-restore' || String(fill.note || '').includes('[audited execId repair]')) return 'corrected';
  if (fill.synthetic || fill.recon || /^(recon-|recover-|repair-|cursor-err-|ibhist-|synth-|ghost-|qty-)/i.test(id)) {
    return 'synthetic';
  }
  const match = IB_EXEC.exec(id);
  if (!match || fill.verified === false) return 'unverified';
  if (match[1] !== '01') return 'corrected';
  if ((fill.ticker && String(fill.ticker).toUpperCase() !== ticker)
      || (fill.hz && String(fill.hz).toLowerCase() !== hz)
      || [fill.setupId, fill.setupTag].some(tag => tag && String(tag).replace(/^SETUP_BOOK:/, '') !== setupId)) {
    return 'unmatched';
  }
  if (fill.role !== 'entry' && !EXIT_ROLES.has(fill.role)) return 'unverified';
  if (![fill.price, fill.qty].every(n => Number.isFinite(n) && n > 0)) return 'unverified';
  return null;
}

function scoreFills(group, key, setupId) {
  if (!group) return { status: 'unmatched' };
  if (group.conflict) return { status: 'corrected' };
  const [ticker, hz] = key.split('|');
  const { rows } = group;
  for (const row of rows) {
    const issue = fillIssue(row, ticker, hz, setupId);
    if (issue) return { status: issue };
  }
  const entry = rows.find(row => row.role === 'entry');
  if (!entry) return { status: 'unmatched' };
  if (!rows.some(row => row.role !== 'entry')) return { status: 'open' };
  // The bridge stamps the position side (not the order action) on every leg.
  const { side, currency } = entry;
  const scale = entry.ccyScale ?? 1;
  const mult = futuresMultiplierFor(ticker, entry.multiplier);
  if (!['buy', 'sell'].includes(side) || !currency || !Number.isFinite(scale) || scale <= 0
      || rows.some(row => (row.side && row.side !== side) || row.currency !== currency
        || (row.ccyScale ?? 1) !== scale || (row.multiplier != null && row.multiplier !== mult)
        || (entry.conId && row.conId && row.conId !== entry.conId)
        || !Number.isFinite(Date.parse(row.time)))) return { status: 'unverified' };

  const ordered = rows.map(row => ({ ...row, time: new Date(row.time).toISOString() }));
  const fifo = fifoLotEconomics(ordered, { dir: side === 'sell' ? -1 : 1, scale, futMult: mult });
  if (fifo.exitMatches.some(exit => exit.unmatched > 1e-9)) return { status: 'unmatched' };
  if (fifo.openQty > 1e-9) return { status: 'partial' };

  // Score local-currency returns. A missing report isn't zero commission,
  // and a cross-currency fee cannot be subtracted without historical FX.
  let costs = 0;
  for (const row of rows) {
    if (!Number.isFinite(row.commission) || row.estimated || row.commissionSrc === 'ibkr-pro-schedule'
        || (row.commission !== 0 && row.commissionCcy && row.commissionCcy !== currency)) {
      return { status: 'unverifiedCosts' };
    }
    costs += Math.abs(row.commission) + stampDutyLocal({ ...row, ticker, side });
  }
  const notional = fifo.entryQty * fifo.avgEntry * mult / scale;
  const ret = (fifo.realizedLocal - costs) / notional;
  return Number.isFinite(ret) ? { status: 'verifiedClosed', ret } : { status: 'unverified' };
}

module.exports = { singaporeDay, setupKey, indexFills, scoreFills };
