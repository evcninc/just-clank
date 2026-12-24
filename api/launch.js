// Just Clank relayer — server-side only. Secrets come from Vercel env vars,
// never from chat, the browser, or this repo.
//   RELAYER_PRIVATE_KEY  hot wallet that only pays gas (keep it nearly empty)
//   LAUNCH_ENABLED=true  required before any real broadcast (default: simulate)
//   BASE_RPC_URL         optional custom Base RPC
//   PINATA_JWT           required to pin an uploaded token logo to IPFS for a
//                        live launch (Clanker takes an ipfs:// image URL).
//                        Without it, a launch WITH a logo is stopped rather
//                        than silently going live without the logo.
import { createPublicClient, createWalletClient, http, isAddress } from 'viem';
import { base } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import { Clanker } from 'clanker-sdk/v5';

// Automatic fee split on every launch (EL): of the creator share (the tax
// left after Clanker's own protocol fee), 80% goes to the creator's wallet
// and 20% to the Just Clank platform wallet via Clanker's integrator share.
const PLATFORM_WALLET = '0xe748b77baf396fbda20816de8bf9b303baad6630';
const PLATFORM_FEE_SHARE = 20; // percent of creator share; creator keeps 80%

// Uploaded token logo: data URL from the chat UI (already resized to
// 500x500 in the browser). Validate type + magic bytes + size server-side;
// never trust the declared MIME type alone.
function parseLogo(dataUrl) {
  if (!dataUrl) return null;
  if (typeof dataUrl !== 'string') return { error: 'Invalid logo.' };
  const m = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) return { error: 'Logo must be a PNG, JPG, WebP or GIF image.' };
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 1_000_000) return { error: 'Logo is too big (max 1 MB after resize).' };
  const magic = {
    png: buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47,
    jpeg: buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff,
    gif: buf.toString('ascii', 0, 4) === 'GIF8',
    webp: buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP',
  }[m[1]];
  if (!magic) return { error: 'Logo file does not match its image type.' };
  return { buf, mime: 'image/' + m[1], ext: m[1] === 'jpeg' ? 'jpg' : m[1], size: buf.length };
}

async function pinLogoToIpfs(logo) {
  const jwt = String(process.env.PINATA_JWT || '').trim().replace(/^Bearer\s+/i, '');
  const filename = 'just-clank-token-logo.' + logo.ext;
  // Pinata V3 API (current keys: Files=Write). The legacy pinFileToIPFS
  // endpoint rejects V3-scoped keys with 403, so try V3 first.
  const form = new FormData();
  form.append('file', new Blob([logo.buf], { type: logo.mime }), filename);
  form.append('network', 'public');
  form.append('name', filename);
  const r = await fetch('https://uploads.pinata.cloud/v3/files', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + jwt },
    body: form,
  });
  if (r.ok) {
    const j = await r.json().catch(() => ({}));
    const cid = j?.data?.cid || j?.cid || j?.IpfsHash;
    if (cid) return 'ipfs://' + cid;
    throw new Error('Logo upload to IPFS returned no hash. Nothing was sent.');
  }
  // Fallback: legacy endpoint for old-style keys.
  const legacy = new FormData();
  legacy.append('file', new Blob([logo.buf], { type: logo.mime }), filename);
  legacy.append('pinataMetadata', JSON.stringify({ name: 'just-clank-token-logo' }));
  const r2 = await fetch('https://api.pinata.cloud/pinning/pinFileToIPFS', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + jwt },
    body: legacy,
  });
  if (!r2.ok) throw new Error('Logo upload to IPFS failed (' + r.status + '/' + r2.status + '). Check PINATA_JWT is the full JWT and the key has Files=Write. Nothing was sent.');
  const j2 = await r2.json().catch(() => ({}));
  if (!j2.IpfsHash) throw new Error('Logo upload to IPFS returned no hash. Nothing was sent.');
  return 'ipfs://' + j2.IpfsHash;
}

