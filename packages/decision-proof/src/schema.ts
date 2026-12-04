import type {
  DecimalPrice,
  FeedEvidence,
  MarketRef,
  ProofRecord,
  ProofStatus,
  Provenance,
  Resolution,
  ResolveTx,
  RuleRef,
} from "./types";
import { DecisionProofError } from "./errors";
import { canonicalJson, fromHex, sha256Hex } from "./canonical";
import { PM_AMM_PROGRAM_ID, RULE_VERSION, USDC_MINT, isValidAssetRoundId } from "./rule";

type Ctx = { path: string };

function invalid(path: string, detail: string): never {
  throw new DecisionProofError("SCHEMA_INVALID", `${path}: ${detail}`);
}

function asObject(value: unknown, ctx: Ctx): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalid(ctx.path, "expected an object");
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown, ctx: Ctx): string {
  if (typeof value !== "string") {
    invalid(ctx.path, "expected a string");
  }
  return value;
}

function asInt(value: unknown, ctx: Ctx): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    invalid(ctx.path, "expected an integer");
  }
  return value;
}

function asDecimalString(value: unknown, ctx: Ctx): string {
  const s = asString(value, ctx);
  if (!/^-?\d+$/.test(s)) {
    invalid(ctx.path, "expected a decimal string");
  }
  return s;
}

function asHex(value: unknown, ctx: Ctx, bytes?: number): string {
  const s = asString(value, ctx).toLowerCase();
  try {
    const out = fromHex(s, ctx.path);
    if (bytes !== undefined && out.length !== bytes) {
      invalid(ctx.path, `expected ${bytes} bytes, got ${out.length}`);
    }
  } catch (error) {
    invalid(ctx.path, error instanceof Error ? error.message : "invalid hex");
  }
  return s;
}

function asIsoTimestamp(value: unknown, ctx: Ctx): string {
  const s = asString(value, ctx);
  const parsed = Date.parse(s);
  if (Number.isNaN(parsed)) {
    invalid(ctx.path, "expected an ISO-8601 timestamp");
  }
  return s;
}

function asOptional<T>(value: unknown, ctx: Ctx, parse: (v: unknown, c: Ctx) => T): T | null {
  if (value === null || value === undefined) {
    return null;
  }
  return parse(value, ctx);
}

export function parseDecimalPrice(value: unknown, ctx: Ctx): DecimalPrice {
  const obj = asObject(value, ctx);
  const mantissa = asDecimalString(obj.mantissa, { path: `${ctx.path}.mantissa` });
  if (BigInt(mantissa) <= 0n) {
    invalid(`${ctx.path}.mantissa`, "price mantissa must be positive");
  }
  const exponent = asInt(obj.exponent, { path: `${ctx.path}.exponent` });
  if (exponent < -32768 || exponent > 32767) {
    invalid(`${ctx.path}.exponent`, "exponent out of i16 range");
  }
  return { mantissa, exponent };
}

function parseMarket(value: unknown, ctx: Ctx): MarketRef {
  const obj = asObject(value, ctx);
  const venue = asString(obj.venue, { path: `${ctx.path}.venue` });
  if (venue !== "solana-devnet") {
    invalid(`${ctx.path}.venue`, `unsupported venue ${venue}`);
  }
  const pmAmmProgram = asString(obj.pmAmmProgram, { path: `${ctx.path}.pmAmmProgram` });
  if (pmAmmProgram !== PM_AMM_PROGRAM_ID) {
    invalid(`${ctx.path}.pmAmmProgram`, "unknown pm-AMM program");
  }
  const usdcMint = asString(obj.usdcMint, { path: `${ctx.path}.usdcMint` });
  if (usdcMint !== USDC_MINT) {
    invalid(`${ctx.path}.usdcMint`, "unknown mUSDC mint");
  }
  return { venue: "solana-devnet", pmAmmProgram, usdcMint };
}

function parseRule(value: unknown, ctx: Ctx): RuleRef {
  const obj = asObject(value, ctx);
  const version = asString(obj.version, { path: `${ctx.path}.version` });
  if (version !== RULE_VERSION) {
    invalid(`${ctx.path}.version`, `unknown rule ${version}`);
  }
  const feedId = asInt(obj.feedId, { path: `${ctx.path}.feedId` });
  const channelId = asInt(obj.channelId, { path: `${ctx.path}.channelId` });
  const openAtUs = asDecimalString(obj.openAtUs, { path: `${ctx.path}.openAtUs` });
  const closeAtUs = asDecimalString(obj.closeAtUs, { path: `${ctx.path}.closeAtUs` });
  const tieBreak = asString(obj.tieBreak, { path: `${ctx.path}.tieBreak` });
  if (tieBreak !== "UP") {
    invalid(`${ctx.path}.tieBreak`, "tie must resolve UP");
  }
  return { version, feedId, channelId, openAtUs, closeAtUs, tieBreak: "UP" };
}

