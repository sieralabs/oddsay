# Why ODDSAY uses pm-AMM

ODDSAY is not a general long-lived prediction market. It is a fixed-expiry, 15-minute SOL/USD protection market: a trader must be able to enter a small hedge quickly, know the maximum cost before signing, and verify the outcome later. That product shape determines the market engine.

The engine has to provide four things at once:

1. a continuous, size-aware quote from the first trade, even when no professional market maker is present;
2. a bounded and explicit liquidity-provider loss profile for a market that expires in 900 seconds;
3. on-chain settlement and custody so the ticket, resolution, and claim can be verified; and
4. a simple market object that can be created for any 15-minute window without negotiating liquidity in advance.

The PREDICT pm-AMM fits those requirements better than an order book, LMSR, a constant-product AMM, or a parimutuel pool.

## What pm-AMM gives ODDSAY

pm-AMM is designed for fixed-expiry markets. Its effective liquidity follows the Paradigm schedule $L_{\mathrm{eff}} = L_0\sqrt{T-t}$: liquidity is highest when time remains and decays as expiry approaches. The pm-AMM documentation states that expected losses to arbitrage are constant over the life of the market and that LPs end with half of their initial wealth in expectation, rather than losing it all. Those are model results under the paper's assumptions — including Gaussian score dynamics and continuous arbitrage without fees or other frictions — not guarantees or forecasts of actual LP returns in any ODDSAY round. The useful design trade-off is that liquidity is offered early, when a hedger needs a price, while the LP is not left supplying the same passive quote into the most information-sensitive final seconds.

For ODDSAY this means:

- **A quote without waiting for a market maker.** A trader can request the price for one ticket or for the full Perp Shield size and receive a deterministic size-aware quote from the pool.
- **An available, size-aware price from the first trade.** A new 15-minute market does not need an external market-making desk or a crowded book before the first user can trade. That quote is executable liquidity, not a guaranteed correct probability; informed traders may move it toward the outcome probability.
- **Bounded, explicit LP risk.** The liquidity schedule is designed around expiry instead of pretending a binary outcome market is a permanent asset pair.
- **On-chain execution and settlement.** Trades, market state, resolution, and claims are Solana transactions rather than off-chain database entries.
- **Permissionless round creation.** ODDSAY can create a market for each 900-second window without asking a central venue to list that window.

The concrete integration facts are:

| Item                               | Value                                          |
| ---------------------------------- | ---------------------------------------------- |
| pm-AMM program                     | `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` |
| Collateral mint                    | `3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ` |
| Collateral decimals                | 6                                              |
| Product round length               | 900 seconds                                    |
| Minimum market duration in the kit | 300 seconds                                    |
| Swap fee                           | 2% on the USDC leg                             |
| Fee split                          | 50% protocol DAO / 50% market creator          |
| Claim fee                          | no protocol fee on claims                      |

Because ODDSAY creates its own markets, the market-creator half of the swap fee accrues to the ODDSAY market creator. LPs receive released liquidity and residuals rather than the swap fee.

## Why not an order book?

**Mechanism.** A centralized or on-chain order book, such as Phoenix, matches resting bids and offers. Prices come from market makers and other traders posting inventory at specific levels.

**Weakness for ODDSAY.** An order book works well when there is continuous two-sided interest and enough professional liquidity to keep spreads tight. A 15-minute micro-market has neither property by default. Each round is a new, short-lived instrument; by the time makers inventory the market, understand the rule, and quote both sides, much of the round is already gone. Near expiry, passive makers face severe adverse selection because traders with fresher price information can pick off stale orders. The likely result for a new ODDSAY round is a wide spread, thin depth, or no executable price at all — precisely when the hedger needs a known cost.

**Why pm-AMM avoids it.** The pool itself is the counterparty at a deterministic quote. There is no need to recruit a market maker for every 900-second window and no dependence on a deep book existing at the moment the user arrives. Phoenix remains useful to ODDSAY as a second SOL/USDC price reference, but the order-book mechanism is the wrong primary liquidity model for this product.

## Why not LMSR?

**Mechanism.** A logarithmic market scoring rule uses a cost function such as $C(q)=b\ln\sum_i e^{q_i/b}$. The liquidity parameter $b$ controls both market depth and the operator's maximum subsidy. In the binary case, the standard worst-case subsidy is $b\ln 2$.

