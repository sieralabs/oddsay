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
  <a href="https://nextjs.org/"><img src="https://img.shields.io/badge/Next.js-15-000000?style=flat-square&logo=next.js&logoColor=white" alt="Next.js 15" /></a>
  <a href="https://pyth.network/"><img src="https://img.shields.io/badge/Oracle-Pyth_Receiver-8245FF?style=flat-square" alt="Pyth Network" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2ea043?style=flat-square" alt="License: MIT" /></a>
</p>

<p>
  <a href="#why-oddsay">Why ODDSAY</a> ·
  <a href="#why-solana">Why Solana</a> ·
  <a href="#sponsors">Sponsors</a> ·
  <a href="#one-real-trade-start-to-finish">Live Flow</a> ·
  <a href="#what-is-new-in-this-hackathon-build">What's New</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#markets--pyth-oracles">Markets</a> ·
  <a href="#api--local-development">API & Dev</a> ·
  <a href="#honesty--verification">Honesty</a> ·
  <a href="#security">Security</a>
</p>

</div>

---

ODDSAY turns a bounded-cost prediction-market ticket into deterministic **15-minute downside/upside protection** for Solana spot holders and perpetual traders. Pick **UP** or **DOWN** in any 900-second UTC round: if price settles on your side against Pyth, each winning share redeems for **1.00 mUSDC** directly from the on-chain vault. Zero margin calls, zero liquidations, zero central counterparty.

| Protocol Spec          | Value                                                                                                         |
| :--------------------- | :------------------------------------------------------------------------------------------------------------ |
| **Round Cadence**      | `900s` deterministic UTC epochs (`:00` / `:15` / `:30` / `:45` — 96 rounds/day per asset)                     |
| **Unit Economics**     | `2%` upfront protocol fee (shown before signing) · `0%` claim fee · `1.000000 mUSDC` payout per winning share |
| **Live Markets**       | `SOL/USD` (slot 0) · `BTC/USD` (slot 1) · `ETH/USD` (slot 2) · `XAU/USD` (slot 3)                             |
| **Verification Layer** | On-chain Pyth Receiver open/close write proofs + SHA-256 Decision Proof commitments                           |

> [!NOTE]
> Everything in ODDSAY runs strictly on **Solana devnet** (`$0`, `mUSDC` test collateral). Demo analytics transparently distinguish builder wallets, registered autonomous agents (`apps/stats/config/cohorts.json`), and external testers — wallet counts are never framed as paying human users.

---

## Links

