#!/usr/bin/env node
/**
 * Pago Card client: request shape, validation, and error handling.
 * Uses a mocked fetch — no live provider calls.
 * Run: node backend/scripts/test-pagocard-client.js
 */
'use strict';

const assert = require('assert');

const { loadPagoCardClient } = require('../src/services/loadPagoCardClient');
const {
  PagoCardError,
  createPagoCardClient,
  truncateUsd,
  joinPagoRequestUrl,
} = loadPagoCardClient();

function clientWith(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init, calls);
  };
  const api = createPagoCardClient({
    baseUrl: 'https://pagocards.example/api/v1/',
    apiKey: 'pub-test-key',
    secretKey: 'sec-test-key',
    fetchImpl,
  });
  return { api, calls };
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return JSON.stringify(body);
    },
  };
}

const sampleCard = {
  card_id: 'card_test_1',
  product_code: 'us_493_visa_bin_v2',
  brand: '493BIN',
  type: 'virtual',
  currency: 'USD',
  status: 'active',
  name_on_card: 'Ada Lovelace',
  email: 'ada@example.com',
  last_four: '4242',
  expiry_month: '08',
  expiry_year: '2030',
  balance: { amount: 10000000, display_amount: 10, currency: 'USD' },
  card_number: null,
  cvv: null,
  created_at: '2026-08-20T05:55:54+00:00',
};

