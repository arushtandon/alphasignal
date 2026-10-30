'use strict';

const fs = require('fs');
const { tseCashDue, sehkCashDue } = require('./cover-schedule');

function sessionDue(session, now) {
  if (session === 'TSE') return tseCashDue(now);
  if (session === 'SEHK') return sehkCashDue(now);
  return false;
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
  if (filled + 1e-9 >= Number(job.qty)) job.status = 'filled';
  return job;
}

module.exports = {
  sessionDue,
  loadCoverQueue,
  saveCoverQueue,
  queuedJobs,
  recordCoverFill,
};
