// Just Clank Market — launch history stored in Upstash KV (same store the
// operator connected in Vercel for X tokens). Every successful launch is
// pushed to a capped list; the Market section on the site reads it back via
// /api/market. Recording must never fail a launch: callers catch errors.
const LIST_KEY = 'justclank:launches';
const MAX_HISTORY = 200;

const kv = () => ({
  url: String(process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/$/, ''),
  token: String(process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '').trim(),
});
export const hasKv = () => !!(kv().url && kv().token);

async function kvCmd(...args) {
  const { url, token } = kv();
  const r = await fetch(url, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(args), signal: AbortSignal.timeout(10000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('KV error (' + r.status + ')');
  return j.result;
}

// Public-safe fields only: no secrets, nothing the launch response does not
// already show the user.
export async function recordLaunch({ name, symbol, handle, creator, token, txHash, image, tax }) {
  if (!hasKv() || !token) return false;
  const entry = {
    name: String(name || '').slice(0, 60),
    symbol: String(symbol || '').slice(0, 10),
    handle: String(handle || '').slice(0, 15),
    creator: creator || null,
    token,
    txHash: txHash || null,
    image: image || null, // ipfs://… or null
    tax: typeof tax === 'number' ? tax : null,
    ts: Date.now(),
  };
  await kvCmd('LPUSH', LIST_KEY, JSON.stringify(entry));
  await kvCmd('LTRIM', LIST_KEY, 0, MAX_HISTORY - 1);
  return true;
}

export async function listLaunches(limit = 50) {
  if (!hasKv()) return { configured: false, launches: [] };
  const rows = await kvCmd('LRANGE', LIST_KEY, 0, Math.max(0, limit - 1));
  const launches = (rows || []).map(r => { try { return JSON.parse(r); } catch { return null; } })
    .filter(x => x && x.token);
  return { configured: true, launches };
}
