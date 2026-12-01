import type {
  ClaimValue,
  FeeMode,
  ReceiptInput,
  ShieldHonesty,
  ShieldQuote,
  ShieldReceipt,
  ShieldResult,
  ShieldSide,
  ShieldTable,
  ShieldTableOptions,
  ShieldTableRow,
  ShieldWarning,
  ShieldWarningCode,
  ShieldSeverity,
  ShieldMicros,
  ShieldObjectives,
  SizeProtectionInput,
} from "./types";

export type {
  ClaimValue,
  FeeMode,
  ReceiptInput,
  ShieldHonesty,
  ShieldMicros,
  ShieldObjectives,
  ShieldQuote,
  ShieldReceipt,
  ShieldResult,
  ShieldSide,
  ShieldTable,
  ShieldTableOptions,
  ShieldTableRow,
  ShieldWarning,
  ShieldWarningCode,
  ShieldSeverity,
  SizeProtectionInput,
} from "./types";

/** mUSDC and DOWN/UP tickets both use 6 decimals in the PREDICT program. */
export const MUSDC_DECIMALS = 6;
export const MICRO_PER_MUSDC = 1_000_000n;
/** A winning ticket always returns 1.000000 mUSDC; claims carry no protocol fee. */
export const TICKET_PAYOUT_MUSDC = 1;
export const TICKET_PAYOUT_MICROS = 1_000_000n;
/** 2% on the USDC leg, charged on the gross input. */
export const DEFAULT_FEE_BPS = 200;
/** Panel default: the payout covers 4% of notional, so 1 SOL at 100 sizes 4 tickets. */
export const DEFAULT_COVERAGE_RATIO = 0.04;

export const HONESTY: ShieldHonesty = Object.freeze({
  liveSwap: "Real swap on devnet; perp position and PnL simulated.",
  scope:
    "A limited binary payout against simulated perp exposure — not liquidation protection, not a stop-loss, not a margin top-up.",
  simulated: Object.freeze([
    "perp position (size × entry, entered only inside this panel)",
    "mark price (Pyth close of the round)",
    "perp PnL",
  ]),
  not: Object.freeze(["liquidation protection", "a stop-loss", "a margin top-up"]),
  readsRealPositions: false,
  opensRealHedges: false,
  preventsLiquidation: false,
  excluded: Object.freeze([
    "perp entry and exit costs",
    "funding and borrow",
    "devSOL network fees and token-account rent",
    "any perp position you hold outside this panel",
  ]),
});

export const MARKET_RULE = Object.freeze({
  roundSeconds: 900,
  openFeed: "Pyth Pro SOL/USD feed 5",
  outcome: "UP if close >= open; a tie goes to UP",
});

export class ShieldInputError extends Error {
  readonly code: string;

  constructor(message: string, code = "INVALID_INPUT") {
    super(message);
    this.name = "ShieldInputError";
    this.code = code;
  }
}

function assertFiniteNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ShieldInputError(`${name} must be a finite number, got ${String(value)}`);
  }
  return value;
}

function assertPositive(value: unknown, name: string): number {
  const amount = assertFiniteNumber(value, name);
  if (amount <= 0) throw new ShieldInputError(`${name} must be > 0, got ${amount}`);
  return amount;
}

function assertSide(side: unknown): ShieldSide {
  if (side !== "DOWN" && side !== "UP") {
    throw new ShieldInputError(`side must be "DOWN" or "UP", got ${String(side)}`);
  }
  return side;
}

function assertTicketCount(value: unknown, name = "tickets"): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new ShieldInputError(`${name} must be a non-negative integer, got ${String(value)}`);
  }
  return value;
}

/**
 * A token amount (e.g. a swap's minimum accepted output): a non-negative
 * number with at most 6 decimals. Unlike a ticket count, it need not be an
 * integer - 3.96 is a valid minimum output for a four-ticket quote.
 */
function assertTokenAmount(value: unknown, name: string): number {
  const amount = assertFiniteNumber(value, name);
  if (amount < 0) throw new ShieldInputError(`${name} must be >= 0, got ${amount}`);
  if (Math.abs(toMUsdc(toMicros(amount)) - amount) > 1e-9) {
    throw new ShieldInputError(`${name} must have at most 6 decimals, got ${amount}`);
  }
  return amount;
}

