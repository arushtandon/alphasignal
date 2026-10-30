'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  loadCoverQueue, saveCoverQueue, queuedJobs, recordCoverFill, sessionDue,
} = require('../lib/ibkr/cover-queue');

describe('cover queue', () => {
  it('reloads queued Monday covers from disk', () => {
    const file = path.join(os.tmpdir(), 'cover-queue-' + process.pid + '.json');
    saveCoverQueue(file, {
      jobs: [
        { id: '6758', ticker: '6758.T', qty: 300, session: 'TSE', status: 'queued', avgCostBefore: 3927.91989 },
        { id: '0322', ticker: '0322.HK', qty: 2000, session: 'SEHK', status: 'queued', avgCostBefore: 11.977476 },
      ],
    });
    const again = loadCoverQueue(file);
    const waiting = queuedJobs(again);
    assert.equal(waiting.length, 2);
    assert.equal(waiting[0].ticker, '6758.T');
    assert.equal(waiting[1].qty, 2000);
    fs.unlinkSync(file);
  });

  it('records a fill price against the cover and keeps the prior average cost', () => {
    const body = {
      jobs: [{ id: '6758', ticker: '6758.T', qty: 300, orderId: 50, status: 'sent', avgCostBefore: 3927.91989, fills: [] }],
    };
    const job = recordCoverFill(body, 50, { execId: 'E1', shares: 300 }, 3954, '2026-11-02T00:00:05Z');
    assert.equal(job.status, 'filled');
    assert.equal(job.fills[0].price, 3954);
    assert.equal(job.avgCostBefore, 3927.91989);
    assert.equal(sessionDue('TSE', new Date('2026-11-02T00:00:00Z')), true);
    assert.equal(sessionDue('SEHK', new Date('2026-11-02T00:00:00Z')), false);
  });
});
