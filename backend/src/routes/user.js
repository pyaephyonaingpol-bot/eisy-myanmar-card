const express = require('express');
const { getDb } = require('../db');
const { requireAuth, requireSensitive } = require('../middleware/auth');
const Card = require('../models/Card');
const User = require('../models/User');
const TransactionLog = require('../models/TransactionLog');
const DepositRequest = require('../models/DepositRequest');
const { enrichDeposit } = require('../services/depositEnrichment');
const {
  getUsdtDepositSettings,
  parseRecordMetadata,
} = require('../services/settingsService');
const CardReloadRequest = require('../models/CardReloadRequest');
const { walletPayload, formatUsdt, migrateLegacyUsdToMmk } = require('../services/walletService');
const { overlayWalletPayloadFromSupabase } = require('../services/supabaseWalletReadService');
const { ensureSupabaseUserWalletInBackground } = require('../services/supabaseSyncService');
const { mapPublicUser, updateUserProfile } = require('../services/profileService');
const {
  isPendingCardRecord,
  normalizeCardStatus,
  displayStatusLabel,
  isCardReloadAllowed,
  isCardVisibleInUserList,
} = require('../constants/cardStatuses');
const {
  readCardPanUrlFromSources,
  usesPagoPanIframe,
} = require('../services/pagoPanView');
const { logCardTimeout } = require('../services/cardTimeoutLog');

const router = express.Router();

/**
 * Answer a card read before the platform gateway can emit an HTML 504.
 * `body` is a function so a local row loaded during the request can be included.
 */
function armCardReadDeadline(res, { route, upstream, budgetMs, body }) {
  const started = Date.now();
  let open = true;
  const timer = setTimeout(() => {
    if (!open || res.headersSent) return;
    open = false;
    logCardTimeout({
      route,
      upstream,
      durationMs: Date.now() - started,
      code: 'CARD_ROUTE_DEADLINE',
      status: 200,
    });
    res.status(200).json(typeof body === 'function' ? body() : body);
  }, budgetMs);
  return {
    end() {
      open = false;
      clearTimeout(timer);
    },
  };
}

function resolveClientCardStatus(c) {
  if (isPendingCardRecord(c)) return 'pending';
  return normalizeCardStatus(c?.status);
}

function mapCardForClient(c) {
  let metadata = {};
  try { metadata = c.metadata ? JSON.parse(c.metadata) : {}; } catch (_) {}

  const pending = isPendingCardRecord(c);
  const status = resolveClientCardStatus(c);
  const providerHint = c.pago_card_id || metadata.pago_card_id || c.provider === 'pago' || metadata.provider === 'pago'
    ? 'pago'
    : null;
  const cardPanUrl = readCardPanUrlFromSources(c, metadata);
  const panIframe = !pending && usesPagoPanIframe({
    provider: providerHint || c.provider || metadata.provider,
    product_code: c.product_code || metadata.product_code,
    card_pan_url: cardPanUrl,
    metadata,
  });
  const digits = pending ? '' : String(c.card_number || '').replace(/\s/g, '');
  const storedLast4 = String(c.last_four || '').replace(/\D/g, '').slice(-4);
  const last4 = storedLast4 || (digits.length >= 4 ? digits.slice(-4) : '????');

  return {
    id: c.id,
    card_number: pending ? null : c.card_number,
    exp_date: pending ? null : c.exp_date,
    cvv: pending ? null : c.cvv,
    card_pan_url: panIframe ? (cardPanUrl || null) : null,
    pan_view: panIframe ? 'iframe' : 'legacy',
    pan_url_ready: panIframe ? Boolean(cardPanUrl) : false,
    card_holder_name: c.card_holder_name,
    status,
    display_status: displayStatusLabel(status),
    status_reason: c.status_reason || null,
    request_status: metadata.request_status || (pending ? 'pending_approval' : 'approved'),
    is_primary: Boolean(c.is_primary),
    balance_usd: c.balance_display_usd ?? metadata.balance_usd ?? null,
    balance_display_usd: c.balance_display_usd ?? metadata.balance_usd ?? null,
    expiry_month: pending ? null : (c.expiry_month || null),
    expiry_year: pending ? null : (c.expiry_year || null),
    pago_card_id: c.pago_card_id || metadata.pago_card_id || null,
    product_code: c.product_code || metadata.product_code || null,
    brand: c.brand || metadata.brand || null,
    pago_status: c.pago_status || metadata.pago_status || null,
    currency: c.balance_currency || c.currency || 'USD',
    provider: (() => {
      if (c.pago_card_id || metadata.pago_card_id || c.provider === 'pago' || metadata.provider === 'pago') {
        return 'pago';
      }
      const p = String(metadata.provider || c.provider || '').toLowerCase();
      if (!p || p === 'bitnob' || p === 'bitnod' || p === 'standard') return null;
      return 'legacy';
    })(),
    card_flow: metadata.card_flow || null,
    funding_wallet: metadata.wallet_type || metadata.payment_method || null,
    created_at: c.created_at,
    activated_at: metadata.activated_at || c.activated_at || null,
    monthly_fee_usd: (c.product_code || metadata.product_code) === 'us_404_visa_bin' ? 2 : null,
    monthly_fee_source: (c.product_code || metadata.product_code) === 'us_404_visa_bin' ? 'card_balance' : null,
    freeze_reason: metadata.freeze_reason || null,
    label: pending ? 'Pending request' : `Card •••• ${last4}${c.is_primary ? ' (Primary)' : ''}`,
    last4,
  };
}

async function getUserCardsPayload(userId) {
  const db = getDb();
  const allV2 = await Card.findByUserId(userId);
  let cards = allV2.filter(isCardVisibleInUserList);

  // Legacy `cards` table is only for users who never received a cards_v2 row.
  // Do not resurrect a legacy card when cards_v2 rows exist but are hidden/terminated.
  if (!cards.length) {
    const countRow = await db.get(
      'SELECT COUNT(*) AS c FROM cards_v2 WHERE user_id = ?',
      userId
    );
    const hasV2Rows = Number(countRow?.c || 0) > 0;
    if (!hasV2Rows) {
      const legacy = await db.get('SELECT * FROM cards WHERE user_id = ?', userId);
      if (legacy) {
        const legacyCard = {
          ...legacy,
          status: 'active',
          is_primary: 1,
          metadata: null,
        };
        if (isCardVisibleInUserList(legacyCard)) {
          cards = [legacyCard];
        }
      }
    }
  }

  const mapped = cards.map(mapCardForClient);
  const primaryIdx = mapped.findIndex((c) => c.is_primary);
  const activeIdx = primaryIdx >= 0 ? primaryIdx : 0;

  return { cards: mapped, active_index: activeIdx };
}

function setCardsNoStore(res) {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
}