(async () => {
  assert.strictEqual(truncateUsd(55.175678), 55.17);
  assert.strictEqual(truncateUsd(10), 10);

  {
    // Query strings must stay as ?pageNum=… — never %3F in the pathname.
    const joined = joinPagoRequestUrl(
      'http://167.99.179.130:3000/api/pago',
      '/api/v1/cards/card_abc/transactions?pageNum=1'
    );
    assert.strictEqual(
      joined,
      'http://167.99.179.130:3000/api/pago/cards/card_abc/transactions?pageNum=1'
    );
    assert.ok(!joined.includes('%3F'), 'query marker must not be pathname-encoded');
    const noQs = joinPagoRequestUrl(
      'http://167.99.179.130:3000/api/pago',
      '/api/v1/cards/card_abc'
    );
    assert.strictEqual(noQs, 'http://167.99.179.130:3000/api/pago/cards/card_abc');
  }

  {
    let called = false;
    const { api } = clientWith(async () => {
      called = true;
      return jsonResponse(201, { status: 'success', data: sampleCard });
    });
    const broken = createPagoCardClient({
      apiKey: '',
      secretKey: '',
      fetchImpl: async () => {
        called = true;
        throw new Error('should not fetch');
      },
    });
    await assert.rejects(
      () => broken.createCard({
        product_code: 'us_493_visa_bin_v2',
        first_name: 'Ada',
        last_name: 'Lovelace',
        email: 'ada@example.com',
      }),
      (err) => err instanceof PagoCardError && err.code === 'PAGO_NOT_CONFIGURED'
    );
    assert.strictEqual(called, false);
    void api;
  }

  {
    const { api, calls } = clientWith(async () => jsonResponse(201, {
      status: 'success',
      message: 'Card created successfully.',
      data: sampleCard,
    }));
    const card = await api.createVirtualCard({
      productCode: 'us_493_visa_bin_v2',
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@example.com',
      initialLoad: 10.129,
      idempotencyKey: 'idem-1',
    });
    assert.strictEqual(card.card_id, 'card_test_1');
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].url, 'https://pagocards.example/api/v1/cards');
    assert.strictEqual(calls[0].init.method, 'POST');
    assert.strictEqual(calls[0].init.headers.publickey, 'pub-test-key');
    assert.strictEqual(calls[0].init.headers.secretkey, 'sec-test-key');
    assert.strictEqual(calls[0].init.headers.Accept, 'application/json');
    assert.strictEqual(calls[0].init.headers['Content-Type'], 'application/json');
    assert.strictEqual(calls[0].init.headers.Authorization, undefined);
    assert.strictEqual(calls[0].init.headers['Idempotency-Key'], 'idem-1');
    assert.deepStrictEqual(JSON.parse(calls[0].init.body), {
      product_code: 'us_493_visa_bin_v2',
      first_name: 'Ada',
      last_name: 'Lovelace',
      email: 'ada@example.com',
      initial_load: 10.12,
    });
  }

  {
    const { api, calls } = clientWith(async () => jsonResponse(201, {
      status: 'success',
      data: { ...sampleCard, product_code: 'us_493_visa_atm' },
    }));
    await api.createCard({
      product_code: 'us_493_visa_atm',
      first_name: 'Ada',
      last_name: 'Lovelace',
      email: 'ada@example.com',
    });
    assert.strictEqual(JSON.parse(calls[0].init.body).initial_load, undefined);
    await assert.rejects(
      () => api.createCard({
        product_code: 'us_493_visa_atm',
        first_name: 'Ada',
        last_name: 'Lovelace',
        email: 'ada@example.com',
        initial_load: 10,
      }),
      (err) => err.code === 'VALIDATION_ERROR'
    );
  }

  {
    const { api } = clientWith(async () => jsonResponse(201, { status: 'success', data: sampleCard }));
    await assert.rejects(
      () => api.createCard({
        product_code: 'us_493_visa_bin_v2',
        first_name: 'Ada',
        last_name: 'Lovelace',
        email: 'ada@example.com',
        initial_load: 9,
      }),
      (err) => err.code === 'VALIDATION_ERROR'
    );
  }

  {
    const { api, calls } = clientWith(async () => jsonResponse(200, {
      status: 'success',
      data: {
        ...sampleCard,
        balance: { amount: 12000000, display_amount: 12, currency: 'USD' },
        card_number: '4242424242424242',
        cvv: '123',
      },
    }));
    const details = await api.getCardDetails('card test/1');
    assert.strictEqual(details.last_four, '4242');
    assert.strictEqual(calls[0].url, 'https://pagocards.example/api/v1/cards/card%20test%2F1');
    assert.strictEqual(calls[0].init.method, 'GET');
    assert.strictEqual(calls[0].init.headers.publickey, 'pub-test-key');
    assert.strictEqual(calls[0].init.headers.secretkey, 'sec-test-key');
    assert.strictEqual(
      calls[0].init.headers['Content-Type'],
      undefined,
      'GET getCardDetails must not send Content-Type without a body'
    );
    assert.strictEqual(calls[0].init.body, undefined);
    const balance = await api.getCardBalance('card_test_1');
    assert.deepStrictEqual(balance, { amount: 12000000, display_amount: 12, currency: 'USD' });
  }

  {
    const { api, calls } = clientWith(async () => jsonResponse(200, {
      status: 'success',
      message: 'Card funded successfully.',
      data: {
        card_id: 'card_test_1',
        amount: 10000000,
        display_amount: 10,
        currency: 'USD',
        status: 'completed',
        transaction_id: 'txn_1',
      },
    }));
    const funded = await api.topUpCard('card_test_1', 55.175678);
    assert.strictEqual(funded.transaction_id, 'txn_1');
    assert.strictEqual(calls[0].url, 'https://pagocards.example/api/v1/cards/card_test_1/fund');
    assert.deepStrictEqual(JSON.parse(calls[0].init.body), { amount: 55.17 });
    calls.length = 0;
    await api.topUpCard({ cardId: 'card_test_1', amount: 10, idempotencyKey: 'fund-1' });
    assert.strictEqual(calls[0].init.headers['Idempotency-Key'], 'fund-1');
    assert.deepStrictEqual(JSON.parse(calls[0].init.body), { amount: 10 });
    await assert.rejects(
      () => api.topUpCard({ cardId: 'card_test_1', amount: 4.99 }),
      (err) => err.code === 'VALIDATION_ERROR'
    );
  }

  {
    const { api } = clientWith(async () => jsonResponse(404, {
      status: 'failure',
      message: 'Card not found. secret sec-test-key',
      code: 'CARD_NOT_FOUND',
    }));
    await assert.rejects(
      () => api.getCardDetails('missing'),
      (err) => {
        assert.ok(err instanceof PagoCardError);
        assert.strictEqual(err.status, 404);
        assert.strictEqual(err.code, 'CARD_NOT_FOUND');
        assert.ok(!err.message.includes('sec-test-key'));
        assert.ok(err.message.includes('[redacted]'));
        return true;
      }
    );
  }

  {
    const { api } = clientWith(async () => {
      throw new Error('socket hang up pub-test-key');
    });
    await assert.rejects(
      () => api.getCardDetails('card_test_1'),
      (err) => err.code === 'PAGO_NETWORK' && !err.message.includes('pub-test-key')
    );
  }

  {
    const started = Date.now();
    const api = createPagoCardClient({
      baseUrl: 'https://pagocards.example',
      apiKey: 'pub-test-key',
      secretKey: 'sec-test-key',
      timeoutMs: 300,
      fetchImpl: (_url, init) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve({
            ok: true,
            status: 200,
            async text() {
              return JSON.stringify({ status: 'success', data: { card_id: 'late' } });
            },
          });
        }, 1500);
        init.signal.addEventListener('abort', () => {
          clearTimeout(timer);
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'TimeoutError';
          reject(err);
        });
      }),
    });
    await assert.rejects(
      () => api.getCardDetails('card_slow'),
      (err) => err instanceof PagoCardError && err.code === 'PAGO_TIMEOUT'
    );
    assert.ok(Date.now() - started < 1200, 'create/fetch abort before the slow response');
  }

  {
    const { api } = clientWith(async () => ({
      ok: false,
      status: 502,
      async text() {
        return '<html><head><title>502 Bad Gateway</title></head><body>nginx</body></html>';
      },
    }));
    await assert.rejects(
      () => api.createVirtualCard({
        productCode: 'us_493_visa_bin_v2',
        firstName: 'Ada',
        lastName: 'Lovelace',
        email: 'ada@example.com',
      }),
      (err) => {
        assert.ok(err instanceof PagoCardError);
        assert.strictEqual(err.status, 502);
        assert.strictEqual(err.code, 'PAGO_BAD_RESPONSE');
        assert.ok(err.message.includes('HTTP 502'));
        assert.ok(err.message.includes('https://pagocards.example/api/v1/cards'));
        assert.ok(err.message.includes('502 Bad Gateway'));
        assert.ok(!err.message.includes('sec-test-key'));
        return true;
      }
    );
  }

  {
    const previousBase = process.env.PAGO_CARD_API_BASE_URL;
    const previousProxyHost = process.env.PAGO_CARD_PROXY_HOST;
    const previousKey = process.env.PAGO_CARD_API_KEY;
    const previousSecret = process.env.PAGO_CARD_SECRET_KEY;
    const proxy = 'http://161.35.58.86/api/pago';
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(String(url));
      if (String(url).endsWith('/fund')) {
        return jsonResponse(200, {
          status: 'success',
          data: {
            card_id: 'card_proxy_1',
            amount: 10000000,
            display_amount: 10,
            currency: 'USD',
            status: 'completed',
            transaction_id: 'txn_proxy',
          },
        });
      }
      return jsonResponse(200, {
        status: 'success',
        data: { ...sampleCard, card_id: 'card_proxy_1' },
      });
    };
    const bases = [
      'http://161.35.58.86/api/pago/',
      'http://161.35.58.86/api/pago/api/v1',
      'http://161.35.58.86/api/pago',
    ];
    try {
      process.env.PAGO_CARD_API_KEY = 'proxy-pub-key';
      process.env.PAGO_CARD_SECRET_KEY = 'proxy-sec-key';
      for (const raw of bases) {
        process.env.PAGO_CARD_API_BASE_URL = raw;
        calls.length = 0;
        const api = createPagoCardClient({ fetchImpl });
        await api.createVirtualCard({
          productCode: 'us_493_visa_bin_v2',
          firstName: 'Ada',
          lastName: 'Lovelace',
          email: 'ada@example.com',
        });
        await api.getCardDetails('card_proxy_1');
        await api.getCardBalance('card_proxy_1');
        await api.topUpCard('card_proxy_1', 10);
        assert.deepStrictEqual(calls, [
          `${proxy}/cards`,
          `${proxy}/cards/card_proxy_1`,
          `${proxy}/cards/card_proxy_1`,
          `${proxy}/cards/card_proxy_1/fund`,
        ]);
      }
      delete process.env.PAGO_CARD_API_BASE_URL;
      process.env.PAGO_CARD_PROXY_HOST = 'proxy.test';
      calls.length = 0;
      const fallback = createPagoCardClient({ fetchImpl });
      await fallback.createVirtualCard({
        productCode: 'us_493_visa_bin_v2',
        firstName: 'Ada',
        lastName: 'Lovelace',
        email: 'ada@example.com',
      });
      assert.strictEqual(calls[0], 'http://proxy.test/api/pago/cards');
      calls.length = 0;
      await fallback.listCardTransactions('card_tx_1', 1);
      assert.strictEqual(
        calls[0],
        'http://proxy.test/api/pago/cards/card_tx_1/transactions?pageNum=1'
      );
      assert.ok(!String(calls[0]).includes('%3F'), 'transactions URL keeps a real query string');
      delete process.env.PAGO_CARD_PROXY_HOST;
      await assert.rejects(
        () => createPagoCardClient({ fetchImpl }).createVirtualCard({
          productCode: 'us_493_visa_bin_v2',
          firstName: 'Ada',
          lastName: 'Lovelace',
          email: 'ada@example.com',
        }),
        (err) => err.code === 'PAGO_NOT_CONFIGURED',
      );
    } finally {
      if (previousBase === undefined) delete process.env.PAGO_CARD_API_BASE_URL;
      else process.env.PAGO_CARD_API_BASE_URL = previousBase;
      if (previousProxyHost === undefined) delete process.env.PAGO_CARD_PROXY_HOST;
      else process.env.PAGO_CARD_PROXY_HOST = previousProxyHost;
      if (previousKey === undefined) delete process.env.PAGO_CARD_API_KEY;
      else process.env.PAGO_CARD_API_KEY = previousKey;
      if (previousSecret === undefined) delete process.env.PAGO_CARD_SECRET_KEY;
      else process.env.PAGO_CARD_SECRET_KEY = previousSecret;
    }
  }

  {
    const adminUrl = joinPagoRequestUrl('http://167.99.179.130:3000/api/pago', '/api/admin/balance');
    assert.strictEqual(adminUrl, 'http://167.99.179.130:3000/api/pago/api/admin/balance');
  }

  {
    const { api, calls } = clientWith(async () => jsonResponse(200, {
      status: 'success',
      master_wallet_balance: 250.5,
      visa_wallet_balance: 100.25,
      giftcard_wallet_balance: 40,
    }));
    const balance = await api.getAdminBalance();
    assert.strictEqual(balance.master_wallet_balance, 250.5);
    assert.ok(String(calls[0].url).endsWith('/api/admin/balance'));
    assert.strictEqual(calls[0].init.headers.publickey, 'pub-test-key');
    assert.strictEqual(calls[0].init.headers.secretkey, 'sec-test-key');
    assert.ok(!calls[0].init.headers['Content-Type'], 'admin GET must not send an empty JSON content type');
  }

  {
    const { api, calls } = clientWith(async () => jsonResponse(200, {
      status: 'success',
      total: 1,
      transactions: [{ uuid: 'tx-1', description: 'Wallet funding', amount: '50.00' }],
    }));
    const rows = await api.listAdminTransactions({ page: 2, per_page: 20 });
    assert.strictEqual(rows.transactions[0].uuid, 'tx-1');
    const txUrl = new URL(String(calls[0].url));
    assert.ok(txUrl.pathname.endsWith('/api/admin/transactions'));
    assert.strictEqual(txUrl.searchParams.get('page_number'), '2');
    assert.strictEqual(txUrl.searchParams.get('per_page'), '20');
    assert.strictEqual(txUrl.searchParams.get('page'), null);
  }

  {
    const { api } = clientWith(async () => jsonResponse(200, {
      status: 'success',
      deposits: [{ amount: '100.00', status: 'success' }],
    }));
    const rows = await api.listAdminDeposits({});
    assert.strictEqual(rows.deposits[0].amount, '100.00');
  }

  {
    const { api } = clientWith(async () => jsonResponse(200, {
      status: 'success',
      message: 'missing data',
    }));
    await assert.rejects(
      () => api.getCardDetails('card_no_data'),
      (err) => err.code === 'PAGO_BAD_RESPONSE'
    );
  }

  console.log('Pago Card client checks passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
