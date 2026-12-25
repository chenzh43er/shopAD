import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  Alert,
  Card,
  Col,
  DatePicker,
  Radio,
  Row,
  Select,
  Space,
  Spin,
  Statistic,
  Typography,
  message,
} from "antd";
import {
  ArrowDownOutlined,
  ArrowUpOutlined,
  MinusOutlined,
} from "@ant-design/icons";
import type { Dayjs } from "dayjs";
import dayjs from "dayjs";
import type {
  AddressLibrary,
  CodOrderStatsResponse,
  CodStatsGranularity,
  CodStatsPeriodCompare,
  ProductCategory,
} from "@shopad/shared";
import { isSupervisor } from "@shopad/shared";
import { CodStatsLineChart } from "../components/CodStatsLineChart";
import { apiFetch } from "../lib/api";
import { pickDefaultRegionId } from "../lib/defaultRegion";
import { useAuth } from "../auth/AuthContext";

const { RangePicker } = DatePicker;
const { Text, Title } = Typography;

const mondayOf = (d: Dayjs) => {
  const dow = d.day(); // 0=周日
  const delta = dow === 0 ? -6 : 1 - dow;
  return d.add(delta, "day").startOf("day");
};

/** 各粒度默认区间：日近 7 天、周默认上周、月默认上个月 */
function defaultRangeForGranularity(
  granularity: CodStatsGranularity,
): [Dayjs, Dayjs] {
  if (granularity === "week") {
    const thisMonday = mondayOf(dayjs());
    const lastMonday = thisMonday.subtract(7, "day").startOf("day");
    const lastSunday = thisMonday.subtract(1, "day").endOf("day");
    return [lastMonday, lastSunday];
  }
  if (granularity === "month") {
    const lastMonth = dayjs().subtract(1, "month");
    return [lastMonth.startOf("month"), lastMonth.endOf("month")];
  }
  return [dayjs().subtract(6, "day").startOf("day"), dayjs().endOf("day")];
}

function formatRate(value: number | null | undefined): string {
  if (value == null) return "—";
  return `${value.toFixed(1)}%`;
}

const DEFAULT_RANGE = (): [Dayjs, Dayjs] => defaultRangeForGranularity("day");

function validateClientRange(
  range: [Dayjs, Dayjs],
  granularity: CodStatsGranularity,
): string | null {
  const [from, to] = range;
  if (from.isAfter(to)) return "开始日期不能晚于结束日期";
  const days = to.startOf("day").diff(from.startOf("day"), "day") + 1;

  if (granularity === "day" && days > 31) {
    return "按日统计日期跨度不得超过 31 天";
  }
  if (granularity === "week") {
    const yearAgo = dayjs().subtract(365, "day").startOf("day");
    if (from.startOf("day").isBefore(yearAgo)) {
      return "按周统计仅支持近一年内的数据";
    }
    if (days > 366) return "按周统计日期跨度不得超过一年";
  }
  if (granularity === "month") {
    const months =
      (to.year() - from.year()) * 12 + (to.month() - from.month()) + 1;
    if (months > 12) return "按月统计日期跨度不得超过 12 个月";
  }
  return null;
}

function clampRangeForGranularity(
  range: [Dayjs, Dayjs],
  granularity: CodStatsGranularity,
): [Dayjs, Dayjs] {
  let [from, to] = range;
  if (granularity === "day") {
    if (to.diff(from, "day") + 1 > 31) {
      from = to.subtract(30, "day").startOf("day");
    }
  } else if (granularity === "week") {
    const yearAgo = dayjs().subtract(365, "day").startOf("day");
    if (from.isBefore(yearAgo)) from = yearAgo;
    if (to.diff(from, "day") + 1 > 366) {
      from = to.subtract(365, "day").startOf("day");
    }
  } else {
    const months =
      (to.year() - from.year()) * 12 + (to.month() - from.month()) + 1;
    if (months > 12) {
      from = to.subtract(11, "month").startOf("month");
    }
  }
  return [from.startOf("day"), to.endOf("day")];
}

function formatSigned(value: number, precision = 0): string {
  const abs =
    precision > 0
      ? Math.abs(value).toFixed(precision)
      : String(Math.abs(Math.round(value)));
  if (value > 0) return `+${abs}`;
  if (value < 0) return `-${abs}`;
  return abs;
}