function parseFeedEvidence(value: unknown, ctx: Ctx): FeedEvidence {
  const obj = asObject(value, ctx);
  const feedId = asInt(obj.feedId, { path: `${ctx.path}.feedId` });
  const channelId = asInt(obj.channelId, { path: `${ctx.path}.channelId` });
  const channelTimestampUs = asDecimalString(obj.channelTimestampUs, {
    path: `${ctx.path}.channelTimestampUs`,
  });
  const feedUpdateTimestampUs = asDecimalString(obj.feedUpdateTimestampUs, {
    path: `${ctx.path}.feedUpdateTimestampUs`,
  });
  const price = parseDecimalPrice(obj.price, { path: `${ctx.path}.price` });
  const confidence = parseDecimalPrice(obj.confidence, { path: `${ctx.path}.confidence` });
  const exponent = asInt(obj.exponent, { path: `${ctx.path}.exponent` });
  const publisherCount = asOptional(
    obj.publisherCount,
    { path: `${ctx.path}.publisherCount` },
    asInt,
  );
  const payloadHex = asHex(obj.payloadHex, { path: `${ctx.path}.payloadHex` });
  const payloadHash = asHex(obj.payloadHash, { path: `${ctx.path}.payloadHash` }, 32);
  const parser = asString(obj.parser, { path: `${ctx.path}.parser` });
  if (parser !== "oddsay/lazer-solana-v1") {
    invalid(`${ctx.path}.parser`, `unsupported parser ${parser}`);
  }
  return {
    feedId,
    channelId,
    channelTimestampUs,
    feedUpdateTimestampUs,
    price,
    confidence,
    exponent,
    publisherCount,
    payloadHex,
    payloadHash,
    parser,
  };
}

function parseResolveTx(value: unknown, ctx: Ctx): ResolveTx {
  const obj = asObject(value, ctx);
  const signature = asString(obj.signature, { path: `${ctx.path}.signature` });
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,120}$/.test(signature)) {
    invalid(`${ctx.path}.signature`, "not a base58 transaction signature");
  }
  const network = asString(obj.network, { path: `${ctx.path}.network` });
  if (network !== "solana-devnet") {
    invalid(`${ctx.path}.network`, `unsupported network ${network}`);
  }
  const proofMemo = asOptional(obj.proofMemo, { path: `${ctx.path}.proofMemo` }, asString);
  const synthetic = obj.synthetic === true;
  return { signature, network, proofMemo, synthetic };
}

function parseProvenance(value: unknown, ctx: Ctx): Provenance {
  const obj = asObject(value, ctx);
  const kind = asString(obj.kind, { path: `${ctx.path}.kind` });
  if (kind !== "live" && kind !== "labelled-replay") {
    invalid(`${ctx.path}.kind`, `unknown provenance ${kind}`);
  }
  const note = asString(obj.note, { path: `${ctx.path}.note` });
  const retrieval = asOptional(obj.retrieval, { path: `${ctx.path}.retrieval` }, (v, c) => {
    const r = asObject(v, c);
    return {
      endpoint: asString(r.endpoint, { path: `${c.path}.endpoint` }),
      authenticated: r.authenticated === true,
      httpStatus: asInt(r.httpStatus, { path: `${c.path}.httpStatus` }),
      fetchedAt: asIsoTimestamp(r.fetchedAt, { path: `${c.path}.fetchedAt` }),
    };
  });
  const fixtureSigner = asOptional(
    obj.fixtureSigner,
    { path: `${ctx.path}.fixtureSigner` },
    (v, c) => asHex(v, c, 32),
  );
  if (kind === "live" && (retrieval === null || !retrieval.authenticated)) {
    invalid(`${ctx.path}.retrieval`, "live provenance requires an authenticated retrieval");
  }
  return { kind, note, retrieval, fixtureSigner };
}

const STATUSES: ProofStatus[] = ["closed", "evidence_verified", "authority_resolved", "claimed"];

