/**
 * Pago Card Business API client.
 *
 * Docs: https://pagocards.com/documentation
 * Auth headers: `publickey` = PAGO_CARD_API_KEY, `secretkey` = PAGO_CARD_SECRET_KEY.
 * Base URL: PAGO_CARD_API_BASE_URL. Every request is sent to the DigitalOcean
 * proxy so Pago Card sees the whitelisted server IP.
 * Env: PAGO_CARD_API_BASE_URL or PAGO_CARD_PROXY_HOST; whitelist Droplet IPv4 at Pagocards.
 * A trailing slash on the env value is removed. /api/pago is not repeated.
 * When the base ends with `/api/pago`, a leading `/api/v1` on the request path
 * is stripped so the proxy receives `/api/pago/cards/...` (it re-adds `/api/v1`
 * upstream). Query strings (e.g. `?pageNum=1`) are applied via `URL.search`.
 *
 * Card numbers and CVVs are returned to the caller when the provider includes
 * them. This module does not log request headers. A non-JSON upstream body is
 * logged as a short redacted snippet.
 *
 * createVirtualCard(cardholderData) issues a card.
 * getCardDetails(cardId) returns number, CVV, and expiry when the provider sends them.
 * getCardBalance(cardId) reads the current balance.
 * topUpCard(cardId, amount) funds the card with USD already taken from the platform balance.
 *
 * Apple Pay / Google Pay: Pagocards marketing lists wallet support (ATM BIN notes
 * contactless Google Pay), but the public Business API has no token-provisioning,
 * OPC JWT, or wallet deep-link endpoints. Clients guide users to add the card
 * manually with PAN / expiry / CVV until issuer push provisioning is available.
 */
'use strict';

const nodePath = require('path');
const {
  PAGO_PROXY_ACCESS_HEADER,
  resolvePagoProxyAccessKey,
} = require(nodePath.join(__dirname, 'pagoProxyAccess.cjs'));

const LEGACY_DEV_PROXY_BASE_URL = '';
const REQUEST_TIMEOUT_MS = 12_000;
const ATM_PRODUCT_CODE = 'us_493_visa_atm';
const MIN_INITIAL_LOAD = 10;
const MAX_INITIAL_LOAD = 2500;
const MIN_TOP_UP = 5;
/** Pagocards requires at least this USD remain on the card after a withdraw. */
const MIN_REMAINING_AFTER_WITHDRAW = 5;

export type PagoCardProductCode =
  | 'us_493_visa_bin_v2'
  | 'us_404_visa_bin'
  | 'us_493_visa_atm'
  | '536_master'
  | (string & {});

export interface PagoCardBalance {
  /** Provider minor units (1 display dollar = 1_000_000). */
  amount: number;
  display_amount: number;
  currency: string;
}

export interface PagoCard {
  card_id: string;
  product_code: string;
  brand: string;
  type: string;
  currency: string;
  status: string;
  name_on_card: string;
  email: string;
  last_four: string;
  expiry_month: string;
  expiry_year: string;
  balance: PagoCardBalance;
  card_number: string | null;
  cvv: string | null;
  /** HTTPS URL for secure PAN iframe (4xx BIN cards). */
  card_pan_url?: string | null;
  cardPanUrl?: string | null;
  created_at: string;
  cardnumber?: string;
  expiredate?: string;
}

export interface PagoCardFundResult {
  card_id: string;
  amount: number;
  display_amount: number;
  currency: string;
  status: string;
  transaction_id: string;
}

/** Summary row from POST /api/v1/cards/getallcards (field names vary). */
export interface PagoCardSummary {
  card_id?: string;
  cardid?: string;
  useremail?: string;
  email?: string;
  last_four?: string;
  lastfour?: string;
  brand?: string;
  type?: string;
  product_code?: string;
}

export interface CreateCardInput {
  product_code: PagoCardProductCode;
  first_name: string;
  last_name: string;
  email: string;
  /** USD. Optional. Min 10, max 2500. Not allowed for us_493_visa_atm. */
  initial_load?: number;
  idempotencyKey?: string;
}

/** Cardholder payload for createVirtualCard. Snake_case and camelCase are both accepted. */
export interface CardholderData {
  product_code?: PagoCardProductCode;
  productCode?: PagoCardProductCode;
  first_name?: string;
  firstName?: string;
  last_name?: string;
  lastName?: string;
  name?: string;
  cardholder_name?: string;
  cardholderName?: string;
  email?: string;
  /** USD. Optional. Min 10, max 2500. Not allowed for us_493_visa_atm. */
  initial_load?: number;
  initialLoad?: number;
  idempotencyKey?: string;
}

export interface TopUpCardInput {
  cardId: string;
  /** USD. Minimum 5. Extra decimals are truncated, not rounded. */
  amount: number;
  idempotencyKey?: string;
}

export interface PagoCardClientOptions {
  baseUrl?: string;
  apiKey?: string;
  secretKey?: string;
  fetchImpl?: typeof fetch;
  /** Per-request abort. Defaults to PAGO_CARD_REQUEST_TIMEOUT_MS or 12s. */
  timeoutMs?: number;
}