function formatPct(value: number | null): string {
  if (value == null) return "新增";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(1)}%`;
}

function RateCounts({
  numeratorLabel,
  denominatorLabel,
  numerator,
  denominator,
}: {
  numeratorLabel: string;
  denominatorLabel: string;
  numerator: number;
  denominator: number;
}) {
  return (
    <div className="cod-stats-rate-counts">
      <div className="cod-stats-rate-counts-label">
        {numeratorLabel} / {denominatorLabel}
      </div>
      <div className="cod-stats-rate-counts-values">
        {numerator.toLocaleString("zh-CN")} / {denominator.toLocaleString("zh-CN")}
      </div>
    </div>
  );
}

function CompareHint({
  delta,
  pct,
  previousTitle,
  precision = 0,
  showPct = true,
  unit = "",
}: {
  delta: number;
  pct: number | null;
  previousTitle: string;
  precision?: number;
  /** 无效/拒收等次要指标可只显示差值 */
  showPct?: boolean;
  /** 差值单位，如比率用 % */
  unit?: string;
}) {
  let color = "#8c8c8c";
  let icon: ReactNode = <MinusOutlined />;
  if (delta > 0) {
    color = "#3f8600";
    icon = <ArrowUpOutlined />;
  } else if (delta < 0) {
    color = "#cf1322";
    icon = <ArrowDownOutlined />;
  }
  let suffix = "";
  if (showPct) {
    if (pct == null) {
      if (delta > 0) suffix = " · 新增";
    } else {
      suffix = ` · ${formatPct(pct)}`;
    }
  }
  return (
    <Text style={{ color, fontSize: 12 }}>
      {icon} 较{previousTitle} {formatSigned(delta, precision)}
      {unit}
      {suffix}
    </Text>
  );
}

function PeriodComparePanel({ compare }: { compare: CodStatsPeriodCompare }) {
  const { current, previous } = compare;
  return (
    <Card
      size="small"
      className="cod-stats-today-card"
      title={
        <Space size={8}>
          <span>{compare.current_title}数据</span>
          <Text type="secondary" style={{ fontWeight: 400, fontSize: 13 }}>
            {current.label} · 对比{compare.previous_title} {previous.label}
          </Text>
        </Space>
      }
      style={{ marginBottom: 16 }}
    >
      <Row gutter={8} wrap={false} className="cod-stats-metric-row">
        <Col flex="1 1 0">
          <Statistic title="订单数" value={current.total_count} />
          <CompareHint
            delta={compare.order_count_delta}
            pct={compare.order_count_change_pct}
            previousTitle={compare.previous_title}
          />
          <div className="cod-stats-today-yesterday">
            {compare.previous_title} {previous.total_count}
          </div>
        </Col>
        <Col flex="1 1 0" className="cod-stats-amount-column">
          <Statistic title="确认订单金额" value={current.confirmed_amount} precision={2} valueStyle={{ fontSize: 16 }} />
          <CompareHint delta={compare.confirmed_amount_delta} pct={compare.confirmed_amount_change_pct} previousTitle={compare.previous_title} precision={2} />
          <div className="cod-stats-today-yesterday">{compare.previous_title} {previous.confirmed_amount.toFixed(2)}</div>
          <Statistic title="已签收金额" value={current.signed_amount} precision={2} valueStyle={{ fontSize: 16 }} />
          <CompareHint delta={compare.signed_amount_delta} pct={compare.signed_amount_change_pct} previousTitle={compare.previous_title} precision={2} />
          <div className="cod-stats-today-yesterday">{compare.previous_title} {previous.signed_amount.toFixed(2)}</div>
        </Col>
        <Col flex="1 1 0">
          <Statistic title="确认率" value={formatRate(current.confirm_rate)} />
          <RateCounts numeratorLabel="非无效订单" denominatorLabel="全部订单" numerator={current.total_count - current.invalid_count} denominator={current.total_count} />
          {compare.confirm_rate_delta == null ? (
            <Text type="secondary" style={{ fontSize: 12 }}>
              较{compare.previous_title} —
            </Text>
          ) : (
            <CompareHint
              delta={compare.confirm_rate_delta}
              pct={null}
              previousTitle={compare.previous_title}
              precision={1}
              showPct={false}
              unit="%"
            />
          )}
          <div className="cod-stats-today-yesterday">
            {compare.previous_title} {formatRate(previous.confirm_rate)}
          </div>
        </Col>
        <Col flex="1 1 0">
          <Statistic title="签收率" value={formatRate(current.signed_rate)} />
          <RateCounts numeratorLabel="已签收订单" denominatorLabel="已发货 + 已签收 + 拒收" numerator={current.signed_count} denominator={current.confirmed_count + current.refused_count} />
          {compare.signed_rate_delta == null ? (
            <Text type="secondary" style={{ fontSize: 12 }}>
              较{compare.previous_title} —
            </Text>
          ) : (
            <CompareHint
              delta={compare.signed_rate_delta}
              pct={null}
              previousTitle={compare.previous_title}
              precision={1}
              showPct={false}
              unit="%"
            />
          )}
          <div className="cod-stats-today-yesterday">
            {compare.previous_title} {formatRate(previous.signed_rate)}
          </div>
        </Col>
        <Col flex="1 1 0">
          <Statistic
            title="无效订单数"
            value={current.invalid_count}
            valueStyle={{ color: "#8c8c8c" }}
          />
          <CompareHint
            delta={compare.invalid_count_delta}
            pct={null}
            previousTitle={compare.previous_title}
            showPct={false}
          />
          <div className="cod-stats-today-yesterday">
            {compare.previous_title} {previous.invalid_count}
          </div>
        </Col>
        <Col flex="1 1 0">
          <Statistic
            title="拒绝签收数额"
            value={current.refused_amount}
            precision={2}
            valueStyle={{ color: "#cf1322" }}
          />
          <CompareHint
            delta={compare.refused_amount_delta}
            pct={null}
            previousTitle={compare.previous_title}
            precision={2}
            showPct={false}
          />
          <div className="cod-stats-today-yesterday">
            {compare.previous_title} {previous.refused_amount.toFixed(2)}
          </div>
        </Col>
        <Col flex="1 1 0">
          <Statistic
            title="拒绝签收单数"
            value={current.refused_count}
            valueStyle={{ color: "#cf1322" }}
          />
          <CompareHint
            delta={compare.refused_count_delta}
            pct={null}
            previousTitle={compare.previous_title}
            showPct={false}
          />
          <div className="cod-stats-today-yesterday">
            {compare.previous_title} {previous.refused_count}
          </div>
        </Col>
      </Row>
    </Card>
  );
}

export function CodStatsPage() {
  const { isSuperAdmin, profile } = useAuth();
  /** 与订单页一致：仅超管/主管可按员工筛选，员工带 owner_members 会被后端 403 */
  const canViewAll = isSuperAdmin || isSupervisor(profile?.role);
  const [regions, setRegions] = useState<AddressLibrary[]>([]);
  const [regionsLoading, setRegionsLoading] = useState(false);
  const [regionId, setRegionId] = useState<string | undefined>();
  const [categoryId, setCategoryId] = useState<string | undefined>();
  const [categories, setCategories] = useState<ProductCategory[]>([]);
  const [categoriesLoading, setCategoriesLoading] = useState(false);
  const [productIds, setProductIds] = useState<string[]>([]);
  const [filterProducts, setFilterProducts] = useState<
    Array<{ id: string; name: string }>
  >([]);
  const [filterProductsLoading, setFilterProductsLoading] = useState(false);
  const [ownerMemberOptions, setOwnerMemberOptions] = useState<string[]>([]);
  const [ownerMembers, setOwnerMembers] = useState<string[]>([]);

  const [granularity, setGranularity] = useState<CodStatsGranularity>("day");
  const [dateRange, setDateRange] = useState<[Dayjs, Dayjs] | null>(
    DEFAULT_RANGE,
  );

  const [loading, setLoading] = useState(false);
  const [stats, setStats] = useState<CodOrderStatsResponse | null>(null);

  useEffect(() => {
    let cancelled = false;
    setRegionsLoading(true);
    void (async () => {
      try {
        const res = await apiFetch<{ data: AddressLibrary[] }>(
          "/api/address-libraries",
        );
        if (cancelled) return;
        const list = res.data ?? [];
        setRegions(list);
        setRegionId((prev) => prev ?? pickDefaultRegionId(list));
      } catch (e) {
        if (!cancelled) {
          message.error(e instanceof Error ? e.message : "加载地区失败");
        }
      } finally {
        if (!cancelled) setRegionsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setCategoriesLoading(true);
    void (async () => {
      try {
        const res = await apiFetch<{ data: ProductCategory[] }>(
          "/api/product-categories",
        );
        if (cancelled) return;
        setCategories(res.data ?? []);
      } catch (e) {
        if (!cancelled) {
          message.error(e instanceof Error ? e.message : "加载分类失败");
        }
      } finally {
        if (!cancelled) setCategoriesLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // 员工（归属成员）筛选项：超管拿到全部姓名，员工只有自己
  useEffect(() => {
    if (!canViewAll) {
      setOwnerMemberOptions([]);
      setOwnerMembers([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const res = await apiFetch<{ owner_members: string[] }>(
          "/api/orders/owner-member-options",
        );
        if (!cancelled) setOwnerMemberOptions(res.owner_members ?? []);
      } catch {
        if (!cancelled) setOwnerMemberOptions([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [canViewAll]);

  useEffect(() => {
    if (!regionId) {
      setFilterProducts([]);
      setProductIds([]);
      return;
    }
    let cancelled = false;
    setFilterProductsLoading(true);
    void (async () => {
      try {
        const params = new URLSearchParams({
          page: "1",
          pageSize: "200",
          fields: "options",
          region_id: regionId,
        });
        if (categoryId) params.set("category_id", categoryId);
        const res = await apiFetch<{
          data: Array<{ id: string; name: string }>;
        }>(`/api/products?${params.toString()}`);
        if (cancelled) return;
        const list = (res.data ?? []).map((p) => ({
          id: p.id,
          name: p.name || p.id,
        }));
        setFilterProducts(list);
        setProductIds((prev) => {
          if (prev.length === 0) return prev;
          const allowed = new Set(list.map((p) => p.id));
          const next = prev.filter((id) => allowed.has(id));
          return next.length === prev.length ? prev : next;
        });
      } catch (e) {
        if (!cancelled) {
          message.error(e instanceof Error ? e.message : "加载商品失败");
        }
      } finally {
        if (!cancelled) setFilterProductsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [regionId, categoryId]);

  const load = useCallback(async () => {
    if (!regionId || !dateRange) {
      setStats(null);
      return;
    }
    const rangeError = validateClientRange(dateRange, granularity);
    if (rangeError) {
      message.warning(rangeError);
      return;
    }
    setLoading(true);
    try {
      const params = new URLSearchParams({
        region_id: regionId,
        granularity,
        date_from: dateRange[0].toISOString(),
        date_to: dateRange[1].toISOString(),
        tz_offset: String(new Date().getTimezoneOffset()),
      });
      if (categoryId) params.set("category_id", categoryId);
      if (productIds.length > 0) {
        params.set("product_ids", productIds.join(","));
      }
      if (ownerMembers.length > 0) {
        params.set("owner_members", ownerMembers.join(","));
      }
      const res = await apiFetch<CodOrderStatsResponse>(
        `/api/orders/cod-stats?${params.toString()}`,
        { timeoutMs: 60_000 },
      );
      setStats(res);
    } catch (e) {
      message.error(e instanceof Error ? e.message : "加载统计失败");
    } finally {
      setLoading(false);
    }
  }, [regionId, categoryId, dateRange, granularity, productIds, ownerMembers]);

  useEffect(() => {
    void load();
  }, [load]);

  const presets = useMemo(() => {
    if (granularity === "day") {
      return [
        {
          label: "近7天",
          value: [
            dayjs().subtract(6, "day").startOf("day"),
            dayjs().endOf("day"),
          ] as [Dayjs, Dayjs],
        },
        {
          label: "近14天",
          value: [
            dayjs().subtract(13, "day").startOf("day"),
            dayjs().endOf("day"),
          ] as [Dayjs, Dayjs],
        },
        {
          label: "近30天",
          value: [
            dayjs().subtract(29, "day").startOf("day"),
            dayjs().endOf("day"),
          ] as [Dayjs, Dayjs],
        },
        {
          label: "本月",
          value: [dayjs().startOf("month"), dayjs().endOf("day")] as [
            Dayjs,
            Dayjs,
          ],
        },
      ];
    }
    if (granularity === "week") {
      return [
        {
          label: "上周",
          value: defaultRangeForGranularity("week"),
        },
        {
          label: "本周",
          value: [mondayOf(dayjs()), dayjs().endOf("day")] as [Dayjs, Dayjs],
        },
        {
          label: "近8周",
          value: [
            mondayOf(dayjs().subtract(7, "week")),
            dayjs().endOf("day"),
          ] as [Dayjs, Dayjs],
        },
        {
          label: "近12周",
          value: [
            mondayOf(dayjs().subtract(11, "week")),
            dayjs().endOf("day"),
          ] as [Dayjs, Dayjs],
        },
      ];
    }
    return [
      {
        label: "上个月",
        value: defaultRangeForGranularity("month"),
      },
      {
        label: "本月",
        value: [dayjs().startOf("month"), dayjs().endOf("day")] as [
          Dayjs,
          Dayjs,
        ],
      },
      {
        label: "近3个月",
        value: [
          dayjs().subtract(2, "month").startOf("month"),
          dayjs().endOf("day"),
        ] as [Dayjs, Dayjs],
      },
      {
        label: "近6个月",
        value: [
          dayjs().subtract(5, "month").startOf("month"),
          dayjs().endOf("day"),
        ] as [Dayjs, Dayjs],
      },
    ];
  }, [granularity]);

  const disabledDate = (current: Dayjs) => {
    if (!current) return false;
    if (granularity === "week") {
      return current.isBefore(dayjs().subtract(365, "day").startOf("day"));
    }
    return false;
  };

  const summary = stats?.summary;
  const periodCompare = stats?.period_compare ?? null;

  return (
    <div className="cod-stats-page">
      <div className="page-header">
        <div className="page-header-title">
          <h1>COD 订单统计</h1>
        </div>
        <Space wrap>
          <Select
            showSearch
            optionFilterProp="label"
            placeholder="地区"
            loading={regionsLoading}
            style={{ width: 180 }}
            value={regionId}
            onChange={(v) => setRegionId(v)}
            options={regions.map((r) => ({ value: r.id, label: r.name }))}
          />
          <Select
            allowClear
            showSearch
            optionFilterProp="label"
            placeholder="全部分类"
            loading={categoriesLoading}
            style={{ width: 180 }}
            value={categoryId}
            onChange={(v) => setCategoryId(v)}
            options={[
              ...categories.map((c) => ({ value: c.id, label: c.name })),
              { value: "__none__", label: "未设置分类" },
            ]}
          />
          <Select
            mode="multiple"
            allowClear
            showSearch
            optionFilterProp="label"
            placeholder="全部商品"
            loading={filterProductsLoading}
            maxTagCount="responsive"
            style={{ minWidth: 220, maxWidth: 360 }}
            value={productIds}
            onChange={(ids: string[]) => setProductIds(ids)}
            options={filterProducts.map((p) => ({
              value: p.id,
              label: p.name,
            }))}
          />
          {canViewAll ? (
            <Select
              mode="multiple"
              allowClear
              showSearch
              optionFilterProp="label"
              placeholder="全部员工"
              maxTagCount="responsive"
              style={{ minWidth: 180, maxWidth: 320 }}
              value={ownerMembers}
              onChange={(names: string[]) => setOwnerMembers(names)}
              options={ownerMemberOptions.map((name) => ({
                value: name,
                label: name,
              }))}
            />
          ) : null}
        </Space>
      </div>

      <p style={{ color: "#666", marginTop: -8, marginBottom: 12 }}>
        按订单创建时间统计。确认率 =（全部订单 − 无效订单）/ 全部订单；确认订单金额为全部非无效订单金额（含拒收）。签收率 = 已签收订单 /（已发货 + 已签收 + 拒收）；已签收金额为已签收订单金额。
      </p>

      <Card size="small" style={{ marginBottom: 16 }}>
        <Space wrap size={[12, 12]} align="center">
          <Radio.Group
            value={granularity}
            optionType="button"
            buttonStyle="solid"
            options={[
              { label: "按日", value: "day" },
              { label: "按周", value: "week" },
              { label: "按月", value: "month" },
            ]}
            onChange={(e) => {
              const next = e.target.value as CodStatsGranularity;
              setGranularity(next);
              setDateRange(defaultRangeForGranularity(next));
            }}
          />
          <RangePicker
            value={dateRange}
            allowClear={false}
            presets={presets}
            disabledDate={disabledDate}
            onChange={(values) => {
              if (!values?.[0] || !values?.[1]) return;
              const next: [Dayjs, Dayjs] = [
                values[0].startOf("day"),
                values[1].endOf("day"),
              ];
              const err = validateClientRange(next, granularity);
              if (err) {
                message.warning(err);
                setDateRange(clampRangeForGranularity(next, granularity));
                return;
              }
              setDateRange(next);
            }}
          />
          <Text type="secondary">
            {granularity === "day"
              ? "最长 31 天，默认近 7 天"
              : granularity === "week"
                ? "仅近一年，默认上周"
                : "最长 12 个月，默认上个月"}
          </Text>
        </Space>
      </Card>

      <Spin spinning={loading}>
        {periodCompare ? (
          <PeriodComparePanel compare={periodCompare} />
        ) : null}

        <Title level={5} style={{ margin: "0 0 12px" }}>
          筛选区间汇总
        </Title>
        <Row
          gutter={8}
          wrap={false}
          className="cod-stats-metric-row"
          style={{ marginBottom: 16 }}
        >
          <Col flex="1 1 0">
            <Card size="small">
              <Statistic title="订单数" value={summary?.total_count ?? 0} />
            </Card>
          </Col>
          <Col flex="1 1 0" className="cod-stats-amount-column">
            <Card size="small">
              <Statistic title="确认订单金额" value={summary?.confirmed_amount ?? 0} precision={2} valueStyle={{ fontSize: 16 }} />
              <Statistic title="已签收金额" value={summary?.signed_amount ?? 0} precision={2} valueStyle={{ fontSize: 16 }} />
            </Card>
          </Col>
          <Col flex="1 1 0">
            <Card size="small">
              <Statistic
                title="确认率"
                value={formatRate(summary?.confirm_rate)}
              />
              {summary && <RateCounts numeratorLabel="非无效订单" denominatorLabel="全部订单" numerator={summary.total_count - summary.invalid_count} denominator={summary.total_count} />}
            </Card>
          </Col>
          <Col flex="1 1 0">
            <Card size="small">
              <Statistic
                title="签收率"
                value={formatRate(summary?.signed_rate)}
              />
              {summary && <RateCounts numeratorLabel="已签收订单" denominatorLabel="已发货 + 已签收 + 拒收" numerator={summary.signed_count} denominator={summary.confirmed_count + summary.refused_count} />}
            </Card>
          </Col>
          <Col flex="1 1 0">
            <Card size="small">
              <Statistic
                title="无效订单数"
                value={summary?.invalid_count ?? 0}
                valueStyle={{ color: "#8c8c8c" }}
              />
            </Card>
          </Col>
          <Col flex="1 1 0">
            <Card size="small">
              <Statistic
                title="拒绝签收数额"
                value={summary?.refused_amount ?? 0}
                precision={2}
                valueStyle={{ color: "#cf1322" }}
              />
            </Card>
          </Col>
          <Col flex="1 1 0">
            <Card size="small">
              <Statistic
                title="拒绝签收单数"
                value={summary?.refused_count ?? 0}
                valueStyle={{ color: "#cf1322" }}
              />
            </Card>
          </Col>
        </Row>

        <Card
          size="small"
          title="趋势（按创建时间）"
          extra={
            <Text type="secondary">
              左轴订单数 · 右轴订单金额 · 点图例切换
            </Text>
          }
        >
          {!regionId ? (
            <Alert type="info" showIcon message="请先选择地区" />
          ) : stats && stats.series.length > 0 ? (
            <CodStatsLineChart series={stats.series} />
          ) : (
            <Alert type="info" showIcon message="所选区间暂无数据" />
          )}
        </Card>
      </Spin>
    </div>
  );
}
