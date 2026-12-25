// GET /api/market — recent tokens launched through Just Clank (history
// recorded in KV at launch time, see api/_market.js), enriched with 24h
// trading volume (USD) from GeckoTerminal, DexScreener as fallback.
// Volume is null when no indexer reports trades yet — shown honestly as
// "—" on the site, never invented. Public, read-only.
import { listLaunches } from './_market.js';

async function geckoVolumes(addresses) {
  const out = new Map();
  for (let i = 0; i < addresses.length; i += 30) {
    const batch = addresses.slice(i, i + 30);
    const r = await fetch(
      'https://api.geckoterminal.com/api/v2/networks/base/tokens/multi/' + batch.join(','),
      { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) continue;
    const j = await r.json().catch(() => ({}));
    for (const t of j.data || []) {
      const a = t.attributes || {};
      const v = a.volume_usd && a.volume_usd.h24;
      if (a.address && v != null && isFinite(Number(v))) {
        out.set(a.address.toLowerCase(), {
          volume24h: Number(v),
          priceUsd: a.price_usd != null ? Number(a.price_usd) : null,
          mcapUsd: a.fdv_usd != null ? Number(a.fdv_usd) : null,
        });
      }
    }
  }
  return out;
}

async function dexVolumes(addresses) {
  const out = new Map();
  for (let i = 0; i < addresses.length; i += 30) {
    const batch = addresses.slice(i, i + 30);
    const r = await fetch('https://api.dexscreener.com/tokens/v1/base/' + batch.join(','),
      { signal: AbortSignal.timeout(8000) });
    if (!r.ok) continue;
    const pairs = await r.json().catch(() => []);
    for (const p of Array.isArray(pairs) ? pairs : []) {
      const addr = p.baseToken && p.baseToken.address && p.baseToken.address.toLowerCase();
      const v = p.volume && p.volume.h24;
      if (!addr || v == null) continue;
      const prev = out.get(addr);
      if (!prev || Number(v) > prev.volume24h) {
        out.set(addr, {
          volume24h: Number(v),
          priceUsd: p.priceUsd != null ? Number(p.priceUsd) : null,
          mcapUsd: p.marketCap != null ? Number(p.marketCap) : (p.fdv != null ? Number(p.fdv) : null),
        });
      }
    }
  }
  return out;
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });
  try {
    const { configured, launches } = await listLaunches(50);
    let volumes = new Map();
    if (launches.length) {
      const addresses = launches.map(l => String(l.token).toLowerCase());
      try { volumes = await geckoVolumes(addresses); } catch { /* fall through */ }
      const missing = addresses.filter(a => !volumes.has(a));
      if (missing.length) {
        try {
          const dex = await dexVolumes(missing);
          for (const [k, v] of dex) volumes.set(k, v);
        } catch { /* volume stays null, honest */ }
      }
    }
    const enriched = launches.map(l => {
      const v = volumes.get(String(l.token).toLowerCase());
      return { ...l, volume24h: v ? v.volume24h : null, priceUsd: v ? v.priceUsd : null, mcapUsd: v ? v.mcapUsd : null };
    });
    res.setHeader('cache-control', 'public, s-maxage=60, stale-while-revalidate=120');
    return res.status(200).json({ configured, count: enriched.length, launches: enriched });
  } catch (e) {
    return res.status(200).json({ configured: true, count: 0, launches: [], message: 'Market history is temporarily unavailable.' });
  }
}