export interface PagoCardErrorOptions {
  status?: number;
  code?: string;
  details?: Record<string, string[]>;
  cause?: unknown;
}

interface PagoEnvelope<T> {
  status?: string;
  message?: string;
  code?: string;
  errors?: Record<string, string[]>;
  data?: T;
}

interface ResolvedPagoConfig {
  baseUrl: string;
  apiKey: string;
  secretKey: string;
  fetchImpl: typeof fetch;
}

class PagoCardError extends Error {
  status: number;
  code: string;
  details?: Record<string, string[]>;
  /** Underlying fetch/network error from pagoRequest (matches PagoCardErrorOptions.cause). */
  cause?: unknown;

  constructor(message: string, options: PagoCardErrorOptions = {}) {
    super(message);
    this.name = 'PagoCardError';
    this.status = options.status ?? 0;
    this.code = options.code || 'PAGO_ERROR';
    if (options.details) this.details = options.details;
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

function redact(message: string, secrets: string[]): string {
  let out = String(message || '');
  for (const secret of secrets) {
    if (secret && secret.length > 3) out = out.split(secret).join('[redacted]');
  }
  return out;
}

function responseSnippet(text: string): string {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 180);
}

/** Log upstream status and a short body. Secrets and query strings stay out. */
function logPagoUpstream(
  method: string,
  path: string,
  status: number,
  body: string,
  secrets: string[],
  durationMs?: number
) {
  const pathOnly = String(path || '').split('?')[0].slice(0, 160);
  const duration = Number(durationMs);
  console.error(
    '[pago] upstream',
    JSON.stringify({
      method,
      path: pathOnly,
      status,
      duration_ms: Number.isFinite(duration) ? Math.round(duration) : undefined,
      body: redact(responseSnippet(body), secrets),
    })
  );
}

/**
 * Admin balance, transactions, and deposits return `status: success` with
 * fields on the root object. They do not use the business `{ data }` envelope.
 */
function isAdminSuccessEnvelope(path: string, payload: PagoEnvelope<unknown> | null): boolean {
  if (!payload || String(payload.status || '').toLowerCase() !== 'success') return false;
  const pathOnly = String(path || '').split('?')[0];
  return /\/admin\/(balance|transactions|deposits|allcards)$/i.test(pathOnly);
}

/** Safe for logs: proxy host only (no path/query). */
function proxyHostForLog(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname || baseUrl;
  } catch {
    return '(invalid base URL)';
  }
}

/**
 * Join proxy base + request path without duplicating `/api/v1` after `/api/pago`.
 * Example: base `http://host/api/pago` + path `/api/v1/cards/x` → `http://host/api/pago/cards/x`
 * (proxy maps `/api/pago` → upstream already at `/api/v1`).
 *
 * Query strings must be applied via `URL.search` — assigning `?pageNum=1` onto
 * `pathname` percent-encodes `?` (`%3F`) and 404s the Pagocards transactions route.
 */
function joinPagoRequestUrl(baseUrl: string, path: string): string {
  const raw = String(path || '');
  const qIndex = raw.indexOf('?');
  const pathOnly = (qIndex >= 0 ? raw.slice(0, qIndex) : raw) || '/';
  const search = qIndex >= 0 ? raw.slice(qIndex + 1) : '';
  const p = pathOnly.startsWith('/') ? pathOnly : `/${pathOnly}`;
  try {
    const base = new URL(baseUrl);
    const pathname = base.pathname.replace(/\/+$/, '');
    let rel = p;
    if (/\/api\/pago$/i.test(pathname) && /^\/api\/v1(\/|$)/i.test(rel)) {
      rel = rel.replace(/^\/api\/v1/i, '') || '/';
    }
    /** Must concatenate path segments — `new URL('/cards', base)` would drop `/api/pago`. */
    const joined = `${pathname}${rel}`.replace(/\/{2,}/g, '/');
    base.pathname = joined;
    // Clear any leftover search from the base URL, then apply the request query.
    base.search = '';
    if (search) base.search = search.startsWith('?') ? search : `?${search}`;
    return base.href;
  } catch {
    return search ? `${baseUrl}${p}?${search}` : `${baseUrl}${p}`;
  }
}

function normalizePagoBaseUrl(raw: string): string {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return trimmed.replace(/\/api\/v1$/i, '');
}

/**
 * Resolve the DigitalOcean proxy base (no trailing slash, no /api/v1 suffix).
 * Vercel/serverless calls this URL; the proxy forwards to Pagocards with a whitelisted egress IP.
 */