| Surface                | URL                                                                            | Purpose                                                                       |
| :--------------------- | :----------------------------------------------------------------------------- | :---------------------------------------------------------------------------- |
| **Trading Terminal**   | [oddsay.sieralabs.com](https://oddsay.sieralabs.com)                           | Live 15m pm-AMM desk, Perp Shield, mobile bottom nav & same-tab `/stats`      |
| **Demo & Walkthrough** | [oddsay.sieralabs.com/demo](https://oddsay.sieralabs.com/demo)                 | Embedded 1080p walkthrough (`HTTP 206` chapter seeking) + 60s judge checklist |
| **YouTube Demo**       | [youtube.com/watch?v=zAMLbkt5mKc](https://www.youtube.com/watch?v=zAMLbkt5mKc) | Full 1m 55s end-to-end live devnet demo                                       |
| **Technical Video**    | [youtube.com/watch?v=wYDQiuMbWyI](https://www.youtube.com/watch?v=wYDQiuMbWyI) | 4-minute architecture deep dive: pm-AMM, Pyth proofs, Perp Shield & agents    |
| **Stats & Proofs**     | [oddsay-stats.sieralabs.com](https://oddsay-stats.sieralabs.com)               | Round telemetry, cohort breakdown, Brier scores & replay proofs               |
| **GitBook Docs**       | [oddsay.sieralabs.com/docs](https://oddsay.sieralabs.com/docs)                 | Interactive handbook with live search (`/`), pm-AMM math, REST API & CLI      |

---

## Why ODDSAY

- **Real Trader Problem:** Spot holders and perp traders frequently get wicked out by sudden 15-minute volatility spikes, while leveraged hedges introduce liquidation risk and traditional orderbooks suffer from thin short-duration depth.
- **pm-AMM Continuous Liquidity:** Powered by the **PREDICT pm-AMM** Gaussian-CDF invariant (`@pm-amm/sdk`), ODDSAY quotes continuous two-sided UP/DOWN liquidity from second zero of every round with strictly bounded max loss (the ticket premium paid upfront).
- **Clear Unit Economics:** `2%` buy-leg fee disclosed upfront before wallet approval; `0%` fee on winning claims.

---

## Why Solana

- **15-minute rounds need fast, cheap settlement.** Solana's sub-second finality and negligible fees make 96 settlement epochs per asset per day practical on-chain. Across 5 assets that is 480 settlements a day — prohibitively expensive anywhere else.
- **Pyth lives on Solana.** The Pyth Receiver writes verifiable on-chain open/close price evidence for every round. Settlement proof is on-chain, not on a server.
- **The wallets and tooling are already here.** Solflare, Phantom, Backpack — the wallets our users already have. Mature programs, SDKs, and explorers.
- **Devnet is $0.** We built and tested the whole product on devnet without spending anything — the right place to prove a market works before mainnet.

---

## Sponsors

ODDSAY is built on open infrastructure. Every sponsor below is a building block we actually use in production — not a logo list.

- **PREDICT pm-AMM — main sponsor, core market engine.** The Gaussian-CDF invariant quotes continuous two-sided UP/DOWN liquidity from second zero of every round. ODDSAY does not exist without pm-AMM — it is the market. That is why PREDICT is our main sponsor, and why we entered their $1,000 "Best use of the pm-AMM" bounty.
- **Phoenix — independent price reference.** A second price source for reference only; settlement is resolved from Pyth evidence and the on-chain market.
- **Solflare — wallet connect.** The wallet most Solana users already have. The demo connects with Solflare, and the trade is approved in the wallet the user trusts.
- **Helius — RPC for on-chain history.** The keeper and indexer read round history with `getSignaturesForAddress`. Helius is our primary RPC for history.
- **OrbitFlare — RPC fallback for the keeper.** The keeper falls back to OrbitFlare on rate limits, server errors, or network failures when ORBITFLARE_API_KEY is set.

### Why we run an RPC fallback

ODDSAY settles a round every 15 minutes, around the clock. A live product cannot depend on a single RPC endpoint — if that endpoint is slow, rate-limited, or down, rounds stall and users cannot trade or claim. So the keeper connection uses Helius for history, and falls back to OrbitFlare on rate limits, server errors, or network failures when ORBITFLARE_API_KEY is set. Other read paths use a single endpoint. This is standard reliability engineering — the same reason any production service has a backup. This is not a criticism of any provider: Helius and OrbitFlare are both good at what they do, and each has different strengths. Using two is about uptime, not about one being better than the other.

---

## One Real Trade, Start to Finish

Every step shown in the [1m 55s walkthrough](https://oddsay.sieralabs.com/demo) is live and repeatable by any judge on devnet:

1. **Zero-Friction Wallet Setup:** Connect **Solflare**, **Phantom**, **Backpack**, **OKX**, or **WalletConnect** (QR / Mobile) — or trade immediately with the auto-created browser burner wallet (`1,000 mUSDC` via upstream faucet with automatic server-side **`50 mUSDC`** sponsor fallback via `POST /api/starter-musdc` on `429`, plus **`0.015 devSOL`** gas via `POST /api/starter-sol`).
2. **Buy Protection:** Select `SOL/USD`, `BTC/USD`, `ETH/USD`, or `XAU/USD`, pick a stake (presets `1 / 5 / 10 / 25 mUSDC` or Perp Shield sizing), review the exact expected payout & `2%` upfront fee, and sign **Buy UP** or **Buy DOWN**.
3. **15-Minute Live Resolution:** At epoch boundary (`endTs`), the keeper resolves the round on-chain using the exact close-time Pyth Receiver write proof (`UP` wins if `close >= open`, else `DOWN`). Rounds lacking close evidence remain **PENDING** — never fabricated.
4. **Claim (`0%` Fee):** Winning shares redeem directly from the on-chain market vault for `1.000000 mUSDC` per share with verifiable Solscan signatures.
5. **Decision Proof & Stats:** Every settled round links Pyth open/close evidence, commitment hashes, and transaction receipts in **Decision Proof & Replay** and [oddsay-stats.sieralabs.com](https://oddsay-stats.sieralabs.com).

---

## What Is New in This Hackathon Build

- **Multi-Asset Market Namespace (`marketId = slot * 100_000_000 + roundId`):** Backward-compatible `SOL/USD` (slot 0) alongside `BTC/USD` (slot 1), `ETH/USD` (slot 2), and `XAU/USD` (slot 3), plus an explicit zero-key sentinel for `EUR/USD` (slot 4).
- **Perp Shield (`@oddsay/perp-shield`):** Computes delta-hedge ticket counts and pre-trade bounded-loss payoff tables against simulated perp exposure, with dynamic pool-depth hints per asset.
- **Fail-Closed Oracles:** Liquidity is only seeded on a Pyth open print inside its tolerance window — a missing print leaves the round pending, then voided once the window passes; a missing close does the same after its close window expires. Nothing is ever settled on a later or invented price. Every resolve validates the evidence source, feed, account, publish window, and attestation before signing.
- **Autonomous Market Agents & Live Session Activity:** Three transparently labeled autonomous devnet agents (**C** Momentum, **D** Mean-Revert, **E** Hedge) plus `@oddsay/agent-lane` bots registered in `apps/stats/config/cohorts.json` stream real-time round activity into the **Live Session Activity** tape and **AI Market Brief**.
- **On-Chain Decision Proof (`@oddsay/decision-proof`):** Canonical SHA-256 forecast commitments paired with Pyth write-proof transaction binding and Brier scoring kept strictly separate from execution PnL.
- **Mobile-First Shell, GitBook `/docs`, Dedicated `/demo` & Same-Tab `/stats`:** Fixed 5-tab mobile bottom navigation (`Home`, `Shield`, `Trade`, `/stats`, `More`), live-searchable GitBook `/docs`, `/demo` streaming via `HTTP 206` `/api/demo-video`, and **Helius → OrbitFlare** automatic RPC failover.

---

## Architecture

```mermaid
flowchart LR
    U["User Wallet<br/>(Solflare / Phantom / WC / Burner)"] --> UI["apps/trade-ui (Next.js 15)<br/>/ · /demo · /stats · /docs"]
    UI -->|"/api/rpc (Helius → OrbitFlare)"| AMM["PREDICT pm-AMM Program<br/>(Solana Devnet)"]
    UI -->|"/api/starter-sol · /api/starter-musdc"| SP["Sponsor Gas & mUSDC Fallback"]
    K["packages/round-engine<br/>(900s Keeper)"] --> AMM
    K --> PY["Pyth Receiver + Hermes<br/>(Open/Close Write Proofs)"]
    AG["Autonomous Agents (C/D/E)<br/>& packages/agent-lane"] --> AMM
    AMM --> DP["packages/decision-proof<br/>(SHA-256 Replay & Brier)"]
    DP --> ST["apps/stats<br/>(oddsay-stats.sieralabs.com)"]
```

### Verified On-Chain Addresses (Devnet)

| Component                       | Address / Identifier                                                                                                                              |
| :------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------ |
| **PREDICT pm-AMM Program**      | [`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`](https://explorer.solana.com/address/GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y?cluster=devnet) |
| **Pyth Receiver Program**       | [`rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ`](https://explorer.solana.com/address/rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ?cluster=devnet)   |
| **Collateral (`mUSDC`, 6 dec)** | [`3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ`](https://explorer.solana.com/address/3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ?cluster=devnet) |

---

## Markets & Pyth Oracles

| Pair        | Slot | Epoch  | Stale Guard | Status                                               |
| :---------- | :--: | :----: | :---------: | :--------------------------------------------------- |
| **SOL/USD** | `0`  | `900s` |   `300s`    | 🟢 Live on devnet                                    |
| **BTC/USD** | `1`  | `900s` |   `300s`    | 🟢 Live on devnet                                    |
| **ETH/USD** | `2`  | `900s` |   `300s`    | 🟢 Live on devnet                                    |
| **XAU/USD** | `3`  | `900s` |  `2,700s`   | 🟢 Live on devnet                                    |
| **EUR/USD** | `4`  |   —    |  `2,700s`   | 🟡 Guarded sentinel (no devnet Receiver account yet) |

<details>
<summary>Pinned Pyth Receiver Accounts & Market ID Formula</summary>

Each pair derives its on-chain `marketId` from `slot * 100_000_000 + roundId`:

- `SOL/USD` (slot 0): `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE`
- `BTC/USD` (slot 1): `3YS63W2VRk5WhNfjmDd2j1bzPCVcBTXWJs5AFvcN1G4N`
- `ETH/USD` (slot 2): `42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC`
- `XAU/USD` (slot 3): `5eDvQZX64pBywK1UcT2fiWHvrrB1P93MT64i8ZhgQvS6`
- `EUR/USD` (slot 4): `11111111111111111111111111111111` (explicit disabled sentinel; UI never fabricates FX prices)

</details>

---

## API & Local Development

### Workspace Layout

- `apps/trade-ui` — Next.js 15 App Router terminal, Perp Shield, mobile tab bar, `/demo`, `/stats`, and GitBook `/docs`
- `apps/stats` — On-chain telemetry, cohort leaderboard (`config/cohorts.json`), and Decision Proof explorer
- `apps/landing` — Marketing landing app
- `packages/round-engine` — 900s keeper (`create`, `seed`, `resolve`, Pyth write-proof verification)
- `packages/perp-shield` — Delta-hedge sizing and bounded-loss receipt math
- `packages/decision-proof` — Canonical commitment hashing, schema validation, and replay service
- `packages/agent-lane` — Autonomous agent runner, daemon, and CLI (`npm run lane -- run | report | verify`)
- `packages/phoenix-price` — Secondary Phoenix SOL/USDC price reference
- `packages/rpc-config` — Helius primary + automatic OrbitFlare failover RPC wrapper
- `packages/solflare-wallet` — Solflare & Wallet Standard integration

<details>
<summary>Trade UI REST Endpoints (<code>apps/trade-ui/src/app/api/*</code>)</summary>

| Method     | Endpoint             | Purpose                                                                      |
| :--------- | :------------------- | :--------------------------------------------------------------------------- |
| `GET`      | `/api/rounds`        | Active, pending, and recently settled round markets across supported pairs   |
| `GET`      | `/api/spot`          | Live Pyth Receiver spot prices and staleness flags                           |
| `GET`      | `/api/stats`         | Compact on-chain telemetry (rounds, settled counts, swaps, volume, fees)     |
| `GET`      | `/api/summary`       | Aggregated round history, cohort breakdown, and Live Session Activity tape   |
| `GET/HEAD` | `/api/demo-video`    | Streams `/demo` MP4 with `HTTP 206 Partial Content` & `Accept-Ranges: bytes` |
| `POST`     | `/api/starter-sol`   | Rate-limited `0.015 devSOL` gas drip for fresh burner wallets                |
| `POST`     | `/api/starter-musdc` | Rate-limited `50 mUSDC` sponsor fallback when the external faucet hits `429` |
| `POST`     | `/api/rpc`           | Server-side JSON-RPC proxy with Helius → OrbitFlare failover                 |

</details>

### Quick Start & Checks

```bash
npm install                       # install npm workspaces at repo root
npm run dev -w apps/trade-ui      # start Trade UI on http://localhost:3000
```

Production build & CI checks:

```bash
npm run typecheck                 # TypeScript check across root + all workspaces
npm run lint                      # Workspace lint / Prettier checks
npm run format                    # Root Prettier verification
npm run test                      # Offline unit & integration suites
npm run build -w apps/trade-ui    # Production Next.js build
```

> [!IMPORTANT]
> `NEXT_PUBLIC_REOWN_PROJECT_ID` is inlined at **build time** by Next.js. Ensure it is exported in the environment before running `npm run build -w apps/trade-ui` so **WalletConnect (QR / Mobile)** remains enabled in the Connect Wallet modal.

<details>
<summary>Environment Variables Reference</summary>

| Variable                                     | Scope             | Purpose                                                                                  |
| :------------------------------------------- | :---------------- | :--------------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_ODDSAY_RPC`                     | Client / Optional | Client RPC endpoint (defaults to `https://api.devnet.solana.com`)                        |
| `NEXT_PUBLIC_REOWN_PROJECT_ID`               | Build-time        | Reown / WalletConnect Project ID to enable QR / Mobile Connect                           |
| `HELIUS_API_KEY`                             | Server            | Primary Helius Devnet RPC & history indexing (`getSignaturesForAddress`)                 |
| `ORBITFLARE_API_KEY`                         | Server            | Automatic fallback RPC on HTTP `429` / `5xx` / timeout                                   |
| `ODDSAY_ROUNDS_FILE` / `ODDSAY_ROUNDS_URL`   | Server            | Keeper `rounds.json` source for REPLAY & open/close strike evidence                      |
| `ODDSAY_STARTER_SOL_KEYPAIR_PATH`            | Server            | Sponsor keypair JSON backing `/api/starter-sol` & `/api/starter-musdc`                   |
| `META_MODEL_API_KEY`                         | Server            | Powers the read-only **AI Market Brief** digest (`META_MODEL_BASE_URL`, `META_MODEL_ID`) |
| `ODDSAY_E2E_DEVNET` / `ODDSAY_E2E_AUTHORITY` | E2E Opt-in        | Runs live devnet Playwright flow (`see apps/trade-ui/README.md`)                         |

</details>

---

## Honesty & Verification

| Component          |   State    | Guarantee                                                                                    |
| :----------------- | :--------: | :------------------------------------------------------------------------------------------- |
| **Trade UI**       |  🟢 Live   | Real PREDICT pm-AMM quotes, Solflare/Phantom/WC/burner signing, Solscan receipts             |
| **15m Rounds**     |  🟢 Live   | 900s UTC epochs settled against verified Pyth close prices                                   |
| **Decision Proof** |  🟢 Live   | Open/close Pyth evidence + tx signatures; missing close stays **PENDING**                    |
| **Stats & Agents** |  🟢 Live   | Devnet telemetry; builder (`1`) & agent (`5`) wallets explicitly separated in `cohorts.json` |
| **EUR/USD**        | 🟡 Guarded | Explicit zero-key sentinel at slot 4 until a valid devnet Receiver account exists            |

---

## Security

- **Non-Custodial Execution:** Trades and claims are signed directly by your browser wallet or local burner; winning shares redeem straight from the pm-AMM program vault.
- **No Fabricated Settlement:** A round without verified Pyth close evidence stays `PENDING` rather than falling back to a later or invented price.
- **Bounded Risk & Recovery Guards:** Every swap enforces a minimum-output slippage guard; `WalletBar` blocks key resets while transactions are uncertain or winning claims remain open, and auto-archives replaced burner keys.
- **Devnet Only:** `$0` real funds — devnet SOL and `mUSDC` carry zero monetary value.

---

## License

Released under the [MIT License](LICENSE).
