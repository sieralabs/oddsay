https://github.com/user-attachments/assets/818b6e5f-85f6-4715-9bc8-296b568aeb0e

<h1 align="center">ODDSAY</h1>

<p align="center"><strong>15-minute SOL price protection that Solana itself doesn't offer.</strong></p>

<p align="center">
<a href="https://oddsay.sieralabs.com"><img src="https://img.shields.io/badge/demo-live-2ea043?style=flat-square" alt="Live demo"></a>
<a href="https://explorer.solana.com/?cluster=devnet"><img src="https://img.shields.io/badge/Solana-devnet-9945FF?style=flat-square" alt="Solana devnet"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="License: MIT"></a>
<a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.6-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript"></a>
<a href="https://nextjs.org/"><img src="https://img.shields.io/badge/Next.js-15-000000?style=flat-square&logo=next.js&logoColor=white" alt="Next.js"></a>
<a href="https://pyth.network/"><img src="https://img.shields.io/badge/price%20reference-Pyth-8245FF?style=flat-square" alt="Price reference: Pyth"></a>
<a href="https://hackathons.solana.com/"><img src="https://img.shields.io/badge/hackathon-Solana%20Perps%20%26%20Prediction%20Markets-14F195?style=flat-square" alt="Hackathon"></a>
</p>

<p align="center">
<a href="https://oddsay.sieralabs.com">Live app</a> · <a href="https://oddsay.sieralabs.com/demo">Demo</a> · <a href="https://oddsay-stats.sieralabs.com">Stats</a> · <a href="https://oddsay.sieralabs.com/docs">Docs</a> · <a href="https://github.com/sieralabs/oddsay">GitHub</a>
</p>

<p align="center">
<sub><a href="#why-oddsay">Why ODDSAY</a> · <a href="#the-moment--one-real-trade-start-to-finish">The moment</a> · <a href="#what-is-new-in-this-hackathon-build">What is new</a> · <a href="#how-it-works">How it works</a> · <a href="#architecture">Architecture</a> · <a href="#markets">Markets</a> · <a href="#verified-architecture--devnet-addresses">Addresses</a> · <a href="#repo-layout">Repo layout</a> · <a href="#run-it-locally">Run it locally</a> · <a href="#hackathon">Hackathon</a> · <a href="#honesty">Honesty</a> · <a href="#security">Security</a> · <a href="#license">License</a></sub>
</p>

---

ODDSAY brings non-custodial, 15-minute price protection and micro-duration hedging to Solana — without leverage, margin calls, or liquidations.

It turns a prediction-market ticket into short-term downside protection for SOL perpetuals traders. You hold SOL and you are afraid the price drops in the next 15 minutes — you buy a DOWN ticket. If the price closes below the open, the ticket pays. No margin, no liquidation of the hedge, no central counterparty. Every round settles on-chain against Pyth and produces an auditable Decision Proof.

## Why ODDSAY

- **Problem:** Spot holders and perp traders get wiped out by sudden 15-minute volatility spikes, while existing perps expose users to liquidation and orderbook AMMs lack liquidity on short-expiry binary markets.
- **Solution:** Continuous 900-second UTC prediction/hedging rounds (:00 / :15 / :30 / :45) powered by a Gaussian-CDF pm-AMM curve — quoting two-sided UP/DOWN liquidity from second zero with bounded max loss (your upfront ticket premium).
- **Why Solana:** Sub-second finality makes deterministic 15-minute epochs (96 rounds/day per asset) viable on-chain with negligible gas and verifiable Pyth Receiver settlement proofs.
- **Unit economics:** 2% upfront protocol fee displayed before wallet approval; 0% claim fee — every winning share redeems for 1.000000 mUSDC directly from the market vault.

## Links

