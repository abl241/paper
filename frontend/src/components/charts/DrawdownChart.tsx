import { useEffect, useMemo, useRef } from "react";
import {
  AreaSeries,
  ColorType,
  createChart,
  type UTCTimestamp,
} from "lightweight-charts";
import { useSettings } from "../../contexts/SettingsContext";
import type { EquityPoint } from "../../types/portfolio";
import { formatChartDateTime } from "../../utils/datetime";
import styles from "./EquityCurveChart.module.css";

interface DrawdownChartProps {
  points: EquityPoint[];
  height?: number;
}

/** Percent below the running peak at each point (0 at a new high). */
export function drawdownSeries(points: EquityPoint[]) {
  const sorted = [...points].sort(
    (a, b) => new Date(a.t).getTime() - new Date(b.t).getTime(),
  );
  const byTime = new Map<number, number>();
  let peak = -Infinity;
  for (const point of sorted) {
    if (point.equity > peak) peak = point.equity;
    const pct = peak > 0 ? (point.equity / peak - 1) * 100 : 0;
    byTime.set(Math.floor(new Date(point.t).getTime() / 1000), pct);
  }
  return [...byTime.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([time, value]) => ({ time: time as UTCTimestamp, value }));
}

export default function DrawdownChart({ points, height = 140 }: DrawdownChartProps) {
  const { clockFormat } = useSettings();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const data = useMemo(() => drawdownSeries(points), [points]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || data.length < 2) return;

    const chart = createChart(container, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: "#ffffff" },
        textColor: "#667085",
        fontFamily: "Inter, system-ui, sans-serif",
        fontSize: 12,
        attributionLogo: false,
      },
      grid: {
        vertLines: { visible: false },
        horzLines: { color: "#eef0f3" },
      },
      rightPriceScale: {
        borderColor: "#eef0f3",
        scaleMargins: { top: 0.05, bottom: 0.05 },
      },
      timeScale: { borderColor: "#eef0f3", timeVisible: true, secondsVisible: false },
      handleScroll: false,
      handleScale: false,
      localization: {
        priceFormatter: (value: number) => `${value.toFixed(1)}%`,
        timeFormatter: (time: UTCTimestamp) => formatChartDateTime(time, clockFormat),
      },
    });

    const series = chart.addSeries(AreaSeries, {
      lineColor: "#c2312b",
      topColor: "rgba(194, 49, 43, 0.05)",
      bottomColor: "rgba(194, 49, 43, 0.28)",
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: true,
      // Keep 0% pinned to the top of the chart.
      autoscaleInfoProvider: (original: () => { priceRange: { minValue: number; maxValue: number } } | null) => {
        const result = original();
        if (!result) return result;
        return {
          ...result,
          priceRange: {
            minValue: Math.min(result.priceRange.minValue, -0.5),
            maxValue: 0,
          },
        };
      },
    });
    series.setData(data);
    chart.timeScale().fitContent();

    return () => chart.remove();
  }, [data, clockFormat]);

  if (data.length < 2) {
    return null;
  }

  return (
    <div className={styles.wrap}>
      <div ref={containerRef} className={styles.chartCompact} style={{ height }} />
    </div>
  );
}
