#!/usr/bin/env node
'use strict';

/**
 * Pago Card issue, refund, and top-up against a temporary sqlite file.
 * Run: node backend/scripts/test-pago-card-issue.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const dbFile = path.join('/tmp', 'eisy-pago-card-issue.db');
for (const suffix of ['', '-journal', '-wal', '-shm']) {
  try { fs.unlinkSync(dbFile + suffix); } catch (_) { /* fresh file */ }
}

process.env.DATABASE_URL = `file:${dbFile}`;
process.env.TURSO_DATABASE_URL = '';
process.env.TURSO_AUTH_TOKEN = '';
process.env.DATABASE_AUTH_TOKEN = '';
process.env.SUPABASE_URL = 'off';
process.env.NEXT_PUBLIC_SUPABASE_URL = 'off';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'off';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'off';

const root = path.join(__dirname, '../..');
const { initDb, closeDb, getDb } = require('../src/db');
const User = require('../src/models/User');
const {
  issuePagoCardForUser,
  topUpPagoCard,
} = require('../src/services/pagoCardService');

function sampleCard(overrides = {}) {
  return {
    card_id: 'card_pago_1',
    product_code: 'us_493_visa_bin_v2',
    brand: 'visa',
    type: 'virtual',
    currency: 'USD',
    status: 'active',
    name_on_card: 'Test User',
    email: 'pago-issue@gmail.com',
    last_four: '4242',
    expiry_month: '12',
    expiry_year: '30',
    balance: { amount: 10_000_000, display_amount: 10, currency: 'USD' },
    card_number: '4111111111114242',
    cvv: '123',
    created_at: '2026-10-07T00:00:00Z',
    ...overrides,
  };
}

async function balanceOf(userId) {
  const row = await getDb().get('SELECT balance_usdt FROM users WHERE id = ?', userId);
  return Number(row.balance_usdt || 0);
}

