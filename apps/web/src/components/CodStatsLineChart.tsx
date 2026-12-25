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
 * COD 统计双轴折线图：左轴订单数，右轴确认订单金额 / 已签收金额。
 */
export function CodStatsLineChart({ series, height = 320 }: Props) {
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  // 图例可点选：默认两条都显示，至少保留一条
  const [visible, setVisible] = useState({ orders: true, confirmed: true, signed: true });
  const showOrders = visible.orders;
  const showConfirmed = visible.confirmed;
  const showSigned = visible.signed;
  const showAmounts = showConfirmed || showSigned;

  const toggleSeries = (key: "orders" | "confirmed" | "signed") => {
    setVisible((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      if (!next.orders && !next.confirmed && !next.signed) return prev;
      return next;
    });
  };

  const chart = useMemo(() => {
    const padLeft = showOrders ? PAD.left : 16;
    const padRight = showAmounts ? PAD.right : 16;
    const innerW = VIEW_W - padLeft - padRight;
    const innerH = height - PAD.top - PAD.bottom;
    const n = Math.max(series.length, 1);
    const maxOrders = showOrders
      ? niceMax(Math.max(...series.map((p) => p.order_count), 0))
      : 1;
    const maxAmounts = showAmounts
      ? niceMax(Math.max(...series.map((p) => Math.max(p.confirmed_amount, p.signed_amount)), 0))
      : 1;

    const xAt = (i: number) =>
      padLeft + (n === 1 ? innerW / 2 : (i / (n - 1)) * innerW);
    const yOrders = (v: number) =>
      PAD.top + innerH - (v / maxOrders) * innerH;
    const yAmount = (v: number) => PAD.top + innerH - (v / maxAmounts) * innerH;

    const orderPath = series
      .map((p, i) => `${i === 0 ? "M" : "L"} ${xAt(i)} ${yOrders(p.order_count)}`)
      .join(" ");
    const confirmedPath = series
      .map(
        (p, i) => `${i === 0 ? "M" : "L"} ${xAt(i)} ${yAmount(p.confirmed_amount)}`,
      )
      .join(" ");
    const signedPath = series
      .map((p, i) => `${i === 0 ? "M" : "L"} ${xAt(i)} ${yAmount(p.signed_amount)}`)
      .join(" ");

    const orderTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => ({
      value: maxOrders * t,
      y: PAD.top + innerH * (1 - t),
    }));
    const amountTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => ({
      value: maxAmounts * t,
      y: PAD.top + innerH * (1 - t),
    }));

    const labelStep = Math.max(1, Math.ceil(series.length / 8));

    return {
      innerW,
      innerH,
      padLeft,
      padRight,
      xAt,
      yOrders,
      yAmount,
      orderPath,
      confirmedPath,
      signedPath,
      orderTicks,
      amountTicks,
      labelStep,
    };
  }, [series, height, showOrders, showAmounts]);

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
          aria-label="COD 订单数、确认订单金额与已签收金额折线图"
          className="cod-stats-chart-svg"
        >
          {chart.orderTicks.map((t, i) => (
            <line
              key={`g-${i}`}
              x1={chart.padLeft}
              x2={VIEW_W - chart.padRight}
              y1={t.y}
              y2={t.y}
              stroke="#e8e8e8"
              strokeWidth={1}
            />
          ))}

          {showOrders
            ? chart.orderTicks.map((t, i) => (
                <text
                  key={`lo-${i}`}
                  x={chart.padLeft - 8}
                  y={t.y + 4}
                  textAnchor="end"
                  fontSize={11}
                  fill="#1677ff"
                >
                  {Math.round(t.value)}
                </text>
              ))
            : null}

          {showAmounts
            ? chart.amountTicks.map((t, i) => (
                <text
                  key={`rs-${i}`}
                  x={VIEW_W - chart.padRight + 8}
                  y={t.y + 4}
                  textAnchor="start"
                  fontSize={11}
                  fill="#fa8c16"
                >
                  {formatAxisAmount(t.value)}
                </text>
              ))
            : null}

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

          {showOrders ? (
            <path
              d={chart.orderPath}
              fill="none"
              stroke="#1677ff"
              strokeWidth={2.25}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ) : null}
          {showConfirmed ? (
            <path
              d={chart.confirmedPath}
              fill="none"
              stroke="#fa8c16"
              strokeWidth={2.25}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ) : null}
          {showSigned ? (
            <path d={chart.signedPath} fill="none" stroke="#52c41a" strokeWidth={2.25} strokeLinejoin="round" strokeLinecap="round" />
          ) : null}

          {series.map((p, i) => (
            <g key={p.bucket}>
              {showOrders ? (
                <circle
                  cx={chart.xAt(i)}
                  cy={chart.yOrders(p.order_count)}
                  r={hoverIndex === i ? 4.5 : 3}
                  fill="#1677ff"
                />
              ) : null}
              {showConfirmed ? (
                <circle
                  cx={chart.xAt(i)}
                  cy={chart.yAmount(p.confirmed_amount)}
                  r={hoverIndex === i ? 4.5 : 3}
                  fill="#fa8c16"
                />
              ) : null}
              {showSigned ? <circle cx={chart.xAt(i)} cy={chart.yAmount(p.signed_amount)} r={hoverIndex === i ? 4.5 : 3} fill="#52c41a" /> : null}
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
            {showOrders ? (
              <div className="cod-stats-chart-tooltip-row is-orders">
                <span>订单数</span>
                <strong>{hover.order_count}</strong>
              </div>
            ) : null}
            {showOrders &&
            (hover.invalid_count > 0 || hover.refused_count > 0) ? (
              <div className="cod-stats-chart-tooltip-sub">
                含无效 {hover.invalid_count} · 拒收 {hover.refused_count}
              </div>
            ) : null}
            {showConfirmed ? (
              <div className="cod-stats-chart-tooltip-row is-confirmed">
                <span>确认订单金额</span>
                <strong>{formatSales(hover.confirmed_amount)}</strong>
              </div>
            ) : null}
            {showSigned ? (
              <div className="cod-stats-chart-tooltip-row is-signed">
                <span>已签收金额</span>
                <strong>{formatSales(hover.signed_amount)}</strong>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="cod-stats-chart-legend">
        <button
          type="button"
          className={`cod-stats-legend-item is-orders${showOrders ? "" : " is-off"}`}
          aria-pressed={showOrders}
          onClick={() => toggleSeries("orders")}
        >
          订单数
        </button>
        <button type="button" className={`cod-stats-legend-item is-confirmed${showConfirmed ? "" : " is-off"}`} aria-pressed={showConfirmed} onClick={() => toggleSeries("confirmed")}>确认订单金额</button>
        <button type="button" className={`cod-stats-legend-item is-signed${showSigned ? "" : " is-off"}`} aria-pressed={showSigned} onClick={() => toggleSeries("signed")}>已签收金额</button>
      </div>
    </div>
  );
}
