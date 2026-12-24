// X OAuth 2.0 (PKCE) for @justclankbot auto-post. Server-side only.
// Env: X_CLIENT_ID, X_CLIENT_SECRET (confidential client).
// Durable token store (refresh tokens rotate/single-use, so persistence is
// required): Upstash Redis REST via KV_REST_API_URL/KV_REST_API_TOKEN or
// UPSTASH_REDIS_REST_URL/UPSTASH_REDIS_REST_TOKEN. Without it, X_REFRESH_TOKEN
// env is a one-shot fallback (rotation cannot be persisted).
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export const X_REDIRECT_URI = process.env.X_REDIRECT_URI || 'https://www.justclank.xyz/';
export const X_SCOPES = 'tweet.read tweet.write users.read offline.access';
const STORE_KEY = 'justclank:x-oauth2';

export const xClient = () => ({
  id: String(process.env.X_CLIENT_ID || '').trim(),
  secret: String(process.env.X_CLIENT_SECRET || '').trim(),
});
const kv = () => ({
  url: String(process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/$/, ''),
  token: String(process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '').trim(),
});
export const hasKv = () => !!(kv().url && kv().token);

function encKey() {
  const s = String(process.env.X_TOKEN_ENCRYPTION_KEY || process.env.X_CLIENT_SECRET || '');
  return createHash('sha256').update('justclank-x:' + s).digest();
}
function encrypt(obj) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', encKey(), iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map(b => b.toString('base64url')).join('.');
}
function decrypt(s) {
  const [iv, tag, data] = String(s).split('.').map(x => Buffer.from(x, 'base64url'));
  const d = createDecipheriv('aes-256-gcm', encKey(), iv);
  d.setAuthTag(tag);
  return JSON.parse(Buffer.concat([d.update(data), d.final()]).toString('utf8'));
}
async function kvCmd(...args) {
  const { url, token } = kv();
  const r = await fetch(url, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(args), signal: AbortSignal.timeout(10000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Token store error (' + r.status + ')');
  return j.result;
}
export async function saveXTokens(t) {
  if (!hasKv()) return false;
  await kvCmd('SET', STORE_KEY, encrypt(t));
  return true;
}
export async function loadXTokens() {
  if (hasKv()) {
    const v = await kvCmd('GET', STORE_KEY).catch(() => null);
    if (v) { try { return decrypt(v); } catch { /* fall through */ } }
  }
  const refresh = String(process.env.X_REFRESH_TOKEN || '').trim();
  return refresh ? { refreshToken: refresh, accessToken: null, expiresAt: 0, username: 'justclankbot', fromEnv: true } : null;
}

async function tokenRequest(params) {
  const { id, secret } = xClient();
  if (!id || !secret) throw new Error('X_CLIENT_ID/X_CLIENT_SECRET not set in Vercel env.');
  const r = await fetch('https://api.x.com/2/oauth2/token', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: 'Basic ' + Buffer.from(id + ':' + secret).toString('base64'),
    },
    body: new URLSearchParams(params), signal: AbortSignal.timeout(15000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    throw new Error('X token error (' + r.status + '): ' + String(j.error_description || j.error || 'unknown').slice(0, 160));
  }
  return {
    accessToken: j.access_token,
    refreshToken: j.refresh_token || null,
    expiresAt: Date.now() + Math.max(60, (j.expires_in || 7200) - 120) * 1000,
    scope: j.scope || '',
  };
}
export const exchangeCode = (code, verifier) => tokenRequest({
  grant_type: 'authorization_code', code, redirect_uri: X_REDIRECT_URI, code_verifier: verifier,
});

let cached = null; // per-instance access-token cache
export async function getXAccessToken() {
  if (cached && cached.expiresAt > Date.now()) return cached;
  const stored = await loadXTokens();
  if (!stored?.refreshToken && !stored?.accessToken) return null;
  if (stored.accessToken && stored.expiresAt > Date.now()) { cached = stored; return stored; }
  const fresh = await tokenRequest({ grant_type: 'refresh_token', refresh_token: stored.refreshToken });
  const merged = { ...stored, ...fresh, refreshToken: fresh.refreshToken || stored.refreshToken };
  // Persist the rotated refresh token BEFORE using the access token.
  merged.persisted = await saveXTokens(merged).catch(() => false);
  cached = merged;
  return merged;
}

export async function postToX(text) {
  const t = await getXAccessToken();
  if (!t) return { posted: false, skipped: 'X not connected yet. Operator: open https://www.justclank.xyz/connect-x.html and connect @justclankbot once.' };
  const r = await fetch('https://api.x.com/2/tweets', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + t.accessToken, 'content-type': 'application/json' },
    body: JSON.stringify({ text }), signal: AbortSignal.timeout(15000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return { posted: false, error: 'X post failed (' + r.status + '): ' + String(j?.detail || j?.title || j?.errors?.[0]?.message || 'unknown').slice(0, 200) };
  const id = j?.data?.id || null;
  return { posted: true, id, url: id ? 'https://x.com/justclankbot/status/' + id : null, ...(t.persisted === false && t.fromEnv ? { note: 'Refresh token rotated but no KV store configured — reconnect may be needed. Add Upstash KV in Vercel.' } : {}) };
}
