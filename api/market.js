// GET /api/market — Just Clank Market data, public read-only.
//  top:      Top 10 tokens on Clanker (Base) by real 24h volume, from the
//            public Clanker API (sortBy=volume-h24, includeMarket). The
//            CLANKER token itself (tokenbot, not in Clanker's launch list)
//            is added as a candidate with its DexScreener 24h volume and
//            ranked in only if it earns a top-10 spot.
//  launches: newest tokens launched through Just Clank (KV history, see
//            api/_market.js), each enriched with real 24h volume from the
//            Clanker API. Volume is null when no indexer reports it yet —
//            shown honestly as "—", never invented.
import { listLaunches } from './_market.js';

const CLANKER_TOKEN = '0x1bc0c42215582d5A085795f4baDbaC3ff36d1Bcb';

async function fetchJson(url) {
  const r = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('upstream ' + r.status);
  return r.json();
}

function mapClankerToken(t) {
  const m = (t.related && t.related.market) || {};
  return {
    name: t.name || '', symbol: t.symbol || '', token: t.contract_address,
    image: t.img_url || null,
    volume24h: m.volume24h != null ? Number(m.volume24h) : null,
    mcapUsd: m.marketCap != null ? Number(m.marketCap) : null,
    priceUsd: m.priceUsd != null ? Number(m.priceUsd) : (t.priceUsd != null ? Number(t.priceUsd) : null),
    priceChange24h: m.priceChangePercent24h != null ? Number(m.priceChangePercent24h) : null,
  };
}

async function topClanker() {
  const j = await fetchJson('https://www.clanker.world/api/tokens?sortBy=volume-h24&sort=desc&limit=10&chainId=8453&includeMarket=true');
  const top = (j.data || []).map(mapClankerToken).filter(t => t.token && t.volume24h != null);
  // CLANKER itself: not a Clanker-factory launch, so it never appears in
  // the list above. Rank it by its real DexScreener 24h volume.
  try {
    const pairs = await fetchJson('https://api.dexscreener.com/tokens/v1/base/' + CLANKER_TOKEN);
    const mine = (Array.isArray(pairs) ? pairs : [])
      .filter(p => p.baseToken && p.baseToken.address.toLowerCase() === CLANKER_TOKEN.toLowerCase());
    if (mine.length && !top.some(t => t.token.toLowerCase() === CLANKER_TOKEN.toLowerCase())) {
      const best = mine.slice().sort((a, b) => ((b.volume || {}).h24 || 0) - ((a.volume || {}).h24 || 0))[0];
      top.push({
        name: best.baseToken.name || 'tokenbot', symbol: best.baseToken.symbol || 'CLANKER',
        token: CLANKER_TOKEN,
        image: (best.info && best.info.imageUrl) || null,
        volume24h: mine.reduce((s, p) => s + Number((p.volume || {}).h24 || 0), 0),
        mcapUsd: best.marketCap != null ? Number(best.marketCap) : null,
        priceUsd: best.priceUsd != null ? Number(best.priceUsd) : null,
        priceChange24h: best.priceChange && best.priceChange.h24 != null ? Number(best.priceChange.h24) : null,
      });
    }
  } catch { /* CLANKER candidate optional */ }
  return top.sort((a, b) => b.volume24h - a.volume24h).slice(0, 10);
}

async function enrichLaunches(launches) {
  return Promise.all(launches.map(async l => {
    try {
      const j = await fetchJson('https://www.clanker.world/api/tokens?q=' + encodeURIComponent(l.token) + '&includeMarket=true&chainId=8453&limit=5');
      const t = (j.data || []).find(x => x.contract_address && x.contract_address.toLowerCase() === String(l.token).toLowerCase());
      if (t) {
        const m = mapClankerToken(t);
        return { ...l, volume24h: m.volume24h, mcapUsd: m.mcapUsd, priceUsd: m.priceUsd, priceChange24h: m.priceChange24h };
      }
    } catch { /* honest null below */ }
    return { ...l, volume24h: null, mcapUsd: null, priceUsd: null, priceChange24h: null };
  }));
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });
  try {
    const [{ configured, launches }, top] = await Promise.all([
      listLaunches(50),
      topClanker().catch(() => []),
    ]);
    const enriched = await enrichLaunches(launches);
    res.setHeader('cache-control', 'public, s-maxage=60, stale-while-revalidate=120');
    return res.status(200).json({ configured, count: enriched.length, launches: enriched, top });
  } catch (e) {
    return res.status(200).json({ configured: true, count: 0, launches: [], top: [], message: 'Market history is temporarily unavailable.' });
  }
}
