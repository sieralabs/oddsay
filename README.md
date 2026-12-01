# ODDSAY

ODDSAY is a 15-minute SOL/USD protection market on Solana devnet, built directly on the PREDICT pm-AMM with Pyth as the price reference: a SOL perp trader buys DOWN (or UP) tickets sized to a simulated position with a known maximum cost, every round produces an auditable Decision Proof (precommitted probability, fill price, Pyth reference, operator resolution, Brier score and PnL kept separate), and a judge can open the demo, trade with a burner wallet, watch a round resolve against Pyth, and claim — all at $0 on devnet.

## Layout

- `apps/trade-ui` — Next.js trade UI with burner wallets
- `apps/stats` — on-chain stats page (devnet users, trades, volume, fees)
- `apps/landing` — landing page
- `packages/round-engine` — 900s round keeper (create, seed, resolve)
- `packages/decision-proof` — Decision Proof records + Pyth verification
- `packages/perp-shield` — Perp Shield sizing math
- `packages/agent-lane` — model agent + rule-based bot

## Hackathon

Solana Foundation "Perps & Prediction Markets" — submissions close Dec 9, 2026. Devnet only, $0, no mainnet, no real money. Live demo: https://oddsay.sieralabs.com
