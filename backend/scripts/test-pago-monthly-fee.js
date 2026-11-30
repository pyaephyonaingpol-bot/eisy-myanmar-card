#!/usr/bin/env node
'use strict';

/**
 * 404-BIN monthly fee comes off the card balance. Issuing and top-up quotes stay put.
 * Run: node backend/scripts/test-pago-monthly-fee.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const dbFile = path.join('/tmp', 'eisy-pago-monthly-fee.db');
for (const suffix of ['', '-journal', '-wal', '-shm']) {
  try { fs.unlinkSync(dbFile + suffix); } catch (_) { /* fresh file */ }
}
process.env.DATABASE_URL = `file:${dbFile}`;
process.env.TURSO_DATABASE_URL = '';
process.env.TURSO_AUTH_TOKEN = '';
process.env.DATABASE_AUTH_TOKEN = '';
process.env.LIBSQL_URL = '';
process.env.LIBSQL_AUTH_TOKEN = '';
process.env.SUPABASE_URL = 'off';
process.env.NEXT_PUBLIC_SUPABASE_URL = 'off';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'off';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'off';

const {
  PAGO_404_MONTHLY_FEE_USD,
  currentDuePeriod,
  canCollectMonthlyFee,
  feeAlreadyPaid,
} = require('../src/constants/cardMonthlyFee');
const { quoteCardIssuanceCheckout } = require('../src/constants/cardIssuanceFees');
const { calculateCardReloadPricingUsdt } = require('../src/services/settingsService');

const root = path.join(__dirname, '../..');

function section(title) {
  console.log(`\n== ${title} ==`);
}

section('Issuing and top-up quotes are unchanged');
const issue = quoteCardIssuanceCheckout({
  initialLoadUsd: 10,
  settings: {
    card_issuance_fee_usd: 5,
    card_processing_fee_usd: 1.5,
    card_funding_fee_percent: 0,
  },
});
assert.strictEqual(issue.card_issuance_fee_usd, 5);
assert.strictEqual(issue.card_processing_fee_usd, 1.5);
assert.strictEqual(issue.funding_fee_usd, 0);
assert.strictEqual(issue.initial_load_usd, 10);
assert.strictEqual(issue.total_usd, 16.5);
const reload = calculateCardReloadPricingUsdt(20, {
  minimum_usdt_reload: 5,
  card_reload_fee_usd: 3.5,
  card_reload_fee_percent: 0,
  card_reload_fee_minimum_usd: 0,
});
assert.ok(reload.reload_fee_usd > 0, 'top-up fee still applies');
assert.notStrictEqual(reload.reload_fee_usd, PAGO_404_MONTHLY_FEE_USD);
assert.strictEqual(PAGO_404_MONTHLY_FEE_USD, 2);
console.log('ok');

section('Anniversary billing');
assert.strictEqual(currentDuePeriod('2026-01-15T00:00:00.000Z', new Date('2026-01-20T00:00:00.000Z')), null);
assert.strictEqual(currentDuePeriod('2026-01-15T00:00:00.000Z', new Date('2026-02-14T00:00:00.000Z')), null);
assert.strictEqual(currentDuePeriod('2026-01-15T00:00:00.000Z', new Date('2026-02-15T00:00:00.000Z')), '2026-02');
assert.strictEqual(currentDuePeriod('2026-01-15T00:00:00.000Z', new Date('2026-03-20T00:00:00.000Z')), '2026-03');
assert.strictEqual(canCollectMonthlyFee(10, { minRemainingUsd: 5 }), true);
assert.strictEqual(canCollectMonthlyFee(6, { minRemainingUsd: 5 }), false);
assert.strictEqual(canCollectMonthlyFee(1.5, { minRemainingUsd: 5 }), false);
assert.strictEqual(feeAlreadyPaid({ monthly_fee_paid: ['2026-03'] }, '2026-03'), true);
console.log('ok');

