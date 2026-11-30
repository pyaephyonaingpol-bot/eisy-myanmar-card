'use strict';

/**
 * Smoke: path rewriting for Droplet /api/pago proxy + requests reach upstream with correct path.
 */
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');

async function testProxyForwardsPath() {
  let lastUpstreamPath = '';
  const upstream = http.createServer((req, res) => {
    lastUpstreamPath = req.url.split('?')[0];
    if (lastUpstreamPath.endsWith('/hangid')) return;
    if (lastUpstreamPath.endsWith('/html504')) {
      res.writeHead(504, { 'Content-Type': 'text/html' });
      res.end('<html>gateway timeout</html>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: lastUpstreamPath }));
  });

  await new Promise((resolve, reject) => {
    upstream.listen(0, '127.0.0.1', resolve);
    upstream.on('error', reject);
  });
  const upPort = upstream.address().port;
  const prevOrigin = process.env.PAGO_PROXY_UPSTREAM_ORIGIN;
  const prevSecret = process.env.PAGO_CARD_SECRET_KEY;
  process.env.PAGO_PROXY_TIMEOUT_MS = '1200';
  process.env.PAGO_PROXY_UPSTREAM_ORIGIN = `http://127.0.0.1:${upPort}`;
  process.env.PAGO_CARD_SECRET_KEY = 'sec-test-key-for-proxy-gate';
  delete process.env.PAGO_PROXY_ACCESS_KEY;
  const proxyKey = crypto
    .createHash('sha256')
    .update('eisy-pago-proxy-v1:sec-test-key-for-proxy-gate')
    .digest('hex');

  // eslint-disable-next-line global-require
  delete require.cache[require.resolve('../src/routes/pagocardsProxy')];
  // eslint-disable-next-line global-require
  delete require.cache[require.resolve('../src/index.js')];
  // eslint-disable-next-line global-require
  const { app } = require('../src/index.js');

  const server = http.createServer(app);
  await new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', resolve);
    server.on('error', reject);
  });
  const appPort = server.address().port;

  try {
    const anon = await fetch(`http://127.0.0.1:${appPort}/api/pago/api/v1/cards`, { method: 'GET' });
    assert.strictEqual(anon.status, 401);
    const anonBody = await anon.json();
    assert.strictEqual(anonBody.code, 'PAGO_PROXY_UNAUTHORIZED');
    assert.strictEqual(lastUpstreamPath, '', 'anonymous proxy calls must not reach Pagocards');

    const listAll = await fetch(`http://127.0.0.1:${appPort}/api/pago/api/v1/cards`, {
      method: 'GET',
      headers: { 'x-eisy-pago-proxy-key': proxyKey },
    });
    assert.strictEqual(listAll.status, 403);
    const listBody = await listAll.json();
    assert.strictEqual(listBody.code, 'PAGO_PROXY_PATH');
    assert.strictEqual(lastUpstreamPath, '', 'collection list must not be forwarded');

    const adminBalance = await fetch(`http://127.0.0.1:${appPort}/api/pago/api/admin/balance`, {
      method: 'GET',
      headers: { 'x-eisy-pago-proxy-key': proxyKey, publickey: 'k', secretkey: 's' },
    });
    assert.strictEqual(adminBalance.status, 200);
    assert.strictEqual(lastUpstreamPath, '/api/admin/balance');

    const url = `http://127.0.0.1:${appPort}/api/pago/cards/test-id`;
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'x-eisy-pago-proxy-key': proxyKey, publickey: 'k', secretkey: 's' },
    });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.path, '/api/v1/cards/test-id');
    assert.strictEqual(lastUpstreamPath, '/api/v1/cards/test-id');

    const html504 = await fetch(`http://127.0.0.1:${appPort}/api/pago/cards/html504`, {
      method: 'GET',
      headers: { 'x-eisy-pago-proxy-key': proxyKey },
    });
    assert.strictEqual(html504.status, 502);
    const htmlBody = await html504.json();
    assert.strictEqual(htmlBody.code, 'PAGO_PROXY_UPSTREAM_TIMEOUT');
    assert.strictEqual(htmlBody.upstream_status, 504);

    const started = Date.now();
    const hung = await fetch(`http://127.0.0.1:${appPort}/api/pago/cards/hangid`, {
      method: 'GET',
      headers: { 'x-eisy-pago-proxy-key': proxyKey },
      signal: AbortSignal.timeout(5000),
    });
    assert.ok(Date.now() - started < 4000, 'proxy timeout answers before the gateway');
    assert.strictEqual(hung.status, 502);
    const hungBody = await hung.json();
    assert.strictEqual(hungBody.code, 'PAGO_PROXY_TIMEOUT');
    console.log('proxy forwards to upstream: ok');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
    if (prevOrigin === undefined) delete process.env.PAGO_PROXY_UPSTREAM_ORIGIN;
    else process.env.PAGO_PROXY_UPSTREAM_ORIGIN = prevOrigin;
    if (prevSecret === undefined) delete process.env.PAGO_CARD_SECRET_KEY;
    else process.env.PAGO_CARD_SECRET_KEY = prevSecret;
  }
}

(async () => {
  await testProxyForwardsPath();
  console.log('test-pago-proxy-route: all passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
