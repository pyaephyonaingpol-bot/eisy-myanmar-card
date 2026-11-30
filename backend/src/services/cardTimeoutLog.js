'use strict';

/**
 * Safe timeout log for card list, create, details, and the Pagocards proxy.
 * Records the route, upstream host/path, and duration. Query strings, secrets,
 * PANs, and CVVs are not included.
 */

function safeUpstreamTarget(target) {
  const raw = String(target || '').trim();
  if (!raw) return null;
  const noQuery = raw.split('?')[0].split('#')[0];
  try {
    const url = new URL(noQuery);
    return `${url.host}${url.pathname}`.slice(0, 180);
  } catch {
    return noQuery
      .replace(/[A-Za-z0-9_-]{24,}/g, ':id')
      .slice(0, 180);
  }
}

function logCardTimeout({
  route,
  upstream = null,
  durationMs = null,
  code = 'CARD_REQUEST_TIMEOUT',
  status = 504,
} = {}) {
  const duration = Number(durationMs);
  console.warn('[card-timeout]', JSON.stringify({
    route: String(route || '').slice(0, 140),
    upstream: safeUpstreamTarget(upstream),
    duration_ms: Number.isFinite(duration) ? Math.max(0, Math.round(duration)) : null,
    code: String(code || 'CARD_REQUEST_TIMEOUT').slice(0, 64),
    status: Number(status) || null,
  }));
}

module.exports = {
  logCardTimeout,
  safeUpstreamTarget,
};
