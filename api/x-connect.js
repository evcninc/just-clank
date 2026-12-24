// One-time connect for @justclankbot (OAuth 2.0 + PKCE).
// GET  /api/x-connect          -> redirect to X authorize (sets PKCE cookie)
// GET  /api/x-connect?status=1 -> { configured, connected, username, store }
// POST /api/x-connect {code,state} -> exchange (called from homepage, which
//   is the registered callback https://www.justclank.xyz/), verify the
//   account is @justclankbot, store tokens encrypted in KV when available.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { X_REDIRECT_URI, X_SCOPES, exchangeCode, hasKv, loadXTokens, saveXTokens, xClient } from './_x.js';

const COOKIE = 'jc_x_pkce';
const b64url = b => b.toString('base64url');
function readCookie(req) {
  const raw = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(COOKIE + '='));
  if (!raw) return null;
  try { return JSON.parse(Buffer.from(decodeURIComponent(raw.slice(COOKIE.length + 1)), 'base64url').toString('utf8')); }
  catch { return null; }
}
const cookieHeader = (value, maxAge) =>
  `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

export default async function handler(req, res) {
  const { id, secret } = xClient();
  if (req.method === 'GET' && req.query?.status) {
    const t = await loadXTokens().catch(() => null);
    return res.status(200).json({
      configured: !!(id && secret),
      connected: !!(t?.refreshToken || t?.accessToken),
      username: t?.username || null,
      store: hasKv() ? 'kv' : (process.env.X_REFRESH_TOKEN ? 'env' : 'none'),
    });
  }
  if (req.method === 'GET') {
    if (!id || !secret) return res.status(200).send('X_CLIENT_ID / X_CLIENT_SECRET belum diset di Vercel env.');
    const verifier = b64url(randomBytes(48));
    const state = b64url(randomBytes(24));
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    res.setHeader('Set-Cookie', cookieHeader(b64url(Buffer.from(JSON.stringify({ verifier, state }))), 600));
    const url = 'https://x.com/i/oauth2/authorize?' + new URLSearchParams({
      response_type: 'code', client_id: id, redirect_uri: X_REDIRECT_URI,
      scope: X_SCOPES, state, code_challenge: challenge, code_challenge_method: 'S256',
    });
    res.writeHead(302, { Location: url });
    return res.end();
  }
  if (req.method === 'POST') {
    const { code, state } = req.body || {};
    const saved = readCookie(req);
    res.setHeader('Set-Cookie', cookieHeader('', 0));
    if (!code || !saved?.verifier || !state ||
        saved.state.length !== String(state).length ||
        !timingSafeEqual(Buffer.from(saved.state), Buffer.from(String(state)))) {
      return res.status(400).json({ ok: false, message: 'Connect session expired or invalid. Open connect-x.html and try again (code expires in 30 seconds).' });
    }
    try {
      const tokens = await exchangeCode(String(code), saved.verifier);
      const me = await fetch('https://api.x.com/2/users/me', {
        headers: { authorization: 'Bearer ' + tokens.accessToken }, signal: AbortSignal.timeout(15000),
      }).then(r => r.json()).catch(() => ({}));
      const username = me?.data?.username || null;
      if (!username || username.toLowerCase() !== 'justclankbot') {
        return res.status(403).json({ ok: false, message: 'Connected account is @' + (username || '?') + ', not @justclankbot. Nothing stored. Log in to X as @justclankbot first.' });
      }
      const record = { ...tokens, username };
      const persisted = await saveXTokens(record).catch(() => false);
      if (persisted) return res.status(200).json({ ok: true, username, stored: 'kv', message: 'Connected @justclankbot. Auto-post is active.' });
      // No KV store: hand the refresh token back once to the operator who
      // just authorized as @justclankbot, to paste into Vercel env.
      return res.status(200).json({
        ok: true, username, stored: 'none', refreshToken: tokens.refreshToken,
        message: 'Connected, but no KV store is configured. Copy the refresh token into Vercel env X_REFRESH_TOKEN and redeploy — and add Upstash KV for durable rotation.',
      });
    } catch (e) {
      return res.status(200).json({ ok: false, message: String(e.message || e).slice(0, 250) });
    }
  }
  return res.status(405).json({ error: 'GET or POST only' });
}
