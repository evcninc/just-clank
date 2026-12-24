// GET /api/market — recent tokens launched through Just Clank (history
// recorded in KV at launch time, see api/_market.js). Public, read-only.
import { listLaunches } from './_market.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });
  try {
    const { configured, launches } = await listLaunches(50);
    res.setHeader('cache-control', 'public, s-maxage=15, stale-while-revalidate=60');
    return res.status(200).json({ configured, count: launches.length, launches });
  } catch (e) {
    return res.status(200).json({ configured: true, count: 0, launches: [], message: 'Market history is temporarily unavailable.' });
  }
}