function assertFeeBps(feeBps: number): bigint {
  if (typeof feeBps !== "number" || !Number.isInteger(feeBps) || feeBps < 0 || feeBps >= 10_000) {
    throw new ShieldInputError(`feeBps must be an integer 0..9999, got ${String(feeBps)}`);
  }
  return BigInt(feeBps);
}

function assertMicros(value: unknown, name: string): bigint {
  if (typeof value !== "bigint" || value < 0n) {
    throw new ShieldInputError(
      `${name} must be a non-negative bigint of 6-decimal mUSDC, got ${String(value)}`,
    );
  }
  return value;
}

/** Rounds to the 6 decimals mUSDC can represent and normalises -0. */
export function round6(value: number): number {
  if (!Number.isFinite(value)) return value;
  const scaled = Math.round(value * Number(MICRO_PER_MUSDC));
  return scaled === 0 ? 0 : scaled / Number(MICRO_PER_MUSDC);
}

/** mUSDC decimal amount to 6-decimal integer micros. */
export function toMicros(amount: number): bigint {
  const value = assertFiniteNumber(amount, "amount");
  if (Math.abs(value) > 1e12)
    throw new ShieldInputError(`amount ${value} is outside the 6-decimal range`);
  return BigInt(Math.round(value * Number(MICRO_PER_MUSDC)));
}

/** 6-decimal micros back to a decimal mUSDC amount. */
export function toMUsdc(micros: bigint): number {
  return Number(micros) / Number(MICRO_PER_MUSDC);
}

/**
 * Fee on the USDC leg: floor(gross * feeBps / 10000).
 * The program floors, so the fee is never rounded in the user's favour.
 */
export function feeOnGross(grossMicros: bigint, feeBps: number = DEFAULT_FEE_BPS): bigint {
  const bps = assertFeeBps(feeBps);
  if (grossMicros < 0n) throw new ShieldInputError("grossMicros must be >= 0");
  return (grossMicros * bps) / 10_000n;
}

/** What reaches the curve for a given gross input. */
export function netFromGross(grossMicros: bigint, feeBps: number = DEFAULT_FEE_BPS): bigint {
  return grossMicros - feeOnGross(grossMicros, feeBps);
}

/**
 * Smallest gross input whose net (after the floored fee) still covers `netMicros`.
 * This is the kit's fee-aware helper. For 1.600000 net at 2% it returns 1.632653,
 * not the naive 1.6 / 0.98 = 1.632654 ceil, because the fee is floored.
 */
export function grossForNet(netMicros: bigint, feeBps: number = DEFAULT_FEE_BPS): bigint {
  const bps = assertFeeBps(feeBps);
  if (netMicros < 0n) throw new ShieldInputError("netMicros must be >= 0");
  if (netMicros === 0n || bps === 0n) return netMicros;

  const scale = 10_000n;
  let gross = (netMicros * scale + (scale - bps) - 1n) / (scale - bps);
  let steps = 0;
  while (gross > 0n && netFromGross(gross - 1n, feeBps) >= netMicros) {
    gross -= 1n;
    if (++steps > 1_000) throw new ShieldInputError("grossForNet failed to converge");
  }
  while (netFromGross(gross, feeBps) < netMicros) {
    gross += 1n;
    if (++steps > 1_000) throw new ShieldInputError("grossForNet failed to converge");
  }
  return gross;
}

/** DOWN wins when close < open; UP wins when close >= open, so a tie goes to UP. */
export function isWin(side: ShieldSide, close: number, open: number): boolean {
  const outcome = assertSide(side);
  const mark = assertFiniteNumber(close, "close");
  const reference = assertFiniteNumber(open, "open");
  return outcome === "UP" ? mark >= reference : mark < reference;
}

function warn(code: ShieldWarningCode, severity: ShieldSeverity, message: string): ShieldWarning {
  return { code, severity, message };
}

/** 1.600000 -> "1.60", 1.568000 -> "1.568", 1.632653 -> "1.632653". */
function fmt(amount: number): string {
  return amount.toFixed(6).replace(/(\.\d{2}\d*?)0+$/, "$1");
}

function signed(value: number, decimals: number): string {
  if (value === 0 || Object.is(value, -0)) return (0).toFixed(decimals);
  return `${value > 0 ? "+" : ""}${value.toFixed(decimals)}`;
}

