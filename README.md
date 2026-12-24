# Just Clank — $JCLANK

Live: https://www.justclank.xyz/
X: https://x.com/justclankbot (@justclankbot)

Official token **Just Clank $JCLANK — SOON, not launched yet.** No official
contract address yet; any $JCLANK claiming otherwise before the announcement
on the site / X is not ours.

Chat-to-launch bot backed by Clanker (v5) on Base, like clanker.world/chat:
type `Launch Moon Cat $MOON tax 2%`, confirm, done.

- Frontend: `index.html` (static chat UI, parser, confirm card, token logo
  upload — PNG/JPG/WebP/GIF, paste or drag & drop, resized to 500×500 in
  the browser and shown on the confirmation card)
- Backend relayer: `api/launch.js` (Vercel serverless, `clanker-sdk/v5` + viem;
  validates the uploaded logo server-side and pins it to IPFS via Pinata at
  live launch, then passes `image: ipfs://…` to Clanker)
- No wallet connect: the user pastes only their **X username**. The backend
  resolves the Clanker wallet linked to that X account (official
  `POST /api/x-wallet` when `CLANKER_USER_AUTH_TOKEN` is set; otherwise the
  public `search-creator` history) and that wallet becomes creator.
  **Limit: 2 launches/day per X username** (UTC, best-effort per instance;
  back with KV/Upstash for a hard cross-instance cap) + 5/hour/IP.
  The relayer only pays gas.
- **Automatic fee split on every launch:** of the creator share (tax left
  after Clanker's protocol fee), **80% to the creator wallet, 20% to the
  Just Clank platform wallet `0xe748b77baf396fbda20816de8bf9b303baad6630`**
  via Clanker v5 `integrator: { address, share: 20 }` in `api/launch.js`.
  Shown on the confirmation card before the user confirms.
- Defaults: Base, 1B supply, 1% buy/sell tax, ETH pair, no dev buy. Tax 1–10%.

## Go live (operator)
1. Import this repo into Vercel (Framework Preset: Other).
2. Create a fresh hot wallet for the relayer, fund it with a small amount of Base ETH for gas only.
3. In Vercel → Settings → Environment Variables set:
   - `RELAYER_PRIVATE_KEY` — relayer key (server env only; never chat/repo/browser)
   - `LAUNCH_ENABLED=true`
   - `PINATA_JWT` — Pinata API JWT, required for launches with an uploaded
     logo (pins the logo to IPFS). Without it, a launch with a logo is
     stopped rather than going live without the logo; launches without a
     logo still work.
   - `BASE_RPC_URL` (optional)
   - `CLANKER_USER_AUTH_TOKEN` (optional but recommended) — Privy/Farcaster
     user token so the backend can resolve/create a Clanker wallet for any
     X handle via `POST /api/x-wallet`. Without it, only handles that
     already launched a token can be resolved publicly.
   - `X_API_KEY`, `X_API_SECRET`, `X_ACCESS_TOKEN`,
     `X_ACCESS_TOKEN_SECRET` (optional, for auto-post) — OAuth 1.0a
     user-context credentials for @justclankbot. When all four are set,
     every successful launch is auto-posted to X by @justclankbot
     (token name/$ticker, launched by @creator, CA, Clanker trade link).
     A posting failure never fails or rolls back a launch.
4. Redeploy. Without those env vars the bot runs simulate-only and broadcasts nothing.

## Auto-post to X (operator setup)
1. Log in to X as @justclankbot, then go to developer.x.com and create a
   Project + App (Free tier is enough for posting).
2. In the app: Settings → User authentication settings → enable OAuth 1.0a,
   App permissions: **Read and Write** (callback/website can be
   https://www.justclank.xyz/).
3. Keys and tokens → generate **API Key and Secret** and **Access Token and
   Secret** (regenerate the access token AFTER setting Read and Write, or it
   stays read-only and posting fails with 403).
4. Put the four values in Vercel env as `X_API_KEY`, `X_API_SECRET`,
   `X_ACCESS_TOKEN`, `X_ACCESS_TOKEN_SECRET` (Secret type), then redeploy.
   Never paste them in chat/repo/browser.

Safety: limit 2 launches/day per X username + 5/hour/IP (best-effort), strict input validation, no dev buy,
no user keys ever requested. Keep the relayer balance low and rotate if leaked.
