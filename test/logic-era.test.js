'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { logicEraForSetup } = require('../lib/ibkr/logic-era');

const kindOf = (id) => ({
  JAPAN_MEDIUM_MR: 'mean_reversion',
  JAPAN_LONG_ENGINE: 'current_engine',
  UK_LONG_MOMENTUM: 'momentum',
  INCUBATION_UK_TOM: 'tom'
})[id] || null;

test('revised setup books are the new era', () => {
  assert.equal(logicEraForSetup('JAPAN_MEDIUM_MR', kindOf), 'new');
  assert.equal(logicEraForSetup('SETUP_BOOK:UK_LONG_MOMENTUM', kindOf), 'new');
  assert.equal(logicEraForSetup('INCUBATION_UK_TOM', kindOf), 'new');
});

test('the previous engine and untagged fills stay on the old era', () => {
  assert.equal(logicEraForSetup(null, kindOf), 'old');
  assert.equal(logicEraForSetup('', kindOf), 'old');
  assert.equal(logicEraForSetup('JAPAN_LONG_ENGINE', kindOf), 'old');
  assert.equal(logicEraForSetup('NOT_A_SETUP', kindOf), 'old');
});
