https://github.com/user-attachments/assets/818b6e5f-85f6-4715-9bc8-296b568aeb0e

<div align="center">

<h1>ODDSAY</h1>

<p><strong>15-minute non-custodial price protection on Solana — without leverage, margin calls, or liquidations.</strong></p>

<p>
  <a href="https://oddsay.sieralabs.com"><img src="https://img.shields.io/badge/Live_App-oddsay.sieralabs.com-14F195?style=for-the-badge&logo=vercel&logoColor=0b0e14" alt="Live App" /></a>
  <a href="https://oddsay.sieralabs.com/demo"><img src="https://img.shields.io/badge/Demo-Watch_1080p_Walkthrough-9945FF?style=for-the-badge&logo=youtube&logoColor=white" alt="Demo Walkthrough" /></a>
  <a href="https://oddsay-stats.sieralabs.com"><img src="https://img.shields.io/badge/Stats-On--Chain_Telemetry-0ea5e9?style=for-the-badge&logo=solana&logoColor=white" alt="Stats Dashboard" /></a>
  <a href="https://oddsay.sieralabs.com/docs"><img src="https://img.shields.io/badge/Docs-GitBook_Handbook-1e293b?style=for-the-badge&logo=readthedocs&logoColor=white" alt="GitBook Docs" /></a>
</p>

<p>
  <a href="https://explorer.solana.com/?cluster=devnet"><img src="https://img.shields.io/badge/Network-Solana_Devnet-9945FF?style=flat-square" alt="Solana Devnet" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.6-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript 5.6" /></a>
  <a href="https://nextjs.org/"><img src="https://img.shields.io/badge/Next.js-16.5-000000?style=flat-square&logo=next.js&logoColor=white" alt="Next.js 16.5" /></a>
  <a href="https://www.npmjs.com/package/@solana/web3.js"><img src="https://img.shields.io/badge/Solana_web3.js-3.2.1-14F195?style=flat-square" alt="Solana web3.js 3.2.1" /></a>
  <a href="https://pyth.network/"><img src="https://img.shields.io/badge/Oracle-Pyth_Receiver-8245FF?style=flat-square" alt="Pyth Network" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2ea043?style=flat-square" alt="License: MIT" /></a>
</p>

<p>
  <a href="#why-oddsay">Why ODDSAY</a> ·
  <a href="#why-solana">Why Solana</a> ·
  <a href="#sponsors--infrastructure">Sponsors</a> ·
  <a href="#one-real-trade-start-to-finish">Live Flow</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#markets--pyth-oracles">Markets</a> ·
  <a href="#api--local-development">API &amp; Dev</a> ·
  <a href="#honesty--verification">Honesty</a> ·
  <a href="#security">Security</a>
</p>

</div>

---

ODDSAY turns a bounded-cost prediction-market ticket into deterministic **15-minute downside or upside protection** for Solana spot holders and perpetual traders. Pick **UP** or **DOWN** inside any 900-second UTC epoch: if price settles on your side against Pyth, each winning share redeems for **1.000000 mUSDC** directly from the on-chain vault. Zero margin calls, zero liquidations, zero central counterparty.

| Protocol Spec          | Value                                                                                                           |
| :--------------------- | :-------------------------------------------------------------------------------------------------------------- |
| **Round Cadence**      | `900s` deterministic UTC epochs (`:00` / `:15` / `:30` / `:45` — 96 rounds/day per asset)                       |
| **Unit Economics**     | `2%` upfront fee on the swap leg (shown before signing) · `0%` claim fee · `1.000000 mUSDC` per winning share   |
| **Pyth-Wired Markets** | `SOL/USD` (slot 0) · `BTC/USD` (slot 1) · `ETH/USD` (slot 2) · `XAU/USD` (slot 3) · `EUR/USD` sentinel (slot 4) |
| **Verification Layer** | On-chain Pyth Receiver `PriceUpdateV2` open/close write proofs + SHA-256 Decision Proof commitments             |
| **Toolchain & Stack**  | Node `>=22.18` (CI on Node 24) · TypeScript 5.6 · Next.js 16.5 · React 19.1 · `@solana/web3.js` `3.2.1`         |

