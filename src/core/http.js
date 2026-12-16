'use strict';
// Small fetch helpers: retries with back-off for rate limits, server errors and dropped connections.

class HttpError extends Error {
  constructor(status, message, body) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.body = body;
  }
}

class CancelledError extends Error {
  constructor() { super('Cancelled'); this.name = 'CancelledError'; this.cancelled = true; }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new CancelledError());
    const t = setTimeout(() => { if (signal) signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    function onAbort() { clearTimeout(t); reject(new CancelledError()); }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

// Tests shrink the waits between retries.
const timing = { scale: 1 };

const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504]);

// Google's 750 GB-a-day upload cap looks like a rate limit but needs a long pause, not a quick retry.
const DAILY_LIMIT = /User rate limit exceeded\.|uploadLimitExceeded|dailyLimitExceeded/;
const STORAGE_FULL = /storageQuotaExceeded|quotaLimitReached|insufficientStorage|"code":\s*"quotaLimitReached"|teamDriveFileLimitExceeded/;

async function isRetryable(res) {
  if (res.status === 507) return false;
  if (RETRY_STATUS.has(res.status)) return true;
  if (res.status === 403) {
    // Google uses 403 for rate limits.
    try {
      const text = await res.clone().text();
      if (DAILY_LIMIT.test(text) || STORAGE_FULL.test(text)) return false;
      return /rateLimitExceeded|userRateLimitExceeded|backendError/.test(text);
    } catch (_) { return false; }
  }
  return false;
}

// What kind of problem an error is, so the copy can wait, retry or stop.
function classify(err) {
  if (!err) return 'other';
  if (err.cancelled) return 'cancelled';
  const text = `${err.message || ''} ${err.body || ''}`;
  if (err.status === 507 || STORAGE_FULL.test(text)) return 'storage-full';
  if (DAILY_LIMIT.test(text)) return 'daily-limit';
  if (err.status === 0) return 'offline';
  if (err.status === 401 || err.needsSignIn) return 'signin';
  if (RETRY_STATUS.has(err.status) || /rateLimitExceeded|backendError|cut short/.test(text)) return 'busy';
  return 'other';
}

function retryDelay(res, attempt) { return retryDelay_(res, attempt) * timing.scale; }

function retryDelay_(res, attempt) {
  const ra = res && res.headers && res.headers.get('retry-after');
  if (ra) {
    const secs = Number(ra);
    if (!Number.isNaN(secs)) return Math.min(secs * 1000, 120000);
    const when = Date.parse(ra);
    if (!Number.isNaN(when)) return Math.max(0, Math.min(when - Date.now(), 120000));
  }
  const base = Math.min(1000 * 2 ** attempt, 60000);
  return base / 2 + Math.random() * base / 2;
}

// fetch with retries. Returns the Response (which may be a non-2xx the caller handles).
async function fetchRetry(url, init = {}, opts = {}) {
  const retries = opts.retries ?? 8;
  const signal = init.signal;
  const fetchImpl = opts.fetch || globalThis.fetch;
  let attempt = 0;
  for (;;) {
    if (signal && signal.aborted) throw new CancelledError();
    let res;
    try {
      res = await fetchImpl(url, init);
    } catch (err) {
      if (signal && signal.aborted) throw new CancelledError();
      if (attempt >= retries) throw new HttpError(0, 'Network problem: ' + (err.cause?.code || err.message));
      await sleep(retryDelay(null, attempt++), signal);
      continue;
    }
    if (attempt < retries && await isRetryable(res)) {
      try { await res.arrayBuffer(); } catch (_) { /* drain */ }
      await sleep(retryDelay(res, attempt++), signal);
      continue;
    }
    return res;
  }
}

async function errorFromResponse(res, what) {
  let text = '';
  try { text = await res.text(); } catch (_) { /* ignore */ }
  let msg = '';
  try {
    const j = JSON.parse(text);
    msg = j.error?.message || j.error_description || (typeof j.error === 'string' ? j.error : '') || '';
  } catch (_) { msg = text.slice(0, 200); }
  return new HttpError(res.status, `${what} failed (${res.status})${msg ? ': ' + msg : ''}`, text);
}

module.exports = { HttpError, CancelledError, sleep, fetchRetry, errorFromResponse, classify, timing };