function resolvePagoCardBaseUrl(optionsBase?: string): string {
  const fromOpt = normalizePagoBaseUrl(String(optionsBase ?? '').trim());
  if (fromOpt) return fromOpt;

  const fromEnv = normalizePagoBaseUrl(String(process.env.PAGO_CARD_API_BASE_URL ?? '').trim());
  if (fromEnv) return fromEnv;

  const hostRaw = String(process.env.PAGO_CARD_PROXY_HOST ?? '').trim();
  if (hostRaw) {
    const scheme = String(process.env.PAGO_CARD_PROXY_SCHEME ?? 'http').trim().replace(/:$/, '') || 'http';
    const pathPart = String(process.env.PAGO_CARD_PROXY_PATH ?? '/api/pago').trim() || '/api/pago';
    const pathNorm = pathPart.startsWith('/') ? pathPart : `/${pathPart}`;
    const hostOnly = hostRaw.replace(/^https?:\/\//i, '').split('/')[0];
    return normalizePagoBaseUrl(`${scheme}://${hostOnly}${pathNorm.replace(/\/+$/, '')}`);
  }

  if (LEGACY_DEV_PROXY_BASE_URL && process.env.NODE_ENV !== 'production') {
    return normalizePagoBaseUrl(LEGACY_DEV_PROXY_BASE_URL);
  }
  return '';
}

function resolveBaseUrl(raw: string | undefined): string {
  if (raw !== undefined && String(raw).trim()) {
    return normalizePagoBaseUrl(String(raw).trim());
  }
  return resolvePagoCardBaseUrl();
}

/**
 * Business card API path prefix (Pagocards "Get card" etc.).
 * Default `/api/v1`. If your Droplet proxy already maps `/api/pago` → upstream `/api/v1`,
 * set env to empty string so requests are `baseUrl/cards/...` not `baseUrl/api/v1/cards/...`.
 */
function businessApiPrefix(): string {
  const raw = process.env.PAGO_CARD_BUSINESS_API_PREFIX;
  if (raw === '') return '';
  const p = String(raw ?? '/api/v1').trim();
  if (!p) return '';
  const norm = p.startsWith('/') ? p : `/${p}`;
  return norm.replace(/\/+$/, '');
}

/** Pagocards Admin API prefix; default `/api` (paths like `/api/admin/balance`). */
function adminApiPrefix(): string {
  const raw = process.env.PAGO_CARD_ADMIN_API_PREFIX;
  if (raw === '') return '';
  const p = String(raw ?? '/api').trim();
  if (!p) return '';
  const norm = p.startsWith('/') ? p : `/${p}`;
  return norm.replace(/\/+$/, '');
}

function businessPath(suffix: string): string {
  const suf = suffix.startsWith('/') ? suffix : `/${suffix}`;
  const pre = businessApiPrefix();
  return pre ? `${pre}${suf}` : suf;
}

function adminPath(suffix: string): string {
  const suf = suffix.startsWith('/') ? suffix : `/${suffix}`;
  const pre = adminApiPrefix();
  return pre ? `${pre}${suf}` : suf;
}

function truncateUsd(amount: number): number {
  if (!Number.isFinite(amount)) return amount;
  const sign = amount < 0 ? -1 : 1;
  const truncated = Math.trunc(Math.abs(amount) * 100) / 100;
  return sign * truncated;
}

function requireText(value: unknown, field: string): string {
  const text = String(value ?? '').trim();
  if (!text) {
    throw new PagoCardError(`${field} is required`, {
      status: 400,
      code: 'VALIDATION_ERROR',
      details: { [field]: [`${field} is required`] },
    });
  }
  return text;
}

function resolveRequestTimeout(raw: unknown): number {
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed >= 250) return Math.floor(parsed);
  const fromEnv = Number(process.env.PAGO_CARD_REQUEST_TIMEOUT_MS);
  if (Number.isFinite(fromEnv) && fromEnv >= 250) return Math.floor(fromEnv);
  return REQUEST_TIMEOUT_MS;
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = String((err as { name?: string }).name || '');
  if (name === 'TimeoutError' || name === 'AbortError') return true;
  const message = err instanceof Error ? err.message : String(err);
  return /timed out|timeout/i.test(message);
}

function resolveConfig(options: PagoCardClientOptions = {}): ResolvedPagoConfig {
  const apiKey = String(options.apiKey ?? process.env.PAGO_CARD_API_KEY ?? '').trim();
  const secretKey = String(options.secretKey ?? process.env.PAGO_CARD_SECRET_KEY ?? '').trim();
  if (!apiKey || !secretKey) {
    throw new PagoCardError(
      'Pago Card is not configured. Set PAGO_CARD_API_KEY and PAGO_CARD_SECRET_KEY.',
      { status: 500, code: 'PAGO_NOT_CONFIGURED' }
    );
  }
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new PagoCardError('fetch is not available', { status: 500, code: 'PAGO_NO_FETCH' });
  }
  const baseUrl = resolvePagoCardBaseUrl(options.baseUrl);
  if (!baseUrl) {
    throw new PagoCardError(
      'Pagocards proxy is not configured. Set PAGO_CARD_API_BASE_URL or PAGO_CARD_PROXY_HOST to your DigitalOcean proxy (whitelisted IP).',
      { status: 503, code: 'PAGO_NOT_CONFIGURED' }
    );
  }
  return {
    baseUrl,
    apiKey,
    secretKey,
    fetchImpl: fetchImpl.bind(globalThis),
  };
}