> [!NOTE]
> Everything in ODDSAY runs strictly on **Solana devnet** (`$0`, `mUSDC` test collateral). Telemetry in `apps/stats` explicitly separates builder wallets, registered autonomous agents (`apps/stats/config/cohorts.json`), and external testers — devnet wallet counts are never framed as paying human users.

---

## Links

| Surface                | URL                                                                            | Purpose                                                                    |
| :--------------------- | :----------------------------------------------------------------------------- | :------------------------------------------------------------------------- |
| **Trading Terminal**   | [oddsay.sieralabs.com](https://oddsay.sieralabs.com)                           | Live 15m pm-AMM desk, Perp Shield, mobile bottom nav & same-tab `/stats`   |
| **Demo & Walkthrough** | [oddsay.sieralabs.com/demo](https://oddsay.sieralabs.com/demo)                 | Embedded 1080p walkthrough (`HTTP 206` chapter seeking) + judge checklist  |
| **YouTube Demo**       | [youtube.com/watch?v=zAMLbkt5mKc](https://www.youtube.com/watch?v=zAMLbkt5mKc) | Full 1m 55s end-to-end live devnet walkthrough                             |
| **Technical Video**    | [youtube.com/watch?v=wYDQiuMbWyI](https://www.youtube.com/watch?v=wYDQiuMbWyI) | 4-minute architecture deep dive: pm-AMM, Pyth proofs, Perp Shield & agents |
| **Stats & Proofs**     | [oddsay-stats.sieralabs.com](https://oddsay-stats.sieralabs.com)               | On-chain telemetry, cohort breakdown, Brier scores & replay proofs         |
| **GitBook Docs**       | [oddsay.sieralabs.com/docs](https://oddsay.sieralabs.com/docs)                 | Interactive handbook with live search (`/`), pm-AMM math, REST API & CLI   |

---

## Why ODDSAY

- **Real Trader Problem:** Spot holders and perp traders frequently get wicked out by sudden 15-minute volatility spikes, while leveraged hedges introduce liquidation risk and traditional orderbooks suffer from thin short-duration depth.
- **pm-AMM Continuous Liquidity:** Powered by the **PREDICT pm-AMM** Gaussian-CDF invariant (`@pm-amm/sdk`), ODDSAY quotes continuous two-sided **UP** / **DOWN** liquidity from second zero of every round with strictly bounded max loss (the stake paid upfront).
- **Clear Unit Economics:** A `2%` buy-leg fee is calculated and displayed before wallet signature; winning claims carry a `0%` protocol fee.

## Why Solana

- **15-minute epochs require sub-second, low-fee settlement.** Solana makes 96 settlement rounds per asset per day practical on-chain. Across multi-asset schedules, hundreds of rounds open, trade, and settle without gas pricing users out of `1 mUSDC` hedges.
- **Pyth lives natively on Solana.** The Pyth Receiver writes verifiable on-chain open and close `PriceUpdateV2` evidence for every round. Settlement proof stays on-chain, not in an opaque server database.
- **Zero-cost proving ground.** Devnet `mUSDC` and starter gas endpoints let any trader or judge run the complete lifecycle at `$0` real risk.

---

## Sponsors & Infrastructure

ODDSAY integrates these components directly in production code:

- **PREDICT pm-AMM — Core Market Engine (`@pm-amm/sdk`):** Gaussian-CDF prediction-market AMM running every 900s pool, slippage-guarded swap, and `1.000000 mUSDC` winning share redemption.
- **Pyth Network — Settlement Oracle:** Shard-0 Pyth Receiver accounts provide verifiable on-chain `PriceUpdateV2` snapshots with strict freshness windows and write-proof verification.
- **Phoenix — Secondary Price Reference (`@oddsay/phoenix-price`):** Independent SOL/USDC market reference; never substitutes for Pyth settlement evidence.
- **Solflare & Wallet Standard — Execution Signing:** First-class **Solflare**, **Phantom**, **Backpack**, **OKX**, and **WalletConnect (Reown)** support alongside a local devnet burner wallet.
- **OrbitFlare & Helius — Split-Role RPC & Failover:** When `ODDSAY_RPC_URL` is set, `packages/round-engine` sends every call to that URL without OrbitFlare or Helius failover; otherwise it routes live reads & submissions to **OrbitFlare first** and archival history/block lookups (`getSignaturesForAddress`, `getTransaction`, `getBlock`, and `getSignatureStatuses` with `searchTransactionHistory: true`) to **Helius first**, with automatic failover between them on HTTP `429` / `5xx` / timeout. In `apps/trade-ui` (`/api/rpc`), `serverRpcChain` uses one-directional chains: `getSignaturesForAddress`, `getTransaction`, `getFirstAvailableBlock`, and `getBlockTime` skip OrbitFlare (`-32011`) and use `Helius → public devnet`, whereas all other allowlisted calls (including `getSignatureStatuses` with `searchTransactionHistory: true`) are classified as live and fail over `OrbitFlare → Helius → public devnet`. Separately, `apps/stats` uses `ODDSAY_RPC_URL` or Helius directly and retries the same URL with exponential backoff on HTTP `429` before returning an error, never failing over to OrbitFlare or public devnet.

---

## One Real Trade, Start to Finish

1. **Zero-Friction Wallet Setup:** Connect **Solflare**, **Phantom**, **Backpack**, **OKX**, or **WalletConnect** (QR / Mobile) — or trade immediately with the auto-created devnet browser burner (`1,000 mUSDC` via the upstream pm-AMM devnet faucet with a rate-limited **`50 mUSDC`** server sponsor fallback via `POST /api/starter-musdc`, plus **`0.015 devSOL`** starter gas via `POST /api/starter-sol`).
2. **Size & Buy Protection:** Pick `SOL/USD`, `BTC/USD`, `ETH/USD`, or `XAU/USD` (or compute a delta-hedge stake in **Perp Shield**), review expected tokens, `1%` default slippage guard, and `2%` upfront fee, then sign **Buy UP** or **Buy DOWN**.
3. **Fail-Closed 15-Minute Settlement:** At `endTs`, `packages/round-engine` resolves the round on-chain using the verified close-time Pyth Receiver write proof (`UP` wins if `close >= open`, else `DOWN`). Rounds missing a valid open print skip market creation; rounds missing close evidence inside the close window are voided **locally** rather than on-chain (the on-chain market remains unresolved, claims reject so ticket holders cannot redeem, and the keeper only attempts best-effort recovery of its own collateral) — never resolved from a fabricated or late price.
4. **Claim (`0%` Fee) & Verify:** Winning tickets redeem for `1.000000 mUSDC` directly from the pm-AMM vault. Each settled round links Solscan signatures, Pyth open/close evidence, and SHA-256 Decision Proof commitments in **Replay** and [oddsay-stats.sieralabs.com](https://oddsay-stats.sieralabs.com).

### Core Capabilities in This Build

- **Multi-Asset Market Namespaces:** `SOL/USD` preserves backward-compatible `marketId = roundId` at slot `0`, while `BTC/USD` (slot `1`), `ETH/USD` (slot `2`), and `XAU/USD` (slot `3`) occupy non-overlapping `slot * 100_000_000 + roundId` namespaces; `EUR/USD` (slot `4`) stays pinned to the `1111...1111` sentinel because no devnet Receiver account exists.
- **Perp Shield (`@oddsay/perp-shield`):** Inverts the exact pm-AMM swap curve (`amountInForTokens`) to size bounded-loss hedge tickets and pre-trade payoff tables against simulated perp exposure.
- **Autonomous Market Agents & Telemetry:** Registered autonomous devnet agents (`@oddsay/agent-lane` and market bots listed in `apps/stats/config/cohorts.json`) keep devnet orderflow active and transparently separated from external testers.
- **Decision Proof (`@oddsay/decision-proof`):** Canonical SHA-256 forecast commitments paired with Pyth write-proof transaction binding and Brier scoring kept separate from execution PnL.
- **Non-Custodial Execution & Recovery Guards:** Swaps enforce `minOutput` slippage guards (`100 bps` default) and lock trading whenever an uncertain timeout requires wallet-history verification before retrying.

---

## Architecture

```mermaid
flowchart LR
    U["User Wallet (Solflare / Phantom / WC / Burner)"] --> UI["apps/trade-ui (Next.js 16.5) / · /demo · /stats · /docs"]
    UI -->|"/api/rpc (Live: OrbitFlare->Helius->Public / History: Helius->Public)"| AMM["PREDICT pm-AMM Program (Solana Devnet)"]
    UI -->|"/api/starter-sol · /api/starter-musdc"| SP["Sponsor Gas & mUSDC Fallback"]
    K["packages/round-engine (900s Keeper)"] --> AMM
    K --> PY["Pyth Receiver + Hermes (Open/Close Write Proofs)"]
    AG["Autonomous Agents & packages/agent-lane"] --> AMM
    AMM --> DP["packages/decision-proof (SHA-256 Replay & Brier)"]
    DP --> ST["apps/stats (oddsay-stats.sieralabs.com)"]
```

### Verified On-Chain Addresses (Devnet)

| Component                       | Address / Identifier                                                                                                                              |
| :------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------ |
| **PREDICT pm-AMM Program**      | [`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`](https://explorer.solana.com/address/GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y?cluster=devnet) |
| **Pyth Receiver Program**       | [`rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ`](https://explorer.solana.com/address/rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ?cluster=devnet)   |
| **Collateral (`mUSDC`, 6 dec)** | [`3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ`](https://explorer.solana.com/address/3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ?cluster=devnet) |
| **ODDSAY Builder Authority**    | [`4P27XqtyGqDNiXG4Ca9ag7iDrQ5VXQzsL9FJaqX55dEF`](https://explorer.solana.com/address/4P27XqtyGqDNiXG4Ca9ag7iDrQ5VXQzsL9FJaqX55dEF?cluster=devnet) |

### Workspace Layout

| Workspace                  | Role                                                                                                               |
| :------------------------- | :----------------------------------------------------------------------------------------------------------------- |
| `apps/trade-ui`            | Next.js 16.5 App Router trading terminal, Perp Shield, mobile tab bar, `/demo`, same-tab `/stats`, GitBook `/docs` |
| `apps/stats`               | Next.js 16.5 on-chain telemetry dashboard, `cohorts.json` attribution, Brier scores & replay proofs                |
| `apps/landing`             | Zero-dependency static landing site (built with `node build.mjs`)                                                  |
| `packages/round-engine`    | Multi-asset 900s keeper (`create`, `seed`, `resolve`, `void`) & Pyth `PriceUpdateV2` write-proof verification      |
| `packages/perp-shield`     | Delta-hedge ticket sizing & bounded-loss payoff / receipt math                                                     |
| `packages/decision-proof`  | Canonical SHA-256 forecast commitments, schema validation, and replay service                                      |
| `packages/agent-lane`      | Autonomous agent runner, daemon, and CLI (`npm run lane -w packages/agent-lane -- run \| report \| verify <dir>`)  |
| `packages/phoenix-price`   | Secondary Phoenix SOL/USDC reference price adapter                                                                 |
| `packages/rpc-config`      | OrbitFlare live RPC + Helius archival history URL helpers and secret redaction                                     |
| `packages/solflare-wallet` | Solflare & Wallet Standard connection helpers                                                                      |
| `packages/web3-legacy`     | `@solana/web3.js` `1.98.4` bridge isolating `@anchor-lang/core` & `@pm-amm/sdk` from `@solana/web3.js` `3.2.1`     |

---

## Markets & Pyth Oracles

`MarketSelector` exposes **5 Pyth-wired pair slots** alongside **26 preview `LISTING` pairs** (`31` entries total). Live quotes and keeper creation remain strictly gated by Pyth freshness — when a third-party devnet writer pauses, the pair automatically reads `PENDING` or `OFF-HOURS` and never borrows another pair's price:

| Pair        | Slot | Epoch  | Stale Guard | Behavior                                                            |
| :---------- | :--: | :----: | :---------: | :------------------------------------------------------------------ |
| **SOL/USD** | `0`  | `900s` |   `300s`    | Live 24/7 when Pyth Receiver is fresh (`marketId = roundId`)        |
| **BTC/USD** | `1`  | `900s` |   `300s`    | Wired & keeper-enabled; live only while devnet Pyth writer is fresh |
| **ETH/USD** | `2`  | `900s` |   `300s`    | Live 24/7 when Pyth Receiver is fresh                               |
| **XAU/USD** | `3`  | `900s` |  `2,700s`   | Wired & keeper-enabled; marks `OFF-HOURS` outside feed updates      |
| **EUR/USD** | `4`  |   —    |  `2,700s`   | Guarded sentinel (no devnet Pyth Receiver account exists)           |

<details>
<summary>Pinned Pyth Receiver Accounts &amp; Market ID Formula</summary>

`SOL/USD` (slot 0) uses `marketId = roundId`; slots 1–4 derive `slot * 100_000_000 + roundId`:

- `SOL/USD` (slot 0): `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE`
- `BTC/USD` (slot 1): `4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo`
- `ETH/USD` (slot 2): `42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC`
- `XAU/USD` (slot 3): `2uPQGpm8X4ZkxMHxrAW1QuhXcse1AHEgPih6Xp9NuEWW`
- `EUR/USD` (slot 4): `11111111111111111111111111111111` (explicit disabled sentinel; UI and keeper refuse to fabricate FX prices)

</details>

---

## API & Local Development

<details>
<summary>Trade UI REST Endpoints (<code>apps/trade-ui/src/app/api/*</code>)</summary>

| Method     | Endpoint             | Purpose                                                                                                                                                                                                                                                                     |
| :--------- | :------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`      | `/api/rounds`        | Normalized recent rounds & Pyth evidence from `ODDSAY_ROUNDS_FILE` / `ODDSAY_ROUNDS_URL` / fixture                                                                                                                                                                          |
| `GET`      | `/api/spot`          | Live Pyth Receiver `PriceUpdateV2` prices, publish timestamps & staleness flags                                                                                                                                                                                             |
| `GET`      | `/api/stats`         | Proxies compact telemetry (`ODDSAY_STATS_INTERNAL_URL` → `oddsay-stats.sieralabs.com`); `15s` refresh TTL, falling back to last cached payload with no age limit if both upstreams fail                                                                                     |
| `GET`      | `/api/summary`       | Grounded AI Market Brief digest (`75s` TTL; deterministic fallback when `META_MODEL_API_KEY` is unset)                                                                                                                                                                      |
| `GET/HEAD` | `/api/demo-video`    | Streams `public/demo/oddsay-demo-en.mp4` with `HTTP 206 Partial Content` & `Accept-Ranges: bytes`                                                                                                                                                                           |
| `POST`     | `/api/starter-sol`   | Rate-limited `0.015 devSOL` sponsor gas drip for fresh burner wallets                                                                                                                                                                                                       |
| `POST`     | `/api/starter-musdc` | Rate-limited `50 mUSDC` sponsor fallback when the external faucet hits `429`                                                                                                                                                                                                |
| `POST`     | `/api/rpc`           | Same-origin JSON-RPC proxy (`getSignaturesForAddress`/`getTransaction`/`getFirstAvailableBlock`/`getBlockTime`: `Helius → public devnet`; all other allowlisted calls incl. `getSignatureStatuses` `searchTransactionHistory: true`: `OrbitFlare → Helius → public devnet`) |

</details>

### Quick Start & CI Verification

```bash
npm install                       # install npm workspaces at repo root (Node >=22.18)
npm run dev -w apps/trade-ui      # start Trade UI on http://localhost:3000
```

Every PR and push to `main` runs the 5 checks defined in `.github/workflows/ci.yml`:

```bash
npm run typecheck                 # tsc --noEmit at root + all workspaces
npm run lint                      # workspace lint checks
npm run build                     # workspace builds (tsc / Next.js / landing)
npm run test                      # unit & offline integration suites
npm run format                    # Prettier formatting check
npm run build -w apps/trade-ui    # standalone Trade UI production build
```

> [!IMPORTANT]
> `NEXT_PUBLIC_REOWN_PROJECT_ID` is inlined at **build time** by Next.js. Export it before `npm run build -w apps/trade-ui` so **WalletConnect (QR / Mobile)** remains enabled in the Connect Wallet modal.

<details>
<summary>Environment Variables Reference</summary>

| Variable                                     | Scope             | Purpose                                                                                   |
| :------------------------------------------- | :---------------- | :---------------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_ODDSAY_RPC`                     | Client / Optional | Client RPC override (defaults to same-origin `/api/rpc` in browser, public devnet on SSR) |
| `NEXT_PUBLIC_REOWN_PROJECT_ID`               | Build-time        | Reown / WalletConnect Project ID to enable QR / Mobile Connect                            |
| `ORBITFLARE_API_KEY`                         | Server            | Primary devnet RPC for live reads/submissions (fails over to Helius / public RPC)         |
| `HELIUS_API_KEY`                             | Server            | Primary archival RPC for history/block queries & fallback for live calls                  |
| `ODDSAY_RPC_URL` / `ODDSAY_DEVNET_RPC`       | Server / Optional | Explicit RPC override for `round-engine` / `trade-ui` (`/api/rpc`)                        |
| `ODDSAY_ENABLED_PAIRS`                       | Keeper            | Comma-separated pairs for `round-engine` (e.g. `SOL/USD,BTC/USD,ETH/USD,XAU/USD`)         |
| `ODDSAY_ROUNDS_FILE` / `ODDSAY_ROUNDS_URL`   | Server            | Keeper `rounds.json` source for `/api/rounds` & Replay evidence                           |
| `ODDSAY_STATS_INTERNAL_URL`                  | Server / Optional | Internal URL for `/api/stats` (defaults to `http://127.0.0.1:3108/api/stats`)             |
| `ODDSAY_STARTER_SOL_KEYPAIR_PATH`            | Server            | Sponsor keypair JSON (or inline `ODDSAY_STARTER_SOL_KEYPAIR`) for starter gas/mUSDC       |
| `META_MODEL_API_KEY`                         | Server            | Powers the read-only **AI Market Brief** (`META_MODEL_BASE_URL`, `META_MODEL_ID`)         |
| `ODDSAY_E2E_DEVNET` / `ODDSAY_E2E_AUTHORITY` | E2E Opt-in        | Runs live devnet Playwright flow (see [apps/trade-ui/README.md](apps/trade-ui/README.md)) |

</details>

---

## Honesty & Verification

| Component          |   State    | Guarantee                                                                                    |
| :----------------- | :--------: | :------------------------------------------------------------------------------------------- |
| **Trade UI**       |  🟢 Live   | Real PREDICT pm-AMM quotes, Solflare/Phantom/WC/burner signing, Solscan receipts             |
| **15m Rounds**     |  🟢 Live   | 900s UTC epochs settled against verified Pyth close prices                                   |
| **Decision Proof** |  🟢 Live   | Open/close Pyth evidence + tx signatures; missing open/close voids rather than fabricating   |
| **Stats & Agents** |  🟢 Live   | Devnet telemetry; builder (`1`) & agent (`5`) wallets explicitly separated in `cohorts.json` |
| **EUR/USD**        | 🟡 Guarded | Explicit zero-key sentinel at slot 4 until a valid devnet Receiver account exists            |

---

## Security

- **Non-Custodial Execution:** Trades and claims are signed directly by your browser wallet or local devnet burner; winning shares redeem straight from the pm-AMM program vault.
- **No Fabricated Settlement:** A round without verified Pyth close evidence stays pending until its window closes and is voided rather than falling back to a later or invented price.
- **Bounded Risk & Recovery Guards:** Every swap enforces a minimum-output slippage guard; `WalletBar` blocks key resets while transactions are uncertain or winning claims remain open, and auto-archives replaced burner keys.
- **Devnet Only:** `$0` real funds — devnet SOL and `mUSDC` carry zero monetary value.

---

## Further Reading & License

- Sub-package & service docs: [Trade UI](apps/trade-ui/README.md) · [Stats](apps/stats/README.md) · [Round Engine](packages/round-engine/README.md) · [Perp Shield](packages/perp-shield/README.md) · [Decision Proof](packages/decision-proof/README.md) · [Agent Lane](packages/agent-lane/README.md) · [Architecture Docs](docs/)
- Released under the [MIT License](LICENSE).
