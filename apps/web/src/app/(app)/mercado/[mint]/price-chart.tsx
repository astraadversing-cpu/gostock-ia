"use client";

import { useEffect, useRef } from "react";
import { AreaSeries, ColorType, HistogramSeries, createChart, type UTCTimestamp } from "lightweight-charts";

export interface Point {
  ts: string;
  price_usd: number | null;
  volume_m5: number | null;
  buys_m5: number | null;
  sells_m5: number | null;
}

/** Price (area) and 5-minute volume (histogram) from the engine's own snapshots. */
export function PriceChart({ points }: { points: Point[] }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const chart = createChart(el, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: "#8a93a6", fontFamily: "var(--font-geist-mono), monospace", fontSize: 11 },
      grid: { vertLines: { color: "rgba(34,40,52,0.5)" }, horzLines: { color: "rgba(34,40,52,0.5)" } },
      rightPriceScale: { borderColor: "#222834" },
      timeScale: { borderColor: "#222834", timeVisible: true, secondsVisible: false },
      localization: {
        locale: "pt-BR",
        priceFormatter: (p: number) => (p >= 1 ? p.toFixed(4) : p.toPrecision(4)),
      },
      crosshair: { horzLine: { color: "#B8F548" }, vertLine: { color: "#B8F548" } },
    });
    const area = chart.addSeries(AreaSeries, {
      lineColor: "#B8F548",
      topColor: "rgba(168, 240, 46,0.35)",
      bottomColor: "rgba(168, 240, 46,0.02)",
      lineWidth: 2,
      priceFormat: { type: "custom", formatter: (p: number) => (p >= 1 ? p.toFixed(4) : p.toPrecision(4)), minMove: 1e-12 },
    });
    const vol = chart.addSeries(HistogramSeries, { priceScaleId: "vol", priceFormat: { type: "volume" } });
    chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });

    const seen = new Set<number>();
    const rows = points
      .map((p) => ({ ...p, t: Math.floor(Date.parse(p.ts) / 1000) as UTCTimestamp }))
      .filter((p) => (seen.has(p.t) ? false : (seen.add(p.t), true)))
      .sort((a, b) => a.t - b.t);
    area.setData(rows.filter((r) => r.price_usd != null).map((r) => ({ time: r.t, value: r.price_usd! })));
    vol.setData(
      rows
        .filter((r) => r.volume_m5 != null)
        .map((r) => ({
          time: r.t,
          value: r.volume_m5!,
          color: (r.buys_m5 ?? 0) >= (r.sells_m5 ?? 0) ? "rgba(31,209,122,0.45)" : "rgba(255,77,94,0.45)",
        })),
    );
    chart.timeScale().fitContent();
    return () => chart.remove();
  }, [points]);

  return <div ref={ref} className="h-[320px] w-full" />;
}
