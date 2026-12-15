const FORMSUBMIT_ENDPOINT = 'https://formsubmit.co/ajax/jefrincorreya@gmail.com';
// FormSubmit delivery is activated for this domain, so relayed submissions are attributed to it.
const SITE_ORIGIN = 'https://www.jeffsec.in';
const SITE_REFERER = 'https://www.jeffsec.in/contact';
const ALLOWED_ORIGINS = new Set(['https://www.jeffsec.in', 'https://jeffsec.in']);

const LIMITS = { name: 100, email: 254, message: 5000, interest: 80 };
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const UPSTREAM_TIMEOUT_MS = 40_000;

// Best-effort, per-instance limiter: serverless instances do not share memory,
// so this slows abuse from a single client rather than enforcing a global quota.
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 5;
const hits = new Map();

export const config = {
  maxDuration: 60,
};

function header(req, name) {
  const value = req.headers?.[name];
  return Array.isArray(value) ? value[0] : value || '';
}

function isAllowedOrigin(req) {
  const origin = header(req, 'origin');
  if (!origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  try {
    const host = header(req, 'x-forwarded-host') || header(req, 'host');
    return Boolean(host) && new URL(origin).host === host;
  } catch {
    return false;
  }
}

function isRateLimited(req) {
  const ip = header(req, 'x-forwarded-for').split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter(time => now - time < RATE_WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) {
    for (const [key, times] of hits) if (times.every(time => now - time >= RATE_WINDOW_MS)) hits.delete(key);
  }
  return recent.length > RATE_MAX;
}

function field(body, key, fallback = '') {
  const value = body[key] ?? fallback;
  return typeof value === 'string' ? value.trim() : '';
}

function reject(res, status, message) {
  return res.status(status).json({ success: false, message });
}

export default async function handler(req, res) {
  const origin = header(req, 'origin');
  const allowed = isAllowedOrigin(req);
  if (allowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
  }

  if (req.method === 'OPTIONS') {
    return res.status(allowed ? 204 : 403).end();
  }
  if (req.method !== 'POST') {
    return reject(res, 405, 'Method not allowed.');
  }
  if (!allowed) {
    return reject(res, 403, 'Submissions are only accepted from this website.');
  }
  if (isRateLimited(req)) {
    res.setHeader('Retry-After', String(RATE_WINDOW_MS / 1000));
    return reject(res, 429, 'Too many messages. Please try again later or email directly.');
  }

  let body;
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  } catch {
    return reject(res, 400, 'Invalid request body.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return reject(res, 400, 'Invalid request body.');
  }

  const name = field(body, 'name');
  const email = field(body, 'email');
  const message = field(body, 'message');
  const interest = field(body, 'interest', 'SOC opportunity') || 'SOC opportunity';

  if (field(body, '_honey')) {
    return reject(res, 400, 'Submission rejected.');
  }
  if (!name || !email || !message) {
    return reject(res, 400, 'Name, email, and message are required.');
  }
  if (name.length > LIMITS.name || email.length > LIMITS.email || message.length > LIMITS.message || interest.length > LIMITS.interest) {
    return reject(res, 400, 'One or more fields are too long.');
  }
  if (!EMAIL_PATTERN.test(email)) {
    return reject(res, 400, 'Please provide a valid email address.');
  }

  try {
    const upstream = await fetch(FORMSUBMIT_ENDPOINT, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Origin: SITE_ORIGIN,
        Referer: SITE_REFERER,
      },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      body: JSON.stringify({
        name,
        email,
        message,
        interest,
        _subject: `Portfolio · ${interest} — ${name}`,
        _template: 'table',
        _honey: '',
      }),
    });

    const data = await upstream.json().catch(() => ({}));
    if (upstream.ok && (data.success === true || data.success === 'true')) {
      return res.status(200).json({ success: true, message: 'The form was submitted successfully.' });
    }
    console.error('Contact relay rejected upstream', upstream.status, data?.message);
    return reject(res, 502, 'The message could not be delivered. Please email directly.');
  } catch (error) {
    console.error('Contact relay failed', error instanceof Error ? error.message : error);
    return reject(res, 502, 'The message could not be delivered. Please email directly.');
  }
}