function pagoAuthHeaders(
  config: ResolvedPagoConfig,
  { withJsonContentType = false }: { withJsonContentType?: boolean } = {}
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    publickey: config.apiKey,
    secretkey: config.secretKey,
  };
  // Only set Content-Type when sending a JSON body. Some Pagocards/Get Card
  // paths reject GET requests that advertise application/json with no body.
  if (withJsonContentType) {
    headers['Content-Type'] = 'application/json';
  }
  const proxyKey = resolvePagoProxyAccessKey();
  if (proxyKey) headers[PAGO_PROXY_ACCESS_HEADER] = proxyKey;
  return headers;
}

async function pagoRequest<T>(
  config: ResolvedPagoConfig,
  method: string,
  path: string,
  options: { body?: unknown; idempotencyKey?: string; timeoutMs?: number } = {}
): Promise<T> {
  const timeoutMs = resolveRequestTimeout(options.timeoutMs);
  const startedAt = Date.now();
  const hasBody = options.body !== undefined;
  const headers = pagoAuthHeaders(config, { withJsonContentType: hasBody });
  if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;

  const requestUrl = joinPagoRequestUrl(config.baseUrl, path);
  let response: Response;
  try {
    response = await config.fetchImpl(requestUrl, {
      method,
      headers,
      body: hasBody ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timedOut = isTimeoutError(err);
    const message = err instanceof Error ? err.message : 'Pago Card request failed';
    const redactedMsg = redact(message, [config.apiKey, config.secretKey]);
    const errName = err instanceof Error ? err.name : typeof err;
    const errCode = err && typeof err === 'object' && 'code' in err ? String((err as { code?: string }).code) : '';
    if (process.env.PAGO_CARD_SILENCE_TRANSPORT_LOG !== 'true') {
      console.warn(
        '[pago] transport_fail',
        JSON.stringify({
          host: proxyHostForLog(config.baseUrl),
          method,
          path,
          url: requestUrl,
          timeoutMs,
          duration_ms: Date.now() - startedAt,
          timedOut,
          code: timedOut ? 'PAGO_TIMEOUT' : 'PAGO_NETWORK',
          errName,
          errCode,
          message: redactedMsg.slice(0, 240),
        })
      );
    }
    throw new PagoCardError(
      timedOut
        ? `Pago Card request timed out after ${timeoutMs}ms`
        : redactedMsg,
      {
        status: 0,
        code: timedOut ? 'PAGO_TIMEOUT' : 'PAGO_NETWORK',
        cause: err,
      }
    );
  }

  const text = await response.text();
  let payload: PagoEnvelope<T> | null = null;
  if (text) {
    try {
      payload = JSON.parse(text) as PagoEnvelope<T>;
    } catch {
      const status = response.status;
      const secrets = [config.apiKey, config.secretKey];
      const snippet = redact(responseSnippet(text), secrets);
      const url = requestUrl;
      const proxyDown = status === 502 || status === 503 || status === 504;
      const message = proxyDown
        ? `Pago proxy returned HTTP ${status} instead of JSON. URL: ${method} ${url}. Upstream body: ${snippet}`
        : `Pago Card returned a non-JSON response (HTTP ${status}). URL: ${method} ${url}. Upstream body: ${snippet}`;
      console.error(`[pago] non-JSON HTTP ${status} ${method} ${url} duration_ms=${Date.now() - startedAt} body=${snippet}`);
      logPagoUpstream(method, path, status, text, secrets, Date.now() - startedAt);
      throw new PagoCardError(redact(message, secrets), {
        status,
        code: 'PAGO_BAD_RESPONSE',
      });
    }
  }

  if (!response.ok || payload?.status === 'failure' || payload == null) {
    logPagoUpstream(method, path, response.status, text, [config.apiKey, config.secretKey], Date.now() - startedAt);
    const fullUrl = requestUrl;
    if (response.status === 404 && process.env.PAGO_CARD_SILENCE_HTTP_LOG !== 'true') {
      console.warn(
        '[pago] http_404',
        JSON.stringify({
          method,
          path,
          url: fullUrl,
          host: proxyHostForLog(config.baseUrl),
          businessPrefix: businessApiPrefix() || '(empty)',
          hint:
            '404 — verify proxy URL, path, card id, and Pagocards whitelist (/api/v1 stripped after /api/pago when needed)',
        })
      );
    }
    throw new PagoCardError(
      redact(
        payload?.message
          || (response.status === 404
            ? `Pago Card not found (404). Check proxy and request path — tried ${method} ${fullUrl}.`
            : `Pago Card request failed (${response.status})`),
        [config.apiKey, config.secretKey]
      ),
      {
        status: response.status,
        code: payload?.code || 'PAGO_REQUEST_FAILED',
        details: payload?.errors,
      }
    );
  }

  if (payload.data === undefined || payload.data === null) {
    if (isAdminSuccessEnvelope(path, payload)) {
      return payload as T;
    }
    logPagoUpstream(method, path, response.status, text, [config.apiKey, config.secretKey], Date.now() - startedAt);
    throw new PagoCardError(payload.message || 'Pago Card response did not include data', {
      status: response.status,
      code: 'PAGO_BAD_RESPONSE',
    });
  }

  return payload.data;
}

function normalizeCardholder(input: CardholderData | null | undefined): CreateCardInput {
  if (!input || typeof input !== 'object') {
    throw new PagoCardError('cardholderData is required', {
      status: 400,
      code: 'VALIDATION_ERROR',
      details: { cardholderData: ['cardholderData is required'] },
    });
  }
  let firstName = String(input.first_name || input.firstName || '').trim();
  let lastName = String(input.last_name || input.lastName || '').trim();
  if (!firstName || !lastName) {
    const full = String(input.name || input.cardholder_name || input.cardholderName || '').trim();
    const parts = full.split(/\s+/).filter(Boolean);
    if (!firstName && parts.length) firstName = parts[0];
    if (!lastName && parts.length > 1) lastName = parts.slice(1).join(' ');
  }
  const rawLoad = input.initial_load ?? input.initialLoad;
  const initialLoad = rawLoad == null || String(rawLoad).trim() === '' ? undefined : Number(rawLoad);
  return {
    product_code: String(input.product_code || input.productCode || '').trim(),
    first_name: firstName,
    last_name: lastName,
    email: String(input.email || '').trim(),
    initial_load: initialLoad,
    idempotencyKey: input.idempotencyKey,
  };
}

function createPagoCardClient(options: PagoCardClientOptions = {}) {
  const requestTimeoutMs = resolveRequestTimeout(options.timeoutMs);

  async function createCard(input: CreateCardInput): Promise<PagoCard> {
    const config = resolveConfig(options);
    const productCode = requireText(input?.product_code, 'product_code');
    const firstName = requireText(input?.first_name, 'first_name');
    const lastName = requireText(input?.last_name, 'last_name');
    const email = requireText(input?.email, 'email');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new PagoCardError('email must be a valid email address', {
        status: 400,
        code: 'VALIDATION_ERROR',
        details: { email: ['The email field must be a valid email address.'] },
      });
    }

    const body: Record<string, unknown> = {
      product_code: productCode,
      first_name: firstName,
      last_name: lastName,
      email,
    };

    if (input.initial_load != null) {
      if (productCode === ATM_PRODUCT_CODE) {
        throw new PagoCardError('us_493_visa_atm cards do not accept initial_load', {
          status: 400,
          code: 'VALIDATION_ERROR',
          details: { initial_load: ['Do not send initial_load for us_493_visa_atm.'] },
        });
      }
      const initialLoad = truncateUsd(Number(input.initial_load));
      if (!Number.isFinite(initialLoad) || initialLoad < MIN_INITIAL_LOAD || initialLoad > MAX_INITIAL_LOAD) {
        throw new PagoCardError(
          `initial_load must be between ${MIN_INITIAL_LOAD} and ${MAX_INITIAL_LOAD} USD`,
          {
            status: 400,
            code: 'VALIDATION_ERROR',
            details: { initial_load: [`Minimum $${MIN_INITIAL_LOAD} and maximum $${MAX_INITIAL_LOAD}.`] },
          }
        );
      }
      body.initial_load = initialLoad;
    }

    return pagoRequest<PagoCard>(config, 'POST', businessPath('/cards'), {
      body,
      idempotencyKey: input.idempotencyKey,
      timeoutMs: requestTimeoutMs,
    });
  }

  function createVirtualCard(cardholderData: CardholderData): Promise<PagoCard> {
    return createCard(normalizeCardholder(cardholderData));
  }

  async function getCardDetails(cardId: string): Promise<PagoCard> {
    const config = resolveConfig(options);
    const id = requireText(cardId, 'card_id');
    return pagoRequest<PagoCard>(config, 'GET', businessPath(`/cards/${encodeURIComponent(id)}`), {
      timeoutMs: requestTimeoutMs,
    });
  }

  async function getCardBalance(cardId: string): Promise<PagoCardBalance> {
    const card = await getCardDetails(cardId);
    if (!card?.balance || card.balance.display_amount == null) {
      throw new PagoCardError('Card balance was not returned', {
        status: 200,
        code: 'PAGO_BAD_RESPONSE',
      });
    }
    return card.balance;
  }

  /**
   * Fund a card. `amount` is the USD taken from the platform USDT balance.
   * Accepts topUpCard(cardId, amount) or topUpCard({ cardId, amount }).
   */
  async function topUpCard(
    cardIdOrInput: string | TopUpCardInput,
    amount?: number,
    extra: { idempotencyKey?: string } = {}
  ): Promise<PagoCardFundResult> {
    const config = resolveConfig(options);
    const input: TopUpCardInput = typeof cardIdOrInput === 'object' && cardIdOrInput !== null
      ? cardIdOrInput
      : {
        cardId: String(cardIdOrInput || ''),
        amount: Number(amount),
        idempotencyKey: extra.idempotencyKey,
      };
    const cardId = requireText(input.cardId, 'card_id');
    const fundAmount = truncateUsd(Number(input.amount));
    if (!Number.isFinite(fundAmount) || fundAmount < MIN_TOP_UP) {
      throw new PagoCardError(`amount must be at least ${MIN_TOP_UP} USD`, {
        status: 400,
        code: 'VALIDATION_ERROR',
        details: { amount: [`The minimum top-up amount is $${MIN_TOP_UP}.`] },
      });
    }
    return pagoRequest<PagoCardFundResult>(
      config,
      'POST',
      businessPath(`/cards/${encodeURIComponent(cardId)}/fund`),
      {
        body: { amount: fundAmount },
        idempotencyKey: input.idempotencyKey,
        timeoutMs: requestTimeoutMs,
      }
    );
  }

  async function withdrawCard(
    cardIdOrInput: string | { cardId: string; amount: number; idempotencyKey?: string },
    amount?: number,
    extra: { idempotencyKey?: string } = {}
  ): Promise<PagoCardFundResult> {
    const config = resolveConfig(options);
    const input = typeof cardIdOrInput === 'object' && cardIdOrInput !== null
      ? cardIdOrInput
      : {
        cardId: String(cardIdOrInput || ''),
        amount: Number(amount),
        idempotencyKey: extra.idempotencyKey,
      };
    const cardId = requireText(input.cardId, 'card_id');
    const withdrawAmount = truncateUsd(Number(input.amount));
    if (!Number.isFinite(withdrawAmount) || withdrawAmount <= 0) {
      throw new PagoCardError('amount must be greater than zero', {
        status: 400,
        code: 'VALIDATION_ERROR',
        details: { amount: ['Enter a valid withdraw amount.'] },
      });
    }
    return pagoRequest<PagoCardFundResult>(
      config,
      'POST',
      businessPath(`/cards/${encodeURIComponent(cardId)}/withdraw`),
      {
        body: { amount: withdrawAmount },
        idempotencyKey: input.idempotencyKey,
        timeoutMs: requestTimeoutMs,
      }
    );
  }

  async function blockCard(cardId: string, extra: { idempotencyKey?: string } = {}): Promise<PagoCard> {
    const config = resolveConfig(options);
    const id = requireText(cardId, 'card_id');
    return pagoRequest<PagoCard>(config, 'POST', businessPath(`/cards/${encodeURIComponent(id)}/block`), {
      idempotencyKey: extra.idempotencyKey,
      timeoutMs: requestTimeoutMs,
    });
  }

  async function unblockCard(cardId: string, extra: { idempotencyKey?: string } = {}): Promise<PagoCard> {
    const config = resolveConfig(options);
    const id = requireText(cardId, 'card_id');
    return pagoRequest<PagoCard>(config, 'POST', businessPath(`/cards/${encodeURIComponent(id)}/unblock`), {
      idempotencyKey: extra.idempotencyKey,
      timeoutMs: requestTimeoutMs,
    });
  }

  async function terminateCard(cardId: string, extra: { idempotencyKey?: string } = {}): Promise<PagoCard> {
    const config = resolveConfig(options);
    const id = requireText(cardId, 'card_id');
    return pagoRequest<PagoCard>(config, 'POST', businessPath(`/cards/${encodeURIComponent(id)}/terminate`), {
      idempotencyKey: extra.idempotencyKey,
      timeoutMs: requestTimeoutMs,
    });
  }

  /**
   * List cards for an email + product. Pago returns `{ cards: [...] }`
   * (not always the usual `{ status, data }` envelope).
   */
  async function listCardsByEmail(input: {
    email: string;
    product_code: PagoCardProductCode;
  }): Promise<PagoCardSummary[]> {
    const config = resolveConfig(options);
    const email = requireText(input?.email, 'email');
    const productCode = requireText(input?.product_code, 'product_code');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new PagoCardError('email must be a valid email address', {
        status: 400,
        code: 'VALIDATION_ERROR',
        details: { email: ['The email field must be a valid email address.'] },
      });
    }

    const headers = pagoAuthHeaders(config, { withJsonContentType: true });

    const listPath = businessPath('/cards/getallcards');
    const listRequestUrl = joinPagoRequestUrl(config.baseUrl, listPath);
    let response: Response;
    try {
      response = await config.fetchImpl(listRequestUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ email, product_code: productCode }),
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch (err) {
      const timedOut = isTimeoutError(err);
      const message = err instanceof Error ? err.message : 'Pago Card request failed';
      const redactedMsg = redact(message, [config.apiKey, config.secretKey]);
      const errName = err instanceof Error ? err.name : typeof err;
      const errCode = err && typeof err === 'object' && 'code' in err ? String((err as { code?: string }).code) : '';
      if (process.env.PAGO_CARD_SILENCE_TRANSPORT_LOG !== 'true') {
        console.warn(
          '[pago] transport_fail',
          JSON.stringify({
            host: proxyHostForLog(config.baseUrl),
            method: 'POST',
            path: listPath,
            url: listRequestUrl,
            timeoutMs: requestTimeoutMs,
            timedOut,
            code: timedOut ? 'PAGO_TIMEOUT' : 'PAGO_NETWORK',
            errName,
            errCode,
            message: redactedMsg.slice(0, 240),
          })
        );
      }
      throw new PagoCardError(
        timedOut
          ? `Pago Card request timed out after ${requestTimeoutMs}ms`
          : redactedMsg,
        {
          status: 0,
          code: timedOut ? 'PAGO_TIMEOUT' : 'PAGO_NETWORK',
          cause: err,
        }
      );
    }

    const text = await response.text();
    let payload: Record<string, unknown> | null = null;
    if (text) {
      try {
        payload = JSON.parse(text) as Record<string, unknown>;
      } catch {
        throw new PagoCardError(
          redact(`Pago Card returned a non-JSON response (HTTP ${response.status})`, [
            config.apiKey,
            config.secretKey,
          ]),
          { status: response.status, code: 'PAGO_BAD_RESPONSE' }
        );
      }
    }

    if (!response.ok || payload?.status === 'failure' || payload == null) {
      const fullUrl = listRequestUrl;
      if (response.status === 404 && process.env.PAGO_CARD_SILENCE_HTTP_LOG !== 'true') {
        console.warn(
          '[pago] http_404',
          JSON.stringify({
            method: 'POST',
            path: listPath,
            url: fullUrl,
            host: proxyHostForLog(config.baseUrl),
            businessPrefix: businessApiPrefix() || '(empty)',
            hint:
              '404 — verify PAGO_CARD_API_BASE_URL proxy path, card id, and Pagocards whitelist',
          })
        );
      }
      throw new PagoCardError(
        redact(
          String(
            payload?.message
              || (response.status === 404
                ? `Pago Card not found (404). Check proxy and card id — tried POST ${fullUrl}.`
                : `Pago Card request failed (${response.status})`)
          ),
          [config.apiKey, config.secretKey]
        ),
        {
          status: response.status,
          code: String(payload?.code || 'PAGO_REQUEST_FAILED'),
          details: payload?.errors as Record<string, string[]> | undefined,
        }
      );
    }

    const data = payload.data;
    const rawList = Array.isArray(payload.cards)
      ? payload.cards
      : (data && typeof data === 'object' && Array.isArray((data as { cards?: unknown }).cards)
        ? (data as { cards: unknown[] }).cards
        : Array.isArray(data)
          ? data
          : []);

    return (rawList as PagoCardSummary[]).map((row) => ({
      ...row,
      product_code: row.product_code || productCode,
    }));
  }

  /** Pagocards Admin API — platform wallet balances (funding, visa, giftcard). */
  async function getAdminBalance(): Promise<Record<string, unknown>> {
    const config = resolveConfig(options);
    return pagoRequest<Record<string, unknown>>(config, 'GET', adminPath('/admin/balance'), {
      timeoutMs: requestTimeoutMs,
    });
  }

  /**
   * Pagocards Admin API — all issued cards across users.
   * Docs: POST /api/admin/allcards body `{ brand, per_page }`.
   */
  async function listAdminAllCards(input: {
    brand?: string;
    per_page?: number;
    page?: number;
  } = {}): Promise<Record<string, unknown>> {
    const config = resolveConfig(options);
    const brand = String(input?.brand || 'visa').trim() || 'visa';
    const perPageRaw = Number(input?.per_page);
    const perPage = Number.isFinite(perPageRaw) && perPageRaw > 0
      ? Math.min(100, Math.floor(perPageRaw))
      : 20;
    const body: Record<string, unknown> = { brand, per_page: perPage };
    const page = Number(input?.page);
    if (Number.isFinite(page) && page > 0) body.page = Math.floor(page);
    return pagoRequest<Record<string, unknown>>(config, 'POST', adminPath('/admin/allcards'), {
      body,
      timeoutMs: requestTimeoutMs,
    });
  }

  function adminListQuery(query: Record<string, string | number | undefined> = {}): string {
    const params = new URLSearchParams();
    const page = query.page_number ?? query.page;
    const perPage = query.per_page;
    if (page !== undefined && page !== null && String(page).trim() !== '') {
      params.set('page_number', String(page));
    }
    if (perPage !== undefined && perPage !== null && String(perPage).trim() !== '') {
      params.set('per_page', String(perPage));
    }
    for (const key of ['uuid', 'searchterm']) {
      const value = query[key];
      if (value === undefined || value === null || String(value).trim() === '') continue;
      params.set(key, String(value));
    }
    return params.toString();
  }

  async function listAdminTransactions(query: Record<string, string | number | undefined> = {}): Promise<unknown> {
    const config = resolveConfig(options);
    const qs = adminListQuery(query);
    return pagoRequest(config, 'GET', `${adminPath('/admin/transactions')}${qs ? `?${qs}` : ''}`, {
      timeoutMs: requestTimeoutMs,
    });
  }

  async function listAdminDeposits(query: Record<string, string | number | undefined> = {}): Promise<unknown> {
    const config = resolveConfig(options);
    const qs = adminListQuery(query);
    return pagoRequest(config, 'GET', `${adminPath('/admin/deposits')}${qs ? `?${qs}` : ''}`, {
      timeoutMs: requestTimeoutMs,
    });
  }

  /**
   * Recent card activity. Docs: GET /api/v1/cards/{card_id}/transactions?pageNum=1
   * 3DS OTPs are not a dedicated list endpoint; callers scan rows for otp fields.
   */
  async function listCardTransactions(cardId: string, pageNum = 1): Promise<{
    transactions?: unknown[];
    pagination?: unknown;
  }> {
    const config = resolveConfig(options);
    const id = requireText(cardId, 'card_id');
    const page = Number.isFinite(Number(pageNum)) && Number(pageNum) > 0
      ? Math.floor(Number(pageNum))
      : 1;
    // Keep pageNum in the path string — joinPagoRequestUrl splits search correctly.
    return pagoRequest(
      config,
      'GET',
      `${businessPath(`/cards/${encodeURIComponent(id)}/transactions`)}?pageNum=${page}`,
      { timeoutMs: requestTimeoutMs }
    );
  }

  return {
    createVirtualCard,
    createCard,
    getCardDetails,
    getCardBalance,
    topUpCard,
    withdrawCard,
    blockCard,
    unblockCard,
    terminateCard,
    getAdminBalance,
    listAdminAllCards,
    listAdminTransactions,
    listAdminDeposits,
    listCardsByEmail,
    listCardTransactions,
  };
}

