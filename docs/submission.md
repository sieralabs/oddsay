# ODDSAY — hackathon submission description

ODDSAY is a 15-minute SOL/USD protection market on Solana devnet, built directly on the $PREDICT pm-AMM. A SOL perpetuals trader buys UP or DOWN tickets sized against a simulated position at a known maximum cost; each round uses Pyth as its price reference and produces an auditable Decision Proof containing the committed market rule, the price evidence, the operator resolution, and the resulting receipt.

## The problem

Short-term downside protection is awkward for perpetuals traders. Closing the position loses the exposure, adding margin costs more capital, and a stop-loss or centralized exchange introduces a different execution and trust model. ODDSAY turns a prediction-market ticket into the hedge: the trader pays a fixed, fee-inclusive premium for a binary payout at expiry. There is no margin requirement, no liquidation of the hedge, and no centralized counterparty.

ODDSAY is built for a concrete user: a SOL perp trader who wants to protect a position for the next 15 minutes without closing it. The same market also gives model builders and bot operators a measurable venue: forecasts can be committed before expiry, real fills can be compared with skip decisions, and Brier score is reported separately from trading PnL.

## How the demo works

The product round is a 900-second SOL/USD market aligned to UTC 15-minute boundaries. The judge path is designed to take about five minutes by combining the live trading flow with the closest available settlement path, clearly labelled in the UI:

1. Open the live devnet demo. A burner wallet is created and funded with test assets; no wallet installation is required for the basic flow.
2. Choose a simulated SOL perp position. Perp Shield sizes the protective DOWN or UP tickets and shows the maximum ticket debit before the trade.
3. Buy the ticket in one tap through the pm-AMM. The transaction is a real devnet transaction and can be opened in an explorer.
4. Watch the round resolve at its close against the published price evidence. A round without valid evidence remains pending rather than being filled with a later or invented price.
5. Claim the payout — 1 mUSDC per winning ticket, with no protocol fee on claims — and inspect the Decision Proof receipt for the round.

For judging inside five minutes, the claim path can use a short test market or the most recently resolved round; the product market itself remains a 15-minute round. Live and replayed evidence are labelled separately.

## Why this belongs on Solana

Solana makes the product shape practical. Roughly 400-millisecond finality is fast enough for a 15-minute market to feel live rather than batch-settled. Transaction fees are fractions of a cent, so micro-tickets and small test positions are economically meaningful even on devnet. The market, ticket inventory, resolution transaction, and claim all settle on-chain through the pm-AMM, while Pyth supplies the price reference used by the proof.

That combination would be much weaker as an off-chain demo: the judge can verify the trade, the market state, the resolution transaction, and the payout path rather than trusting a database screenshot.

## What was built during the hackathon

- **Trade UI:** a web trading flow for the current round, with burner-wallet support, exact ticket quotes, UP/DOWN purchase, and claim flow.
- **Round engine and keeper:** creation and management of 900-second SOL/USD rounds, including seeding and operator resolution after the close. Missing open evidence prevents seeding; missing close evidence leaves the round pending instead of substituting a later price.
- **Decision Proof:** a canonical per-round record with the committed settlement rule, signed price evidence, status chain, resolution reference, receipt, and fail-closed verification. Forecast quality and money PnL are separate fields, and invalid or missing evidence is never scored as a successful proof.
- **Agent lane:** two precommitted agents — one model-driven and one explicit rule bot — trading or abstaining in the same pool. Their forecasts are committed before either acts, one agent's real fill can move the other agent's quote, and Brier score is kept separate from execution PnL.
- **Perp Shield:** the hedging math that sizes tickets against simulated perp exposure, shows fee-inclusive debit and maximum payout, and separates the hedger objective from a positive-EV trading objective.
- **Live on-chain stats:** a stats page reading devnet users-as-wallets, trades, volume, fees, and round state from chain, split between builder, agent, and external-tester cohorts and labelled as devnet demo data rather than paying demand.
- **Landing page:** a public page explaining the product, the demo flow, the receipt model, and the devnet disclosure.

Everything is devnet-only and open source.

## Sponsor integrations

- **PREDICT pm-AMM:** the core market engine. ODDSAY creates fixed-expiry markets, quotes and trades tickets through the pm-AMM, and resolves and claims on-chain. The integration uses program `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` and the 6-decimal devnet mUSDC mint `3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ`.
- **Phoenix:** SOL/USDC is used as a second price reference for cross-checking the market's reference data.
- **Solflare:** Solflare wallet connect provides the non-burner wallet path for users who want to sign with their own devnet wallet.
- **OrbitFlare:** OrbitFlare RPC is used as the Solana RPC integration for reading market state and submitting transactions.

## Links

- GitHub repository: https://github.com/sieralabs/oddsay
- Live demo: https://oddsay.sieralabs.com (deployment pending at the time of this documentation PR; the link must serve the trading and claim flow before final submission)
- Demo video: `<VIDEO_URL_TO_BE_FILLED_IN>`

## Disclosure

ODDSAY is a devnet hackathon build. mUSDC, devSOL, users, trades, volume, and fees are test-network values, not real-money traction. Perp Shield uses simulated perp exposure; it is not liquidation protection, not a stop-loss, and not a margin top-up.
