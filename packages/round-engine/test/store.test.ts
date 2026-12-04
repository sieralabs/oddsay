import { test } from "node:test";
import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RoundRecord } from "../src/rounds";
import { HISTORY_LIMIT, RoundStore, cloneRound } from "../src/store";
import { ORACLE_PROOF_TTL_SECS } from "../src/oracle-retry";

function rec(roundId: number): RoundRecord {
  return {
    roundId,
    kind: "lab",
    T: 1_800_000_000,
    endTs: 1_800_000_360,
    marketId: roundId,
    market: "11111111111111111111111111111111",
    name: `round-${roundId}`,
    status: "pending",
    tradeSignatures: [],
    createdAt: 0,
    updatedAt: 0,
    history: [],
  };
}

test("RoundStore persists, reloads and sorts rounds", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oddsay-store-"));
  try {
    const store = new RoundStore(dir);
    store.save(rec(20));
    store.save(rec(10));
    store.log(store.get(10)!, "created", "seed=10", "sig-seed");

    const reopened = new RoundStore(dir);
    const rounds = reopened.load();
    assert.deepEqual(
      rounds.map((r) => r.roundId),
      [10, 20],
    );
    assert.equal(rounds[0].history[0].event, "created");
    assert.equal(rounds[0].history[0].signature, "sig-seed");
    assert.ok(rounds[0].updatedAt > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("every save leaves a whole, parseable JSON file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oddsay-store-"));
  try {
    const store = new RoundStore(dir);
    const r = rec(7);
    store.save(r);
    for (let i = 0; i < 5; i++) {
      store.log(r, "tick", String(i));
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, "rounds.json"), "utf8"));
      assert.equal(parsed.rounds[0].history.length, i + 1);
    }
    assert.equal(
      fs.readdirSync(dir).some((f) => f.startsWith("rounds.json.tmp-")),
      false,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cloneRound detaches mutations from the store copy", () => {
  const r = rec(3);
  const copy = cloneRound(r);
  copy.status = "claimed";
  assert.equal(r.status, "pending");
});

