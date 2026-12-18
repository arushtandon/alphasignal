'use strict';

/**
 * IB exec.time is usually "yyyyMMdd  HH:mm:ss" in the TWS / listing clock.
 * Parse naive stamps in that zone so US cash hours are not labelled UTC.
 */
function wallTimeInZoneToUtcMs(year, month, day, hour, minute, second, timeZone) {
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second || 0);
  if (!timeZone) return utcGuess;
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
  const partsOf = (ms) => {
    const p = fmt.formatToParts(new Date(ms));
    const get = t => Number((p.find(x => x.type === t) || {}).value);
    return {
      y: get('year'), mo: get('month'), d: get('day'),
      h: get('hour'), mi: get('minute'), s: get('second')
    };
  };
  let ms = utcGuess;
  for (let i = 0; i < 3; i++) {
    const got = partsOf(ms);
    const gotMin = Date.UTC(got.y, got.mo - 1, got.d, got.h, got.mi, got.s);
    const wantMin = Date.UTC(year, month - 1, day, hour, minute, second || 0);
    const delta = wantMin - gotMin;
    if (delta === 0) break;
    ms += delta;
  }
  return ms;
}

function parseIbExecTime(t, timeZone) {
  const s = String(t || '').trim();
  if (!s) return NaN;
  if (/T/.test(s) || /Z$/i.test(s) || /[+-]\d{2}:?\d{2}$/.test(s)) {
    const iso = Date.parse(s);
    if (Number.isFinite(iso)) return iso;
  }
  const m = s.match(/^(\d{4})(\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:\s+(\S+))?$/);
  if (!m) {
    const iso = Date.parse(s);
    return Number.isFinite(iso) ? iso : NaN;
  }
  // Gateway can explicitly stamp US/Eastern even for a Tokyo listing.
  try {
    return wallTimeInZoneToUtcMs(+m[1], +m[2], +m[3], +m[4], +m[5], +m[6], m[7] || timeZone || 'UTC');
  } catch (_) { return NaN; }
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * ExecutionFilter.time for reqExecutions.
 * IB error 10314: `yyyyMMdd HH:mm:ss TZ` (single space) or UTC `yyyyMMdd-HH:mm:ss`.
 * The execDetails *response* stamp uses a double space — that is invalid as a filter.
 */
function formatIbExecFilterTime(ms, mode) {
  const d = new Date(Number(ms));
  if (!Number.isFinite(d.getTime())) return '';
  if (mode === 'local') {
    return d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate())
      + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }
  return d.getUTCFullYear() + pad2(d.getUTCMonth() + 1) + pad2(d.getUTCDate())
    + '-' + pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds());
}

/**
 * reqExecutions filter. clientId 0 = every API client on the account.
 * Default (this session only) hides side-client fills (PH/NTAP) and their
 * commissionReport rows, so recovered lots stay on fake recover-entry ids.
 */
function execHistoryFilter(opts) {
  opts = opts || {};
  const filter = {};
  // clientId 0 = every API client. Do not send it on the primary pull —
  // IB paper returns an empty window when 0 is combined with time+acctCode.
  if (opts.allClients) filter.clientId = 0;
  if (Number(opts.fromMs) > 0) {
    const time = formatIbExecFilterTime(opts.fromMs, opts.timeMode);
    if (time) filter.time = time;
  }
  if (opts.account) filter.acctCode = String(opts.account);
  return filter;
}

module.exports = {
  wallTimeInZoneToUtcMs, parseIbExecTime, formatIbExecFilterTime, execHistoryFilter
};
