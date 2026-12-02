import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RoundRecord } from "../src/rounds";
import { RoundStore, cloneRound } from "../src/store";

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