router.get('/cards', requireAuth, requireSensitive, async (req, res) => {
  const deadline = armCardReadDeadline(res, {
    route: 'GET /api/user/cards',
    upstream: 'turso:cards_v2',
    budgetMs: 12000,
    body: () => ({
      success: true,
      cards: null,
      card: null,
      keep_cache: true,
      timed_out: true,
      provider_timed_out: true,
      sync_deferred: false,
      code: 'CARD_READ_TIMEOUT',
      message: 'Showing saved cards.',
    }),
  });
  try {
    setCardsNoStore(res);
    const user = await User.findById(req.user.id);
    const wantSync = String(req.query?.sync || req.query?.reconcile || '').trim() === '1'
      || String(req.query?.sync || '').toLowerCase() === 'true';

    // Local freeze only — no Pagocards call on the list path.
    try {
      const { markLocalMonthlyFeeFreezes } = require('../services/pagoCardService');
      await markLocalMonthlyFeeFreezes(req.user.id);
    } catch (err) {
      console.warn('[user/cards] monthly fee mark skipped:', err.code || err.message);
    }

    // Always return local Turso rows first — never block login paint on Pagocards.
    let payload = await getUserCardsPayload(req.user.id);
    let providerTimedOut = false;
    let syncDeferred = false;
    // Optional ?sync=1 uses a soft budget; leftover Pago work continues in background.
    if (wantSync) {
      try {
        const {
          syncPagoCardsForUser,
          withCardApiSoftBudget,
          CARD_SYNC_BUDGET_MS,
        } = require('../services/pagoCardService');
        const synced = await withCardApiSoftBudget(
          syncPagoCardsForUser(req.user.id, {}),
          CARD_SYNC_BUDGET_MS,
          'Card fetch'
        );
        providerTimedOut = Boolean(synced?.timed_out);
        syncDeferred = Boolean(synced?.deferred);
        if (!syncDeferred) {
          payload = await getUserCardsPayload(req.user.id);
        }
      } catch (err) {
        const { isCardTimeoutError } = require('../services/pagoCardService');
        if (isCardTimeoutError(err)) providerTimedOut = true;
        logCardTimeout({
          route: 'GET /api/user/cards',
          upstream: 'pagocards:/api/v1/cards/getallcards',
          durationMs: null,
          code: err.code || 'CARD_REQUEST_TIMEOUT',
          status: 200,
        });
        console.warn('[user/cards] pago sync skipped:', err.code || err.message);
      }
    }

    if (res.headersSent) return;
    // Always 200 — empty list is a valid state (new users / post-request).
    // Returning 404 here made the dashboard wipe cards and look "broken".
    res.json({
      user: { id: user.id, name: user.name },
      ...payload,
      card: payload.cards.length ? payload.cards[payload.active_index] : null,
      provider_timed_out: providerTimedOut,
      sync_deferred: syncDeferred,
    });
  } catch (err) {
    if (res.headersSent) return;
    const { isCardTimeoutError } = require('../services/pagoCardService');
    if (isCardTimeoutError(err)) {
      logCardTimeout({
        route: 'GET /api/user/cards',
        upstream: 'turso:cards_v2',
        durationMs: null,
        code: err.code || 'CARD_REQUEST_TIMEOUT',
        status: 200,
      });
      return res.json({
        success: true,
        cards: null,
        card: null,
        keep_cache: true,
        timed_out: true,
        code: 'CARD_READ_TIMEOUT',
        message: 'Showing saved cards.',
      });
    }
    console.error('[user/cards]', err);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    deadline.end();
  }
});

/**
 * Soft-remove a card from My Cards (hide from list / cancel pending request).
 * Does not hard-delete ledger or reload history.
 */
router.post('/cards/:id/remove', requireAuth, requireSensitive, async (req, res) => {
  try {
    const cardId = parseInt(req.params.id, 10);
    if (!Number.isFinite(cardId) || cardId <= 0) {
      return res.status(400).json({ error: 'Invalid card id', code: 'INVALID_CARD_ID' });
    }

    const existing = await Card.findById(cardId);
    if (!existing || Number(existing.user_id) !== Number(req.user.id)) {
      return res.status(404).json({ error: 'Card not found', code: 'CARD_NOT_FOUND' });
    }

    const removed = await Card.removeFromUserList(cardId, req.user.id, {
      reason: req.body?.reason || 'Removed by user',
    });
    if (!removed) {
      return res.status(404).json({ error: 'Card not found', code: 'CARD_NOT_FOUND' });
    }

    await TransactionLog.create({
      userId: req.user.id,
      type: 'card_cancelled',
      description: `Card removed from My Cards (id ${cardId})`,
      referenceType: 'card',
      referenceId: cardId,
      metadata: { card_id: cardId, soft_remove: true },
      createdBy: 'user',
    }).catch((err) => console.warn('[user/cards/remove] log skipped:', err.message));

    const payload = await getUserCardsPayload(req.user.id);
    res.json({
      success: true,
      message: 'Card removed from My Cards',
      removed_card_id: cardId,
      ...payload,
    });
  } catch (err) {
    console.error('[user/cards/remove]', err);
    res.status(500).json({ error: err.message || 'Failed to remove card' });
  }
});

router.get('/pricing', requireAuth, async (_req, res) => {
  try {
    const { getPublicRatesAndFees } = require('../services/settingsService');
    const payload = await getPublicRatesAndFees();
    res.json({ success: true, ...payload });
  } catch (err) {
    console.error('[user/pricing]', err.message);
    res.status(500).json({ error: 'Could not load rates and fees', code: 'RATES_FEES_FAILED' });
  }
});