test("a stale writer cannot overwrite a newer version of the same round", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oddsay-store-"));
  try {
    const first = new RoundStore(dir);
    first.save(rec(11));
    const stale = first.get(11)!;

    const second = new RoundStore(dir);
    const newer = second.load().find((r) => r.roundId === 11)!;
    newer.status = "open";
    second.save(newer);

    stale.reason = "stale writer";
    assert.throws(() => first.save(stale), /conflict/);
    const disk = new RoundStore(dir).load().find((r) => r.roundId === 11)!;
    assert.equal(disk.status, "open");
    assert.equal(disk.reason, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("saving one round preserves rounds written by another store process", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oddsay-store-"));
  try {
    const first = new RoundStore(dir);
    first.save(rec(21));
    const mine = first.get(21)!;

    const second = new RoundStore(dir);
    second.load();
    second.save(rec(22));

    mine.status = "open";
    first.save(mine);

    const disk = new RoundStore(dir).load();
    assert.deepEqual(
      disk.map((r) => r.roundId),
      [21, 22],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("round history is hash-chained and tampering is rejected", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oddsay-store-"));
  try {
    const store = new RoundStore(dir);
    const r = rec(31);
    store.save(r);
    store.log(r, "created", "seed=10", "sig-seed");
    store.log(r, "resolved", "winner=yes", "sig-resolve");

    const file = path.join(dir, "rounds.json");
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const history = parsed.rounds[0].history;
    assert.ok(history[0].hash);
    assert.equal(history[1].prevHash, history[0].hash);
    assert.doesNotThrow(() => new RoundStore(dir).load());

    history[0].detail = "tampered";
    fs.writeFileSync(file, JSON.stringify(parsed, null, 2) + "\n");
    assert.throws(() => new RoundStore(dir).load(), /invalid round history chain/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("consecutive identical errors are deduplicated with count and lastAt", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oddsay-store-"));
  try {
    const store = new RoundStore(dir);
    const r = rec(41);
    store.save(r);
    const msg = "open oracle write proof is missing or invalid; refusing to sign resolution";
    store.log(r, "error", msg);
    store.log(r, "error", msg);
    store.log(r, "error", msg);

    const loaded = new RoundStore(dir).get(41)!;
    assert.equal(loaded.history.length, 1);
    assert.equal(loaded.history[0].count, 3);
    assert.ok(loaded.history[0].lastAt !== undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("history is hard-capped while critical settlement events survive", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oddsay-store-"));
  try {
    const store = new RoundStore(dir);
    const r = rec(42);
    store.save(r);
    store.appendHistory(r, "open-price", "150.00000000 @ 1800000000");
    for (let i = 0; i < HISTORY_LIMIT + 40; i++) {
      store.appendHistory(r, "tick", `value-${i}`);
    }
    store.save(r);

    const loaded = new RoundStore(dir).get(42)!;
    assert.equal(loaded.history.length, HISTORY_LIMIT);
    assert.equal(loaded.history[0].event, "history-truncated");
    assert.ok(loaded.history.some((h) => h.event === "open-price"));
    assert.ok(loaded.history.some((h) => h.detail === `value-${HISTORY_LIMIT + 39}`));

    const archiveDir = path.join(dir, "rounds.json.history-archive");
    const archives = fs.readdirSync(archiveDir).filter((name) => name.endsWith(".json"));
    assert.equal(archives.length, 1);
    const archived = JSON.parse(fs.readFileSync(path.join(archiveDir, archives[0]), "utf8"));
    assert.equal(archived.schema, "oddsay-history-archive-v1");
    assert.equal(archived.roundId, 42);
    assert.equal(archived.reason, "routine-save");
    assert.equal(archived.entries.length, 42);
    assert.ok(archived.entries.some((h: { detail?: string }) => h.detail === "value-0"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function legacySealedError(ts: number, detail: string, previous?: { hash?: string }) {
  const entry = {
    ts,
    event: "error",
    detail,
    prevHash: previous?.hash ?? "",
  };
  const payload = JSON.stringify([entry.ts, entry.event, entry.detail, null, entry.prevHash]);
  return { ...entry, hash: crypto.createHash("sha256").update(payload).digest("hex") };
}

test("compact dry-run is read-only and actual compaction preserves retry ownership", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oddsay-store-"));
  try {
    const store = new RoundStore(dir);
    const r = rec(43);
    r.status = "closed";
    r.winner = undefined;
    r.resolveSignature = undefined;
    r.claimSignature = undefined;
    r.reason = "open oracle write proof is missing or invalid; refusing to sign resolution";
    let previous;
    for (let i = 0; i < 130; i++) {
      const entry = legacySealedError(
        1_800_000_000_000 + i * 1000,
        "open oracle write proof is missing or invalid; refusing to sign resolution",
        previous,
      );
      r.history.push(entry);
      previous = entry;
    }
    const file = path.join(dir, "rounds.json");
    // Write the pre-upgrade legacy shape directly: this test is specifically
    // exercising migration of rows created before live history compaction existed.
    fs.writeFileSync(
      file,
      JSON.stringify({ version: 2, updatedAt: 0, rounds: [r] }, null, 2) + "\n",
    );
    const beforeBytes = fs.statSync(file).size;
    const nowTs = r.endTs + ORACLE_PROOF_TTL_SECS;

    const dry = store.compact({ dryRun: true, nowTs });
    assert.equal(dry.changed, true);
    assert.deepEqual(dry.haltedRounds, []);
    assert.equal(fs.statSync(file).size, beforeBytes, "dry-run must not rewrite the file");

    const actual = new RoundStore(dir).compact({ nowTs });
    assert.equal(actual.changed, true);
    assert.deepEqual(actual.haltedRounds, []);
    assert.ok(actual.backupPath?.endsWith(".bak"));
    assert.ok(fs.existsSync(actual.backupPath!));
    assert.ok(fs.statSync(file).size < beforeBytes);

    const compacted = new RoundStore(dir).get(43)!;
    assert.equal(compacted.roundId, 43);
    assert.equal(compacted.market, r.market);
    assert.equal(compacted.status, "closed");
    assert.equal(compacted.oracleProofHaltedTs, undefined);
    assert.equal(compacted.oracleProofAttempts, undefined);
    assert.ok(compacted.history.length <= HISTORY_LIMIT);
    const errors = compacted.history.filter((h) => h.event === "error");
    assert.equal(errors.length, 1);
    assert.equal(errors[0].count, 130);
    assert.equal(
      compacted.history.some((h) => h.event === "oracle-proof-halted"),
      false,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("updateRound matches by (pair, roundId) — never the alphabetically-first pair", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oddsay-store-"));
  try {
    const store = new RoundStore(dir);
    // One boundary, four pairs sharing roundId 100. Disk sort places BTC/USD
    // first — the exact arrangement that misrouted SOL/XAU close evidence in
    // production when updateRound matched by roundId alone.
    const btc = { ...rec(100), pair: "BTC/USD", market: "btc-market", status: "open" as const };
    const eth = { ...rec(100), pair: "ETH/USD", market: "eth-market", status: "void" as const };
    const sol = { ...rec(100), market: "sol-market", status: "open" as const }; // legacy: no pair
    const xau = { ...rec(100), pair: "XAU/USD", market: "xau-market", status: "open" as const };
    store.save(btc);
    store.save(eth);
    store.save(sol);
    store.save(xau);

    const update = store.updateRound({ pair: undefined, roundId: 100 }, (fresh) => {
      fresh.status = "closed";
      return true;
    });
    assert.equal(update.changed, true);
    assert.equal(update.round.market, "sol-market");

    const rounds = new RoundStore(dir).load();
    const byMarket = Object.fromEntries(rounds.map((r) => [r.market, r.status]));
    assert.equal(byMarket["sol-market"], "closed");
    assert.equal(byMarket["btc-market"], "open"); // untouched
    assert.equal(byMarket["xau-market"], "open"); // untouched
    assert.equal(byMarket["eth-market"], "void"); // untouched

    // A mutator that declines must not touch any other pair either.
    const declined = store.updateRound({ pair: "BTC/USD", roundId: 100 }, (fresh) => {
      return fresh.market !== "btc-market";
    });
    assert.equal(declined.changed, false);
    assert.equal(declined.round.market, "btc-market");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
