import { useMemo, useState } from "react";
import type { CodStatsSeriesPoint } from "@shopad/shared";

type Props = {
  series: CodStatsSeriesPoint[];
  height?: number;
};

const PAD = { top: 24, right: 56, bottom: 44, left: 48 };
const VIEW_W = 920;

function niceMax(value: number): number {
  if (value <= 0) return 1;
  const exp = Math.floor(Math.log10(value));
  const base = 10 ** exp;
  const n = value / base;
  const nice = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return nice * base;
}

function formatAxisAmount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}k`;
  return String(Math.round(value * 100) / 100);
}

function formatSales(value: number): string {
  return value.toLocaleString("zh-CN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/**
 * COD 统计双轴折线图：左轴订单数，右轴销售额。无第三方图表依赖。
 */
export function CodStatsLineChart({ series, height = 320 }: Props) {
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);

  const chart = useMemo(() => {
    const innerW = VIEW_W - PAD.left - PAD.right;
    const innerH = height - PAD.top - PAD.bottom;
    const n = Math.max(series.length, 1);
    const maxOrders = niceMax(Math.max(...series.map((p) => p.order_count), 0));
    const maxSales = niceMax(Math.max(...series.map((p) => p.sales_amount), 0));

    const xAt = (i: number) =>
      PAD.left + (n === 1 ? innerW / 2 : (i / (n - 1)) * innerW);
    const yOrders = (v: number) =>
      PAD.top + innerH - (v / maxOrders) * innerH;
    const ySales = (v: number) =>
      PAD.top + innerH - (v / maxSales) * innerH;

    const orderPath = series
      .map((p, i) => `${i === 0 ? "M" : "L"} ${xAt(i)} ${yOrders(p.order_count)}`)
      .join(" ");
    const salesPath = series
      .map(
        (p, i) => `${i === 0 ? "M" : "L"} ${xAt(i)} ${ySales(p.sales_amount)}`,
      )
      .join(" ");

    const orderTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => ({
      value: maxOrders * t,
      y: PAD.top + innerH * (1 - t),
    }));
    const salesTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => ({
      value: maxSales * t,
      y: PAD.top + innerH * (1 - t),
    }));

    const labelStep = Math.max(1, Math.ceil(series.length / 8));

    return {
      innerW,
      innerH,
      xAt,
      yOrders,
      ySales,
      orderPath,
      salesPath,
      orderTicks,
      salesTicks,
      labelStep,
    };
  }, [series, height]);

  const hover = hoverIndex != null ? series[hoverIndex] : null;
  const tipLeftPct =
    hoverIndex != null ? (chart.xAt(hoverIndex) / VIEW_W) * 100 : 0;
  // 靠右时把气泡往左翻，避免大额数字溢出
  const tipFlip = tipLeftPct > 58;

  return (
    <div className="cod-stats-chart-wrap">
      <div
        className="cod-stats-chart-stage"
        style={{ height }}
        onMouseLeave={() => setHoverIndex(null)}
      >
        <svg
          viewBox={`0 0 ${VIEW_W} ${height}`}
          width="100%"
          height={height}
          role="img"
          aria-label="COD 订单数与销售额折线图"
          className="cod-stats-chart-svg"
        >
          {chart.orderTicks.map((t, i) => (
            <line
              key={`g-${i}`}
              x1={PAD.left}
              x2={VIEW_W - PAD.right}
              y1={t.y}
              y2={t.y}
              stroke="#e8e8e8"
              strokeWidth={1}
            />
          ))}

          {chart.orderTicks.map((t, i) => (
            <text
              key={`lo-${i}`}
              x={PAD.left - 8}
              y={t.y + 4}
              textAnchor="end"
              fontSize={11}
              fill="#1677ff"
            >
              {Math.round(t.value)}
            </text>
          ))}

          {chart.salesTicks.map((t, i) => (
            <text
              key={`rs-${i}`}
              x={VIEW_W - PAD.right + 8}
              y={t.y + 4}
              textAnchor="start"
              fontSize={11}
              fill="#fa8c16"
            >
              {formatAxisAmount(t.value)}
            </text>
          ))}

          {series.map((p, i) =>
            i % chart.labelStep === 0 || i === series.length - 1 ? (
              <text
                key={`xl-${p.bucket}`}
                x={chart.xAt(i)}
                y={height - 14}
                textAnchor="middle"
                fontSize={11}
                fill="#8c8c8c"
              >
                {p.label}
              </text>
            ) : null,
          )}

          <path
            d={chart.orderPath}
            fill="none"
            stroke="#1677ff"
            strokeWidth={2.25}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          <path
            d={chart.salesPath}
            fill="none"
            stroke="#fa8c16"
            strokeWidth={2.25}
            strokeLinejoin="round"
            strokeLinecap="round"
          />

          {series.map((p, i) => (
            <g key={p.bucket}>
              <circle
                cx={chart.xAt(i)}
                cy={chart.yOrders(p.order_count)}
                r={hoverIndex === i ? 4.5 : 3}
                fill="#1677ff"
              />
              <circle
                cx={chart.xAt(i)}
                cy={chart.ySales(p.sales_amount)}
                r={hoverIndex === i ? 4.5 : 3}
                fill="#fa8c16"
              />
              <rect
                x={
                  chart.xAt(i) -
                  Math.max(chart.innerW / Math.max(series.length, 1) / 2, 12)
                }
                y={PAD.top}
                width={Math.max(chart.innerW / Math.max(series.length, 1), 24)}
                height={chart.innerH}
                fill="transparent"
                onMouseEnter={() => setHoverIndex(i)}
              />
            </g>
          ))}

          {hoverIndex != null && hover ? (
            <line
              x1={chart.xAt(hoverIndex)}
              x2={chart.xAt(hoverIndex)}
              y1={PAD.top}
              y2={height - PAD.bottom}
              stroke="#bfbfbf"
              strokeDasharray="4 3"
            />
          ) : null}
        </svg>

        {hoverIndex != null && hover ? (
          <div
            className={`cod-stats-chart-tooltip${tipFlip ? " is-flip" : ""}`}
            style={{ left: `${tipLeftPct}%` }}
          >
            <div className="cod-stats-chart-tooltip-title">{hover.label}</div>
            <div className="cod-stats-chart-tooltip-row is-orders">
              <span>订单数</span>
              <strong>{hover.order_count}</strong>
            </div>
            <div className="cod-stats-chart-tooltip-row is-sales">
              <span>销售额</span>
              <strong>{formatSales(hover.sales_amount)}</strong>
            </div>
          </div>
        ) : null}
      </div>

      <div className="cod-stats-chart-legend">
        <span className="cod-stats-legend-item is-orders">订单数</span>
        <span className="cod-stats-legend-item is-sales">销售额</span>
      </div>
    </div>
  );
}
