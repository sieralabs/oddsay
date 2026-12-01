/**
 * Type surface for the Perp Shield sizing math.
 *
 * Types only: this module is erased at runtime, so `src/index.ts` can import it
 * with a plain extensionless specifier that Node's TypeScript support leaves
 * untouched.
 */

/** Outcome the shield buys. DOWN wins when close < open; UP wins when close >= open (a tie goes to UP). */
export type ShieldSide = "DOWN" | "UP";

/**
 * How the quoted per-ticket price is expressed.
 * - `all-in`: `ticketPrice` already includes the 2% fee on the USDC leg and is what leaves the wallet.
 * - `pre-fee`: `ticketPrice` is the average curve price; the fee is added on top of the gross input.
 */
export type FeeMode = "all-in" | "pre-fee";

/** The swap quote the panel obtained from the pm-AMM kit. */
export interface ShieldQuote {
  /** mUSDC per ticket, 6-decimal. Rounded to the nearest micro when consumed. */
  ticketPrice: number;
  /** Defaults to `"all-in"`. */
  feeMode?: FeeMode;
  /** Optional cap on the mUSDC actually debited (fee included). Under-funding is reported, never silently rounded up. */
  grossBudget?: number;
  /** Fee on the USDC leg in basis points. Defaults to 200 (2%). */
  feeBps?: number;
  /** The swap's minimum-accepted output in tokens. Anything below it fails the swap. */
  minTokensAccepted?: number;
}

/** Panel input: a simulated long perp, sized against a live ticket quote. */
export interface SizeProtectionInput {
  /** Which ticket the panel buys. */
  side: ShieldSide;
  /** Simulated perp size in SOL. */
  sizeSol: number;
  /** Simulated entry price in USD per SOL. */
  entryPrice: number;
  quote: ShieldQuote;
  /** Round open used to decide the outcome. Defaults to `entryPrice` (the reference example uses 100/100). */
  openPrice?: number;
  /** Payout target as a fraction of notional. Defaults to 0.04: 1 SOL at 100 sizes 4 tickets. */
  coverageRatio?: number;
  /** Explicit ticket count, overrides `coverageRatio`. */
  tickets?: number;
}

export type ShieldWarningCode =
  | "ZERO_TICKETS"
  | "BUDGET_TOO_SMALL"
  | "FIXED_GROSS_BUDGET_UNDERFUNDED"
  | "MIN_TOKENS_BELOW_EXPECTED"
  | "MIN_TOKENS_ABOVE_EXPECTED"
  | "OVER_HEDGED";

export type ShieldSeverity = "info" | "warning";

export interface ShieldWarning {
  code: ShieldWarningCode;
  severity: ShieldSeverity;
  message: string;
}

/** Exact 6-decimal amounts, for building the transaction without float drift. */
export interface ShieldMicros {
  /** 1.000000 mUSDC per winning ticket, always. */
  payoutPerTicket: bigint;
  pricePerTicket: bigint;
  /** Gross sent to the swap (fee included): the actual debit. */
  gross: bigint;
  /** Fee taken from the gross input: floor(gross * feeBps / 10000). */
  fee: bigint;
  /** What reaches the curve: gross - fee. */
  net: bigint;
  /** Total payout if the ticket wins: tickets * payoutPerTicket. */
  payout: bigint;
}

/** Separate buy-side and hedge-side views. They answer different questions on purpose. */
export interface ShieldObjectives {
  bot: {
    /** "EV = maxPayout * P(win) - totalDebit" */
    formula: string;
    /** Expected value in mUSDC at a given win probability. */
    evAt(probability: number): number;
    /** totalDebit / maxPayout: the win probability at which EV is zero. Null with no tickets. */
    breakEvenProbability: number | null;
    /** The same number as a percentage (40.816325 for the pre-fee example). */
    breakEvenPercent: number | null;
  };
  hedger: {
    /** What the protection costs: the full debit, win or lose. */
    premium: number;
    /** Payout if the shield wins. */
    payoutIfProtected: number;
    /** Payout minus premium. */
    netIfProtected: number;
    /** Close price at which a protected position is flat: entryPrice - (payout - premium) / sizeSol. */
    protectedFloorPrice: number;
    /** How far SOL can fall from entry before the loss starts: (entryPrice - protectedFloorPrice) / entryPrice * 100. */
    protectedFloorDropPct: number;
    note: string;
  };
}