export function sizeProtection(input: SizeProtectionInput): ShieldResult {
  if (!input || typeof input !== "object") throw new ShieldInputError("input is required");

  const side = assertSide(input.side);
  const sizeSol = assertPositive(input.sizeSol, "sizeSol");
  const entryPrice = assertPositive(input.entryPrice, "entryPrice");
  const openPrice =
    input.openPrice === undefined ? entryPrice : assertPositive(input.openPrice, "openPrice");

  const quote: ShieldQuote = input.quote;
  if (!quote || typeof quote !== "object") throw new ShieldInputError("quote is required");
  const feeMode: FeeMode = quote.feeMode ?? "all-in";
  if (feeMode !== "all-in" && feeMode !== "pre-fee") {
    throw new ShieldInputError(
      `quote.feeMode must be "all-in" or "pre-fee", got ${String(quote.feeMode)}`,
    );
  }
  const feeBps = quote.feeBps ?? DEFAULT_FEE_BPS;
  assertFeeBps(feeBps);

  const quotedPrice = assertPositive(quote.ticketPrice, "quote.ticketPrice");
  const priceMicros = toMicros(quotedPrice);
  if (priceMicros <= 0n)
    throw new ShieldInputError("quote.ticketPrice rounds to zero at 6 decimals");
  if (priceMicros >= TICKET_PAYOUT_MICROS) {
    throw new ShieldInputError(
      `quote.ticketPrice must be below the 1.000000 mUSDC ticket payout, got ${quotedPrice}`,
      "PRICE_ABOVE_PAYOUT",
    );
  }

  const coverageRatio =
    input.coverageRatio === undefined
      ? DEFAULT_COVERAGE_RATIO
      : assertPositive(input.coverageRatio, "coverageRatio");
  const notional = round6(sizeSol * entryPrice);
  const requestedTickets =
    input.tickets === undefined
      ? Math.max(0, Math.round((notional * coverageRatio) / TICKET_PAYOUT_MUSDC))
      : assertTicketCount(input.tickets);

  const warnings: ShieldWarning[] = [];
  const budgetMicros =
    quote.grossBudget === undefined
      ? null
      : toMicros(assertPositive(quote.grossBudget, "quote.grossBudget"));

  let tickets = requestedTickets;
  let grossMicros: bigint;
  let guaranteedTickets: number;

  if (feeMode === "all-in") {
    // The quote already carries the fee, so the budget buys floor(budget / price) tickets.
    guaranteedTickets =
      budgetMicros === null ? requestedTickets : Number(budgetMicros / priceMicros);
    if (budgetMicros !== null && guaranteedTickets < requestedTickets) {
      warnings.push(
        warn(
          "BUDGET_TOO_SMALL",
          "warning",
          `An all-in budget of ${fmt(toMUsdc(budgetMicros))} mUSDC buys ${guaranteedTickets} ticket(s) at ${fmt(quotedPrice)} each, not the ${requestedTickets} requested.`,
        ),
      );
      tickets = guaranteedTickets;
    }
    grossMicros = BigInt(tickets) * priceMicros;
    // The guarantee is what the final debit funds, not the unused budget.
    guaranteedTickets = Number(grossMicros / priceMicros);
  } else {
    // Pre-fee: the ticket price is the curve price, so gross must cover price * tickets plus the floored fee.
    const neededGross = grossForNet(BigInt(requestedTickets) * priceMicros, feeBps);
    const budget = budgetMicros ?? neededGross;
    const budgetNet = netFromGross(budget, feeBps);
    guaranteedTickets = Number(budgetNet / priceMicros);

    if (budget < neededGross) {
      const feeMicros = feeOnGross(budget, feeBps);
      warnings.push(
        warn(
          "FIXED_GROSS_BUDGET_UNDERFUNDED",
          "warning",
          `A fixed ${fmt(toMUsdc(budget))} gross budget leaves only ${fmt(toMUsdc(budgetNet))} for the curve after the ${feeBps / 100}% fee (${fmt(toMUsdc(feeMicros))}), so it does not guarantee ${requestedTickets} tickets at ${fmt(quotedPrice)} pre-fee. Quote ${fmt(toMUsdc(neededGross))} gross instead.`,
        ),
      );
      tickets = guaranteedTickets;
    }

    grossMicros = grossForNet(BigInt(tickets) * priceMicros, feeBps);
    // The guarantee is what the final debit funds, not the unused budget.
    guaranteedTickets = Number(netFromGross(grossMicros, feeBps) / priceMicros);
  }

  const payoutMicros = BigInt(tickets) * TICKET_PAYOUT_MICROS;
  const totalDebit = toMUsdc(grossMicros);
  const maxPayout = toMUsdc(payoutMicros);
  const feeMicros = feeOnGross(grossMicros, feeBps);
  const netMicros = grossMicros - feeMicros;
  const ticketPrice = tickets > 0 ? round6(totalDebit / tickets) : 0;
  const netIfWin = round6(maxPayout - totalDebit);

  if (tickets === 0) {
    warnings.push(
      warn(
        "ZERO_TICKETS",
        "warning",
        `This size and budget fund zero tickets: the shield adds no payout.`,
      ),
    );
  }
  if (quote.minTokensAccepted !== undefined) {
    const minimum = assertTokenAmount(quote.minTokensAccepted, "quote.minTokensAccepted");
    if (minimum < tickets) {
      warnings.push(
        warn(
          "MIN_TOKENS_BELOW_EXPECTED",
          "info",
          `The swap's minimum accepted output is ${minimum} token(s) and ${tickets} are expected; an exact-input swap settles between ${minimum} and more than ${tickets}.`,
        ),
      );
    } else if (minimum > tickets) {
      warnings.push(
        warn(
          "MIN_TOKENS_ABOVE_EXPECTED",
          "warning",
          `The swap requires at least ${minimum} token(s) but only ${tickets} are funded; the transaction will revert.`,
        ),
      );
    }
  }
  if (maxPayout - totalDebit > notional) {
    warnings.push(
      warn(
        "OVER_HEDGED",
        "warning",
        `The net payout ${fmt(netIfWin)} exceeds the simulated notional ${fmt(notional)}; that overshoots a hedge.`,
      ),
    );
  }

  const winsAt = (close: number): boolean => isWin(side, close, openPrice);
  const payoutAt = (close: number): number => (winsAt(close) ? maxPayout : 0);
  const unhedgedPnl = (close: number): number => {
    const mark = assertFiniteNumber(close, "close");
    return round6(sizeSol * (mark - entryPrice));
  };
  const hedgedPnl = (close: number): number =>
    round6(unhedgedPnl(close) + payoutAt(close) - totalDebit);
  const improvementAt = (close: number): number => round6(payoutAt(close) - totalDebit);
  const lossReductionAt = (close: number): number | null => {
    const unhedged = unhedgedPnl(close);
    if (unhedged >= 0) return null;
    return round6((hedgedPnl(close) - unhedged) / Math.abs(unhedged));
  };

  const breakEvenProbability =
    payoutMicros > 0n ? Number(grossMicros) / Number(payoutMicros) : null;
  const protectedFloorPrice = round6(entryPrice - (maxPayout - totalDebit) / sizeSol);

  const objectives: ShieldObjectives = {
    bot: {
      formula: "EV = maxPayout * P(win) - totalDebit",
      evAt: (probability: number): number => {
        const p = assertFiniteNumber(probability, "probability");
        if (p < 0 || p > 1) throw new ShieldInputError(`probability must be within 0..1, got ${p}`);
        return round6(maxPayout * p - totalDebit);
      },
      breakEvenProbability,
      breakEvenPercent: breakEvenProbability === null ? null : round6(breakEvenProbability * 100),
    },
    hedger: {
      premium: totalDebit,
      payoutIfProtected: maxPayout,
      netIfProtected: netIfWin,
      protectedFloorPrice,
      protectedFloorDropPct: round6(((entryPrice - protectedFloorPrice) / entryPrice) * 100),
      note: "The premium is paid win or lose. A hedge can be worth buying below the bot's break-even because it removes risk; show this column separately from EV.",
    },
  };

  const micros: ShieldMicros = {
    payoutPerTicket: TICKET_PAYOUT_MICROS,
    pricePerTicket: priceMicros,
    gross: grossMicros,
    fee: feeMicros,
    net: netMicros,
    payout: payoutMicros,
  };

  const result: ShieldResult = {
    side,
    sizeSol,
    entryPrice,
    openPrice,
    notional,
    requestedTickets,
    tickets,
    ticketPrice,
    quotedPrice,
    feeMode,
    totalDebit,
    maxPayout,
    netIfWin,
    micros,
    quote: {
      feeBps,
      feeMode,
      minTokensAccepted: quote.minTokensAccepted ?? null,
      guaranteedTickets,
    },
    winsAt,
    payoutAt,
    unhedgedPnl,
    hedgedPnl,
    improvementAt,
    lossReductionAt,
    objectives,
    warnings,
    honesty: HONESTY,
    table: (closePrices, options) => shieldTable(result, closePrices, options),
  };

  return result;
}

