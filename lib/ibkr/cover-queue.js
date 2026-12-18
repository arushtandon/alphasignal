'use strict';

const fs = require('fs');
const { tseCashDue, sehkCashDue } = require('./cover-schedule');

function sessionDue(session, now, job) {
  if (session === 'TSE_OPEN') {
    const open = Date.parse(job?.openAt);
    return tseCashDue(now) && now >= open && now < open + 5 * 60000;
  }
  if (session === 'TSE') return tseCashDue(now);
  if (session === 'SEHK') return sehkCashDue(now);
  return false;
}

// An approval is for one opening window and one paper contract only.
// A matching open order could already be covering the short.
function openingCoverQty(job, account, held, orders, now) {
  if (!job || job.session !== 'TSE_OPEN' || job.status !== 'queued' || job.orderId != null
    || !/^DU\d+$/.test(account) || job.account !== account || job.action !== 'BUY'
    || job.orderType !== 'MKT' || job.tif !== 'DAY' || !sessionDue(job.session, now, job)
    || !Number.isSafeInteger(job.qty) || !(job.qty > 0) || !(job.conId > 0)
    || held?.contract?.conId !== job.conId || held.contract.secType !== 'STK'
    || held.contract.currency !== 'JPY' || held.contract.symbol !== job.symbol
    || !Number.isSafeInteger(held.pos) || held.pos >= 0 || !Array.isArray(orders)
    || orders.some(o => Number(o.conId) === job.conId || o.yahoo === job.ticker)) return 0;
  return Math.min(job.qty, -held.pos);
}

function loadCoverQueue(file) {
  try {
    const body = JSON.parse(fs.readFileSync(file, 'utf8'));
    const jobs = Array.isArray(body && body.jobs) ? body.jobs : [];
    return { jobs };
  } catch (_) {
    return { jobs: [] };
  }
}

function saveCoverQueue(file, body) {
  const jobs = Array.isArray(body && body.jobs) ? body.jobs : [];
  fs.writeFileSync(file, JSON.stringify({ jobs }, null, 2));
}

function queuedJobs(body) {
  return (body && body.jobs || []).filter(job =>
    job && (job.status === 'queued' || job.status === 'sent'));
}

/**
 * Record one execution against a queued cover. Returns the job when the
 * order id belongs to the queue.
 */
function recordCoverFill(body, orderId, exec, price, nowIso) {
  const job = (body && body.jobs || []).find(j => Number(j && j.orderId) === Number(orderId));
  if (!job) return null;
  const execId = String(exec && exec.execId || '');
  job.fills = Array.isArray(job.fills) ? job.fills : [];
  if (execId && job.fills.some(f => String(f.execId) === execId)) return job;
  const qty = Number(exec && exec.shares) || 0;
  job.fills.push({
    execId,
    qty,
    price: Number(price) || 0,
    time: nowIso || new Date().toISOString(),
  });
  const filled = job.fills.reduce((sum, f) => sum + (Number(f.qty) || 0), 0);
  job.filledQty = filled;
  if (filled + 1e-9 >= Number(job.sentQty || job.qty)) job.status = 'filled';
  return job;
}

module.exports = {
  sessionDue,
  openingCoverQty,
  loadCoverQueue,
  saveCoverQueue,
  queuedJobs,
  recordCoverFill,
};