async function run() {
  const indexHtml = fs.readFileSync(path.join(root, 'backend/public/index.html'), 'utf8');
  const dash = fs.readFileSync(path.join(root, 'backend/public/dashboard.js'), 'utf8');
  const schema = fs.readFileSync(path.join(root, 'supabase/pago_card_columns.sql'), 'utf8');
  const appSchema = fs.readFileSync(path.join(root, 'supabase/schema.sql'), 'utf8');
  assert.ok(schema.includes('pago_card_id'), 'supabase alter adds pago_card_id');
  assert.ok(schema.includes('pago_status'), 'supabase alter adds pago_status');
  assert.ok(appSchema.includes('pago_card_id TEXT'), 'fresh schema includes pago_card_id');
  assert.ok(indexHtml.includes('id="pagoCardRequestForm"'), 'request form exists');
  assert.ok(indexHtml.includes('id="pagoCardPanFrame"'), 'secure PAN iframe in cards UI');
  assert.ok(indexHtml.includes('data-page="cards"'), 'cards page exists');
  assert.ok(dash.includes("'/api/user/cards/request'"), 'request calls the Pago route');
  assert.ok(dash.includes('/api/user/cards/${cardId}/topup') || dash.includes('/api/user/cards/${cardId}/topup'.replace('cardId', 'cardId')), 'top-up route');
  assert.ok(dash.includes('`/api/user/cards/${cardId}/topup`'), 'reload and top-up use the Pago route');
  assert.ok(!dash.includes("page === 'cards'") || dash.includes('prefillPagoCardRequest'), 'cards page stays open');
  assert.ok(dash.includes('refreshCardsAfterMutation'), 'create/top-up force-refresh cards list');
  assert.ok(dash.includes('applyCardsPayload'), 'card payloads update local + localStorage cache');
  assert.ok(dash.includes('_cardsEpoch'), 'stale in-flight GET cannot overwrite newer cards');
  const userRoutes = fs.readFileSync(path.join(root, 'backend/src/routes/user.js'), 'utf8');
  assert.ok(userRoutes.includes('function setCardsNoStore'), 'cards API sets no-store headers');
  assert.ok(userRoutes.includes('withCardApiTimeout'), 'card routes enforce a timeout');
  assert.ok(userRoutes.includes('CARD_CREATE_ROUTE_TIMEOUT_MS'), 'card creation has a route timeout');
  assert.ok(userRoutes.includes('CARD_FETCH_TIMEOUT_MS') || userRoutes.includes('CARD_SYNC_BUDGET_MS'), 'card fetch has a route timeout');
  assert.ok(dash.includes('timeoutMs: 26000'), 'card create client timeout');
  assert.ok(dash.includes('_pagoCardRequestGuard'), 'card request in-flight guard');
  assert.ok(dash.includes('setSubmitBusy(btn, true'), 'card request submit shows busy state');
  assert.ok(dash.includes('pago_request_creating'), 'creating label for card request button');
  assert.ok(dash.includes('timeoutMs: 20000'), 'card list client timeout');
  assert.ok(dash.includes('timeoutMs: 24000'), 'card detail client timeout');
  assert.ok(dash.includes('pago_network_error'), 'card detail network error copy');
  assert.ok(dash.includes('cardTimeoutMessage'), 'timeout toast helper');
  assert.ok(dash.includes('cardIssueNeedsReconcile'), '504 during issue reconciles the card list');
  const { withCardApiTimeout } = require('../src/services/pagoCardService');
  await assert.rejects(
    () => withCardApiTimeout(new Promise(() => {}), 1000, 'Card fetch'),
    (err) => err.code === 'CARD_REQUEST_TIMEOUT' && err.status === 504
  );

  const { resetSupabaseClientForTests } = require('../src/lib/supabase');
  process.env.SUPABASE_URL = 'off';
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'off';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'off';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'off';
  resetSupabaseClientForTests();

  await initDb();
  process.env.SUPABASE_URL = 'off';
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'off';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'off';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'off';
  resetSupabaseClientForTests();
  const db = getDb();
  const cols = await db.all('PRAGMA table_info(cards_v2)');
  const names = new Set(cols.map((col) => col.name));
  for (const name of ['pago_card_id', 'pago_status', 'product_code', 'brand', 'last_four', 'balance_display_usd']) {
    assert.ok(names.has(name), `cards_v2.${name} exists`);
  }

  const stamp = Date.now();
  const user = await User.create({
    name: 'Pago Tester',
    phone: `9${String(stamp).slice(-9)}`,
    email: `pago-issue-${stamp}@gmail.com`,
    pinHash: null,
  });
  await db.run('UPDATE users SET balance_usdt = 100 WHERE id = ?', user.id);

  let calls = 0;
  let detailCalls = 0;
  const client = {
    async createVirtualCard(input) {
      calls += 1;
      assert.strictEqual(input.product_code, 'us_493_visa_bin_v2');
      assert.strictEqual(input.initial_load, 10.13);
      // Provider create often omits PAN/CVV — local save must enrich via getCardDetails.
      return sampleCard({ card_number: null, cvv: null, status: 'active' });
    },
    async getCardDetails(cardId) {
      detailCalls += 1;
      assert.strictEqual(cardId, 'card_pago_1');
      return sampleCard({
        status: 'normal',
        card_pan_url: 'https://secure.pagocards.example/embed/card_pago_1',
        card_number: '4111111111114242',
        cvv: '123',
        expiredate: '12/30',
        expiry_month: '12',
        expiry_year: '30',
      });
    },
    async topUpCard(cardId, amount) {
      assert.strictEqual(cardId, 'card_pago_1');
      assert.ok(amount >= 5);
      return {
        card_id: 'card_pago_1',
        amount: 5_000_000,
        display_amount: 15,
        currency: 'USD',
        status: 'active',
        transaction_id: 'txn_pago_1',
      };
    },
  };

  const issued = await issuePagoCardForUser({
    userId: user.id,
    productCode: 'us_493_visa_bin_v2',
    firstName: 'Pago',
    lastName: 'Tester',
    email: user.email,
    initialLoad: 10.129,
  }, { client });
  assert.strictEqual(calls, 1);
  assert.strictEqual(detailCalls, 1, 'create without PAN/CVV must call getCardDetails');
  assert.strictEqual(issued.card.pago_card_id, 'card_pago_1');
  assert.strictEqual(issued.card.provider, 'pago');
  assert.strictEqual(issued.card.status, 'active');
  assert.strictEqual(issued.card.last_four, '4242');
  assert.strictEqual(issued.card.product_code, 'us_493_visa_bin_v2');
  assert.strictEqual(String(issued.card.card_number || '').replace(/\D/g, ''), '4111111111114242', 'PAN from Get Card JSON is stored');
  assert.strictEqual(issued.card.cvv, '123');
  const meta = JSON.parse(issued.card.metadata || '{}');
  assert.strictEqual(meta.card_pan_url, 'https://secure.pagocards.example/embed/card_pago_1');
  assert.strictEqual(issued.card.exp_date, '12/30');
  assert.strictEqual(issued.card.expiry_month, '12');
  assert.strictEqual(issued.card.expiry_year, '30');
  assert.strictEqual(Number(issued.card.balance_display_usd), 10);
  const { quoteCardIssuanceCheckout } = require('../src/constants/cardIssuanceFees');
  const { getCardPricingSettings } = require('../src/services/settingsService');
  const issueQuote = quoteCardIssuanceCheckout({
    initialLoadUsd: 10.13,
    settings: await getCardPricingSettings(),
  });
  assert.ok(issueQuote.card_issuance_fee_usd > 0, 'default issuing fee is charged');
  assert.strictEqual(issued.debited_usdt, issueQuote.total_usd);
  assert.strictEqual(issued.pricing.initial_load_usd, 10.13);
  const afterIssue = Math.round((100 - issueQuote.total_usd) * 100) / 100;
  assert.strictEqual(await balanceOf(user.id), afterIssue);

  const userFail = await User.create({
    name: 'Pago Fail',
    phone: `8${String(stamp).slice(-9)}`,
    email: `pago-fail-${stamp}@gmail.com`,
    pinHash: null,
  });
  await db.run('UPDATE users SET balance_usdt = 100 WHERE id = ?', userFail.id);

  const failing = {
    async createVirtualCard() {
      const err = new Error('provider down');
      err.code = 'PAGO_REQUEST_FAILED';
      err.status = 400;
      throw err;
    },
  };
  await assert.rejects(
    () => issuePagoCardForUser({
      userId: userFail.id,
      productCode: '536_master',
      firstName: 'Pago',
      lastName: 'Tester',
      email: userFail.email,
      initialLoad: 10,
    }, { client: failing }),
    (err) => err.code === 'PAGO_REQUEST_FAILED'
  );
  assert.strictEqual(await balanceOf(userFail.id), 100, 'failed issue refunds the wallet');

  await assert.rejects(
    () => issuePagoCardForUser({
      userId: userFail.id,
      productCode: 'us_493_visa_atm',
      firstName: 'Pago',
      lastName: 'Tester',
      email: userFail.email,
      initialLoad: 10,
    }, { client }),
    (err) => err.code === 'VALIDATION_ERROR'
  );
  assert.strictEqual(await balanceOf(userFail.id), 100, 'rejected ATM load does not debit');

  const topped = await topUpPagoCard({
    userId: user.id,
    localCardId: issued.card.id,
    amountUsd: 10,
  }, { client });
  assert.strictEqual(topped.funded_usd, 10);
  assert.ok(topped.debited_usdt >= 10);
  assert.strictEqual(topped.transaction_id, 'txn_pago_1');
  assert.strictEqual(Number(topped.card.balance_display_usd), 15);
  assert.strictEqual(await balanceOf(user.id), Math.round((afterIssue - topped.debited_usdt) * 100) / 100);

  // Missing Pago columns (prod Turso drift) must be repaired by the ensure patch.
  const { ensurePagoCardColumns, PAGO_CARD_COLUMNS } = require('../migrations/patches/ensurePagoCardColumns');
  const { columnExists, tableExists } = require('../migrations/runner');
  await db.exec('DROP VIEW IF EXISTS active_cards');
  await db.exec('DROP TABLE cards_v2');
  await db.exec(`
    CREATE TABLE cards_v2 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      card_number TEXT NOT NULL,
      exp_date TEXT NOT NULL,
      cvv TEXT NOT NULL,
      card_holder_name TEXT NOT NULL,
      card_type TEXT DEFAULT 'virtual',
      currency TEXT DEFAULT 'USD',
      status TEXT DEFAULT 'pending',
      is_primary INTEGER DEFAULT 0,
      issued_by_admin_id INTEGER,
      admin_notes TEXT,
      daily_limit_usd REAL,
      metadata TEXT,
      activated_at TEXT,
      cancelled_at TEXT,
      suspended_at TEXT,
      status_reason TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
  assert.strictEqual(await columnExists(db, 'cards_v2', 'pago_card_id'), false);
  await ensurePagoCardColumns(db, columnExists, tableExists);
  for (const [name] of PAGO_CARD_COLUMNS) {
    assert.ok(await columnExists(db, 'cards_v2', name), `ensure adds cards_v2.${name}`);
  }

  const repairedClient = {
    async createVirtualCard() {
      return sampleCard({
        card_id: 'card_pago_repaired',
        card_number: '4937241043245430',
        cvv: '298',
        status: 'normal',
      });
    },
    async getCardDetails() {
      throw new Error('should not be called when PAN/CVV already present');
    },
  };
  const userRepair = await User.create({
    name: 'Pago Repair',
    phone: `7${String(stamp).slice(-9)}`,
    email: `pago-repair-${stamp}@gmail.com`,
    pinHash: null,
  });
  await db.run('UPDATE users SET balance_usdt = 100 WHERE id = ?', userRepair.id);
  const repaired = await issuePagoCardForUser({
    userId: userRepair.id,
    productCode: 'us_404_visa_bin',
    firstName: 'Pago',
    lastName: 'Tester',
    email: userRepair.email,
    initialLoad: 10,
  }, { client: repairedClient });
  assert.strictEqual(repaired.card.pago_card_id, 'card_pago_repaired');
  assert.strictEqual(repaired.card.status, 'active', 'Pago status normal maps to active');
  assert.strictEqual(String(repaired.card.card_number || '').replace(/\D/g, ''), '4937241043245430');
  assert.strictEqual(repaired.card.cvv, '298');
  assert.strictEqual(Number(repaired.card.balance_display_usd), 10);

  const iframeRepairedClient = {
    async createVirtualCard() {
      return sampleCard({
        card_id: 'card_pago_iframe',
        card_pan_url: 'https://secure.pagocards.example/embed/card_pago_iframe',
        card_number: null,
        cvv: null,
        status: 'normal',
      });
    },
    async getCardDetails() {
      return sampleCard({
        card_id: 'card_pago_iframe',
        card_pan_url: 'https://secure.pagocards.example/embed/card_pago_iframe',
        card_number: '4111111111114242',
        cvv: '123',
        status: 'normal',
      });
    },
  };
  const userIframe = await User.create({
    name: 'Pago Iframe',
    phone: `6${String(stamp).slice(-9)}`,
    email: `pago-iframe-${stamp}@gmail.com`,
    pinHash: null,
  });
  await db.run('UPDATE users SET balance_usdt = 100 WHERE id = ?', userIframe.id);
  const iframeRepaired = await issuePagoCardForUser({
    userId: userIframe.id,
    productCode: 'us_404_visa_bin',
    firstName: 'Pago',
    lastName: 'Tester',
    email: userIframe.email,
    initialLoad: 10,
  }, { client: iframeRepairedClient });
  assert.strictEqual(iframeRepaired.card.pago_card_id, 'card_pago_iframe');
  assert.strictEqual(iframeRepaired.card.status, 'active', 'Pago status normal maps to active');
  assert.strictEqual(String(iframeRepaired.card.card_number || '').replace(/\D/g, '').length >= 12, true);
  assert.strictEqual(iframeRepaired.card.cvv, '123');
  const iframeMeta = JSON.parse(iframeRepaired.card.metadata || '{}');
  assert.ok(iframeMeta.card_pan_url);
  assert.strictEqual(Number(iframeRepaired.card.balance_display_usd), 10);

  console.log('pago card issue checks passed');
}

run()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try { await closeDb(); } catch (_) { /* ignore */ }
  });