/** Hedged-vs-unhedged comparison, usable on the server and in the panel. */
export function shieldTable(
  result: ShieldResult,
  closePrices: readonly number[],
  options: ShieldTableOptions = {},
): ShieldTable {
  if (!Array.isArray(closePrices) || closePrices.length === 0) {
    throw new ShieldInputError("closePrices must be a non-empty array");
  }
  const decimals = options.decimals ?? 2;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MUSDC_DECIMALS) {
    throw new ShieldInputError(
      `options.decimals must be an integer 0..${MUSDC_DECIMALS}, got ${String(options.decimals)}`,
    );
  }

  const rows: ShieldTableRow[] = closePrices.map((close) => {
    const mark = assertFiniteNumber(close, "closePrices[]");
    if (mark < 0) throw new ShieldInputError(`closePrices must be >= 0, got ${mark}`);
    const unhedgedPnl = result.unhedgedPnl(mark);
    const payout = result.payoutAt(mark);
    const hedgedPnl = result.hedgedPnl(mark);
    return {
      close: mark,
      wins: result.winsAt(mark),
      unhedgedPnl,
      payout,
      hedgedPnl,
      improvement: round6(hedgedPnl - unhedgedPnl),
      lossReductionPct: result.lossReductionAt(mark),
    };
  });

  const columns = ["close", "skip", "payout", "shield", "shield − skip", "loss removed"];
  const cells = rows.map((row) => [
    row.close.toFixed(decimals),
    signed(row.unhedgedPnl, decimals),
    row.payout.toFixed(decimals),
    signed(row.hedgedPnl, decimals),
    signed(row.improvement, decimals),
    row.lossReductionPct === null ? "—" : `${Math.round(row.lossReductionPct * 100)}%`,
  ]);

  const widths = columns.map((column, index) =>
    Math.max(column.length, ...cells.map((row) => row[index].length)),
  );
  const line = (values: string[]): string =>
    values.map((value, index) => value.padStart(widths[index])).join("  ");
  const separator = widths.map((width) => "-".repeat(width)).join("  ");

  const text = [line(columns), separator, ...cells.map(line)].join("\n");
  const md = [
    `| ${columns.join(" | ")} |`,
    `| ${widths.map((width) => `${"-".repeat(Math.max(3, width))}:`).join(" | ")} |`,
    ...cells.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");

  return { columns: Object.freeze(columns), rows: Object.freeze(rows), text, md };
}