function createVirtualCard(cardholderData: CardholderData): Promise<PagoCard> {
  return createPagoCardClient().createVirtualCard(cardholderData);
}

function createCard(input: CreateCardInput): Promise<PagoCard> {
  return createVirtualCard(input);
}

function getCardDetails(cardId: string): Promise<PagoCard> {
  return createPagoCardClient().getCardDetails(cardId);
}

function getCardBalance(cardId: string): Promise<PagoCardBalance> {
  return createPagoCardClient().getCardBalance(cardId);
}

function topUpCard(
  cardIdOrInput: string | TopUpCardInput,
  amount?: number,
  extra?: { idempotencyKey?: string }
): Promise<PagoCardFundResult> {
  return createPagoCardClient().topUpCard(cardIdOrInput, amount, extra);
}

function withdrawCard(
  cardIdOrInput: string | { cardId: string; amount: number; idempotencyKey?: string },
  amount?: number,
  extra?: { idempotencyKey?: string }
): Promise<PagoCardFundResult> {
  return createPagoCardClient().withdrawCard(cardIdOrInput, amount, extra);
}

function blockCard(cardId: string, extra?: { idempotencyKey?: string }): Promise<PagoCard> {
  return createPagoCardClient().blockCard(cardId, extra);
}

function unblockCard(cardId: string, extra?: { idempotencyKey?: string }): Promise<PagoCard> {
  return createPagoCardClient().unblockCard(cardId, extra);
}