/** Text the panel must render verbatim; flags are copied into every result. */
export interface ShieldHonesty {
  /** "Real swap on devnet; perp position and PnL simulated." */
  liveSwap: string;
  scope: string;
  simulated: readonly string[];
  not: readonly string[];
  readsRealPositions: false;
  opensRealHedges: false;
  preventsLiquidation: false;
  excluded: readonly string[];
}

export interface ShieldTableRow {
  close: number;
  wins: boolean;
  /** Perp-only PnL in mUSDC. */
  unhedgedPnl: number;
  payout: number;
  /** Perp PnL + payout - debit. */
  hedgedPnl: number;
  /** hedgedPnl - unhedgedPnl, i.e. payout - debit. */
  improvement: number;
  /** Share of an unhedged loss the shield removes (0.48 at a 5 mUSDC loss); null when there is no loss to reduce. */
  lossReductionPct: number | null;
}

export interface ShieldTableOptions {
  /** Decimal places for mUSDC figures. Defaults to 2. */
  decimals?: number;
}

export interface ShieldTable {
  columns: readonly string[];
  rows: readonly ShieldTableRow[];
  /** Fixed-width text block for the panel. */
  text: string;
  /** GitHub-flavoured markdown table. */
  md: string;
}

/** What the panel shows after confirmation, computed from wallet and token deltas. */
export interface ShieldReceipt {
  actualDebitMicros: bigint;
  actualDebit: number;
  actualTokens: number | null;
  /** Implied fee on the debit under the same floor rule. */
  impliedFeeMicros: bigint;
  impliedFee: number;
  impliedNetMicros: bigint;
  impliedNet: number;
  /** Net to the curve divided by the tokens actually received. */
  pricePerTicket: number | null;
  /** null when no expected token count was supplied. */
  matchesExpectation: boolean | null;
  note: string;
}

export interface ShieldResult {
  side: ShieldSide;
  sizeSol: number;
  entryPrice: number;
  openPrice: number;
  /** sizeSol * entryPrice in mUSDC. */
  notional: number;
  /** Tickets the sizing rule asked for before any budget check. */
  requestedTickets: number;
  /** Tickets this debit actually funds. */
  tickets: number;
  /** Effective all-in cost per ticket (totalDebit / tickets); 0 when no tickets. */
  ticketPrice: number;
  /** The quote's per-ticket price exactly as supplied (mode-dependent). */
  quotedPrice: number;
  feeMode: FeeMode;
  /** mUSDC debited, fee included. */
  totalDebit: number;
  /** mUSDC returned if the side wins. */
  maxPayout: number;
  /** maxPayout - totalDebit: the win, net of premium. */
  netIfWin: number;
  micros: ShieldMicros;
  quote: {
    feeBps: number;
    feeMode: FeeMode;
    minTokensAccepted: number | null;
    /** floor((gross - fee) / price): tickets this gross can force. */
    guaranteedTickets: number;
  };
  winsAt(close: number): boolean;
  payoutAt(close: number): number;
  unhedgedPnl(close: number): number;
  hedgedPnl(close: number): number;
  improvementAt(close: number): number;
  lossReductionAt(close: number): number | null;
  objectives: ShieldObjectives;
  warnings: readonly ShieldWarning[];
  honesty: ShieldHonesty;
  /** Hedged-vs-unhedged comparison for the closes the panel shows. */
  table(closePrices: readonly number[], options?: ShieldTableOptions): ShieldTable;
}

export interface ReceiptInput {
  /** Wallet mUSDC before and after the swap, in micros (6-decimal integers). */
  mUsdcBefore: bigint;
  mUsdcAfter: bigint;
  /** DOWN (or UP) token balance before and after, in micros: one token is 1.000000. */
  tokensBefore?: bigint;
  tokensAfter?: bigint;
  /** Tickets the panel expected. Used only for `matchesExpectation`. */
  expectedTokens?: number;
  /** Defaults to 200. */
  feeBps?: number;
}

export interface ClaimValue {
  tickets: number;
  /** mUSDC paid on claim. */
  payout: number;
  /** Always 0: claims carry no protocol fee. */
  fee: number;
  /** payout - fee. */
  net: number;
  note: string;
}