/**
 * Reconciles the swap from what actually moved: wallet mUSDC delta, token delta.
 * The panel shows this instead of the quote's promise.
 */
export function receiptFromDeltas(input: ReceiptInput): ShieldReceipt {
  if (!input || typeof input !== "object") throw new ShieldInputError("receipt input is required");
  const before = assertMicros(input.mUsdcBefore, "mUsdcBefore");
  const after = assertMicros(input.mUsdcAfter, "mUsdcAfter");
  const debitMicros = before - after;
  if (debitMicros < 0n)
    throw new ShieldInputError("mUsdcAfter exceeds mUsdcBefore: this is not a debit");

  const feeMicros = feeOnGross(debitMicros, input.feeBps ?? DEFAULT_FEE_BPS);
  const netMicros = debitMicros - feeMicros;

  let actualTokens: number | null = null;
  let pricePerTicket: number | null = null;
  if (input.tokensBefore !== undefined || input.tokensAfter !== undefined) {
    if (input.tokensBefore === undefined || input.tokensAfter === undefined) {
      throw new ShieldInputError("tokensBefore and tokensAfter must be supplied together");
    }
    const tokenDelta =
      assertMicros(input.tokensAfter, "tokensAfter") -
      assertMicros(input.tokensBefore, "tokensBefore");
    if (tokenDelta < 0n)
      throw new ShieldInputError("tokensAfter is below tokensBefore: no tokens were received");
    actualTokens = toMUsdc(tokenDelta);
    if (tokenDelta > 0n) pricePerTicket = round6(toMUsdc(netMicros) / actualTokens);
  }

  const matchesExpectation =
    input.expectedTokens === undefined || actualTokens === null
      ? null
      : Math.abs(actualTokens - input.expectedTokens) < 1e-9;

  return {
    actualDebitMicros: debitMicros,
    actualDebit: toMUsdc(debitMicros),
    actualTokens,
    impliedFeeMicros: feeMicros,
    impliedFee: toMUsdc(feeMicros),
    impliedNetMicros: netMicros,
    impliedNet: toMUsdc(netMicros),
    pricePerTicket,
    matchesExpectation,
    note: "Read from wallet and token deltas: the debit is what the wallet paid and the tokens are what the swap delivered, not what the quote promised.",
  };
}