function parseResolution(value: unknown, ctx: Ctx): Resolution {
  const obj = asObject(value, ctx);
  const keeperWinner = asOptional(
    obj.keeperWinner,
    { path: `${ctx.path}.keeperWinner` },
    (v, c) => {
      const s = asString(v, c);
      if (s !== "UP" && s !== "DOWN") {
        invalid(c.path, "winner must be UP or DOWN");
      }
      return s;
    },
  );
  const resolveTx = asOptional(obj.resolveTx, { path: `${ctx.path}.resolveTx` }, parseResolveTx);
  const claimTx = asOptional(obj.claimTx, { path: `${ctx.path}.claimTx` }, (v, c) =>
    asString(v, c),
  );
  const resolvedAt = asOptional(obj.resolvedAt, { path: `${ctx.path}.resolvedAt` }, asIsoTimestamp);
  return { keeperWinner, resolveTx, claimTx, resolvedAt };
}

/** Validate an untrusted value as a ProofRecord. Throws SCHEMA_INVALID. */
export function parseProofRecord(value: unknown): ProofRecord {
  const ctx: Ctx = { path: "$" };
  const obj = asObject(value, ctx);
  const schemaVersion = asString(obj.schemaVersion, { path: "$.schemaVersion" });
  if (schemaVersion !== "oddsay.proof.v1") {
    invalid("$.schemaVersion", `unsupported schema ${schemaVersion}`);
  }
  const roundId = asString(obj.roundId, { path: "$.roundId" });
  if (!isValidAssetRoundId(roundId)) {
    invalid(
      "$.roundId",
      "round id must be an ISO second-precision UTC timestamp or a supported pair-qualified timestamp",
    );
  }
  const market = parseMarket(obj.market, { path: "$.market" });
  const rule = parseRule(obj.rule, { path: "$.rule" });
  const statusValue = asString(obj.status, { path: "$.status" });
  if (!STATUSES.includes(statusValue as ProofStatus)) {
    invalid("$.status", `unknown status ${statusValue}`);
  }
  const status = statusValue as ProofStatus;
  const evidenceObj = asObject(obj.evidence, { path: "$.evidence" });
  const evidence = {
    open: asOptional(evidenceObj.open, { path: "$.evidence.open" }, parseFeedEvidence),
    close: asOptional(evidenceObj.close, { path: "$.evidence.close" }, parseFeedEvidence),
  };
  const resolution = parseResolution(obj.resolution, { path: "$.resolution" });
  const provenance = parseProvenance(obj.provenance, { path: "$.provenance" });
  const createdAt = asIsoTimestamp(obj.createdAt, { path: "$.createdAt" });
  const updatedAt = asIsoTimestamp(obj.updatedAt, { path: "$.updatedAt" });
  const proofHash = asOptional(obj.proofHash, { path: "$.proofHash" }, (v, c) => asHex(v, c, 32));

  const record: ProofRecord = {
    schemaVersion: "oddsay.proof.v1",
    roundId,
    market,
    rule,
    status,
    evidence,
    resolution,
    provenance,
    createdAt,
    updatedAt,
    proofHash,
  };
  validateStatusChain(record);
  return record;
}

/** Enforce the status chain and its required fields. */
export function validateStatusChain(record: ProofRecord): void {
  const fail = (detail: string): never => {
    throw new DecisionProofError("STATUS_CHAIN_INVALID", detail);
  };
  const { status, evidence, resolution } = record;
  const hasEvidence = evidence.open !== null && evidence.close !== null;
  const hasAnyEvidence = evidence.open !== null || evidence.close !== null;
  const hasResolveTx = resolution.resolveTx !== null;

  if (status === "closed" && hasAnyEvidence) {
    fail("status closed must not carry evidence");
  }
  if (status !== "closed" && !hasEvidence) {
    fail(`status ${status} requires both payloads`);
  }
  if (status === "evidence_verified" && hasResolveTx) {
    fail("evidence_verified must not carry a resolve tx");
  }
  if (status === "authority_resolved" || status === "claimed") {
    if (resolution.keeperWinner === null || !hasResolveTx || resolution.resolvedAt === null) {
      fail(`status ${status} requires keeperWinner, resolveTx and resolvedAt`);
    }
  }
  if (status === "claimed" && resolution.claimTx === null) {
    fail("status claimed requires claimTx");
  }
  if (status === "closed" && (resolution.keeperWinner !== null || hasResolveTx)) {
    fail("status closed must not carry a resolution");
  }
}

/** Stable evidence hash: everything an on-chain memo can anchor. */
export function computeEvidenceHash(record: ProofRecord): string {
  return sha256Hex(
    canonicalJson({
      roundId: record.roundId,
      rule: record.rule,
      evidence: record.evidence,
    }),
  );
}

/** Fingerprint of the full record (changes with status); proofHash excluded. */
export function computeProofHash(record: ProofRecord): string {
  const { proofHash: _ignored, ...rest } = record;
  return sha256Hex(canonicalJson(rest));
}