function terminateCard(cardId: string, extra?: { idempotencyKey?: string }): Promise<PagoCard> {
  return createPagoCardClient().terminateCard(cardId, extra);
}

function listCardsByEmail(input: {
  email: string;
  product_code: PagoCardProductCode;
}): Promise<PagoCardSummary[]> {
  return createPagoCardClient().listCardsByEmail(input);
}

function listCardTransactions(cardId: string, pageNum = 1) {
  return createPagoCardClient().listCardTransactions(cardId, pageNum);
}

function getAdminBalance() {
  return createPagoCardClient().getAdminBalance();
}

function listAdminAllCards(input?: { brand?: string; per_page?: number; page?: number }) {
  return createPagoCardClient().listAdminAllCards(input);
}

function listAdminTransactions(query?: Record<string, string | number | undefined>) {
  return createPagoCardClient().listAdminTransactions(query);
}

function listAdminDeposits(query?: Record<string, string | number | undefined>) {
  return createPagoCardClient().listAdminDeposits(query);
}

module.exports = {
  PagoCardError,
  resolvePagoCardBaseUrl,
  /** @internal exported for proxy/path tests */
  businessApiPrefix,
  joinPagoRequestUrl,
  createPagoCardClient,
  createVirtualCard,
  createCard,
  getCardDetails,
  getCardBalance,
  topUpCard,
  withdrawCard,
  blockCard,
  unblockCard,
  terminateCard,
  listCardsByEmail,
  listCardTransactions,
  getAdminBalance,
  listAdminAllCards,
  listAdminTransactions,
  listAdminDeposits,
  truncateUsd,
  MIN_REMAINING_AFTER_WITHDRAW,
};