**Weakness for ODDSAY.** LMSR is a strong fit for long-lived markets where an operator is willing to subsidize information discovery over time. But its liquidity parameter is a fixed subsidy choice; it does not, by itself, implement ODDSAY's desired time-to-expiry liquidity schedule. A small $b$ makes early micro-trades move the price too much. A large $b$ improves depth but increases the subsidy exposed to informed traders near expiry. The market creator must tune that trade-off for every round, and the loss profile is still driven by the chosen subsidy rather than by the fixed-expiry structure of the market.

**Why pm-AMM avoids it.** pm-AMM starts from the expiry itself. Its $L_0\sqrt{T-t}$ liquidity decay is designed for a fixed-horizon binary market, so ODDSAY does not have to approximate that behavior by manually retuning an LMSR subsidy every 15 minutes. Both mechanisms can offer automated quotes, but pm-AMM's loss and liquidity profile is the one designed for ODDSAY's exact market duration.

## Why not a constant-product AMM?

**Mechanism.** A constant-product AMM keeps an invariant such as $x y=k$. Trades move along the curve, with larger trades receiving worse average prices as they consume more liquidity.

**Weakness for ODDSAY.** Constant-product liquidity is designed for continuing asset pairs, not a binary token whose value collapses to 0 or 1 at a known time. The LP is passively long whatever the pool accumulates. As expiry approaches, informed flow can buy the likely winning side from the curve, leaving the LP concentrated in the losing side. Small pools also create large slippage, while larger pools increase the capital exposed to that endgame adverse selection. This is the impermanent-loss problem in a particularly sharp form: the final settlement is binary and imminent, so the LP cannot rely on the price eventually reverting.

**Why pm-AMM avoids it.** pm-AMM does not treat the market as a permanent two-asset pool. Its liquidity schedule is explicitly tied to the remaining time $T-t$, and its documented LP loss profile is built for fixed-expiry trading. ODDSAY still has slippage — the quote is size-aware — but the liquidity mechanism is not the wrong invariant for a market whose outcome collapses to 0 or 1.

## Why not parimutuel?

**Mechanism.** In a parimutuel market, all stakes go into a pool and winners split the pool pro rata after the outcome is known. There is no committed marginal price before the final distribution.

**Weakness for ODDSAY.** A hedger needs the opposite property. The entire Perp Shield decision is “pay this known premium now for this fixed payout if the adverse move happens.” In a parimutuel pool, the effective odds change as later money enters. A participant late in the round has more information and can dilute earlier entries, while the earlier hedger did not know the final payout multiple when committing. That is a poor experience for a user whose requirement is a fair, checkable price at any time during the round.

**Why pm-AMM avoids it.** The trader receives a size-aware quote before signing, protected by a minimum-output or minimum-token constraint. If another trade changes the pool before confirmation, the fill can deliver a different ticket count or fail that constraint instead of silently executing at an unacceptable price. The confirmed cost and ticket count therefore come from the actual fill, not necessarily from the earlier quote; Perp Shield records expected, minimum, and actual tokens separately. The Decision Proof can record that confirmed fill rather than a contingent share of an unknown final pool.

## Comparison summary

| Mechanism            | Continuous quote without external makers? | Fit for a 900-second binary market?                | Core weakness for ODDSAY                                                    |
| -------------------- | ----------------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------- |
| Order book           | No — needs resting liquidity              | Poor for a new micro-round every 15 minutes        | Thin book, wide spreads, stale-order adverse selection                      |
| LMSR                 | Yes                                       | Partial — better for long-lived subsidized markets | Fixed subsidy parameter; not natively expiry-aware                          |
| Constant-product AMM | Yes                                       | Poor                                               | Binary endgame adverse selection and impermanent loss                       |
| Parimutuel           | No committed price before pool closes     | Poor for hedging                                   | Late money changes effective odds after earlier entries                     |
| pm-AMM               | Yes                                       | Designed for fixed expiry                          | LP still takes risk, but that risk is explicit and structured around expiry |

## What pm-AMM enables for ODDSAY

pm-AMM lets ODDSAY create a permissionless market for any 15-minute SOL/USD window, offer an available and computable size-aware quote from the first trade, and give the user a receipt they can verify afterward. That quote is not presented as a guaranteed correct probability; it is executable liquidity that informed trading can reprice. The trader does not need to wait for a market maker, trust a changing parimutuel multiple, or rely on liquidity designed for a permanent asset pair. The market engine, the protection use case, and the auditable receipt all assume the same thing: a short-lived binary market whose price must exist now and whose settlement must be inspectable later.
