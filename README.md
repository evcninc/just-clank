# Just Clank — $CLANK

Live: https://justclank.vercel.app/

Chat-to-launch bot backed by Clanker (v5) on Base, like clanker.world/chat:
type `Launch Moon Cat $MOON tax 2%`, confirm, done.

- Frontend: `index.html` (static chat UI, parser, confirm card, token logo
  upload — PNG/JPG/WebP/GIF, paste or drag & drop, resized to 500×500 in
  the browser and shown on the confirmation card)
- Backend relayer: `api/launch.js` (Vercel serverless, `clanker-sdk/v5` + viem;
  validates the uploaded logo server-side and pins it to IPFS via Pinata at
  live launch, then passes `image: ipfs://…` to Clanker)
- Creator = the user's own wallet. The relayer only pays gas.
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
4. Redeploy. Without those env vars the bot runs simulate-only and broadcasts nothing.

Safety: rate limit 5/hour/IP (best-effort), strict input validation, no dev buy,
no user keys ever requested. Keep the relayer balance low and rotate if leaked.
