# Just Clank — $JCLANK

Live: https://www.justclank.xyz/
X: https://x.com/justclankbot (@justclankbot)

Official token **Just Clank $JCLANK — live on Clanker (Base).**
Official contract address: `0xfBca9f666652D2e25dd36909D1029441A827cccc`
Trade: https://clanker.world/clanker/0xfBca9f666652D2e25dd36909D1029441A827cccc
Any other $JCLANK contract is not ours — always verify the CA above.

Chat-to-launch bot backed by Clanker (v5) on Base, like clanker.world/chat:
type `Launch Moon Cat $MOON tax 2%`, confirm, done.

- Frontend: `index.html` (static chat UI, parser, confirm card, token logo
  upload — PNG/JPG/WebP/GIF, paste or drag & drop, resized to 500×500 in
  the browser and shown on the confirmation card)
- Frontend polish: professional product layout with clear launch safeguards, labeled Bot fields, live Market panel, official $JCLANK token surface, and structured footer. Functionality and launch flow are unchanged.
- Backend relayer: `api/launch.js` (Vercel serverless, `clanker-sdk/v5` + viem;
  validates the uploaded logo server-side and pins it to IPFS via Pinata at
  live launch, then passes `image: ipfs://…` to Clanker)
- No wallet connect here: the user pastes only their **X username**, but
  **their X account must be connected to Clanker first** (once, at
  clanker.world) — an X account not linked to a Clanker wallet cannot launch.
  The backend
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
   - `X_CLIENT_ID`, `X_CLIENT_SECRET` (optional, for auto-post) — OAuth 2.0
     confidential client for @justclankbot (apps created after 2026-12-01
     have no OAuth 1.0a). Connect once at `/connect-x.html`; every
     successful launch is then auto-posted to X by @justclankbot.
     A posting failure never fails or rolls back a launch.
4. Redeploy. Without those env vars the bot runs simulate-only and broadcasts nothing.

## Auto-post to X (operator setup, OAuth 2.0)
1. Log in to X as @justclankbot → developer.x.com → app → User
   authentication settings: **Read and write**, type **Web app, automated
   app or bot**, Callback URI `https://www.justclank.xyz/`, Website
   `https://www.justclank.xyz/`.
2. Copy **Client ID + Client Secret** into Vercel env `X_CLIENT_ID` /
   `X_CLIENT_SECRET` (Secret). Never paste them in chat/repo/browser.
3. Add **Upstash KV** to the Vercel project (Marketplace → Upstash Redis,
   free) so `KV_REST_API_URL` / `KV_REST_API_TOKEN` exist — X refresh
   tokens rotate on every use, so the token must be stored server-side
   (encrypted with a key derived from the client secret). Without KV the
   connect page returns a one-time `X_REFRESH_TOKEN` to paste into env,
   but rotation cannot be persisted and reconnects will be needed.
4. Redeploy, open https://www.justclank.xyz/connect-x.html while logged
   in to X as @justclankbot, click **Connect @justclankbot**, authorize.
   The callback lands on the homepage, which exchanges the code
   server-side and verifies the account before storing anything.
5. Note: X API posting is pay-per-use — keep API credits topped up in the
   developer console or posts will fail (launches still succeed).

Safety: limit 2 launches/day per X username + 5/hour/IP (best-effort), strict input validation, no dev buy,
no user keys ever requested. Keep the relayer balance low and rotate if leaked.

## Market / launch history
Every successful launch is recorded in Upstash KV (`justclank:launches`,
capped at 200) and shown on the **Market** page (`#market`; each menu —
Home, $JCLANK, Market, About, How it works, Bot, Guide, FAQ — is its own
page via hash routing, only one shown at a time),
newest first — logo, name, ticker, launcher X handle, tax, contract
address, and a **Trade on Clanker** button per token
(`https://clanker.world/clanker/<token>`). Read API: `GET /api/market`.
Recording failures never fail a launch. Auto-post to X is off unless
`X_AUTOPOST_ENABLED=true` (X API posting is pay-per-use).
