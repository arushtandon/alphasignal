'use strict';

const { setupOrderShape } = require('../strategy/setup-book-execution');
const { tp1OrderQty } = require('./tp1-policy');

// ContractDetails can include a time and zone. IB requests accept only the
// date/month. Never strip punctuation and accidentally fold time into a month.
function requestExpiry(value) {
  const match = /^(\d{8}|\d{6})(?:\s|$)/.exec(String(value || '').trim());
  return match ? match[1] : value;
}

const priceFields = new Map([
  [1, 'bid'], [2, 'ask'], [4, 'last'], [9, 'close'],
  [66, 'bid'], [67, 'ask'], [68, 'last'], [75, 'close']
]);

function updateQuote(row, field, price, now = Date.now()) {
  const name = priceFields.get(Number(field));
  if (!row || !name || !Number.isFinite(Number(price)) || !(price > 0)) return;
  const delayed = Number(field) >= 66 || row.marketDataType > 1;
  if (row.delayed !== delayed) {
    row.last = row.bid = row.ask = row.close = row.lastAt = row.lastTickAt = null;
  }
  row.delayed = delayed;
  row.blocked = false;
  delete row.retryAt;
  row[name] = Number(price);
  if (name !== 'close') row.lastTickAt = now;
  if (name === 'last') row.lastAt = now;
}

function holdRetryDue(key, row, maxAgeMs, now = Date.now()) {
  if (!row?.closed || !row.holdCancelledUnfilled || row.supersededByNewBoard || row.entryFilled) return false;
  const day = Date.parse(String(key).split('|')[2]);
  const last = Date.parse(row.holdReseedAt);
  return day <= now && now - day <= maxAgeMs && (!Number.isFinite(last) || now - last >= 120000);
}

// Recovery must use the same sizing as entry. In particular a full-target
// setup is not a split lot just because it contains multiple board lots.
function recoveryTarget(row, position, lot) {
  if (!row.setupId || row.userReentry) return tp1OrderQty(position, lot);
  const shape = setupOrderShape(row.setupId, position, lot);
  if (!shape?.executable || shape.oneLotRunner || shape.momentumNoStop) return 0;
  return shape.targetQuantity;
}

// Never retire a working stop to add a target. For a full exit require the
// bridge's own acknowledged stop, matching size, client and actual IB group.
function verifiedOcaStop(stops, row, position, group) {
  if (stops.length !== 1 || !group) return false;
  const stop = stops[0];
  return stop.orderId === row.stopId && stop.clientId > 0 && stop.clientId === row.stopClientId
    && stop.conId > 0 && stop.conId === row.contract?.conId && stop.qty === position
    && stop.ocaGroup === group && stop.ocaType === 1 && !stop.locateHeld
    && ['PreSubmitted', 'Submitted'].includes(stop.status);
}

function targetComplete(row, cumulativeQty) {
  return Number(row.qtySold) > 0 && Number(cumulativeQty) >= Number(row.qtySold);
}

module.exports = { requestExpiry, updateQuote, holdRetryDue, recoveryTarget, verifiedOcaStop, targetComplete };
