import { canonicalJson, sha256Hex } from "../canonical";

export interface LogisticModel {
  weights: number[];
  bias: number;
  mean: number[];
  std: number[];
  hyper: { iterations: number; lr: number; l2: number };
}

export const HYPER = { iterations: 6000, lr: 0.5, l2: 1e-3 };

function sigmoid(z: number): number {
  if (z >= 0) return 1 / (1 + Math.exp(-z));
  const e = Math.exp(z);
  return e / (1 + e);
}

function standardizeStats(X: number[][]): { mean: number[]; std: number[] } {
  const n = X.length;
  const d = X[0].length;
  const mean = new Array<number>(d).fill(0);
  for (const row of X) for (let j = 0; j < d; j++) mean[j] += row[j] / n;
  const std = new Array<number>(d).fill(0);
  for (const row of X) for (let j = 0; j < d; j++) std[j] += (row[j] - mean[j]) ** 2 / n;
  for (let j = 0; j < d; j++) std[j] = Math.max(Math.sqrt(std[j]), 1e-9);
  return { mean, std };
}

const zscore = (x: number[], mean: number[], std: number[]) =>
  x.map((v, j) => (v - mean[j]) / std[j]);

/** Plain batched-gradient logistic regression with L2 — small, deterministic, auditable. */
export function train(X: number[][], y: number[], hyper = HYPER): LogisticModel {
  const { mean, std } = standardizeStats(X);
  const Z = X.map((row) => zscore(row, mean, std));
  const d = Z[0].length;
  const w = new Array<number>(d).fill(0);
  let b = 0;
  const n = Z.length;
  for (let it = 0; it < hyper.iterations; it++) {
    const gw = new Array<number>(d).fill(0);
    let gb = 0;
    for (let k = 0; k < n; k++) {
      let z = b;
      for (let j = 0; j < d; j++) z += w[j] * Z[k][j];
      const err = sigmoid(z) - y[k];
      for (let j = 0; j < d; j++) gw[j] += (err * Z[k][j]) / n;
      gb += err / n;
    }
    for (let j = 0; j < d; j++) w[j] -= hyper.lr * (gw[j] + hyper.l2 * w[j]);
    b -= hyper.lr * gb;
  }
  return { weights: w, bias: b, mean, std, hyper };
}

export function predict(model: LogisticModel, x: number[]): number {
  const z = zscore(x, model.mean, model.std);
  let acc = model.bias;
  for (let j = 0; j < z.length; j++) acc += model.weights[j] * z[j];
  return sigmoid(acc);
}

export interface Metrics {
  n: number;
  brier: number;
  accuracy: number;
  logLoss: number;
  baseRate: number;
}

export function evaluate(model: LogisticModel, X: number[][], y: number[]): Metrics {
  let brier = 0;
  let correct = 0;
  let logLoss = 0;
  for (let i = 0; i < y.length; i++) {
    const p = Math.min(Math.max(predict(model, X[i]), 1e-9), 1 - 1e-9);
    brier += (p - y[i]) ** 2;
    if ((p >= 0.5 ? 1 : 0) === y[i]) correct++;
    logLoss -= y[i] * Math.log(p) + (1 - y[i]) * Math.log(1 - p);
  }
  const n = y.length;
  const baseRate = y.reduce((a, b) => a + b, 0) / n;
  return { n, brier: brier / n, accuracy: correct / n, logLoss: logLoss / n, baseRate };
}

/** Deterministic fingerprint of model + data; the forecast cites it. */
export function modelVersion(model: LogisticModel, datasetSha256: string): string {
  return (
    "sol-15m-drift-v1+" +
    sha256Hex(
      canonicalJson({
        datasetSha256,
        featureCount: model.weights.length,
        weights: model.weights.map((w) => Number(w.toPrecision(10))),
        bias: Number(model.bias.toPrecision(10)),
        hyper: model.hyper,
      }),
    ).slice(0, 16)
  );
}
