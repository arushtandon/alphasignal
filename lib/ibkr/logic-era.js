'use strict';

/** Strip a ledger tag down to the setup id. */
function bareSetupId(value) {
  return String(value || '').replace(/^SETUP_BOOK:/, '').trim();
}

/**
 * Old logic is the previous engine: no setup id, an unknown id, or a
 * current-engine cell (JAPAN_LONG_ENGINE and the other *_ENGINE books).
 * Revised logic is every other registered setup book (mean reversion,
 * momentum, turn-of-month) from the 5 Oct 2026 go-live.
 */
function logicEraForSetup(setupId, kindOf) {
  const id = bareSetupId(setupId);
  if (!id) return 'old';
  const kind = typeof kindOf === 'function' ? kindOf(id) : null;
  if (!kind || kind === 'current_engine') return 'old';
  return 'new';
}

module.exports = { bareSetupId, logicEraForSetup };