section('UI copy');
const dash = fs.readFileSync(path.join(root, 'backend/public/dashboard.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'backend/public/index.html'), 'utf8');
assert.ok(dash.includes('pago_monthly_fee_frozen'), 'frozen monthly fee instructions');
assert.ok(dash.includes("freeze_reason === 'monthly_fee'"), 'top up stays available on a fee freeze');
assert.ok(html.includes('pagoMonthlyFeeNote'), 'card detail shows the monthly fee');
const svc = fs.readFileSync(path.join(root, 'backend/src/services/pagoCardService.js'), 'utf8');
assert.ok(svc.includes('settlePagoMonthlyFee'), 'fee settlement exists');
assert.ok(!/function settlePagoMonthlyFee[\s\S]{0,1800}debitUsdt/.test(svc), 'monthly fee does not debit the USDT wallet');
console.log('ok');

function forceLocalDb() {
  process.env.DATABASE_URL = `file:${dbFile}`;
  process.env.TURSO_DATABASE_URL = '';
  process.env.LIBSQL_URL = '';
  process.env.TURSO_AUTH_TOKEN = '';
  process.env.DATABASE_AUTH_TOKEN = '';
  process.env.LIBSQL_AUTH_TOKEN = '';
}

async function testSettle() {
  section('Settle from card balance');
  process.env.SUPABASE_URL = 'off';
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'off';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'off';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'off';
  const { resetSupabaseClientForTests } = require('../src/lib/supabase');
  resetSupabaseClientForTests();
  forceLocalDb();
  const { initDb, getDb, closeDb } = require('../src/db');
  await initDb();
  const User = require('../src/models/User');
  const Card = require('../src/models/Card');
  const { settlePagoMonthlyFee, unblockPagoCard } = require('../src/services/pagoCardService');
  const stamp = Date.now();
  const user = await User.create({
    name: 'Monthly Fee',
    phone: `5${String(stamp).slice(-9)}`,
    email: `monthly-fee-${stamp}@gmail.com`,
    pinHash: null,
  });

  const rich = await Card.createFromPago({
    userId: user.id,
    pagoCardId: `card_fee_rich_${stamp}`,
    productCode: 'us_404_visa_bin',
    brand: 'visa',
    status: 'active',
    cardNumber: '4111111111114242',
    expDate: '12/30',
    cvv: '123',
    lastFour: '4242',
    balanceDisplayUsd: 10,
    balanceAmount: 10000000,
    balanceCurrency: 'USD',
  });
  await getDb().run(`UPDATE cards_v2 SET created_at = '2026-01-15T00:00:00.000Z' WHERE id = ?`, rich.id);

  const withdrawals = [];
  const client = {
    async withdrawCard(id, amount) {
      withdrawals.push({ id, amount });
      return {
        card_id: id,
        status: 'active',
        balance: { display_amount: 8, amount: 8000000, currency: 'USD' },
      };
    },
    async blockCard() {
      throw new Error('should not freeze a card that can pay');
    },
  };
  const charged = await settlePagoMonthlyFee(await Card.findById(rich.id), {
    client,
    now: new Date('2026-03-20T00:00:00.000Z'),
  });
  assert.strictEqual(charged.action, 'charged');
  assert.strictEqual(withdrawals.length, 1);
  assert.strictEqual(withdrawals[0].amount, 2);
  const richAfter = await Card.findById(rich.id);
  assert.strictEqual(String(richAfter.status), 'active');
  assert.strictEqual(Number(richAfter.balance_display_usd), 8);
  const again = await settlePagoMonthlyFee(richAfter, {
    client,
    now: new Date('2026-03-20T00:00:00.000Z'),
  });
  assert.strictEqual(again.action, 'paid');
  assert.strictEqual(withdrawals.length, 1, 'a paid period is not charged twice');

  const poor = await Card.createFromPago({
    userId: user.id,
    pagoCardId: `card_fee_poor_${stamp}`,
    productCode: 'us_404_visa_bin',
    brand: 'visa',
    status: 'active',
    cardNumber: '4111111111111111',
    expDate: '12/30',
    cvv: '123',
    lastFour: '1111',
    balanceDisplayUsd: 1.5,
    balanceCurrency: 'USD',
  });
  await getDb().run(`UPDATE cards_v2 SET created_at = '2026-01-15T00:00:00.000Z' WHERE id = ?`, poor.id);
  const blocks = [];
  const frozen = await settlePagoMonthlyFee(await Card.findById(poor.id), {
    client: {
      async withdrawCard() {
        throw new Error('must not withdraw when the balance cannot cover the fee');
      },
      async blockCard(id) {
        blocks.push(id);
        return { card_id: id, status: 'freeze' };
      },
    },
    now: new Date('2026-03-20T00:00:00.000Z'),
  });
  assert.strictEqual(frozen.action, 'frozen');
  assert.strictEqual(blocks.length, 1);
  const poorAfter = await Card.findById(poor.id);
  assert.strictEqual(String(poorAfter.status), 'frozen');
  const meta = JSON.parse(poorAfter.metadata);
  assert.strictEqual(meta.freeze_reason, 'monthly_fee');
  assert.strictEqual(Number(poorAfter.balance_display_usd), 1.5, 'card balance is not rewritten on a failed fee');
  let unblockCode = '';
  try {
    await unblockPagoCard({ userId: user.id, localCardId: poor.id }, { client });
  } catch (err) {
    unblockCode = err.code;
  }
  assert.strictEqual(unblockCode, 'MONTHLY_FEE_UNPAID');

  const fresh = await Card.createFromPago({
    userId: user.id,
    pagoCardId: `card_fee_new_${stamp}`,
    productCode: 'us_404_visa_bin',
    brand: 'visa',
    status: 'active',
    lastFour: '2222',
    balanceDisplayUsd: 1,
    balanceCurrency: 'USD',
  });
  const notDue = await settlePagoMonthlyFee(fresh, {
    client: { async withdrawCard() { throw new Error('new card'); }, async blockCard() { throw new Error('new card'); } },
    now: new Date(),
  });
  assert.strictEqual(notDue.action, 'not_due');
  await closeDb();
  console.log('ok');
}

testSettle().then(() => {
  console.log('\nPago monthly fee checks passed.');
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
