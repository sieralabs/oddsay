"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { pairConfig, type SupportedPair } from "@/lib/pairs";
import {
  CHART_TIMEFRAMES,
  DEFAULT_CHART_TIMEFRAME,
  MAX_CANDLES_PER_SERIES,
  bucketStart,
  isChartTimeframe,
  type ChartTimeframe,
  type PythCandle,
  type PythChartSeries,
} from "@/lib/pyth-chart-shared";

export interface PythPriceChartProps {
  pair: SupportedPair;
  spot?: number | null;
  spotPublishTime?: number | null;
  spotAgeSecs?: number | null;
  strike?: number | null;
  spotStatus?: "live" | "stale" | "unavailable";
  roundWindow?: { startTs: number; endTs: number } | null;
}

type ChartMode = "line" | "candle";

const MODE_KEY = "oddsay.chart.mode.v2";
const TF_KEY = "oddsay.chart.tf.v3";
const COLLAPSED_KEY = "oddsay.chart.collapsed";
const SPOT_POLL_MS = 3_000;
const SERIES_RESYNC_MS = 30_000;

function formatPrice(value: number, pair: SupportedPair): string {
  if (!Number.isFinite(value)) return "—";
  const decimals = pair === "BTC/USD" ? 2 : pair === "ETH/USD" || pair === "XAU/USD" ? 2 : 4;
  return `$${value.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

const UTC_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function formatUtcHm(unixSec: number): string {
  const d = new Date(unixSec * 1000);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function formatUtcAxisLabel(unixSec: number, includeDate: boolean): string {
  const d = new Date(unixSec * 1000);
  const hm = formatUtcHm(unixSec);
  if (!includeDate) return hm;
  return `${UTC_MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${hm}`;
}

function mergeTickIntoCandles(
  prev: PythCandle[],
  price: number,
  publishTime: number,
  tf: ChartTimeframe,
): PythCandle[] {
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(publishTime) || publishTime <= 0) {
    return prev;
  }
  const time = bucketStart(publishTime, tf);
  if (prev.length === 0) {
    return [{ time, open: price, high: price, low: price, close: price, ticks: 1 }];
  }
  const next = prev.slice();
  const last = next[next.length - 1];
  if (time === last.time) {
    next[next.length - 1] = {
      ...last,
      high: Math.max(last.high, price),
      low: Math.min(last.low, price),
      close: price,
      ticks: last.ticks + 1,
    };
    return next;
  }
  if (time > last.time) {
    next.push({
      time,
      open: price,
      high: price,
      low: price,
      close: price,
      ticks: 1,
    });
    return next.length > MAX_CANDLES_PER_SERIES
      ? next.slice(next.length - MAX_CANDLES_PER_SERIES)
      : next;
  }
  return prev;
}

export function PythPriceChart({
  pair,
  spot,
  spotPublishTime,
  spotAgeSecs,
  strike,
  spotStatus,
}: PythPriceChartProps) {
  const gradId = useId().replace(/:/g, "");
  const cfg = pairConfig(pair);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [svgWidth, setSvgWidth] = useState(900);
  const [mode, setMode] = useState<ChartMode>("line");
  const [tf, setTf] = useState<ChartTimeframe>(DEFAULT_CHART_TIMEFRAME);
  const [collapsed, setCollapsed] = useState(false);
  const [candles, setCandles] = useState<PythCandle[]>([]);
  const [loading, setLoading] = useState(true);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [lastAgeSecs, setLastAgeSecs] = useState<number | null>(null);
  const [visibleCount, setVisibleCount] = useState<number | null>(null);
  const [priceZoom, setPriceZoom] = useState<number>(1);
  const lastSeenTickRef = useRef<{
    pair: SupportedPair;
    publishTime: number;
    price: number;
  } | null>(null);
  const tickSeqRef = useRef(0);
  const pendingTicksRef = useRef<
    Array<{ seq: number; pair: SupportedPair; publishTime: number; price: number }>
  >([]);

  // Measure actual container width for 1:1 crisp SVG coordinates (zero stretching).
  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const w = Math.floor(el.clientWidth);
      if (w > 120) setSvgWidth(w);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [collapsed, loading, candles.length, spotStatus]);

  useEffect(() => {
    setVisibleCount(null);
    setPriceZoom(1);
  }, [pair, tf]);

  const resetZoom = useCallback(() => {
    setVisibleCount(null);
    setPriceZoom(1);
  }, []);

  const isZoomed = visibleCount !== null || Math.abs(priceZoom - 1) > 0.02;

  const zoomBy = useCallback(
    (factor: number, axisOnly = false) => {
      if (axisOnly) {
        setPriceZoom((prev) => Math.min(10, Math.max(0.25, Number((prev * factor).toFixed(3)))));
        return;
      }
      if (candles.length <= 4) {
        setPriceZoom((prev) => Math.min(10, Math.max(0.25, Number((prev * factor).toFixed(3)))));
        return;
      }
      setVisibleCount((prev) => {
        const autoCount = Math.min(
          candles.length,
          Math.max(20, Math.floor(Math.max(80, svgWidth - 74) / 8)),
        );
        const base = prev ?? autoCount;
        let next = Math.round(base / factor);
        if (next === base) {
          next = factor > 1 ? base - 1 : base + 1;
        }
        if (next >= candles.length && factor < 1) {
          setPriceZoom((pz) => Math.max(0.25, Number((pz * factor).toFixed(3))));
          return candles.length;
        }
        if (next <= 4 && factor > 1) {
          setPriceZoom((pz) => Math.min(10, Number((pz * factor).toFixed(3))));
          return 4;
        }
        if (next <= 12 && factor > 1) {
          setPriceZoom((pz) => Math.min(10, Number((pz * Math.sqrt(factor)).toFixed(3))));
        } else if (factor < 1 && priceZoom > 1) {
          setPriceZoom((pz) => Math.max(1, Number((pz / Math.sqrt(1 / factor)).toFixed(3))));
        }
        return Math.min(candles.length, Math.max(4, next));
      });
    },
    [candles.length, svgWidth, priceZoom],
  );

  // Hydrate persisted user preferences on client mount.
  useEffect(() => {
    try {
      const savedMode = window.localStorage.getItem(MODE_KEY);
      if (savedMode === "line" || savedMode === "candle") setMode(savedMode);
      const savedTf = window.localStorage.getItem(TF_KEY);
      if (isChartTimeframe(savedTf)) setTf(savedTf);
      const savedCollapsed = window.localStorage.getItem(COLLAPSED_KEY);
      if (savedCollapsed === "1") setCollapsed(true);
    } catch {
      // Ignore storage failures.
    }
  }, []);

  const updateMode = useCallback((next: ChartMode) => {
    setMode(next);
    try {
      window.localStorage.setItem(MODE_KEY, next);
    } catch {
      // Ignore storage failures.
    }
  }, []);

  const updateTf = useCallback((next: ChartTimeframe) => {
    setTf(next);
    setHoverIdx(null);
    try {
      window.localStorage.setItem(TF_KEY, next);
    } catch {
      // Ignore storage failures.
    }
  }, []);

  const toggleCollapsed = useCallback(() => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(COLLAPSED_KEY, next ? "1" : "0");
      } catch {
        // Ignore storage failures.
      }
      return next;
    });
  }, []);

  useEffect(() => {
    setCandles([]);
    setHoverIdx(null);
    setLastAgeSecs(null);
    if (collapsed || !cfg.available) {
      setLoading(false);
      return;
    }
    pendingTicksRef.current = [];
    let cancelled = false;
    const loadSeries = async (initial: boolean) => {
      if (initial) setLoading(true);
      const reqSeq = tickSeqRef.current;
      try {
        const res = await fetch(
          `/api/chart?pair=${encodeURIComponent(pair)}&tf=${encodeURIComponent(tf)}`,
          { cache: "no-store" },
        );
        if (!res.ok) return;
        const body = (await res.json()) as PythChartSeries;
        if (cancelled || body.pair !== pair || body.tf !== tf) return;
        let nextCandles = Array.isArray(body.candles) ? body.candles : [];
        const livePending = pendingTicksRef.current
          .filter((t) => t.seq > reqSeq)
          .filter(
            (t) =>
              t.pair === pair && (!body.lastTick || t.publishTime >= body.lastTick.publishTime),
          );
        if (livePending.length > 0) {
          for (const t of livePending) {
            nextCandles = mergeTickIntoCandles(nextCandles, t.price, t.publishTime, tf);
          }
        } else if (
          body.lastTick &&
          (!lastSeenTickRef.current ||
            lastSeenTickRef.current.pair !== pair ||
            body.lastTick.publishTime >= lastSeenTickRef.current.publishTime)
        ) {
          lastSeenTickRef.current = {
            pair,
            publishTime: body.lastTick.publishTime,
            price: body.lastTick.price,
          };
        }
        setCandles(nextCandles);
      } catch {
        // Keep existing candles if transient fetch fails.
      } finally {
        if (!cancelled && initial) setLoading(false);
      }
    };

    void loadSeries(true);
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void loadSeries(false);
    }, SERIES_RESYNC_MS);

    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [pair, tf, collapsed, cfg.available]);

  useEffect(() => {
    if (typeof spotAgeSecs === "number") {
      setLastAgeSecs(spotAgeSecs);
    }
    if (
      collapsed ||
      !cfg.available ||
      spotStatus !== "live" ||
      typeof spot !== "number" ||
      !Number.isFinite(spot) ||
      typeof spotPublishTime !== "number"
    ) {
      return;
    }
    const prev = lastSeenTickRef.current;
    if (prev && prev.pair === pair) {
      if (spotPublishTime < prev.publishTime) return;
      if (spotPublishTime === prev.publishTime && prev.price === spot) return;
    }
    const nextTick = { seq: ++tickSeqRef.current, pair, publishTime: spotPublishTime, price: spot };
    lastSeenTickRef.current = nextTick;
    pendingTicksRef.current.push(nextTick);
    if (pendingTicksRef.current.length > 64) pendingTicksRef.current.shift();
    setCandles((curr) => mergeTickIntoCandles(curr, spot, spotPublishTime, tf));
  }, [pair, tf, collapsed, cfg.available, spotStatus, spot, spotPublishTime, spotAgeSecs]);

  useEffect(() => {
    if (collapsed || !cfg.available || spotPublishTime !== undefined) return;
    let cancelled = false;
    const pollTick = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const res = await fetch(`/api/spot?pair=${encodeURIComponent(pair)}`, {
          cache: "no-store",
        });
        if (!res.ok) return;
        const data = (await res.json()) as {
          status?: string;
          price?: number;
          publishTime?: number;
          ageSecs?: number;
        };
        if (!cancelled && typeof data.ageSecs === "number") {
          setLastAgeSecs(data.ageSecs);
        }
        if (
          cancelled ||
          data.status !== "live" ||
          typeof data.price !== "number" ||
          typeof data.publishTime !== "number"
        ) {
          return;
        }
        const prev = lastSeenTickRef.current;
        if (prev && prev.pair === pair) {
          if (data.publishTime < prev.publishTime) return;
          if (data.publishTime === prev.publishTime && prev.price === data.price) return;
        }
        const nextTick = {
          seq: ++tickSeqRef.current,
          pair,
          publishTime: data.publishTime,
          price: data.price,
        };
        lastSeenTickRef.current = nextTick;
        pendingTicksRef.current.push(nextTick);
        if (pendingTicksRef.current.length > 64) pendingTicksRef.current.shift();
        setCandles((curr) => mergeTickIntoCandles(curr, data.price!, data.publishTime!, tf));
      } catch {
        // Non-fatal.
      }
    };

    const id = window.setInterval(() => void pollTick(), SPOT_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [pair, tf, collapsed, cfg.available, spotPublishTime]);

  const latestPrice = useMemo(() => {
    if (!cfg.available || spotStatus === "unavailable") return null;
    if (candles.length > 0) return candles[candles.length - 1].close;
    if (typeof spot === "number" && Number.isFinite(spot) && spot > 0) return spot;
    return null;
  }, [cfg.available, spotStatus, spot, candles]);

  const strikeDeltaPct = useMemo(() => {
    if (
      latestPrice === null ||
      typeof strike !== "number" ||
      !Number.isFinite(strike) ||
      strike <= 0
    ) {
      return null;
    }
    return ((latestPrice - strike) / strike) * 100;
  }, [latestPrice, strike]);

  const W = svgWidth;
  const H = 190;
  const PAD_L = 8;
  const PAD_R = W < 520 ? 58 : 74;

  useEffect(() => {
    const el = wrapRef.current;
    if (!el || collapsed || loading || candles.length === 0) return;
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) < 1) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const relX = e.clientX - rect.left;
      const onPriceAxis = e.shiftKey || relX > rect.width - PAD_R;
      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      zoomBy(factor, onPriceAxis);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [collapsed, loading, candles.length, spotStatus, PAD_R, zoomBy]);
  const PAD_T = 16;
  const PAD_B = 22;
  const plotW = Math.max(80, W - PAD_L - PAD_R);
  const plotH = H - PAD_T - PAD_B;

  const chartMath = useMemo(() => {
    if (candles.length === 0) return null;
    const autoSlots = Math.max(20, Math.floor(plotW / 8));
    const targetCount =
      visibleCount !== null
        ? Math.min(candles.length, Math.max(4, visibleCount))
        : Math.min(candles.length, autoSlots);
    const visible = candles.slice(-targetCount);

    let min = Infinity;
    let max = -Infinity;
    for (const c of visible) {
      if (c.low < min) min = c.low;
      if (c.high > max) max = c.high;
    }
    if (typeof strike === "number" && Number.isFinite(strike) && strike > 0) {
      const mid = (min + max) / 2;
      if (Math.abs(strike - mid) / Math.max(mid, 1e-9) < 0.12) {
        min = Math.min(min, strike);
        max = Math.max(max, strike);
      }
    }
    const rawMid = (min + max) / 2;
    const tfMinPct = tf === "1m" ? 0.004 : tf === "5m" ? 0.008 : 0.014;
    const minSpan = Math.max(rawMid * tfMinPct, 0.005);
    const rawSpan = max - min;
    if (rawSpan < minSpan) {
      min = rawMid - minSpan / 2;
      max = rawMid + minSpan / 2;
    } else {
      min -= rawSpan * 0.1;
      max += rawSpan * 0.1;
    }
    if (Math.abs(priceZoom - 1) > 0.01) {
      const zoomMid = (min + max) / 2;
      const half = (max - min) / 2 / priceZoom;
      min = zoomMid - half;
      max = zoomMid + half;
    }
    const span = Math.max(max - min, 1e-9);
    const yFor = (price: number) => PAD_T + ((max - price) / span) * plotH;

    // Right-aligned slot geometry spanning cleanly to the right edge on both mobile and desktop.
    const usableW = Math.max(40, plotW - 6);
    const slotW =
      visibleCount !== null
        ? Math.min(36, usableW / Math.max(visible.length, 1))
        : Math.min(12, Math.max(5.5, usableW / Math.max(visible.length, 1)));
    const candleW = Math.max(1.2, Math.min(18, slotW * 0.72));
    const rightEdge = PAD_L + plotW - 4;
    const xFor = (idx: number) => rightEdge - (visible.length - 1 - idx) * slotW;

    const yTicks = [0, 0.33, 0.66, 1].map((t) => {
      const price = max - t * span;
      return { y: PAD_T + t * plotH, price };
    });

    const linePoints = visible
      .map((c, i) => `${xFor(i).toFixed(1)},${yFor(c.close).toFixed(1)}`)
      .join(" ");
    const firstX = xFor(0).toFixed(1);
    const lastX = xFor(visible.length - 1).toFixed(1);
    const baseLineY = (PAD_T + plotH).toFixed(1);
    const areaPath = `M ${firstX},${baseLineY} L ${visible
      .map((c, i) => `${xFor(i).toFixed(1)},${yFor(c.close).toFixed(1)}`)
      .join(" L ")} L ${lastX},${baseLineY} Z`;

    const strikeY =
      typeof strike === "number" && Number.isFinite(strike) && strike >= min && strike <= max
        ? yFor(strike)
        : null;

    const xTicks: Array<{
      x: number;
      label: string;
      anchor: "start" | "middle" | "end";
      isEdge: boolean;
    }> = [];
    if (visible.length === 1) {
      xTicks.push({
        x: xFor(0),
        label: formatUtcAxisLabel(visible[0].time, true) + " UTC",
        anchor: "middle",
        isEdge: true,
      });
    } else if (visible.length > 1) {
      const n = visible.length;
      const desired = W < 520 ? 2 : 5;
      const minGap = W < 520 ? 150 : 145;
      const picked: number[] = [0];
      let lastX = xFor(0);
      const endX = xFor(n - 1);
      for (let k = 1; k < desired - 1; k++) {
        const idx = Math.round((k * (n - 1)) / (desired - 1));
        if (idx <= 0 || idx >= n - 1) continue;
        const cx = xFor(idx);
        if (cx - lastX >= minGap && endX - cx >= minGap) {
          picked.push(idx);
          lastX = cx;
        }
      }
      if (endX - xFor(0) >= minGap) {
        picked.push(n - 1);
      }
      for (let j = 0; j < picked.length; j++) {
        const idx = picked[j];
        const ts = visible[idx].time;
        const isLast = j === picked.length - 1 && picked.length > 1;
        xTicks.push({
          x: xFor(idx),
          label: `${formatUtcAxisLabel(ts, true)} UTC`,
          anchor: j === 0 ? "start" : isLast ? "end" : "middle",
          isEdge: j === 0 || isLast,
        });
      }
    }

    const lastClose = visible[visible.length - 1].close;
    const lastY = yFor(lastClose);

    return {
      visible,
      slotW,
      candleW,
      yFor,
      xFor,
      yTicks,
      xTicks,
      linePoints,
      areaPath,
      strikeY,
      lastClose,
      lastY,
    };
  }, [candles, strike, tf, plotW, plotH, PAD_L, visibleCount, priceZoom]);

  const hoveredCandle =
    chartMath && hoverIdx !== null && hoverIdx >= 0 && hoverIdx < chartMath.visible.length
      ? chartMath.visible[hoverIdx]
      : null;

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<SVGSVGElement>) => {
      if (!chartMath || chartMath.visible.length === 0) return;
      const svg = e.currentTarget;
      const ctm = svg.getScreenCTM?.();
      let px: number;
      if (ctm) {
        const pt = svg.createSVGPoint();
        pt.x = e.clientX;
        pt.y = e.clientY;
        px = pt.matrixTransform(ctm.inverse()).x;
      } else {
        const rect = svg.getBoundingClientRect();
        if (rect.width <= 0) return;
        px = ((e.clientX - rect.left) / rect.width) * W;
      }
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < chartMath.visible.length; i++) {
        const d = Math.abs(px - chartMath.xFor(i));
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      setHoverIdx(bestIdx);
    },
    [chartMath, W],
  );

  return (
    <section className="pyth-chart-bar" aria-label={`${pair} live Pyth price chart`}>
      <div className="pyth-chart-head">
        <div className="pyth-chart-title">
          <span
            className={`pyth-dot ${cfg.available && spotStatus !== "stale" ? "live" : "paused"}`}
          />
          <strong>{pair}</strong>
          <span className="pyth-source-tag">
            Pyth Receiver{lastAgeSecs !== null ? ` · ${lastAgeSecs}s` : ""}
          </span>
          {latestPrice !== null && (
            <span className="pyth-live-price">{formatPrice(latestPrice, pair)}</span>
          )}
          {typeof strike === "number" && Number.isFinite(strike) && strike > 0 && (
            <span className="pyth-strike-tag">
              Strike {formatPrice(strike, pair)}
              {strikeDeltaPct !== null && (
                <span className={strikeDeltaPct >= 0 ? "delta-up" : "delta-down"}>
                  {" "}
                  ({strikeDeltaPct >= 0 ? "+" : ""}
                  {strikeDeltaPct.toFixed(2)}%)
                </span>
              )}
            </span>
          )}
        </div>

        <div className="pyth-chart-controls">
          <div className="pyth-seg" role="group" aria-label="Chart mode">
            <button
              type="button"
              className={mode === "candle" ? "active" : ""}
              onClick={() => updateMode("candle")}
            >
              Candle
            </button>
            <button
              type="button"
              className={mode === "line" ? "active" : ""}
              onClick={() => updateMode("line")}
            >
              Line
            </button>
          </div>

          <div className="pyth-seg" role="group" aria-label="Timeframe">
            {CHART_TIMEFRAMES.map((item) => (
              <button
                key={item}
                type="button"
                className={tf === item ? "active" : ""}
                onClick={() => updateTf(item)}
              >
                {item}
              </button>
            ))}
          </div>

          <div className="pyth-seg" role="group" aria-label="Chart zoom">
            <button
              type="button"
              title="Zoom out"
              aria-label="Zoom out chart"
              onClick={() => zoomBy(1 / 1.25)}
            >
              −
            </button>
            <button
              type="button"
              title="Zoom in"
              aria-label="Zoom in chart"
              onClick={() => zoomBy(1.25)}
            >
              +
            </button>
            <button
              type="button"
              title="Reset zoom"
              aria-label="Reset chart zoom"
              disabled={!isZoomed}
              onClick={resetZoom}
            >
              Reset
            </button>
          </div>

          <button
            type="button"
            className="pyth-collapse-btn"
            onClick={toggleCollapsed}
            aria-expanded={!collapsed}
          >
            {collapsed ? "Show" : "Hide"}
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="pyth-chart-body">
          {!cfg.available || spotStatus === "unavailable" ? (
            <div className="pyth-chart-empty">
              Oracle feed unavailable for {pair} on devnet — no price series fabricated.
            </div>
          ) : loading && candles.length === 0 ? (
            <div className="pyth-chart-empty">Loading live Pyth Receiver series…</div>
          ) : !chartMath ? (
            <div className="pyth-chart-empty">Collecting live Pyth Receiver ticks…</div>
          ) : (
            <div ref={wrapRef} className="pyth-chart-canvas-wrap">
              {spotStatus === "stale" && (
                <div className="pyth-stale-pill">
                  Oracle feed stale/paused — showing last recorded ticks
                </div>
              )}
              {hoveredCandle && (
                <div className="pyth-tooltip">
                  <span>{formatUtcAxisLabel(hoveredCandle.time, true)} UTC</span>
                  {mode === "candle" ? (
                    <>
                      <span>O {formatPrice(hoveredCandle.open, pair)}</span>
                      <span>H {formatPrice(hoveredCandle.high, pair)}</span>
                      <span>L {formatPrice(hoveredCandle.low, pair)}</span>
                      <span>C {formatPrice(hoveredCandle.close, pair)}</span>
                    </>
                  ) : (
                    <span>Price {formatPrice(hoveredCandle.close, pair)}</span>
                  )}
                </div>
              )}
              <svg
                className="pyth-chart-svg"
                viewBox={`0 0 ${W} ${H}`}
                width={W}
                height={H}
                onPointerMove={handlePointerMove}
                onPointerLeave={() => setHoverIdx(null)}
                onDoubleClick={resetZoom}
              >
                <defs>
                  <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#5eead4" stopOpacity="0.22" />
                    <stop offset="100%" stopColor="#5eead4" stopOpacity="0.0" />
                  </linearGradient>
                </defs>

                {chartMath.yTicks.map((t, i) => (
                  <g key={i}>
                    <line
                      x1={PAD_L}
                      x2={W - PAD_R}
                      y1={t.y}
                      y2={t.y}
                      stroke="rgba(255,255,255,0.06)"
                      strokeWidth="1"
                    />
                    <text
                      x={W - PAD_R + 8}
                      y={t.y + 3}
                      fill="rgba(161, 173, 184, 0.85)"
                      fontSize="10"
                      fontFamily="var(--font-mono, monospace)"
                    >
                      {formatPrice(t.price, pair)}
                    </text>
                  </g>
                ))}

                {chartMath.strikeY !== null && (
                  <g>
                    <line
                      x1={PAD_L}
                      x2={W - PAD_R}
                      y1={chartMath.strikeY}
                      y2={chartMath.strikeY}
                      stroke="#d8b878"
                      strokeWidth="1.2"
                      strokeDasharray="4 4"
                    />
                    <text
                      x={PAD_L + 4}
                      y={Math.max(PAD_T + 10, chartMath.strikeY - 4)}
                      fill="#d8b878"
                      fontSize="10"
                      fontFamily="var(--font-mono, monospace)"
                    >
                      STRIKE
                    </text>
                  </g>
                )}

                {mode === "line" ? (
                  <>
                    {chartMath.visible.length > 1 && (
                      <>
                        <path d={chartMath.areaPath} fill={`url(#${gradId})`} />
                        <polyline
                          fill="none"
                          stroke="#5eead4"
                          strokeWidth="2"
                          strokeLinejoin="round"
                          strokeLinecap="round"
                          points={chartMath.linePoints}
                        />
                      </>
                    )}
                    <circle
                      className="pyth-line-pulse"
                      cx={chartMath.xFor(chartMath.visible.length - 1)}
                      cy={chartMath.lastY}
                      r="4"
                      fill="#5eead4"
                    />
                    <circle
                      cx={chartMath.xFor(chartMath.visible.length - 1)}
                      cy={chartMath.lastY}
                      r="3.5"
                      fill="#5eead4"
                    />
                  </>
                ) : (
                  chartMath.visible.map((c, i) => {
                    const cx = chartMath.xFor(i);
                    const yOpen = chartMath.yFor(c.open);
                    const yClose = chartMath.yFor(c.close);
                    const yHigh = chartMath.yFor(c.high);
                    const yLow = chartMath.yFor(c.low);
                    const up = c.close >= c.open;
                    const color = up ? "#2dd4bf" : "#fb7185";
                    const top = Math.min(yOpen, yClose);
                    const bodyH = Math.max(2, Math.abs(yClose - yOpen));
                    return (
                      <g key={c.time}>
                        <line
                          x1={cx}
                          x2={cx}
                          y1={Math.min(yHigh, top)}
                          y2={Math.max(yLow, top + bodyH)}
                          stroke={color}
                          strokeWidth="1.1"
                        />
                        <rect
                          x={cx - chartMath.candleW / 2}
                          y={top}
                          width={chartMath.candleW}
                          height={bodyH}
                          rx="0.5"
                          fill={color}
                        />
                      </g>
                    );
                  })
                )}

                {/* Current price horizontal guide */}
                <line
                  x1={PAD_L}
                  x2={W - PAD_R}
                  y1={chartMath.lastY}
                  y2={chartMath.lastY}
                  stroke="rgba(94, 234, 212, 0.25)"
                  strokeWidth="1"
                  strokeDasharray="2 3"
                />

                {hoveredCandle && hoverIdx !== null && (
                  <g>
                    <line
                      x1={chartMath.xFor(hoverIdx)}
                      x2={chartMath.xFor(hoverIdx)}
                      y1={PAD_T}
                      y2={PAD_T + plotH}
                      stroke="rgba(255,255,255,0.22)"
                      strokeWidth="1"
                      strokeDasharray="3 3"
                    />
                    <line
                      x1={PAD_L}
                      x2={W - PAD_R}
                      y1={chartMath.yFor(hoveredCandle.close)}
                      y2={chartMath.yFor(hoveredCandle.close)}
                      stroke="rgba(255,255,255,0.18)"
                      strokeWidth="1"
                      strokeDasharray="3 3"
                    />
                    <circle
                      cx={chartMath.xFor(hoverIdx)}
                      cy={chartMath.yFor(hoveredCandle.close)}
                      r="3.5"
                      fill="#ffffff"
                      stroke="#5eead4"
                      strokeWidth="1.5"
                    />
                  </g>
                )}

                {chartMath.xTicks.map((t, i) => (
                  <g key={i}>
                    {!t.isEdge && (
                      <line
                        x1={t.x}
                        x2={t.x}
                        y1={PAD_T}
                        y2={PAD_T + plotH}
                        stroke="rgba(255,255,255,0.04)"
                        strokeWidth="1"
                      />
                    )}
                    <text
                      x={t.x}
                      y={H - 4}
                      textAnchor={t.anchor}
                      fill="rgba(161, 173, 184, 0.72)"
                      fontSize="10"
                      fontFamily="var(--font-mono, monospace)"
                    >
                      {t.label}
                    </text>
                  </g>
                ))}
              </svg>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
