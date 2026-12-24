// Just Clank relayer — server-side only. Secrets come from Vercel env vars,
// never from chat, the browser, or this repo.
//   RELAYER_PRIVATE_KEY  hot wallet that only pays gas (keep it nearly empty)
//   LAUNCH_ENABLED=true  required before any real broadcast (default: simulate)
//   BASE_RPC_URL         optional custom Base RPC
//   CLANKER_USER_AUTH_TOKEN  optional Privy/Farcaster user token used
//                        server-side to call Clanker's POST /api/x-wallet
//                        (resolves/creates the Clanker wallet for an X
//                        handle). Without it, resolution falls back to the
//                        public search-creator API (only works for handles
//                        that already launched a token).
//   PINATA_JWT           required to pin an uploaded token logo to IPFS for a
//                        live launch (Clanker takes an ipfs:// image URL).
//                        Without it, a launch WITH a logo is stopped rather
//                        than silently going live without the logo.
//   X_CLIENT_ID, X_CLIENT_SECRET
//                        OAuth 2.0 confidential client for @justclankbot
//                        auto-post (apps created after 2026-12-01 have no
//                        OAuth 1.0a). Operator connects once at
//                        /connect-x.html; tokens are stored encrypted in
//                        Upstash KV (KV_REST_API_URL/KV_REST_API_TOKEN).
//                        Missing/failed posting never fails a launch.
import { postToX } from './_x.js';
import { recordLaunch } from './_market.js';
import { createPublicClient, createWalletClient, fallback, http, isAddress } from 'viem';
import { base } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import { Clanker, mineTaxSalt, predictTaxTokenAddress } from 'clanker-sdk/v5';

// Automatic fee split on every launch (EL): of the creator share (the tax
// left after Clanker's own protocol fee), 80% goes to the creator's wallet
// and 20% to the Just Clank platform wallet via Clanker's integrator share.
const PLATFORM_WALLET = '0xe748b77baf396fbda20816de8bf9b303baad6630';
const PLATFORM_FEE_SHARE = 20; // percent of creator share; creator keeps 80%

// Base RPC: the default public endpoint (mainnet.base.org) is load-balanced
// across nodes that can lag each other, which intermittently fails a launch
// with "Requested resource not found. block not found: 0x…" when the SDK
// reads a just-seen block from a node that has not caught up. Use several
// independent endpoints with fallback + retries so one lagging node cannot
// kill a launch. BASE_RPC_URL (if set) stays first.
function baseTransport() {
  const urls = [
    process.env.BASE_RPC_URL,
    'https://base-rpc.publicnode.com',
    'https://base.llamarpc.com',
    'https://mainnet.base.org',
  ].filter((u, i, a) => u && a.indexOf(u) === i);
  return fallback(
    urls.map(url => http(url, { batch: false, retryCount: 3, retryDelay: 800, timeout: 20_000 })),
    { rank: false, retryCount: 2, retryDelay: 800 },
  );
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
// Transient RPC-node-lag errors: safe to retry, nothing was broadcast.
function isTransientRpcError(e) {
  const m = String(e?.message || e || '').toLowerCase();
  return m.includes('block not found') || m.includes('requested resource not found')
    || m.includes('header not found') || m.includes('unknown block')
    || m.includes('missing trie node') || m.includes('timeout')
    || m.includes('fetch failed') || m.includes('econnreset') || m.includes('502') || m.includes('503');
}
async function withRpcRetry(fn, attempts = 3) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(); }
    catch (e) {
      last = e;
      if (!isTransientRpcError(e) || i === attempts - 1) throw e;
      await sleep(1500 * (i + 1));
    }
  }
  throw last;
}
// Build the deploy transaction with the creator's X username inside the
// on-chain context JSON. The SDK context schema is strict (interface /
// platform / messageId / id only) and rejects a `username` key, but
// Clanker's indexer reads `username` from the context stored on-chain to
// display Creator as @handle (the format its own bot sends). So: build the
// tx via the SDK, inject username into metadataValues[context], then
// re-mine creatorSalt — the context is part of the init code, so changing
// it changes the CREATE2 address and the cccc suffix must be re-mined.
export async function buildDeployTx(clanker, publicClient, token, caller, handle, twitterId) {
  const tx = await clanker.getDeployTransaction(token, { account: caller });
  if (!twitterId) return tx;
  const params = { ...tx.args[0] };
  const keys = [...params.metadataKeys];
  const values = [...params.metadataValues];
  const ctxIdx = keys.indexOf('context');
  if (ctxIdx < 0) return tx;
  const ctx = JSON.parse(values[ctxIdx] || '{}');
  ctx.username = '@' + handle;
  values[ctxIdx] = JSON.stringify(ctx);
  params.metadataKeys = keys;
  params.metadataValues = values;
  const [initCodeHash, tokenDeployer] = await Promise.all([
    publicClient.readContract({ address: tx.address, abi: tx.abi, functionName: 'launchTokenInitCodeHash', args: [params] }),
    publicClient.readContract({ address: tx.address, abi: tx.abi, functionName: 'tokenDeployer' }),
  ]);
  const mined = await mineTaxSalt({ caller, tokenDeployer, initCodeHash });
  params.creatorSalt = mined.creatorSalt;
  const predicted = predictTaxTokenAddress({ caller, tokenDeployer, initCodeHash, creatorSalt: mined.creatorSalt });
  if (predicted.toLowerCase() !== mined.token.toLowerCase() || !predicted.toLowerCase().endsWith('cccc')) {
    throw new Error('InvalidTokenAddressSuffix after username injection.');
  }
  return { ...tx, args: [params, ...tx.args.slice(1)], expectedAddress: mined.token };
}