router.get('/me', requireAuth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    res.json({
      user: {
        ...mapPublicUser(user),
        has_pin: Boolean(user.pin_hash),
        has_password: Boolean(user.password_hash),
        biometrics_enabled: Boolean(user.biometrics_enabled),
        kyc_status: (user.kyc_status || 'UNVERIFIED').toUpperCase(),
        is_kyc_verified: (user.kyc_status || '').toUpperCase() === 'VERIFIED',
      },
    });
  } catch (err) {
    console.error('[user/me]', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.patch('/profile', requireAuth, async (req, res) => {
  try {
    const { name, phone } = req.body || {};
    if (name == null && phone === undefined) {
      return res.status(400).json({
        success: false,
        error: 'Provide name and/or phone to update',
        code: 'PROFILE_NOTHING_TO_UPDATE',
      });
    }

    const user = await updateUserProfile(req.user.id, { name, phone });
    res.json({
      success: true,
      message: 'Profile updated',
      user,
    });
  } catch (err) {
    console.error('[user/profile PATCH]', err);
    const status = err.code === 'PHONE_ALREADY_REGISTERED'
      || err.code === 'INVALID_PHONE'
      || err.code === 'INVALID_NAME'
      ? 400
      : 500;
    res.status(status).json({
      success: false,
      error: err.message || 'Failed to update profile',
      code: err.code || 'PROFILE_UPDATE_FAILED',
    });
  }
});

router.get('/wallet/deposit-addresses', requireAuth, async (req, res) => {
  try {
    const settings = await getUsdtDepositSettings();
    const { isTronDepositEnabled } = require('../services/securityFlags');
    let trc20Address = settings.usdt_trc20_address;
    let trc20Source = 'shared';
    if (isTronDepositEnabled()) {
      try {
        const { generateUserDepositAddress } = require('../services/tronWalletService');
        const assigned = await generateUserDepositAddress(req.user.id);
        if (assigned?.address) {
          trc20Address = assigned.address;
          trc20Source = assigned.source || 'hd';
          const { scanUserHdDepositsBestEffort } = require('../services/hdDepositCreditService');
          await scanUserHdDepositsBestEffort(req.user.id);
        }
      } catch (err) {
        console.warn('[user/wallet/deposit-addresses] HD resolve skipped:', err.message);
      }
    }
    res.json({
      usdt_trc20_address: trc20Address,
      minimum_usdt_deposit: settings.minimum_usdt_deposit,
      trc20_address_source: trc20Source,
      deposit_provider: 'tron-hd',
      networks: [
        { id: 'TRC20', label: 'TRC20 (Tron)', address: trc20Address, source: trc20Source },
      ],
    });
  } catch (err) {
    console.error('[user/wallet/deposit-addresses]', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/wallet', requireAuth, requireSensitive, async (req, res) => {
  try {
    // Balance checks must never be served from HTTP/CDN caches.
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.set('Pragma', 'no-cache');

    let user = await User.findById(req.user.id);
    let legacyMigration = { migrated: false };
    // Skip migrate work for the common case (legacy USD already cleared).
    if (Number(user?.balance ?? 0) > 0.001) {
      legacyMigration = await migrateLegacyUsdToMmk(req.user.id);
      user = await User.findById(req.user.id);
    }

    // Mirror ensure is non-blocking — balances come from Turso (+ cached overlay).
    ensureSupabaseUserWalletInBackground(req.user.id);

    // ?fast=1 paints the saved balance without waiting on TronGrid.
    // Non-fast still credits HD deposits, but never blocks the response longer
    // than WALLET_HD_SCAN_BUDGET_MS — TronGrid hangs must not surface as
    // client "Balance timed out".
    const fast = req.query.fast === '1' || req.query.fast === 'true';
    // Keep under typical client budgets so /wallet returns before SPA AbortController fires.
    const WALLET_HD_SCAN_BUDGET_MS = Math.max(
      1000,
      parseInt(process.env.WALLET_HD_SCAN_BUDGET_MS || '2500', 10) || 2500
    );
    let hdScan = { skipped: true, reason: fast ? 'fast' : 'not_run', credited: 0 };
    if (!fast) {
      const { scanUserHdDepositsBestEffort } = require('../services/hdDepositCreditService');
      const scanPromise = scanUserHdDepositsBestEffort(req.user.id);
      hdScan = await Promise.race([
        scanPromise,
        new Promise((resolve) => {
          setTimeout(
            () => resolve({ skipped: true, reason: 'budget', credited: 0 }),
            WALLET_HD_SCAN_BUDGET_MS
          );
        }),
      ]);
      // Keep scanning in the background if the budget elapsed first.
      if (hdScan?.reason === 'budget') {
        scanPromise
          .then((result) => {
            if (Number(result?.credited) > 0) {
              console.info(
                `[user/wallet] background HD scan credited ${result.credited} for user ${req.user.id}`
              );
            }
          })
          .catch((err) => {
            console.warn('[user/wallet] background HD scan failed:', err.message);
          });
      } else if (hdScan && Number(hdScan.credited) > 0) {
        user = await User.findById(req.user.id);
      }
    }

    const localPayload = {
      ...walletPayload(user),
      email: user.email || req.user.email,
      updated_at: user.updated_at || null,
      source: 'turso',
    };
    // Prefer Turso for instant home balances after login. Use ?fresh=1 to force a
    // Supabase Table Editor re-read (still honors the short read timeout + row cache).
    const fresh = req.query.fresh === '1' || req.query.fresh === 'true';
    let balances = localPayload;
    if (fresh) {
      balances = await overlayWalletPayloadFromSupabase(req.user.id, {
        ...localPayload,
        fresh: true,
      });
    } else {
      // Warm Supabase cache in the background — do not block login hydration.
      try {
        const { fetchFreshUserWalletRow } = require('../services/supabaseWalletReadService');
        fetchFreshUserWalletRow(req.user.id, { email: localPayload.email }).catch(() => {});
      } catch (_) { /* ignore */ }
    }
    res.json({
      user_id: user.id,
      ...balances,
      balance: balances.balance_mmk ?? user.balance_mmk ?? 0,
      currency: 'MMK',
      legacy_migration: legacyMigration.migrated ? legacyMigration : null,
      scan_deferred: Boolean(fast),
      hd_scan: hdScan?.reason || (Number(hdScan?.credited) > 0 ? 'credited' : 'checked'),
    });
  } catch (err) {
    console.error('[user/wallet]', err);
    try {
      const { captureError } = require('../services/errorMonitor');
      captureError(err, {
        source: 'user/wallet',
        path: '/api/user/wallet',
        userId: req.user?.id,
        severity: 'high',
      });
    } catch (_) { /* ignore */ }
    res.status(500).json({ error: 'Internal server error', code: 'WALLET_INTERNAL_ERROR' });
  }
});

router.get('/card', requireAuth, requireSensitive, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    const payload = await getUserCardsPayload(req.user.id);

    if (!payload.cards.length) {
      return res.status(404).json({ error: 'No card issued for this user', cards: [] });
    }

    res.json({
      user: { id: user.id, name: user.name },
      card: payload.cards[payload.active_index],
      cards: payload.cards,
      active_index: payload.active_index,
    });
  } catch (err) {
    console.error('[user/card]', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

function sendPagoError(res, err, fallback) {
  const { isCardTimeoutError } = require('../services/pagoCardService');
  const timedOut = isCardTimeoutError(err);
  const code = String(err.code || '');
  let status = err.status || 500;
  if (code === 'INSUFFICIENT_USDT_BALANCE' || code === 'INVALID_CLIENT_INTENT') status = 400;
  else if (
    code === 'CARD_LIMIT_REACHED'
    || code === 'RATE_LIMITED'
    || code === 'CARD_ISSUE_COOLDOWN'
    || code === 'CARD_ISSUE_DAILY_LIMIT'
    || code === 'CARD_ISSUE_USER_RATE_LIMITED'
    || code === 'CARD_ISSUE_IP_RATE_LIMITED'
  ) status = 429;
  else if (
    code === 'ACCOUNT_BLOCKED'
    || code === 'GMAIL_ONLY_REQUIRED'
    || code === 'CARD_ISSUE_CONFIRM_REQUIRED'
    || code === 'CARD_ISSUE_CONFIRM_INVALID'
    || code === 'BOT_CHALLENGE_FAILED'
  ) status = 403;
  else if (timedOut) status = 504;
  res.status(status).json({
    success: false,
    error: err.message || fallback,
    code: timedOut ? (err.code || 'CARD_REQUEST_TIMEOUT') : (err.code || 'PAGO_ERROR'),
    pago_card_id: err.pago_card_id || undefined,
    detail: err.detail || undefined,
    retry_after_ms: err.retry_after_ms || undefined,
  });
}

const {
  createCardIssueRateLimiter,
  createCardIssueIpRateLimiter,
  createCardApiRateLimiter,
  createMoneyMutationRateLimiter,
} = require('../middleware/security');
const cardIssueLimiter = createCardIssueRateLimiter();
const cardIssueIpLimiter = createCardIssueIpRateLimiter();
const cardApiLimiter = createCardApiRateLimiter();
const moneyMutationLimiter = createMoneyMutationRateLimiter();

/**
 * Sliding-window guard on /cards* and /card* (includes legacy /card/reload).
 * Money mutations under usdt-wallet also get the dedicated money limiter.
 */
router.use((req, res, next) => {
  const p = String(req.path || '');
  if (p.startsWith('/usdt-wallet')) {
    return moneyMutationLimiter(req, res, next);
  }
  if (!(p.startsWith('/cards') || p.startsWith('/card'))) return next();
  // Card money paths: apply both card-api and money limiters.
  return cardApiLimiter(req, res, (err) => {
    if (err) return next(err);
    const method = String(req.method || '').toUpperCase();
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return next();
    return moneyMutationLimiter(req, res, next);
  });
});

/**
 * Step 1 of human confirm: issue a short-lived confirm_token after PIN unlock.
 * Bots that POST /cards/request directly without this token are rejected.
 */
router.post(
  '/cards/request/challenge',
  requireAuth,
  requireSensitive,
  async (req, res) => {
    try {
      setCardsNoStore(res);
      if (!req.user?.id) {
        return res.status(401).json({ error: 'Authentication required', code: 'AUTH_REQUIRED' });
      }
      const {
        assertCardIssueDailyLimit,
        createCardIssueConfirmToken,
        CONFIRM_ACK,
      } = require('../services/cardIssueAbuseService');
      await assertCardIssueDailyLimit(req.user.id);
      const challenge = createCardIssueConfirmToken(req.user.id);
      return res.json({
        success: true,
        confirm_token: challenge.confirm_token,
        confirm_ack: CONFIRM_ACK,
        expires_at: challenge.expires_at,
        expires_in_ms: challenge.expires_in_ms,
        message: 'Confirm you want to issue a virtual card, then submit with confirm_token.',
      });
    } catch (err) {
      console.error('[user/cards/request/challenge]', err.code || err.message);
      sendPagoError(res, err, 'Failed to start card request confirmation');
    }
  }
);

router.post(
  '/cards/request',
  requireAuth,
  requireSensitive,
  cardIssueIpLimiter,
  cardIssueLimiter,
  async (req, res) => {
    const deadline = armCardReadDeadline(res, {
      route: 'POST /api/user/cards/request',
      upstream: 'pagocards:/api/v1/cards',
      budgetMs: 24000,
      body: () => ({
        success: false,
        timed_out: true,
        reconcile: true,
        code: 'CARD_REQUEST_TIMEOUT',
        error: 'Card creation timed out. Please try again.',
      }),
    });
    try {
      setCardsNoStore(res);
      if (!req.user?.id) {
        return res.status(401).json({ error: 'Authentication required', code: 'AUTH_REQUIRED' });
      }
      const {
        assertCardIssueBotChallenge,
        recordCardIssueAbuseStrike,
      } = require('../services/cardIssueAbuseService');
      const { getRequestIp } = require('../middleware/ipBlocklist');
      try {
        assertCardIssueBotChallenge(req.body || {}, req.user.id);
      } catch (challengeErr) {
        if (
          challengeErr.code === 'CARD_ISSUE_CONFIRM_INVALID'
          || challengeErr.code === 'CARD_ISSUE_CONFIRM_REQUIRED'
          || challengeErr.code === 'BOT_CHALLENGE_FAILED'
        ) {
          const abuse = await recordCardIssueAbuseStrike(req.user.id, {
            reason: challengeErr.code || 'bot_challenge_failed',
            ip: getRequestIp(req) || req.ip || null,
            path: String(req.originalUrl || req.url || ''),
            email: req.user.email || null,
          });
          if (abuse.blocked) {
            return res.status(403).json({
              error: 'Account suspended due to card request abuse.',
              code: 'ACCOUNT_BLOCKED',
            });
          }
        }
        throw challengeErr;
      }
      const {
        issuePagoCardForUser,
        PAGO_PRODUCTS,
        DEFAULT_ISSUE_PRODUCT,
        withCardApiTimeout,
        CARD_CREATE_ROUTE_TIMEOUT_MS,
      } = require('../services/pagoCardService');
      const result = await withCardApiTimeout(issuePagoCardForUser({
        userId: req.user.id,
        productCode: DEFAULT_ISSUE_PRODUCT,
        firstName: req.body?.first_name,
        lastName: req.body?.last_name,
        email: req.user.email,
        initialLoad: req.body?.initial_load,
      }), CARD_CREATE_ROUTE_TIMEOUT_MS, 'Card creation');
      console.info('[security] card_issued', JSON.stringify({
        user_id: req.user.id,
        local_card_id: result.card?.id || null,
        pago_card_id: result.card?.pago_card_id || null,
        ip: getRequestIp(req) || req.ip || null,
        at: new Date().toISOString(),
      }));
      const payload = await getUserCardsPayload(req.user.id);
      const card = payload.cards.find((item) => Number(item.id) === Number(result.card?.id)) || null;
      res.status(201).json({
        success: true,
        message: 'Your virtual card is ready.',
        products: PAGO_PRODUCTS,
        debited_usdt: result.debited_usdt,
        pricing: result.pricing || null,
        card,
        ...payload,
      });
    } catch (err) {
      if (
        err.code === 'CARD_ISSUE_DAILY_LIMIT'
        || err.code === 'CARD_ISSUE_COOLDOWN'
        || err._cardIssueDailyLimit
        || err._cardIssueCooldown
      ) {
        try {
          const { recordCardIssueAbuseStrike } = require('../services/cardIssueAbuseService');
          const { getRequestIp } = require('../middleware/ipBlocklist');
          const abuse = await recordCardIssueAbuseStrike(req.user?.id, {
            reason: 'card_issue_daily_limit_bypass_attempt',
            ip: getRequestIp(req) || req.ip || null,
            path: String(req.originalUrl || req.url || ''),
            email: req.user?.email || null,
          });
          if (abuse.blocked) {
            return res.status(403).json({
              error: 'Account suspended due to card request abuse.',
              code: 'ACCOUNT_BLOCKED',
            });
          }
        } catch (strikeErr) {
          console.warn('[user/cards/request] cooldown strike skipped:', strikeErr.message);
        }
      }
      console.error('[user/cards/request]', err.code || err.message);
      if (!res.headersSent) sendPagoError(res, err, 'Failed to request a virtual card');
    } finally {
      deadline.end();
    }
  }
);

/**
 * Reconcile provider-issued Pago cards into local cards_v2.
 * Body may include pago_card_id to import one orphaned card by id.
 */
router.post('/cards/sync', requireAuth, requireSensitive, async (req, res) => {
  const deadline = armCardReadDeadline(res, {
    route: 'POST /api/user/cards/sync',
    upstream: 'pagocards:/api/v1/cards/getallcards',
    budgetMs: 22000,
    body: () => ({
      success: true,
      message: 'Card sync is still running in the background. Showing saved cards.',
      timed_out: true,
      deferred: true,
      keep_cache: true,
      imported: 0,
      updated: 0,
      cards: null,
      card: null,
    }),
  });
  try {
    setCardsNoStore(res);
    const background = req.body?.background === true
      || req.body?.async === true
      || String(req.query?.background || '').trim() === '1';
    const {
      syncPagoCardsForUser,
      withCardApiSoftBudget,
      CARD_SYNC_BUDGET_MS,
    } = require('../services/pagoCardService');

    // Local list is always available immediately for the SPA.
    let payload = await getUserCardsPayload(req.user.id);
    const pagoCardId = req.body?.pago_card_id || req.body?.card_id || null;

    // Pure background mode: acknowledge and reconcile without holding the HTTP request.
    if (background && !pagoCardId) {
      syncPagoCardsForUser(req.user.id, {})
        .then((result) => {
          if (Number(result?.imported) > 0 || Number(result?.updated) > 0) {
            console.info(
              `[user/cards/sync] background done user=${req.user.id} imported=${result.imported || 0} updated=${result.updated || 0}`
            );
          }
        })
        .catch((err) => {
          console.warn('[user/cards/sync] background failed:', err.code || err.message);
        });
      if (res.headersSent) return;
      return res.json({
        success: true,
        message: 'Card sync started in the background.',
        timed_out: false,
        deferred: true,
        imported: 0,
        updated: 0,
        ...payload,
        card: payload.cards.length ? payload.cards[payload.active_index] : null,
      });
    }

    const recover = req.body?.recover === true;
    const result = await withCardApiSoftBudget(
      syncPagoCardsForUser(req.user.id, { pagoCardId }),
      // Issue recovery waits long enough to import the provider card into cards_v2.
      // Ordinary list sync stays short so login is not held on Pagocards.
      recover || pagoCardId ? Math.max(CARD_SYNC_BUDGET_MS + 4000, 18000) : CARD_SYNC_BUDGET_MS,
      'Card sync'
    );

    if (!result?.deferred) {
      payload = await getUserCardsPayload(req.user.id);
    }

    const message = result.deferred
      ? 'Card sync is still running in the background. Showing saved cards.'
      : result.timed_out
        ? 'Card sync timed out. Showing cards saved so far.'
        : result.imported > 0
          ? `Imported ${result.imported} card${result.imported === 1 ? '' : 's'} from Pago Card.`
          : (result.updated > 0
            ? 'Card details refreshed from Pago Card.'
            : 'No new Pago cards to import.');
    if (res.headersSent) return;
    res.json({
      success: true,
      message,
      timed_out: Boolean(result.timed_out),
      deferred: Boolean(result.deferred),
      imported: result.imported || 0,
      updated: result.updated || 0,
      ...payload,
      card: payload.cards.length ? payload.cards[payload.active_index] : null,
    });
  } catch (err) {
    console.error('[user/cards/sync]', err.code || err.message);
    // Prefer local cards over a hard failure when the provider is slow/down.
    try {
      if (res.headersSent) return;
      const payload = await getUserCardsPayload(req.user.id);
      if (res.headersSent) return;
      return res.status(200).json({
        success: true,
        message: 'Card sync unavailable. Showing saved cards.',
        timed_out: true,
        deferred: false,
        imported: 0,
        updated: 0,
        provider_error: err.code || err.message,
        ...payload,
        card: payload.cards.length ? payload.cards[payload.active_index] : null,
      });
    } catch (fallbackErr) {
      if (res.headersSent) return;
      logCardTimeout({
        route: 'POST /api/user/cards/sync',
        upstream: 'turso:cards_v2',
        durationMs: null,
        code: fallbackErr.code || err.code || 'CARD_REQUEST_TIMEOUT',
        status: 200,
      });
      return res.status(200).json({
        success: true,
        message: 'Card sync unavailable. Showing saved cards.',
        timed_out: true,
        keep_cache: true,
        deferred: false,
        imported: 0,
        updated: 0,
        cards: null,
        card: null,
      });
    }
  } finally {
    deadline.end();
  }
});

router.get('/cards/products', requireAuth, (_req, res) => {
  const { PAGO_PRODUCTS } = require('../services/pagoCardService');
  res.json({ products: PAGO_PRODUCTS });
});

router.get('/cards/issue-pricing', requireAuth, requireSensitive, async (_req, res) => {
  try {
    const { getCardPricingSettings } = require('../services/settingsService');
    const { quoteCardIssuanceCheckout } = require('../constants/cardIssuanceFees');
    const settings = await getCardPricingSettings();
    const quote = quoteCardIssuanceCheckout({ initialLoadUsd: 0, settings });
    res.json({
      success: true,
      card_issuance_fee_usd: quote.card_issuance_fee_usd,
      card_processing_fee_usd: quote.card_processing_fee_usd,
      card_funding_fee_percent: quote.card_funding_fee_percent,
      fee_rule: 'total = issuing fee + processing fee + funding percent of starting balance + starting balance',
    });
  } catch (err) {
    console.error('[user/cards/issue-pricing]', err.message);
    res.status(500).json({ error: 'Could not load card issuing fees', code: 'ISSUE_PRICING_FAILED' });
  }
});

router.get('/cards/topup-pricing', requireAuth, requireSensitive, async (_req, res) => {
  try {
    const { getCardPricingSettings } = require('../services/settingsService');
    const settings = await getCardPricingSettings();
    res.json({
      success: true,
      minimum_usdt_reload: settings.minimum_usdt_reload,
      card_reload_fee_usd: settings.card_reload_fee_usd,
      card_reload_fee_percent: settings.card_reload_fee_percent,
      card_reload_fee_minimum_usd: settings.card_reload_fee_minimum_usd,
      fee_rule: 'fee = max(fixed + amount * percent/100, minimum)',
    });
  } catch (err) {
    console.error('[user/cards/topup-pricing]', err.message);
    res.status(500).json({ error: 'Could not load top-up pricing', code: 'TOPUP_PRICING_FAILED' });
  }
});

/** All recent 3DS codes across the user's Pago cards (must be before /cards/:id). */
router.get('/cards/3ds', requireAuth, requireSensitive, async (req, res) => {
  try {
    setCardsNoStore(res);
    const { listUser3dsEvents } = require('../services/pago3dsWebhookService');
    const events = await listUser3dsEvents(req.user.id, { limit: 30 });
    res.json({
      success: true,
      latest: events.find((item) => item.otp) || events[0] || null,
      events,
    });
  } catch (err) {
    console.error('[user/cards/3ds-list]', err.code || err.message);
    sendPagoError(res, err, 'Failed to load 3DS codes');
  }
});

router.post('/cards/3ds/:eventId/seen', requireAuth, requireSensitive, async (req, res) => {
  try {
    setCardsNoStore(res);
    const eventId = parseInt(req.params.eventId, 10);
    if (!Number.isFinite(eventId) || eventId <= 0) {
      return res.status(400).json({ error: 'Invalid event id', code: 'INVALID_EVENT_ID' });
    }
    const { markUser3dsSeen } = require('../services/pago3dsWebhookService');
    const event = await markUser3dsSeen(req.user.id, eventId);
    if (!event) return res.status(404).json({ error: 'Event not found', code: 'EVENT_NOT_FOUND' });
    res.json({ success: true, event });
  } catch (err) {
    console.error('[user/cards/3ds/seen]', err.code || err.message);
    sendPagoError(res, err, 'Failed to mark 3DS code seen');
  }
});

router.get('/cards/:id', requireAuth, requireSensitive, async (req, res) => {
  let localCard = null;
  const deadline = armCardReadDeadline(res, {
    route: 'GET /api/user/cards/:id',
    upstream: 'pagocards:/api/v1/cards/:id',
    budgetMs: 12000,
    body: () => ({
      success: true,
      timed_out: true,
      keep_cache: !localCard,
      card: localCard,
      cards: localCard ? [localCard] : null,
      code: 'CARD_READ_TIMEOUT',
      message: 'Showing saved card details.',
    }),
  });
  try {
    setCardsNoStore(res);
    const cardId = parseInt(req.params.id, 10);
    if (!Number.isFinite(cardId) || cardId <= 0) {
      return res.status(400).json({ error: 'Invalid card id', code: 'INVALID_CARD_ID' });
    }
    const row = await Card.findById(cardId);
    if (!row || Number(row.user_id) !== Number(req.user.id)) {
      return res.status(404).json({ error: 'Card not found', code: 'CARD_NOT_FOUND' });
    }
    localCard = mapCardForClient(row);
    let rowMeta = {};
    try { rowMeta = row?.metadata ? JSON.parse(row.metadata) : {}; } catch (_) { rowMeta = {}; }
    const panFromDbEarly = readCardPanUrlFromSources(row || {}, rowMeta);
    const forceRefresh = String(req.query?.refresh || '').trim() === '1';
    const iframeCard = usesPagoPanIframe({
      provider: row.provider || rowMeta.provider || 'pago',
      product_code: row.product_code || rowMeta.product_code,
      card_pan_url: panFromDbEarly,
      metadata: rowMeta,
    });
    const {
      refreshPagoCard,
      withCardApiTimeout,
      isCardTimeoutError,
      isCardProviderSoftError,
      cardSecretsReady,
      CARD_FETCH_TIMEOUT_MS,
    } = require('../services/pagoCardService');
    let timedOut = false;
    let providerUnavailable = false;
    let providerErrorCode = null;
    const shouldCallProvider = Boolean(row.pago_card_id) && (
      forceRefresh
      || iframeCard
      || !cardSecretsReady(row)
    );
    if (shouldCallProvider) {
      try {
        await withCardApiTimeout(
          refreshPagoCard(req.user.id, cardId, {
            timeoutMs: CARD_FETCH_TIMEOUT_MS,
            refreshAttempts: 1,
          }),
          CARD_FETCH_TIMEOUT_MS + 1500,
          'Card fetch',
          {
            route: 'GET /api/user/cards/:id',
            upstream: 'pagocards:/api/v1/cards/:id',
          }
        );
      } catch (err) {
        if (!isCardProviderSoftError(err)) throw err;
        timedOut = isCardTimeoutError(err);
        providerUnavailable = !timedOut;
        providerErrorCode = err.code
          || (timedOut
            ? 'CARD_REQUEST_TIMEOUT'
            : (/unable to retrieve card/i.test(String(err.message || ''))
              ? 'PAGO_CARD_RETRIEVE_FAILED'
              : 'PAGO_BAD_RESPONSE'));
        console.warn('[user/cards/detail] provider fetch soft-fail:', err.code || err.message);
      }
    }
    if (!res.headersSent) {
      try {
        const { settlePagoMonthlyFee } = require('../services/pagoCardService');
        const fresh = await Card.findById(cardId);
        if (fresh) await settlePagoMonthlyFee(fresh, { timeoutMs: 4000 });
      } catch (err) {
        console.warn('[user/cards/detail] monthly fee skipped:', err.code || err.message);
      }
    }
    const payload = await getUserCardsPayload(req.user.id);
    let card = payload.cards.find((item) => Number(item.id) === cardId);
    if (!card) return res.status(404).json({ error: 'Card not found', code: 'CARD_NOT_FOUND' });
    const rowAfter = await Card.findById(cardId) || row;
    let metaAfter = rowMeta;
    try { metaAfter = rowAfter?.metadata ? JSON.parse(rowAfter.metadata) : {}; } catch (_) { metaAfter = rowMeta; }
    const panFromDb = readCardPanUrlFromSources(rowAfter || {}, metaAfter) || panFromDbEarly;
    const secretsReady = cardSecretsReady(rowAfter) || cardSecretsReady(card);
    if (panFromDb && usesPagoPanIframe({
      provider: rowAfter.provider || metaAfter.provider || 'pago',
      product_code: rowAfter.product_code || metaAfter.product_code,
      card_pan_url: panFromDb,
      metadata: metaAfter,
    })) {
      card = {
        ...card,
        card_pan_url: panFromDb,
        pan_view: 'iframe',
        pan_url_ready: true,
        secrets_ready: secretsReady,
      };
      payload.cards = payload.cards.map((item) => (
        Number(item.id) === cardId
          ? {
            ...item,
            card_pan_url: panFromDb,
            pan_view: 'iframe',
            pan_url_ready: true,
            secrets_ready: secretsReady,
          }
          : item
      ));
    } else if (usesPagoPanIframe({
      provider: card.provider,
      product_code: card.product_code,
      card_pan_url: card.card_pan_url,
    })) {
      card = { ...card, pan_url_ready: false, secrets_ready: secretsReady };
    } else {
      card = { ...card, secrets_ready: secretsReady };
    }
    if (res.headersSent) return;
    res.json({
      card,
      ...payload,
      timed_out: timedOut,
      provider_unavailable: providerUnavailable,
      provider_error_code: providerErrorCode,
      secrets_ready: secretsReady,
      pan_url_ready: Boolean(
        panFromDb && usesPagoPanIframe({
          provider: card.provider,
          product_code: card.product_code,
          card_pan_url: panFromDb,
        })
      ),
    });
  } catch (err) {
    if (res.headersSent) return;
    const { isCardTimeoutError, isCardProviderSoftError } = require('../services/pagoCardService');
    if (localCard && (isCardTimeoutError(err) || isCardProviderSoftError(err))) {
      logCardTimeout({
        route: 'GET /api/user/cards/:id',
        upstream: 'pagocards:/api/v1/cards/:id',
        durationMs: null,
        code: err.code || 'CARD_REQUEST_TIMEOUT',
        status: 200,
      });
      return res.json({
        success: true,
        card: localCard,
        cards: [localCard],
        timed_out: true,
        provider_unavailable: !isCardTimeoutError(err),
        code: 'CARD_READ_TIMEOUT',
        message: 'Showing saved card details.',
      });
    }
    console.error('[user/cards/detail]', err.code || err.message);
    sendPagoError(res, err, 'Failed to load card details');
  } finally {
    deadline.end();
  }
});

/**
 * Wallet add capability for a card. Pago supports Apple/Google Pay at the
 * network level but has no public push-provisioning API — clients use the
 * guided manual-add flow with revealed PAN/expiry/CVV.
 */
router.get('/cards/:id/wallet', requireAuth, requireSensitive, async (req, res) => {
  try {
    setCardsNoStore(res);
    const cardId = parseInt(req.params.id, 10);
    if (!Number.isFinite(cardId) || cardId <= 0) {
      return res.status(400).json({ error: 'Invalid card id', code: 'INVALID_CARD_ID' });
    }
    const payload = await getUserCardsPayload(req.user.id);
    const card = payload.cards.find((item) => Number(item.id) === cardId);
    if (!card) return res.status(404).json({ error: 'Card not found', code: 'CARD_NOT_FOUND' });
    const { getWalletProvisioningInfo } = require('../services/pagoCardService');
    const wallet = getWalletProvisioningInfo(card);
    res.json({
      success: true,
      card_id: card.id,
      last4: card.last4,
      brand: card.brand,
      product_code: card.product_code,
      has_pan: Boolean(card.card_number),
      has_cvv: Boolean(card.cvv),
      wallet,
    });
  } catch (err) {
    console.error('[user/cards/wallet]', err.code || err.message);
    sendPagoError(res, err, 'Failed to load wallet add options');
  }
});

/**
 * Recent Pagocards spend for one card.
 * GET /api/v1/cards/{id}/transactions — date, merchant, amount, status.
 */
router.get('/cards/:id/transactions', requireAuth, requireSensitive, async (req, res) => {
  const deadline = armCardReadDeadline(res, {
    route: 'GET /api/user/cards/:id/transactions',
    upstream: 'pagocards:/api/v1/cards/:id/transactions',
    budgetMs: 10000,
    body: () => ({
      success: true,
      transactions: [],
      timed_out: true,
      code: 'CARD_READ_TIMEOUT',
      message: 'Transactions timed out. Tap Refresh.',
    }),
  });
  try {
    setCardsNoStore(res);
    const cardId = parseInt(req.params.id, 10);
    if (!Number.isFinite(cardId) || cardId <= 0) {
      return res.status(400).json({ error: 'Invalid card id', code: 'INVALID_CARD_ID' });
    }
    const page = parseInt(req.query.page, 10);
    const { listPagoCardTransactions } = require('../services/pagoCardService');
    const result = await listPagoCardTransactions({
      userId: req.user.id,
      localCardId: cardId,
      page: Number.isFinite(page) ? page : 1,
    });
    if (res.headersSent) return;
    res.json({ success: true, ...result });
  } catch (err) {
    if (res.headersSent) return;
    const { isCardTimeoutError, isCardProviderSoftError } = require('../services/pagoCardService');
    if (isCardTimeoutError(err) || isCardProviderSoftError(err)) {
      logCardTimeout({
        route: 'GET /api/user/cards/:id/transactions',
        upstream: 'pagocards:/api/v1/cards/:id/transactions',
        durationMs: null,
        code: err.code || 'CARD_REQUEST_TIMEOUT',
        status: 200,
      });
      return res.json({
        success: true,
        transactions: [],
        timed_out: true,
        code: 'CARD_READ_TIMEOUT',
        message: 'Transactions timed out. Tap Refresh.',
      });
    }
    console.error('[user/cards/transactions]', err.code || err.message);
    sendPagoError(res, err, 'Failed to load card transactions');
  } finally {
    deadline.end();
  }
});

/**
 * Recent Pagocards 3DS verification codes for one card.
 * ?refresh=1 also reads the documented card + transactions endpoints and
 * stores any OTP fields found there. Webhook rows are always included.
 */
router.get('/cards/:id/3ds', requireAuth, requireSensitive, async (req, res) => {
  try {
    setCardsNoStore(res);
    const cardId = parseInt(req.params.id, 10);
    if (!Number.isFinite(cardId) || cardId <= 0) {
      return res.status(400).json({ error: 'Invalid card id', code: 'INVALID_CARD_ID' });
    }
    // Single-row ownership check — avoid listing every cards_v2 row on each poll.
    const row = await Card.findById(cardId);
    if (!row || Number(row.user_id) !== Number(req.user.id)) {
      return res.status(404).json({ error: 'Card not found', code: 'CARD_NOT_FOUND' });
    }
    const card = mapCardForClient(row);

    const wantsRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const {
      listUser3dsEvents,
      refreshCard3dsFromProvider,
    } = require('../services/pago3dsWebhookService');

    let provider = null;
    if (wantsRefresh) {
      // Cap Pagocards pull so Turso list still returns before SPA client timeout.
      const refreshBudgetMs = Math.max(
        3000,
        parseInt(process.env.PAGO_3DS_REFRESH_BUDGET_MS || '12000', 10) || 12000
      );
      try {
        provider = await Promise.race([
          refreshCard3dsFromProvider({
            userId: req.user.id,
            localCardId: cardId,
            pagoCardId: card.pago_card_id || null,
          }),
          new Promise((resolve) => {
            setTimeout(() => {
              resolve({
                provider_checked: false,
                imported: 0,
                error: 'PAGO_3DS_REFRESH_BUDGET',
                timed_out: true,
              });
            }, refreshBudgetMs);
          }),
        ]);
      } catch (err) {
        console.warn('[user/cards/3ds] provider refresh skipped:', err.code || err.message);
        provider = {
          provider_checked: false,
          imported: 0,
          error: err.code || err.message || 'PAGO_REFRESH_FAILED',
        };
      }
    }

    const events = await listUser3dsEvents(req.user.id, {
      localCardId: cardId,
      pagoCardId: card.pago_card_id || null,
      limit: 20,
    });
    const latest = events.find((item) => item.otp) || events[0] || null;
    res.json({
      success: true,
      card_id: cardId,
      pago_card_id: card.pago_card_id || null,
      latest,
      events,
      provider_checked: Boolean(provider?.provider_checked),
      provider_imported: provider?.imported || 0,
      provider_timed_out: Boolean(provider?.timed_out),
    });
  } catch (err) {
    console.error('[user/cards/3ds]', err.code || err.message);
    sendPagoError(res, err, 'Failed to load 3DS codes');
  }
});

router.post('/cards/:id/topup', requireAuth, requireSensitive, async (req, res) => {
  try {
    setCardsNoStore(res);
    const cardId = parseInt(req.params.id, 10);
    if (!Number.isFinite(cardId) || cardId <= 0) {
      return res.status(400).json({ error: 'Invalid card id', code: 'INVALID_CARD_ID' });
    }
    const amount = req.body?.amount_usdt ?? req.body?.amount ?? req.body?.top_up_usd;
    const { topUpPagoCard } = require('../services/pagoCardService');
    const result = await topUpPagoCard({
      userId: req.user.id,
      localCardId: cardId,
      amountUsd: amount,
    });
    const { getRequestIp } = require('../middleware/ipBlocklist');
    console.info('[security] card_topup', JSON.stringify({
      user_id: req.user.id,
      local_card_id: cardId,
      pago_card_id: result.card?.pago_card_id || null,
      funded_usd: result.funded_usd,
      debited_usdt: result.debited_usdt,
      transaction_id: result.transaction_id || null,
      ip: getRequestIp(req) || req.ip || null,
      at: new Date().toISOString(),
    }));
    const payload = await getUserCardsPayload(req.user.id);
    const card = payload.cards.find((item) => Number(item.id) === cardId) || null;
    res.json({
      success: true,
      message: `Card topped up with $${Number(result.funded_usd).toFixed(2)}. Wallet debit ${Number(result.debited_usdt).toFixed(2)} USDT.`,
      debited_usdt: result.debited_usdt,
      funded_usd: result.funded_usd,
      reload_fee_usd: result.reload_fee_usd,
      transaction_id: result.transaction_id,
      card,
      ...payload,
    });
  } catch (err) {
    console.error('[user/cards/topup]', err.code || err.message);
    sendPagoError(res, err, 'Failed to top up the card');
  }
});

router.post('/cards/:id/withdraw', requireAuth, requireSensitive, async (req, res) => {
  try {
    setCardsNoStore(res);
    const cardId = parseInt(req.params.id, 10);
    if (!Number.isFinite(cardId) || cardId <= 0) {
      return res.status(400).json({ error: 'Invalid card id', code: 'INVALID_CARD_ID' });
    }
    const amount = req.body?.amount_usd ?? req.body?.amount;
    const { withdrawPagoCard } = require('../services/pagoCardService');
    const result = await withdrawPagoCard({
      userId: req.user.id,
      localCardId: cardId,
      amountUsd: amount,
    });
    const payload = await getUserCardsPayload(req.user.id);
    const card = payload.cards.find((item) => Number(item.id) === cardId) || null;
    res.json({
      success: true,
      message: `$${Number(result.withdrawn_usd).toFixed(2)} returned to your USDT wallet.`,
      withdrawn_usd: result.withdrawn_usd,
      credited_usdt: result.credited_usdt,
      transaction_id: result.transaction_id,
      card,
      ...payload,
    });
  } catch (err) {
    console.error('[user/cards/withdraw]', err.code || err.message);
    sendPagoError(res, err, 'Failed to withdraw from the card');
  }
});

router.post('/cards/:id/block', requireAuth, requireSensitive, async (req, res) => {
  try {
    setCardsNoStore(res);
    const cardId = parseInt(req.params.id, 10);
    if (!Number.isFinite(cardId) || cardId <= 0) {
      return res.status(400).json({ error: 'Invalid card id', code: 'INVALID_CARD_ID' });
    }
    const { blockPagoCard } = require('../services/pagoCardService');
    const result = await blockPagoCard({ userId: req.user.id, localCardId: cardId });
    const payload = await getUserCardsPayload(req.user.id);
    const card = payload.cards.find((item) => Number(item.id) === cardId) || null;
    res.json({
      success: true,
      message: 'Card blocked. New charges are paused until you unblock it.',
      card,
      ...payload,
    });
  } catch (err) {
    console.error('[user/cards/block]', err.code || err.message);
    sendPagoError(res, err, 'Failed to block the card');
  }
});

router.post('/cards/:id/unblock', requireAuth, requireSensitive, async (req, res) => {
  try {
    setCardsNoStore(res);
    const cardId = parseInt(req.params.id, 10);
    if (!Number.isFinite(cardId) || cardId <= 0) {
      return res.status(400).json({ error: 'Invalid card id', code: 'INVALID_CARD_ID' });
    }
    const { unblockPagoCard, cardSecretsReady } = require('../services/pagoCardService');
    const result = await unblockPagoCard({ userId: req.user.id, localCardId: cardId });
    const payload = await getUserCardsPayload(req.user.id);
    let card = payload.cards.find((item) => Number(item.id) === cardId) || null;
    const secretsReady = Boolean(
      result?.secrets_ready
      || cardSecretsReady(result?.card)
      || cardSecretsReady(card)
    );
    if (card) card = { ...card, secrets_ready: secretsReady };
    res.json({
      success: true,
      message: secretsReady
        ? 'Card unblocked. You can use it for purchases again.'
        : 'Card unblocked. Tap the eye icon to reveal card details before adding to a wallet.',
      card,
      secrets_ready: secretsReady,
      secrets_soft_fail: Boolean(result?.secrets_soft_fail),
      ...payload,
    });
  } catch (err) {
    console.error('[user/cards/unblock]', err.code || err.message);
    sendPagoError(res, err, 'Failed to unblock the card');
  }
});

router.post('/cards/:id/terminate', requireAuth, requireSensitive, async (req, res) => {
  try {
    setCardsNoStore(res);
    const cardId = parseInt(req.params.id, 10);
    if (!Number.isFinite(cardId) || cardId <= 0) {
      return res.status(400).json({ error: 'Invalid card id', code: 'INVALID_CARD_ID' });
    }
    const { terminatePagoCard } = require('../services/pagoCardService');
    const result = await terminatePagoCard({ userId: req.user.id, localCardId: cardId });
    const payload = await getUserCardsPayload(req.user.id);
    const card = payload.cards.find((item) => Number(item.id) === cardId) || null;
    res.json({
      success: true,
      message: 'Card terminated. Any remaining balance may take time to refund.',
      card,
      ...payload,
    });
  } catch (err) {
    console.error('[user/cards/terminate]', err.code || err.message);
    sendPagoError(res, err, 'Failed to terminate the card');
  }
});

router.post('/card/reload', requireAuth, requireSensitive, async (req, res) => {
  try {
    const cardId = parseInt(req.body?.card_id, 10);
    if (!Number.isFinite(cardId) || cardId <= 0) {
      return res.status(400).json({ error: 'Invalid card id', code: 'INVALID_CARD_ID' });
    }
    const amount = req.body?.amount_usdt ?? req.body?.amount ?? req.body?.top_up_usd;
    const { topUpPagoCard } = require('../services/pagoCardService');
    const result = await topUpPagoCard({
      userId: req.user.id,
      localCardId: cardId,
      amountUsd: amount,
    });
    const { getRequestIp } = require('../middleware/ipBlocklist');
    console.info('[security] card_topup', JSON.stringify({
      user_id: req.user.id,
      local_card_id: cardId,
      funded_usd: result.funded_usd,
      debited_usdt: result.debited_usdt,
      transaction_id: result.transaction_id || null,
      ip: getRequestIp(req) || req.ip || null,
      path: '/api/user/card/reload',
      at: new Date().toISOString(),
    }));
    res.json({
      success: true,
      message: `Card topped up with $${Number(result.funded_usd).toFixed(2)}. Wallet debit ${Number(result.debited_usdt).toFixed(2)} USDT.`,
      debited_usdt: result.debited_usdt,
      funded_usd: result.funded_usd,
      reload_fee_usd: result.reload_fee_usd,
      transaction_id: result.transaction_id,
    });
  } catch (err) {
    console.error('[user/card/reload]', err.code || err.message);
    sendPagoError(res, err, 'Failed to top up the card');
  }
});

router.get('/push/config', async (_req, res) => {
  try {
    const { getPublicConfig } = require('../services/webPushService');
    const config = await getPublicConfig();
    res.json({ success: true, ...config });
  } catch (err) {
    console.error('[user/push/config]', err.message);
    res.status(500).json({ success: false, error: 'Push is unavailable', code: 'PUSH_UNAVAILABLE' });
  }
});

router.post('/push/subscribe', requireAuth, async (req, res) => {
  try {
    const { saveSubscription } = require('../services/webPushService');
    await saveSubscription(req.user.id, req.body?.subscription || req.body, req.get('user-agent'));
    res.json({ success: true });
  } catch (err) {
    const status = err.status || 500;
    res.status(status).json({
      success: false,
      error: err.message || 'Could not save push subscription',
      code: err.code || 'PUSH_SUBSCRIBE_FAILED',
    });
  }
});

router.post('/push/unsubscribe', requireAuth, async (req, res) => {
  try {
    const { removeSubscription } = require('../services/webPushService');
    const endpoint = req.body?.endpoint || req.body?.subscription?.endpoint;
    await removeSubscription(req.user.id, endpoint);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Could not remove push subscription' });
  }
});

router.post('/push/test', requireAuth, async (req, res) => {
  try {
    const { notifyUserPush } = require('../services/webPushService');
    const title = String(req.body?.title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const body = String(req.body?.body || '').replace(/\s+/g, ' ').trim().slice(0, 180);
    const result = await notifyUserPush(req.user.id, {
      title: title || 'Eisy notifications are on',
      body: body || 'Verification codes and deposit alerts will appear on this phone.',
      url: '/#settings',
      tag: 'eisy-push-test',
    });
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('[user/push/test]', err.message);
    res.status(500).json({ success: false, error: 'Could not send a test notification' });
  }
});

router.get('/transactions', requireAuth, async (req, res) => {
  try {
    const transactions = await TransactionLog.findByUserId(req.user.id, { limit: 100 });
    res.json({ transactions });
  } catch (err) {
    console.error('[user/transactions]', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/reloads', requireAuth, async (req, res) => {
  try {
    const rows = await CardReloadRequest.findByUserId(req.user.id);
    res.json({
      reloads: rows.map((row) => CardReloadRequest.mapForClient(row)),
    });
  } catch (err) {
    console.error('[user/reloads]', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/deposits', requireAuth, async (req, res) => {
  try {
    const deposits = await DepositRequest.findByUserId(req.user.id);
    res.json({ deposits });
  } catch (err) {
    console.error('[user/deposits]', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Legacy alias — owner-only
router.get('/card/:user_id', requireAuth, requireSensitive, async (req, res) => {
  if (parseInt(req.params.user_id, 10) !== req.user.id) {
    return res.status(403).json({ error: 'Access denied' });
  }
  try {
    const user = await User.findById(req.user.id);
    const db = getDb();
    let card = await Card.findPrimaryByUserId(req.user.id);
    if (!card) card = await db.get('SELECT * FROM cards WHERE user_id = ?', req.user.id);
    if (!card) return res.status(404).json({ error: 'No card issued for this user' });
    res.json({
      user: { id: user.id, name: user.name },
      card: {
        id: card.id,
        card_number: card.card_number,
        exp_date: card.exp_date,
        cvv: card.cvv,
        card_holder_name: card.card_holder_name,
        created_at: card.created_at,
      },
    });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/:user_id', requireAuth, async (req, res) => {
  if (parseInt(req.params.user_id, 10) !== req.user.id) {
    return res.status(403).json({ error: 'Access denied' });
  }
  try {
    const user = await User.findById(req.user.id);
    res.json({
      user: mapPublicUser(user),
    });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.use('/usdt-wallet', require('./usdtWallet'));

module.exports = router;
