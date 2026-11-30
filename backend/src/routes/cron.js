'use strict';

/**
 * GET|POST /api/cron/tron-deposit-ops — external scheduler (e.g. DigitalOcean crontab; not Vercel platform crons).
 * Bearer CRON_SECRET. Production traffic: vercel.json rewrites /api/* → Express (api/index.js).
 */
const express = require('express');
const { authorizeCronBearer } = require('../lib/cronAuth');
const { runTronDepositOpsCron } = require('../services/tronDepositOpsCronService');

const router = express.Router();

/** Express res.json cannot serialize BigInt — sweep results may include chain amounts. */
function jsonSafe(value) {
  return JSON.parse(
    JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? v.toString() : v)),
  );
}

async function handleTronDepositOps(req, res) {
  const auth = authorizeCronBearer(req.headers.authorization);
  if (!auth.authorized) {
    return res.status(auth.status || 401).json({
      ok: false,
      success: false,
      error: auth.code === 'CRON_NOT_CONFIGURED'
        ? 'CRON_SECRET is not configured on the server'
        : 'Unauthorized',
      code: auth.code || 'CRON_UNAUTHORIZED',
    });
  }

  try {
    const { initDb, getDb } = require('../db');
    try {
      getDb();
    } catch (_) {
      await initDb();
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const dryRun = body.dry_run ?? body.dryRun ?? req.query?.dry_run ?? req.query?.dryRun;
    const parsedDryRun = dryRun === 'true' || dryRun === '1' || dryRun === true;

    const result = await runTronDepositOpsCron({
      dryRun: dryRun != null && dryRun !== '' ? parsedDryRun : null,
      skipPreflight: Boolean(body.skip_preflight ?? body.skipPreflight),
    });

    const status = result.skipped ? 200 : (result.sweep_ok === false ? 207 : 200);
    return res.status(status).json(jsonSafe({
      success: true,
      ok: true,
      ...result,
    }));
  } catch (err) {
    console.error('[cron/tron-deposit-ops]', err.code || '', err.message);
    const code = err.code || 'CRON_DEPOSIT_OPS_FAILED';
    let status = 500;
    if (code === 'SWEEP_IN_PROGRESS') status = 409;
    else if (code === 'SWEEP_PREFLIGHT_FAILED' || code === 'SWEEP_ADDRESS_MISMATCH') status = 503;
    return res.status(status).json(jsonSafe({
      ok: false,
      success: false,
      error: err.message || String(err),
      code,
      preflight: err.preflight,
    }));
  }
}

router.get('/tron-deposit-ops', handleTronDepositOps);
router.post('/tron-deposit-ops', handleTronDepositOps);

/**
 * Collect due 404-BIN monthly fees from card balances. External scheduler only.
 * Does not debit the user's USDT wallet.
 */
async function handlePagoMonthlyFees(req, res) {
  const auth = authorizeCronBearer(req.headers.authorization);
  if (!auth.authorized) {
    return res.status(auth.status || 401).json({
      ok: false,
      success: false,
      error: 'Unauthorized',
      code: auth.code || 'CRON_UNAUTHORIZED',
    });
  }
  try {
    const { initDb, getDb } = require('../db');
    try { getDb(); } catch (_) { await initDb(); }
    const { settlePagoMonthlyFee } = require('../services/pagoCardService');
    const db = getDb();
    const results = [];
    let lastId = 0;
    let checked = 0;
    let providerCalls = 0;
    const maxProviderCalls = 25;
    while (providerCalls < maxProviderCalls) {
      const rows = await db.all(
        `SELECT * FROM cards_v2
         WHERE provider = 'pago' AND product_code = 'us_404_visa_bin'
           AND status NOT IN ('terminated', 'cancelled')
           AND id > ?
         ORDER BY id ASC
         LIMIT 80`,
        lastId
      );
      if (!rows.length) break;
      for (const card of rows) {
        lastId = card.id;
        checked += 1;
        try {
          const outcome = await settlePagoMonthlyFee(card, { timeoutMs: 8000 });
          if (outcome.touchedProvider) providerCalls += 1;
          if (outcome.action === 'charged' || outcome.action === 'frozen' || outcome.action === 'error') {
            results.push({ card_id: card.id, action: outcome.action });
          }
        } catch (err) {
          providerCalls += 1;
          results.push({ card_id: card.id, action: 'error', code: err.code || 'PAGO_ERROR' });
        }
        if (providerCalls >= maxProviderCalls) break;
      }
    }
    return res.json({ success: true, ok: true, checked, provider_calls: providerCalls, results });
  } catch (err) {
    console.error('[cron/pago-monthly-fee]', err.code || '', err.message);
    return res.status(500).json({
      ok: false,
      success: false,
      error: 'Monthly fee run failed',
      code: 'CRON_MONTHLY_FEE_FAILED',
    });
  }
}

router.get('/pago-monthly-fee', handlePagoMonthlyFees);
router.post('/pago-monthly-fee', handlePagoMonthlyFees);

module.exports = router;