// Build + simulate the exact transaction that will be broadcast, retrying
// transient RPC-node-lag failures. Real config errors surface immediately.
async function buildAndSimulate(clanker, publicClient, token, caller, handle, twitterId) {
  return withRpcRetry(async () => {
    const tx = await buildDeployTx(clanker, publicClient, token, caller, handle, twitterId);
    const sim = await publicClient.simulateContract({
      address: tx.address, abi: tx.abi, functionName: tx.functionName,
      args: tx.args, value: tx.value, account: caller,
    });
    return { tx, sim };
  });
}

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


// --- X username -> Clanker wallet -------------------------------------
// Users paste only their X username (no wallet connect). The creator /
// fee wallet is the Clanker wallet linked to that X account.
export function normalizeHandle(raw) {
  if (typeof raw !== 'string') return null;
  if (/\s/.test(raw.trim())) return null;
  const h = raw.trim().replace(/^https?:\/\/(www\.)?(x|twitter)\.com\//i, '')
    .replace(/^@/, '').split(/[/?#\s]/)[0];
  return /^[A-Za-z0-9_]{1,15}$/.test(h) ? h : null;
}

// The X numeric id is what Clanker's indexer uses to display the Creator
// as @username instead of the relayer wallet that sent the tx. Bot launches
// carry context {platform:'twitter', id:<twitterId>}; we must do the same.
async function fetchTwitterId(handle) {
  try {
    const r = await fetch('https://www.clanker.world/api/search-creator?platform=twitter&limit=5&q=' + encodeURIComponent(handle), { signal: AbortSignal.timeout(15000) });
    if (!r.ok) return null;
    const j = await r.json().catch(() => ({}));
    const user = (j.users || []).find(u => (u.username || '').toLowerCase() === handle.toLowerCase());
    return user?.twitterId ? String(user.twitterId) : null;
  } catch { return null; }
}

async function resolveXWallet(handle) {
  // 1) Official route: POST /api/x-wallet (needs user auth). Returns the
  //    wallet Clanker made for the account, or the wallet they linked —
  //    the same wallet a bot launch for that handle pays. Creates one if
  //    the account has none.
  const auth = String(process.env.CLANKER_USER_AUTH_TOKEN || '').trim();
  if (auth) {
    const r = await fetch('https://www.clanker.world/api/x-wallet', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + auth },
      body: JSON.stringify({ handle }), signal: AbortSignal.timeout(15000),
    });
    if (r.ok) {
      const j = await r.json().catch(() => ({}));
      const addr = j.address || j.wallet || j.walletAddress || j.data?.address || j.data?.wallet;
      if (isAddress(addr || '')) return { creator: addr, twitterId: await fetchTwitterId(handle), source: 'clanker-x-wallet' };
    }
    if (r.status === 404) return { error: `X account @${handle} was not found, or it has no Clanker wallet yet. Connect X once at clanker.world, then try again.` };
    // fall through to public lookup on auth/other errors
  }
  // 2) Public fallback: search-creator. Verifies the X account exists and,
  //    if it already launched tokens, reuses the most common creator/admin
  //    wallet from those launches.
  try {
    const r = await fetch('https://www.clanker.world/api/search-creator?platform=twitter&limit=5&q=' + encodeURIComponent(handle), { signal: AbortSignal.timeout(15000) });
    if (r.ok) {
      const j = await r.json().catch(() => ({}));
      const user = (j.users || []).find(u => (u.username || '').toLowerCase() === handle.toLowerCase());
      if (!user) return { error: `X account @${handle} was not found on Clanker. Check the username.` };
      const counts = new Map();
      for (const t of j.tokens || []) {
        const cands = [t.admin,
          ...((t.extensions?.fees?.recipients || []).map(x => x.recipient || x.admin))];
        for (const c of cands) {
          if (isAddress(c || '') && !/^0x0{36}dead$/i.test(c) && !/^0x0{40}$/.test(c) && c.toLowerCase() !== PLATFORM_WALLET)
            counts.set(c, (counts.get(c) || 0) + 1);
        }
      }
      const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
      if (best) return { creator: best[0], twitterId: user.twitterId ? String(user.twitterId) : null, source: 'clanker-public-history' };
      return { error: `@${handle} exists, but no Clanker wallet is linked to it yet. Connect X once at clanker.world (that creates your Clanker wallet), then launch here. Nothing was sent.` };
    }
  } catch (e) { /* handled below */ }
  return { error: 'Could not look up the Clanker wallet for @' + handle + ' right now. Try again in a minute. Nothing was sent.' };
}

// Daily cap: max 2 launches per X username per UTC day (anti-spam, so the
// relayer gas is not drained). Best-effort per serverless instance — for a
// hard guarantee across instances, back this with KV/Upstash.
const DAILY_LIMIT = 2;
const daily = new Map();
function dailyKey(handle) { return new Date().toISOString().slice(0, 10) + ':' + handle.toLowerCase(); }
function usedToday(handle) { return daily.get(dailyKey(handle)) || 0; }
function reserveToday(handle) {
  const k = dailyKey(handle), n = (daily.get(k) || 0) + 1;
  daily.set(k, n); return n;
}
function releaseToday(handle) {
  const k = dailyKey(handle), n = Math.max(0, (daily.get(k) || 0) - 1);
  daily.set(k, n);
}

// --- Auto-post to X (@justclankbot) after a successful launch ----------
// OAuth 2.0 user context (see api/_x.js + api/x-connect.js).
async function postLaunchToX({ name, symbol, handle, tokenAddress }) {
  // EL decided against paid X API credits (2026-12-25): auto-post stays off
  // unless the operator explicitly sets X_AUTOPOST_ENABLED=true.
  if (process.env.X_AUTOPOST_ENABLED !== 'true') return { posted: false, skipped: 'Auto-post off (X_AUTOPOST_ENABLED not set).' };
  const safeName = String(name).replace(/[@#]/g, '').trim().slice(0, 60);
  const text = [
    '🚀 New launch on Just Clank!',
    '',
    `${safeName} $${symbol}`,
    `Launched by @${handle}`,
    '',
    `CA: ${tokenAddress}`,
    `Trade: https://clanker.world/clanker/${tokenAddress}`,
    '',
    'Chat. Clank. Launch. — justclank.xyz',
  ].join('\n').slice(0, 280);
  return postToX(text);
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
  if (req.body?.action !== 'resolve' && limited(ip)) return res.status(429).json({ message: 'Rate limit: max 5 launches/hour. Try later.' });

  const { name: rawName, symbol, tax: rawTax = 1, xUsername, imageBase64, action } = req.body || {};
  // Guard: never let a "tax N" phrase become part of the token name
  // (e.g. "Clankmas tax 3" typed without "%"). Strip it server-side too,
  // and adopt the extracted value when tax was left at the default.
  let name = typeof rawName === 'string' ? rawName.trim() : rawName;
  let tax = rawTax;
  if (typeof name === 'string') {
    const tm = name.match(/\b(?:tax|fee)\s*[:=]?\s*([0-9]+(?:\.[0-9]+)?)\s*(?:%|percent\b)?/i)
      || name.match(/([0-9]+(?:\.[0-9]+)?)\s*%\s*(?:tax|fee)\b/i);
    if (tm) {
      const extracted = parseFloat(tm[1]);
      name = name.replace(tm[0], ' ').replace(/\s+/g, ' ').replace(/^[\s,;:\-\u2013\u2014]+|[\s,;:\-\u2013\u2014]+$/g, '').trim();
      if (tax === 1) tax = extracted;
    }
  }
  const handle = normalizeHandle(xUsername);
  if (!handle) return res.status(400).json({ message: 'Paste a valid X username (e.g. @yourhandle).' });
  const remainingToday = Math.max(0, DAILY_LIMIT - usedToday(handle));
  if (action === 'resolve') {
    const r = await resolveXWallet(handle);
    if (r.error) return res.status(200).json({ xUsername: handle, remainingToday, message: r.error });
    return res.status(200).json({ xUsername: handle, creator: r.creator, source: r.source, remainingToday, dailyLimit: DAILY_LIMIT });
  }
  if (!name || typeof name !== 'string' || name.length > 60) return res.status(400).json({ message: 'Invalid name.' });
  if (!/^[A-Z0-9]{2,10}$/.test(symbol || '')) return res.status(400).json({ message: 'Invalid ticker.' });
  if (!(tax >= 1 && tax <= 10)) return res.status(400).json({ message: 'Tax must be 1–10%.' });
  if (remainingToday <= 0) return res.status(429).json({ message: `Daily limit reached for @${handle}: max ${DAILY_LIMIT} launches/day per X username. Try again tomorrow (UTC).` });
  const resolved = await resolveXWallet(handle);
  if (resolved.error) return res.status(200).json({ message: resolved.error });
  const creator = resolved.creator;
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

  const transport = baseTransport();
  const publicClient = createPublicClient({ chain: base, transport, pollingInterval: 2000 });
  const token = {
    name, symbol, chainId: base.id,
    ...(image ? { image } : {}),
    tokenAdmin: creator, // creator = the user's wallet, not the relayer
    buyFee: tax, sellFee: tax,
    // Fee split: platform (integrator) 20% of creator share, creator 80%.
    integrator: { address: PLATFORM_WALLET, share: PLATFORM_FEE_SHARE },
    metadata: { description: `Launched by @${handle} by chat with Just Clank, powered by Clanker on Base.`, socialMediaUrls: [{ platform: 'twitter', url: `https://x.com/${handle}` }] },
    // Creator identity: platform+id here; `username` is injected into the
    // on-chain context in buildDeployTx (SDK schema rejects it) so Clanker
    // displays Creator as the user's @username, not the relayer wallet.
    context: resolved.twitterId
      ? { interface: 'Just Clank', platform: 'twitter', messageId: 'https://www.justclank.xyz/#bot', id: resolved.twitterId }
      : { interface: 'Just Clank' },
  };

  if (!enabled) {
    // Honest default: simulate only, broadcast nothing.
    try {
      const clanker = new Clanker({ publicClient });
      await buildAndSimulate(clanker, publicClient, token, creator, handle, resolved.twitterId);
      return res.status(200).json({ simulated: true, xUsername: handle, creator, remainingToday, dailyLimit: DAILY_LIMIT, ...(logo ? { logoBytes: logo.size } : {}), feeSplit: { creatorPercent: 80, platformPercent: PLATFORM_FEE_SHARE, platformWallet: PLATFORM_WALLET }, message: 'Relayer is in simulate-only mode. The operator must set RELAYER_PRIVATE_KEY + LAUNCH_ENABLED=true in Vercel env to go live. Nothing was sent. Fee split: creator 80% · Just Clank platform 20% (of the creator share, after Clanker\'s protocol fee).' + logoNote });
    } catch (e) {
      return res.status(200).json({ simulated: false, message: 'Simulation error: ' + e.message });
    }
  }

  const account = privateKeyToAccount(key.startsWith('0x') ? key : '0x' + key);
  // Build + simulate the exact tx first so config errors are caught before
  // any broadcast/quota (and the on-chain context carries the username).
  let built;
  try {
    const simClanker = new Clanker({ publicClient });
    built = await buildAndSimulate(simClanker, publicClient, token, account.address, handle, resolved.twitterId);
  } catch (e) {
    return res.status(200).json({ message: 'Launch simulation failed, nothing was sent: ' + String(e.message || e).slice(0, 300) });
  }
  reserveToday(handle);
  try {
    const wallet = createWalletClient({ account, chain: base, transport });
    const { tx, sim } = built;
    // Retry transient RPC-lag failures ("block not found") — but only while
    // the relayer nonce proves nothing was broadcast, so a retry can never
    // double-launch the same token.
    const nonceBefore = await withRpcRetry(() => publicClient.getTransactionCount({ address: account.address })).catch(() => null);
    let txHash = null, lastError = null;
    for (let attempt = 0; attempt < 3 && !txHash; attempt++) {
      if (attempt > 0) await sleep(2000 * attempt);
      try {
        const gas = await publicClient.estimateContractGas({
          address: tx.address, abi: tx.abi, functionName: tx.functionName,
          args: tx.args, value: tx.value, account: account.address,
        }).catch(() => null);
        txHash = await wallet.writeContract({
          ...sim.request, account, chain: base,
          ...(gas ? { gas: gas * 120n / 100n } : {}),
        });
      } catch (e) {
        lastError = e;
        if (!isTransientRpcError(lastError)) break;
        if (nonceBefore !== null) {
          const nonceNow = await withRpcRetry(() => publicClient.getTransactionCount({ address: account.address })).catch(() => null);
          if (nonceNow === null || nonceNow !== nonceBefore) break; // may have sent — never retry blind
        }
      }
    }
    if (!txHash) { releaseToday(handle); return res.status(200).json({ message: 'Launch failed before sending: ' + String(lastError?.message || lastError).slice(0, 300) }); }
    const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== 'success') { releaseToday(handle); return res.status(200).json({ message: 'Launch transaction reverted: ' + txHash }); }
    const tokenAddress = tx.expectedAddress || null;
    // Record in Market history (KV); a recording failure never fails the launch.
    const marketSaved = tokenAddress
      ? await recordLaunch({ name, symbol, handle, creator, token: tokenAddress, txHash, image, tax }).catch(() => false)
      : false;
    // Auto-post to X; a posting failure never fails the launch itself.
    const xPost = tokenAddress
      ? await postLaunchToX({ name, symbol, handle, tokenAddress }).catch(e => ({ posted: false, error: String(e.message || e).slice(0, 160) }))
      : { posted: false, skipped: 'Token address not known yet.' };
    return res.status(200).json({ xUsername: handle, creator, remainingToday: Math.max(0, DAILY_LIMIT - usedToday(handle)), dailyLimit: DAILY_LIMIT, txHash, token: tokenAddress, marketSaved, ...(image ? { image } : {}), xPost, feeSplit: { creatorPercent: 80, platformPercent: PLATFORM_FEE_SHARE, platformWallet: PLATFORM_WALLET } });
  } catch (e) {
    releaseToday(handle);
    // Never echo env/secrets; SDK errors are safe to summarize.
    return res.status(200).json({ message: 'Launch error: ' + String(e.message || e).slice(0, 300) });
  }
}
