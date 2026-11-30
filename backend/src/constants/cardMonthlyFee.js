'use strict';

/**
 * 404-BIN monthly fee.
 * Pago bills card-held funds (not the platform USDT wallet). The published
 * 404-BIN monthly line is collected from the card; this product charges $2
 * on the card's monthly anniversary. A balance that cannot cover the fee is
 * frozen until the card is topped up. Issuing and top-up quotes are not
 * defined here.
 */
const PAGO_404_MONTHLY_FEE_USD = 2;
const PAGO_404_PRODUCT = 'us_404_visa_bin';
const MONTHLY_FEE_FREEZE_REASON = 'monthly_fee';

function roundUsd(value) {
  return Math.round(Number(value) * 100) / 100;
}

function addMonthsUtc(date, months) {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + months;
  const day = date.getUTCDate();
  const target = new Date(Date.UTC(
    y,
    m,
    1,
    date.getUTCHours(),
    date.getUTCMinutes(),
    date.getUTCSeconds()
  ));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return target;
}

function monthlyFeeApplies(card) {
  const product = String(card?.product_code || card?.productCode || '').trim();
  return product === PAGO_404_PRODUCT;
}

function parseCardMeta(card) {
  if (!card?.metadata) return {};
  if (typeof card.metadata === 'object') return { ...card.metadata };
  try {
    return JSON.parse(card.metadata) || {};
  } catch (_) {
    return {};
  }
}

/**
 * Latest monthly anniversary that has passed, as YYYY-MM.
 * The first fee is due one month after the card was created.
 */
function currentDuePeriod(createdAt, now = new Date()) {
  const created = new Date(createdAt || 0);
  const at = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(created.getTime()) || Number.isNaN(at.getTime())) return null;
  let cursor = created;
  let last = null;
  for (let i = 0; i < 240; i += 1) {
    const next = addMonthsUtc(cursor, 1);
    if (next.getTime() > at.getTime()) break;
    last = next;
    cursor = next;
  }
  if (!last) return null;
  const month = String(last.getUTCMonth() + 1).padStart(2, '0');
  return `${last.getUTCFullYear()}-${month}`;
}

function paidPeriods(meta) {
  const raw = meta?.monthly_fee_paid;
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => String(item));
}

function feeAlreadyPaid(meta, period) {
  if (!period) return false;
  return paidPeriods(meta).includes(String(period));
}

function cardBalanceUsd(card) {
  const raw = card?.balance_display_usd ?? card?.balance_usd ?? null;
  const amount = Number(raw);
  return Number.isFinite(amount) ? roundUsd(amount) : null;
}

function canCollectMonthlyFee(balanceUsd, { feeUsd = PAGO_404_MONTHLY_FEE_USD, minRemainingUsd = 5 } = {}) {
  const balance = Number(balanceUsd);
  if (!Number.isFinite(balance)) return false;
  if (balance + 1e-9 < feeUsd) return false;
  return balance - feeUsd + 1e-9 >= minRemainingUsd;
}

module.exports = {
  PAGO_404_MONTHLY_FEE_USD,
  PAGO_404_PRODUCT,
  MONTHLY_FEE_FREEZE_REASON,
  monthlyFeeApplies,
  parseCardMeta,
  currentDuePeriod,
  feeAlreadyPaid,
  paidPeriods,
  cardBalanceUsd,
  canCollectMonthlyFee,
};