- **Live Terminal:** https://oddsay.sieralabs.com
- **Live Video & Walkthrough:** https://oddsay.sieralabs.com/demo
- **Watch on YouTube:** https://www.youtube.com/watch?v=zAMLbkt5mKc
- **Devnet Stats & Proofs:** https://oddsay-stats.sieralabs.com
- **GitBook Technical Docs:** https://oddsay.sieralabs.com/docs
- **Source Code:** https://github.com/sieralabs/oddsay

## The moment — one real trade, start to finish

No jumps, no faked steps. This is the exact flow a judge can repeat live — the video shows it in under 2 minutes; live, the wait is however much time is left in the current round (up to 15 minutes):

1. **Connect wallet, step by step.** Click **Connect Wallet**, pick **Solflare**, approve in the wallet. Real approval, real connection — nothing skipped. (No wallet installed? A devnet burner wallet is created and funded automatically: 1,000 mUSDC + devnet SOL for fees.)
2. **Buy protection.** Pick the live 15-minute SOL/USD round and buy **UP** or **DOWN** — for example 5 mUSDC. The **2% fee is shown upfront, before you approve**, so the maximum cost is known before the trade.
3. **Resolve live.** The round runs a real 15 minutes and settles against the Pyth close price. In the video the wait is cut with a "15 MINUTES LATER" transition — the close price itself is never faked.
4. **Claim.** Redeem a winning ticket for 1 mUSDC per ticket. **Claim fee: 0%.**
5. **Decision Proof.** Every resolved round shows its Pyth open/close evidence plus Solscan links to the resolve transaction and the claim transaction. A round with missing close evidence stays **PENDING** — it is never filled with a later or invented price.
6. **Stats (supporting shot).** On-chain totals at [oddsay-stats.sieralabs.com](https://oddsay-stats.sieralabs.com): settled rounds and swaps, volume and fees. Honest numbers — the wallet count includes test and dev wallets (burner wallets created while testing, the builder and the agents), so it is **not** presented as a count of human users.

## What is new in this hackathon build

1. **Multi-Asset Market Namespace:** SOL/USD (slot 0), BTC/USD (slot 1), ETH/USD (slot 2), and XAU/USD (slot 3) derived deterministically via `marketId = slot * 100_000_000 + roundId` (with EUR/USD slot 4 guarded by an explicit sentinel).
2. **Perp Shield (`@oddsay/perp-shield`):** Converts open perp exposure into a sized protective UP/DOWN hedge with pre-trade bounded-loss payoff simulation.
3. **On-Chain Decision Proof (`@oddsay/decision-proof`) & Autonomous Market Agents (`@oddsay/agent-lane`):** Anchors canonical SHA-256 forecast commitments and verified Pyth open/close write signatures alongside transparent devnet market-making agents.
4. **Zero-Friction Onboarding:** Instant local burner wallets auto-funded with devSOL + mUSDC fallback (`POST /api/starter-musdc`), plus Solflare / Phantom / WalletConnect support.

## How it works

- **Rounds:** one market per 900-second UTC boundary (`roundId = T/900`). On-chain `marketId = slot * 100_000_000 + roundId`, so `marketId == roundId` only for SOL/USD (slot 0); BTC/USD is `100_000_000 + roundId`, and so on. **UP** wins if the Pyth close is at or above the open; otherwise **DOWN** wins.
- **Market engine:** built directly on the PREDICT pm-AMM. Every quote, swap and claim goes through `@pm-amm/sdk` and the on-chain program — the AMM is never mocked.
- **Pricing:** 2% fee on buys, shown before approval. 0% fee on claims. Payout is 1 mUSDC per winning ticket.
- **Perp Shield:** sizes the protective tickets against a simulated perp position and shows the fee-inclusive maximum debit before the trade — the hedge objective, separated from a positive-EV trading objective.
- **Decision Proof:** a canonical per-round record — precommitted probability, fill price, Pyth reference, operator resolution, receipt — with Brier score kept separate from trading PnL. Invalid or missing evidence is never scored as a successful proof.
- **Agent Lane:** two precommitted agents (one model-driven, one rule-based bot) trade or abstain in the same pool. Forecasts are committed before expiry; Brier score is reported separately from execution PnL.
- **Price references:** Pyth is the settlement reference; Phoenix SOL/USDC is a second reference used to cross-check market data. OrbitFlare RPC reads market state and submits transactions.

## Architecture

```mermaid
flowchart TD
    U[Trader wallet · Solflare / Phantom / burner] --> T[apps/trade-ui · Next.js 15]
    T --> A[pm-AMM program · devnet]
    A --> P[Pyth Receiver · open/close prices]
    K[round-engine keeper] --> A
    K --> P
    T --> D[decision-proof · SHA-256 evidence]
    S[apps/stats · replay explorer] --> A
    S --> D
```

The trade UI is the only thing a user touches. It talks to the pm-AMM program on devnet for quotes, buys, and claims. The round keeper creates, seeds, and resolves each 900-second round, and the Pyth Receiver supplies the open and close prices the round settles against. Every resolved round leaves a Decision Proof — the precommitted probability, fill price, Pyth reference, and receipt — which the stats app replays from chain. Helius is the RPC the keeper and indexer use for on-chain history.

## Markets

Live on devnet with settled rounds: **SOL/USD** (slot 0, the main market), **BTC/USD** (slot 1), **ETH/USD** (slot 2), **XAU/USD** (slot 3). The demo video walks through SOL/USD.

| Pair    | Slot | Round | Buy fee | Claim fee | Status                                                 |
| ------- | ---- | ----- | ------- | --------- | ------------------------------------------------------ |
| SOL/USD | 0    | 900s  | 2%      | 0%        | 🟢 live                                                |
| BTC/USD | 1    | 900s  | 2%      | 0%        | 🟢 live                                                |
| ETH/USD | 2    | 900s  | 2%      | 0%        | 🟢 live                                                |
| XAU/USD | 3    | 900s  | 2%      | 0%        | 🟢 live                                                |
| EUR/USD | 4    | —     | —       | —         | 🟡 not available (no devnet Pyth Receiver account yet) |

## Verified architecture & devnet addresses

- **pm-AMM Devnet Program:** [`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`](https://explorer.solana.com/address/GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y?cluster=devnet)
- **Pyth Receiver Program:** [`rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ`](https://explorer.solana.com/address/rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ?cluster=devnet)
- **Collateral:** devnet mUSDC [`3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ`](https://explorer.solana.com/address/3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ?cluster=devnet) (6 decimals)
- **Apps:** `apps/trade-ui` (Next.js 15), `apps/stats` (Telemetry & Replay Explorer), `apps/landing`
- **Packages:** `round-engine`, `perp-shield`, `decision-proof`, `agent-lane`, `phoenix-price`, `rpc-config`, `solflare-wallet`
- **RPC Resilience:** Helius Devnet primary with automatic OrbitFlare failover on 429/5xx.

## Repo layout

- `apps/trade-ui` — Next.js trade UI (burner wallets, quotes, buy UP/DOWN, claim, REPLAY of the last resolved round)
- `apps/stats` — on-chain stats page (rounds, swaps, volume, fees — devnet demo data)
- `apps/landing` — landing page
- `packages/round-engine` — 900s round keeper (create, seed, resolve)
- `packages/decision-proof` — Decision Proof records + Pyth verification
- `packages/perp-shield` — Perp Shield sizing math
- `packages/agent-lane` — model agent + rule-based bot
- `packages/phoenix-price` — Phoenix SOL/USDC reference
- `packages/rpc-config` — RPC configuration (Helius primary, OrbitFlare fallback)
- `packages/solflare-wallet` — Solflare wallet integration

## Run it locally

```bash
npm install            # repo root (npm workspaces)
npm run dev -w apps/trade-ui   # http://localhost:3000
```

Production:

```bash
npm run build -w apps/trade-ui
npm run start -w apps/trade-ui
```

Environment (all optional — see `apps/trade-ui/README.md` for the full table):

| Variable                                   | Meaning                                                                                          |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `NEXT_PUBLIC_ODDSAY_RPC`                   | RPC endpoint (default `https://api.devnet.solana.com`)                                           |
| `ODDSAY_ROUNDS_FILE` / `ODDSAY_ROUNDS_URL` | Round data for the REPLAY panel (without it, the panel falls back to a clearly labelled fixture) |

Tests:

```bash
npm test -w apps/trade-ui   # offline unit tests, no network
```

The full devnet end-to-end flow (build → serve → create a test market → buy → resolve → claim, driven by Playwright with a real faucet-funded burner wallet) is opt-in — see `apps/trade-ui/README.md`.

## Hackathon

Solana Foundation **"Perps & Prediction Markets"** — submissions close **Dec 9, 2026**. Prize pool **$51,000** (1st $9,900). Devnet only, **$0**, no mainnet, no real money.

Sponsor integrations: **PREDICT pm-AMM** (core market engine) · **Phoenix** (second price reference) · **Solflare** (wallet connect) · **OrbitFlare** (RPC) · **Helius** (RPC / history indexing). Helius provides the RPC used for on-chain history (`getSignaturesForAddress`) by the keeper/indexer.

## Honesty

- Everything is **devnet-only** and open source. No real money is involved.
- Stats are **devnet demo data**, not paying demand. The wallet count includes test and dev wallets, so it is never claimed as a number of human users.
- A round with missing price evidence stays **PENDING**. Live and replayed evidence are labelled separately.

| Component           | State                        | In one line                                        |
| ------------------- | ---------------------------- | -------------------------------------------------- |
| Live app (trade-ui) | 🟢 live on devnet            | Connect wallet, buy UP/DOWN, claim, Decision Proof |
| Rounds              | 🟢 live on devnet            | 900-second UTC rounds, settled against Pyth        |
| Decision Proof      | 🟢 live                      | Pyth open/close evidence + Solscan links per round |
| Stats               | 🟢 live                      | Devnet demo data, not paying demand                |
| EUR/USD             | 🟡 not available             | No devnet Pyth Receiver account yet                |
| Wallet count        | 🟡 includes test/dev wallets | Never presented as a count of human users          |

<details>
<summary>The evidence behind every row</summary>

- **Live app:** the demo video at the top of this README walks through a real trade — connect Solflare, buy, settle, claim — on the live devnet site.
- **Rounds:** every round settles on-chain against the Pyth close price; the round keeper creates, seeds, and resolves each 900-second round.
- **Decision Proof:** every resolved round shows its Pyth open/close evidence plus Solscan links to the resolve and claim transactions. A round with missing close evidence stays PENDING.
- **Stats:** on-chain totals at [oddsay-stats.sieralabs.com](https://oddsay-stats.sieralabs.com) — settled rounds and swaps, volume and fees.
- **EUR/USD:** the pair is registered at slot 4, but there is no usable devnet Pyth Receiver account for it yet, so it is guarded by an explicit sentinel and not tradeable.
- **Wallet count:** the count includes burner wallets created while testing, the builder wallet, and the agents — so it is never claimed as a number of human users.

</details>

## Security

- **Non-custodial:** trades are signed by your own wallet. ODDSAY never holds your keys or your funds; winning shares redeem directly from the market vault.
- **Settlement on-chain:** every round settles against the Pyth close price, and the evidence is on-chain. A round with missing close evidence stays PENDING — it is never filled with a later or invented price.
- **Devnet only:** no real money is involved. All markets run on Solana devnet with devnet mUSDC.
- **Open source:** every contract call, price, and proof is on-chain and auditable. The market engine is the PREDICT pm-AMM; ODDSAY does not custody funds or run a central counterparty.

## License

[MIT](LICENSE)
