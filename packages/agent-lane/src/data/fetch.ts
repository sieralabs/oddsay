/**
 * Freeze the training data: one committed JSON snapshot so every later run
 * (training, forecasts, tests) hashes the exact same bytes.
 */
import { fetchAndSave } from "./history";

const file = process.argv[2] ?? "data/sol15m.json";

fetchAndSave(file, 30)
  .then(({ candles, sha256 }) => {
    console.log(`saved ${candles} candles to ${file}`);
    console.log(`sha256 ${sha256}`);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