/** Claim value: 1 mUSDC per winning ticket, no protocol fee. */
export function claimValue(tickets: number): ClaimValue {
  const count = assertTicketCount(tickets);
  const payout = round6(count * TICKET_PAYOUT_MUSDC);
  return {
    tickets: count,
    payout,
    fee: 0,
    net: payout,
    note: "Claims carry no protocol fee on the pm-AMM: a winning 1 mUSDC token returns 1 mUSDC.",
  };
}

interface UnsupportedClaim {
  claim: string;
  why: string;
}

const UNSUPPORTED_CLAIMS: ReadonlyArray<{ pattern: RegExp; why: string }> = [
  {
    pattern: /prevents?\s+(?:a\s+|your\s+|the\s+)?liquidation/i,
    why: "Perp Shield cannot prevent liquidation.",
  },
  {
    pattern: /protect(?:s|ed|ing)?(?:\s+\w+){0,3}?\s+from\s+liquidation/i,
    why: "Perp Shield cannot protect a position from liquidation.",
  },
  { pattern: /liquidation[-\s]proof/i, why: "Perp Shield is not liquidation proof." },
  {
    pattern: /reads?\s+(?:(?:your|the)\s+)?(?:real\s+)?(?:perp\s+)?positions?/i,
    why: "Perp Shield never reads a real perp position.",
  },
  { pattern: /opens?\s+(?:a\s+)?real\s+hedges?/i, why: "Perp Shield does not open a real hedge." },
  { pattern: /guaranteed\s+(?:profit|return|payout|win)/i, why: "No payout is guaranteed." },
  { pattern: /risk[-\s]free/i, why: "No shield is risk free." },
];

const NEGATION = /\b(?:not|never|no|cannot|can't|isn't|aren't|doesn't|don't|without)\b/i;

/**
 * Flags panel copy that over-claims. Negated mentions ("not a stop-loss",
 * "never prevents liquidation") are allowed, because the panel has to say them.
 */
export function findUnsupportedClaims(text: string): UnsupportedClaim[] {
  if (typeof text !== "string") throw new ShieldInputError("text must be a string");
  const found: UnsupportedClaim[] = [];
  for (const { pattern, why } of UNSUPPORTED_CLAIMS) {
    const global = new RegExp(
      pattern.source,
      pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`,
    );
    for (const match of text.matchAll(global)) {
      const start = match.index ?? 0;
      // Only a negation in the same clause excuses the claim. A negation in
      // an earlier sentence ("Not a stop-loss. It prevents liquidation.")
      // must not suppress the positive claim that follows it. A sentence
      // boundary is a terminator followed by whitespace + a capital letter,
      // so abbreviations like "e.g." and "i.e." stay inside the clause and
      // keep their negation ("does not, e.g., prevent liquidation").
      let clauseStart = 0;
      for (const m of text.slice(0, start).matchAll(/[.!?](?=\s+[A-Z]|\s*$)/g)) {
        clauseStart = (m.index ?? 0) + 1;
      }
      const prefix = text.slice(clauseStart, start);
      if (NEGATION.test(prefix)) continue;
      found.push({ claim: match[0], why });
    }
  }
  return found;
}