const hits = new Map(); // best-effort per-instance rate limit
function limited(ip) {
  const now = Date.now(), list = (hits.get(ip) || []).filter(t => now - t < 3600e3);
  list.push(now); hits.set(ip, list);
  return list.length > 5;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const ip = req.headers['x-forwarded-for']?.split(',')[0] || 'unknown';
  if (limited(ip)) return res.status(429).json({ message: 'Rate limit: max 5 launches/hour. Try later.' });

  const { name, symbol, tax = 1, creator, imageBase64 } = req.body || {};
  if (!name || typeof name !== 'string' || name.length > 60) return res.status(400).json({ message: 'Invalid name.' });
  if (!/^[A-Z0-9]{2,10}$/.test(symbol || '')) return res.status(400).json({ message: 'Invalid ticker.' });
  if (!(tax >= 1 && tax <= 10)) return res.status(400).json({ message: 'Tax must be 1–10%.' });
  if (!isAddress(creator || '')) return res.status(400).json({ message: 'Invalid creator wallet.' });
  const logo = parseLogo(imageBase64);
  if (logo?.error) return res.status(400).json({ message: logo.error });

  const key = process.env.RELAYER_PRIVATE_KEY;
  const enabled = process.env.LAUNCH_ENABLED === 'true' && !!key;

  // Logo: pin to IPFS only for a real launch. Fail closed if live launches
  // cannot pin it — never launch without the logo the user uploaded.
  let image, logoNote = '';
  if (logo && enabled) {
    if (!process.env.PINATA_JWT) {
      return res.status(200).json({ message: 'Your logo was received, but the operator has not set PINATA_JWT in Vercel env, so it cannot be pinned to IPFS yet. Launch stopped — your token will not go live without its logo. Remove the logo to launch without one.' });
    }
    try { image = await pinLogoToIpfs(logo); }
    catch (e) { return res.status(200).json({ message: e.message }); }
  } else if (logo) {
    logoNote = ` Your uploaded logo (${Math.max(1, Math.round(logo.size / 1024))} KB) will be pinned to IPFS and set as the token image at live launch` +
      (process.env.PINATA_JWT ? '.' : ' once the operator sets PINATA_JWT in Vercel env.');
  }

  const rpc = process.env.BASE_RPC_URL || undefined;
  const publicClient = createPublicClient({ chain: base, transport: http(rpc) });
  const token = {
    name, symbol, chainId: base.id,
    ...(image ? { image } : {}),
    tokenAdmin: creator, // creator = the user's wallet, not the relayer
    buyFee: tax, sellFee: tax,
    // Fee split: platform (integrator) 20% of creator share, creator 80%.
    integrator: { address: PLATFORM_WALLET, share: PLATFORM_FEE_SHARE },
    metadata: { description: `${name} — launched by chat with Just Clank, powered by Clanker on Base.` },
    context: { interface: 'Just Clank' },
  };

  if (!enabled) {
    // Honest default: simulate only, broadcast nothing.
    try {
      const clanker = new Clanker({ publicClient });
      const sim = await clanker.deploySimulate(token, { account: creator });
      if (sim?.error) return res.status(200).json({ simulated: false, message: 'Simulation failed: ' + (sim.error.message || sim.error) });
      return res.status(200).json({ simulated: true, ...(logo ? { logoBytes: logo.size } : {}), feeSplit: { creatorPercent: 80, platformPercent: PLATFORM_FEE_SHARE, platformWallet: PLATFORM_WALLET }, message: 'Relayer is in simulate-only mode. The operator must set RELAYER_PRIVATE_KEY + LAUNCH_ENABLED=true in Vercel env to go live. Nothing was sent. Fee split: creator 80% · Just Clank platform 20% (of the creator share, after Clanker\'s protocol fee).' + logoNote });
    } catch (e) {
      return res.status(200).json({ simulated: false, message: 'Simulation error: ' + e.message });
    }
  }

  try {
    const account = privateKeyToAccount(key.startsWith('0x') ? key : '0x' + key);
    const wallet = createWalletClient({ account, chain: base, transport: http(rpc) });
    const clanker = new Clanker({ wallet, publicClient });
    const { txHash, expectedAddress, waitForTransaction, error } = await clanker.deploy(token);
    if (error) return res.status(200).json({ message: 'Launch failed before sending: ' + (error.message || error) });
    const result = await waitForTransaction();
    return res.status(200).json({ txHash, token: result?.address || expectedAddress || null, ...(image ? { image } : {}), feeSplit: { creatorPercent: 80, platformPercent: PLATFORM_FEE_SHARE, platformWallet: PLATFORM_WALLET } });
  } catch (e) {
    // Never echo env/secrets; SDK errors are safe to summarize.
    return res.status(200).json({ message: 'Launch error: ' + String(e.message || e).slice(0, 300) });
  }
}
