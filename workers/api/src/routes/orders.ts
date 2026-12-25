import { Hono } from "hono";
import {
  canAdvanceCodOrder,
  canRevertCodOrder,
  canTransitionOrder,
  COD_REVERT_FALLBACK,
  isCodForceStatus,
  isCodStatsGranularity,
  ORDER_STATUS_LABELS,
  ORDER_STATUSES,
  PAYMENT_TYPE_LABELS,
  REVIEW_STATUS_LABELS,
  REVIEW_STATUSES,
  type CodOrderStatsResponse,
  type CodStatsGranularity,
  type CodStatsPeriodCompare,
  type CodStatsPeriodSnapshot,
  type CodStatsSeriesPoint,
  type OrderStatus,
  type PaymentType,
  type ReviewStatus,
} from "@shopad/shared";
import {
  attachActors,
  attachActorsOne,
  listAuditLogs,
  writeAuditLog,
  writeAuditLogs,
  type WriteAuditInput,
} from "../lib/audit";
import { buildFieldDiffs, summarizeFieldDiffs } from "../lib/auditDiff";
import {
  assertOrderAccess,
  assertOrderReadAccess,
  assertProductAccess,
  canManageOrderProduct,
  canViewAllOrders,
  createOrderAccessChecker,
  listAccessibleProductIds,
  listReadableProductIds,
  mapProductCategoryLabels,
  mapProductOwnerMemberLabels,
  persistOrderOwnerMembers,
  scopeProductsByOwner,
} from "../lib/access";
import {
  attachOrderCurrency,
  attachOrderCurrencyOne,
} from "../lib/orderCurrency";
import { requireSuperAdmin } from "../middleware/auth";
import {
  createServiceClient,
  isPostgrestRangeNotSatisfiable,
} from "../lib/supabase";
import type { Env, Variables } from "../types";

/** PostgREST 单次最多约 1000 行；导出用 range 分页拉全量，无业务上限 */
const EXPORT_FETCH_PAGE = 1000;
const FINANCE_EXPORT_SELECT =
  "id, order_no, shipping_order_no, product_id, product_name, created_at, updated_at, total_amount, owner_member, sku_code, sku_snapshot, quantity, package_count, gift_snapshot, status";
/** 物流导出仅需标红列对应字段；寄件等黑列由前端按模板固定填充 */
const LOGISTICS_EXPORT_SELECT =
  "id, order_no, product_id, customer_name, customer_phone, shipping_province, shipping_city, shipping_district, shipping_detail, shipping_address, sku_code, sku_snapshot, quantity, package_count, gift_snapshot, remark, cod_amount, total_amount, cod_paid";
/** 全部订单导出：业务可读字段（不含内部 UUID） */
const FULL_EXPORT_SELECT =
  "id, order_no, shipping_order_no, product_id, product_name, package_name, package_name_external, sku_code, sku_snapshot, unit_price, quantity, package_count, gift_snapshot, customer_name, customer_phone, shipping_province, shipping_city, shipping_district, shipping_detail, shipping_address, total_amount, cod_amount, shipping_fee, shipping_amount, other_fee, status, review_status, payment_type, payment_method, remark, reject_reason, owner_member, weight, express_type, insurance_type, insurance_flag, item_value, product_amount, product_link, item_category, item_type, consignor_flag, consignor_name, consignor_phone, shipper_name, shipper_phone, shipper_province, shipper_city, shipper_district, shipper_address, shipper_address_info, reviewed_at, created_at, updated_at, cod_paid";

type ExportRangeQuery = {
  range: (
    from: number,
    to: number,
  ) => PromiseLike<{
    data: unknown[] | null;
    error: { message: string } | null;
  }>;
};

/** 按页拉取导出订单，直到不足一页（无最大条数截断） */
async function fetchAllExportRows(
  buildQuery: () => ExportRangeQuery,
): Promise<{ rows: Record<string, unknown>[]; error: string | null }> {
  const all: Record<string, unknown>[] = [];
  for (let from = 0; ; from += EXPORT_FETCH_PAGE) {
    const { data, error } = await buildQuery().range(
      from,
      from + EXPORT_FETCH_PAGE - 1,
    );
    if (error) {
      // 越过末页时 PostgREST 可能 416；视为拉完
      if (isPostgrestRangeNotSatisfiable(error)) break;
      return { rows: all, error: error.message };
    }
    const chunk = (data ?? []) as Record<string, unknown>[];
    all.push(...chunk);
    if (chunk.length < EXPORT_FETCH_PAGE) break;
  }
  return { rows: all, error: null };
}
/** 列表页所需列 + 审核人 / 币种 embed（单次查询，减少往返） */
const ORDER_LIST_SELECT =
  "id, order_no, shipping_order_no, product_id, product_name, package_name, sku_code, sku_snapshot, quantity, package_count, gift_snapshot, customer_name, customer_phone, shipping_address, shipping_province, shipping_city, shipping_district, shipping_detail, total_amount, shipping_fee, shipping_amount, product_amount, product_link, free_shipping, status, review_status, reject_reason, remark, owner_member, reviewed_by, payment_type, cod_paid, created_at, updated_at, reviewer:profiles!orders_reviewed_by_fkey(id, display_name), product:products!orders_product_id_fkey(currency:currencies!products_currency_id_fkey(id, code, name, name_zh, symbol, symbol_suffix))";
/** 带地区/分类筛选时用 !inner，避免把筛选展开成超大 product_id IN (...) */
const ORDER_LIST_SELECT_PRODUCT_INNER =
  "id, order_no, shipping_order_no, product_id, product_name, package_name, sku_code, sku_snapshot, quantity, package_count, gift_snapshot, customer_name, customer_phone, shipping_address, shipping_province, shipping_city, shipping_district, shipping_detail, total_amount, shipping_fee, shipping_amount, product_amount, product_link, free_shipping, status, review_status, reject_reason, remark, owner_member, reviewed_by, payment_type, cod_paid, created_at, updated_at, reviewer:profiles!orders_reviewed_by_fkey(id, display_name), product:products!orders_product_id_fkey!inner(region_id, category_id, currency:currencies!products_currency_id_fkey(id, code, name, name_zh, symbol, symbol_suffix))";

function parseCsvIds(raw: unknown): string[] {
  const parts: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) parts.push(item.trim());
    }
  } else if (typeof raw === "string" && raw.trim()) {
    for (const part of raw.split(/[\s,，;；]+/)) {
      if (part.trim()) parts.push(part.trim());
    }
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of parts) {
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

/**
 * 归属成员筛选：orders.owner_member 是「张三、李四」拼接标签，
 * 直接 .in() 会漏掉多人商品，故按顿号分段做 eq + like 组合匹配。
 * PostgREST 的 like 通配符是 *。
 */
function buildOwnerMemberFilter(names: string[]): string | null {
  const cleaned = names
    .map((name) => name.replace(/[,"()]/g, "").trim())
    .filter(Boolean);
  if (cleaned.length === 0) return null;
  const parts: string[] = [];
  for (const name of cleaned) {
    parts.push(`owner_member.eq.${name}`);
    parts.push(`owner_member.like.${name}、*`);
    parts.push(`owner_member.like.*、${name}`);
    parts.push(`owner_member.like.*、${name}、*`);
  }
  return parts.join(",");
}

/** 把归属成员筛选叠加到列表 / 计数 / 统计查询上（未选则原样返回） */
function applyOwnerMemberFilter(source: any, filter: string | null): any {
  return filter ? source.or(filter) : source;
}

function parsePage(raw: string | undefined, fallback = 1): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const ORDER_LIST_MAX_PAGE_SIZE = 500;

/** COD 各 Tab 的计数谓词：必须与前端 COD_TABS 的 status/review_status 保持一致 */
const COD_ORDER_COUNT_TABS: ReadonlyArray<{
  key: string;
  status: OrderStatus;
  reviewStatus?: ReviewStatus;
}> = [
  { key: "pending_review", status: "awaiting_review", reviewStatus: "pending" },
  {
    key: "awaiting_confirm",
    status: "awaiting_confirm",
    reviewStatus: "approved",
  },
  {
    key: "awaiting_shipment",
    status: "awaiting_shipment",
    reviewStatus: "approved",
  },
  { key: "shipped", status: "cod_shipped", reviewStatus: "approved" },
  { key: "completed", status: "cod_completed", reviewStatus: "approved" },
  { key: "refused", status: "cod_refused", reviewStatus: "approved" },
  { key: "invalid", status: "cancelled" },
];

function parsePageSize(raw: string | undefined, fallback = 20): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), ORDER_LIST_MAX_PAGE_SIZE);
}

/** 解析批量订单号：支持逗号 / 空白 / 换行分隔 */
function parseOrderNos(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(/[\s,，;；]+/)) {
    const no = part.trim();
    if (!no || seen.has(no)) continue;
    seen.add(no);
    result.push(no);
  }
  return result;
}

/** 去掉空格、分隔符与 +，便于匹配入库手机号 */
function normalizePhoneQuery(raw: string): string {
  return raw.replace(/[\s\-().+]/g, "").trim();
}

/**
 * 搜索用有效数字：去掉前导 0，兼容本地号 08… 与国际号 628… / 861…
 *（入库一般为国际号不含 +）
 */
function phoneSearchDigits(raw: string): string {
  const n = normalizePhoneQuery(raw);
  if (!n) return "";
  return n.replace(/^0+/, "");
}

/** 解析批量手机号：换行 / 逗号 / 分号分隔；行内空格保留给国际号（如 +62 812…） */
function parsePhones(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(/[\n\r,，;；]+/)) {
    const digits = phoneSearchDigits(part);
    if (!digits || seen.has(digits)) continue;
    seen.add(digits);
    result.push(digits);
  }
  return result;
}

/**
 * 手机号查询：精确 + 前缀（可走 btree / text_pattern_ops）。
 * 避免前导 % 后缀匹配导致全表扫描；入库应为国际号数字（不含 +）。
 */
function phoneLookupOrFilter(digitsList: string[]): string | null {
  const clauses: string[] = [];
  for (const digits of digitsList) {
    if (!digits) continue;
    clauses.push(`customer_phone.eq.${digits}`);
    clauses.push(`customer_phone.ilike.${digits}%`);
  }
  return clauses.length > 0 ? clauses.join(",") : null;
}

type OrderListEmbedRow = Record<string, unknown> & {
  reviewer?:
    | { id: string; display_name: string | null }
    | Array<{ id: string; display_name: string | null }>
    | null;
  product?: {
    currency?:
      | import("../lib/orderCurrency").OrderCurrency
      | import("../lib/orderCurrency").OrderCurrency[]
      | null;
  } | null;
};

function flattenOrderListRow(
  row: OrderListEmbedRow,
): Record<string, unknown> & {
  reviewer: { id: string; display_name: string | null } | null;
  currency: import("../lib/orderCurrency").OrderCurrency | null;
} {
  const reviewerRaw = row.reviewer;
  const reviewer = Array.isArray(reviewerRaw) ? reviewerRaw[0] : reviewerRaw;
  const currencyRaw = row.product?.currency;
  const currency = Array.isArray(currencyRaw) ? currencyRaw[0] : currencyRaw;
  const { reviewer: _r, product: _p, ...rest } = row;
  return {
    ...rest,
    reviewer: reviewer
      ? { id: reviewer.id, display_name: reviewer.display_name ?? null }
      : null,
    currency: currency ?? null,
  };
}

/** 可选日期：未传则不按时间筛选；传了无效值才报错 */
function parseOptionalDateBound(
  raw: unknown,
  label: string,
): { ok: true; iso: string | null } | { ok: false; error: string } {
  if (raw == null || raw === "") return { ok: true, iso: null };
  if (typeof raw !== "string" || !raw.trim()) return { ok: true, iso: null };
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    return { ok: false, error: `${label}无效` };
  }
  return { ok: true, iso: d.toISOString() };
}

function parsePhonesInput(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return parsePhones(
      raw.filter((x): x is string => typeof x === "string").join(","),
    );
  }
  if (typeof raw === "string") return parsePhones(raw);
  return [];
}

type ExportListFilters = {
  dateFrom: string | null;
  dateTo: string | null;
  orderNo: string;
  orderNos: string[];
  customerPhone: string;
  customerPhones: string[];
  shippingOrderNo: string;
  shippingOrderNos: string[];
};

function parseExportListFilters(body: {
  date_from?: unknown;
  date_to?: unknown;
  order_no?: unknown;
  order_nos?: unknown;
  customer_phone?: unknown;
  customer_phones?: unknown;
  shipping_order_no?: unknown;
  shipping_order_nos?: unknown;
}): { ok: true; filters: ExportListFilters } | { ok: false; error: string } {
  const from = parseOptionalDateBound(body.date_from, "开始日期");
  if (!from.ok) return from;
  const to = parseOptionalDateBound(body.date_to, "结束日期");
  if (!to.ok) return to;
  if (from.iso && to.iso && from.iso > to.iso) {
    return { ok: false, error: "开始日期不能晚于结束日期" };
  }
  return {
    ok: true,
    filters: {
      dateFrom: from.iso,
      dateTo: to.iso,
      orderNo:
        typeof body.order_no === "string" ? body.order_no.trim() : "",
      orderNos: parseCsvIds(body.order_nos),
      customerPhone: phoneSearchDigits(
        typeof body.customer_phone === "string" ? body.customer_phone : "",
      ),
      customerPhones: parsePhonesInput(body.customer_phones),
      shippingOrderNo:
        typeof body.shipping_order_no === "string"
          ? body.shipping_order_no.trim()
          : "",
      shippingOrderNos: parseCsvIds(body.shipping_order_nos),
    },
  };
}

/** 与列表页一致：批量订单号/手机号/运单号、单号/电话/运单搜索、可选创建时间区间 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function applyExportListFilters(query: any, filters: ExportListFilters) {
  const batchByOrderNo = filters.orderNos.length > 0;
  const batchByPhone = !batchByOrderNo && filters.customerPhones.length > 0;
  const batchByShipping =
    !batchByOrderNo &&
    !batchByPhone &&
    filters.shippingOrderNos.length > 0;
  if (batchByOrderNo) {
    query = query.in("order_no", filters.orderNos);
  } else if (batchByPhone) {
    const phoneFilter = phoneLookupOrFilter(filters.customerPhones);
    if (phoneFilter) query = query.or(phoneFilter);
  } else if (batchByShipping) {
    query = query.in("shipping_order_no", filters.shippingOrderNos);
  } else if (filters.orderNo) {
    query = query.ilike("order_no", `${filters.orderNo}%`);
  } else if (filters.customerPhone) {
    const phoneFilter = phoneLookupOrFilter([filters.customerPhone]);
    if (phoneFilter) query = query.or(phoneFilter);
  } else if (filters.shippingOrderNo) {
    query = query.ilike(
      "shipping_order_no",
      `${filters.shippingOrderNo}%`,
    );
  }
  if (filters.dateFrom) {
    query = query.gte("created_at", filters.dateFrom);
  }
  if (filters.dateTo) {
    query = query.lte("created_at", filters.dateTo);
  }
  return query;
}

/** 筛选未关联地区库的商品 */
const REGION_UNSET = "__none__";
/** 筛选未关联分类的商品 */
const CATEGORY_UNSET = "__none__";

function needsProductInnerJoin(
  regionId?: string | null,
  categoryId?: string | null,
): boolean {
  return Boolean(regionId) || Boolean(categoryId);
}

type ServiceClient = ReturnType<
  typeof import("../lib/supabase").createServiceClient
>;
type AppContext = import("hono").Context<{
  Bindings: import("../types").Env;
  Variables: import("../types").Variables;
}>;

/**
 * 按商品地区库 id 解析可筛选的商品 id 列表（含所属人权限）。
 * @returns `"empty"` 表示无匹配商品
 */
async function listProductIdsByRegion(
  supabase: ServiceClient,
  c: AppContext,
  regionId: string,
  accessible?: string[] | "all",
): Promise<string[] | "empty"> {
  let productQuery = supabase.from("products").select("id");
  if (regionId === REGION_UNSET) {
    productQuery = productQuery.is("region_id", null);
  } else {
    productQuery = productQuery.eq("region_id", regionId);
  }

  if (accessible !== undefined) {
    if (accessible === "all") {
      // super admin：不按所属人收窄
    } else if (accessible.length === 0) {
      return "empty";
    } else {
      productQuery = productQuery.in("id", accessible);
    }
  } else {
    const scoped = await scopeProductsByOwner(productQuery, supabase, c);
    if (!scoped.ok) return "empty";
    productQuery = scoped.query;
  }

  const { data, error } = await productQuery;
  if (error) throw new Error(error.message);

  const ids = (data ?? []).map((row) => row.id as string);
  return ids.length === 0 ? "empty" : ids;
}

/**
 * 按商品分类 id 解析可筛选的商品 id 列表（含所属人权限）。
 * @returns `"empty"` 表示无匹配商品
 */
async function listProductIdsByCategory(
  supabase: ServiceClient,
  c: AppContext,
  categoryId: string,
  accessible?: string[] | "all",
): Promise<string[] | "empty"> {
  let productQuery = supabase.from("products").select("id");
  if (categoryId === CATEGORY_UNSET) {
    productQuery = productQuery.is("category_id", null);
  } else {
    productQuery = productQuery.eq("category_id", categoryId);
  }

  if (accessible !== undefined) {
    if (accessible === "all") {
      // super admin：不按所属人收窄
    } else if (accessible.length === 0) {
      return "empty";
    } else {
      productQuery = productQuery.in("id", accessible);
    }
  } else {
    const scoped = await scopeProductsByOwner(productQuery, supabase, c);
    if (!scoped.ok) return "empty";
    productQuery = scoped.query;
  }

  const { data, error } = await productQuery;
  if (error) throw new Error(error.message);

  const ids = (data ?? []).map((row) => row.id as string);
  return ids.length === 0 ? "empty" : ids;
}

/** 将地区/分类筛选与已有商品 id 范围取交集 */
function intersectProductIds(
  base: string[] | null,
  nextIds: string[],
): string[] {
  if (base === null) return nextIds;
  const allowed = new Set(nextIds);
  return base.filter((id) => allowed.has(id));
}

/**
 * 解析导出/列表用的商品 id 范围：所属人权限 × 弹窗所选商品 ×（可选）地区/分类筛选。
 * @param opts.expandRegion 为 false 时不把地区展开成商品 id（列表请用 products!inner 过滤）
 * @param opts.expandCategory 为 false 时不把分类展开成商品 id（列表请用 products!inner 过滤）
 * @returns `"empty"` 表示无匹配商品；`null` 表示不限制商品
 */
async function resolveFilterProductIds(
  supabase: ServiceClient,
  c: AppContext,
  opts: {
    productIds: string[];
    regionId?: string;
    categoryId?: string;
    expandRegion?: boolean;
    expandCategory?: boolean;
  },
): Promise<string[] | null | "empty"> {
  let allowedProductIds: string[] | "all";
  try {
    allowedProductIds = await listReadableProductIds(supabase, c);
  } catch (e) {
    throw e instanceof Error ? e : new Error("权限校验失败");
  }
  if (allowedProductIds !== "all" && allowedProductIds.length === 0) {
    return "empty";
  }

  let filterProductIds: string[] | null = null;
  if (opts.productIds.length > 0) {
    if (allowedProductIds === "all") {
      filterProductIds = opts.productIds;
    } else {
      const owned = new Set(allowedProductIds);
      filterProductIds = opts.productIds.filter((id) => owned.has(id));
      if (filterProductIds.length === 0) return "empty";
    }
  } else if (allowedProductIds !== "all") {
    filterProductIds = allowedProductIds;
  }

  if (opts.regionId && opts.expandRegion !== false) {
    const regionProductIds = await listProductIdsByRegion(
      supabase,
      c,
      opts.regionId,
      allowedProductIds,
    );
    if (regionProductIds === "empty") return "empty";
    filterProductIds = intersectProductIds(filterProductIds, regionProductIds);
    if (filterProductIds.length === 0) return "empty";
  }

  if (opts.categoryId && opts.expandCategory !== false) {
    const categoryProductIds = await listProductIdsByCategory(
      supabase,
      c,
      opts.categoryId,
      allowedProductIds,
    );
    if (categoryProductIds === "empty") return "empty";
    filterProductIds = intersectProductIds(
      filterProductIds,
      categoryProductIds,
    );
    if (filterProductIds.length === 0) return "empty";
  }

  return filterProductIds;
}

function isOrderStatus(value: unknown): value is OrderStatus {
  return (
    typeof value === "string" &&
    (ORDER_STATUSES as readonly string[]).includes(value)
  );
}

function actorFrom(c: { get: (k: keyof Variables) => string }) {
  return {
    id: c.get("userId"),
    email: c.get("userEmail"),
    name: c.get("userName"),
  };
}

type Actor = ReturnType<typeof actorFrom>;

/** COD 待审核订单：通过 → 待确认；拒绝 → 已取消 */
async function applyCodPendingReview(
  supabase: ServiceClient,
  order: {
    id: string;
    status: string;
    payment_type: string;
    review_status: string;
  },
  decision: "approved" | "rejected",
  actor: Actor,
  remark?: string | null,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (order.payment_type !== "cod") {
    return { ok: false, error: "非货到付款订单无需审核" };
  }
  if (order.review_status !== "pending") {
    return { ok: false, error: "当前订单不在待审核状态" };
  }

  const reason =
    typeof remark === "string" ? remark.trim() : remark == null ? "" : "";
  if (decision === "rejected" && !reason) {
    return { ok: false, error: "标记无效订单前请填写拒绝理由" };
  }

  const nextReview = decision as ReviewStatus;
  const nextFulfillment =
    nextReview === "approved" ? "awaiting_confirm" : "cancelled";
  const patch: Record<string, unknown> = {
    review_status: nextReview,
    status: nextFulfillment,
    reviewed_by: actor.id,
    reviewed_at: new Date().toISOString(),
    updated_by: actor.id,
  };
  if (decision === "rejected") {
    patch.reject_reason = reason;
  }

  const { error: updateError } = await supabase
    .from("orders")
    .update(patch)
    .eq("id", order.id);

  if (updateError) return { ok: false, error: updateError.message };

  await writeAuditLog(supabase, {
    entityType: "order",
    entityId: order.id,
    action: "review",
    actor,
    fromValue: "pending",
    toValue: nextReview,
    remark: reason || null,
  });

  if (order.status !== nextFulfillment) {
    await writeAuditLog(supabase, {
      entityType: "order",
      entityId: order.id,
      action: "status_change",
      actor,
      fromValue: order.status,
      toValue: nextFulfillment,
      remark:
        nextReview === "approved"
          ? "COD 审核通过，自动进入待确认"
          : reason || "标记为无效订单",
    });
  }

  return { ok: true };
}

/** COD 订单标记为无效：仅待审核 / 待确认 / 待发货 */
async function applyCodInvalidate(
  supabase: ServiceClient,
  order: {
    id: string;
    status: string;
    payment_type: string;
    review_status: string;
  },
  actor: Actor,
  rejectReason: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (order.payment_type !== "cod") {
    return { ok: false, error: "非货到付款订单不可标记无效" };
  }

  const reason = rejectReason.trim();
  if (!reason) {
    return { ok: false, error: "标记无效订单前请填写拒绝理由" };
  }

  const from = order.status as OrderStatus;
  if (
    from !== "awaiting_review" &&
    from !== "awaiting_confirm" &&
    from !== "awaiting_shipment"
  ) {
    return {
      ok: false,
      error: "仅待审核、待确认、待发货订单可标记为无效",
    };
  }

  if (from === "awaiting_review" || order.review_status === "pending") {
    return applyCodPendingReview(supabase, order, "rejected", actor, reason);
  }

  const to: OrderStatus = "cancelled";
  if (!canTransitionOrder(from, to)) {
    return { ok: false, error: `不允许从「${from}」变更为无效订单` };
  }
  if (
    !canAdvanceCodOrder(
      order.payment_type as PaymentType,
      order.review_status as ReviewStatus,
      to,
    )
  ) {
    return { ok: false, error: "当前审核状态不允许标记为无效订单" };
  }

  const { error: updateError } = await supabase
    .from("orders")
    .update({
      status: to,
      review_status: "rejected",
      reject_reason: reason,
      reviewed_by: actor.id,
      reviewed_at: new Date().toISOString(),
      updated_by: actor.id,
    })
    .eq("id", order.id);

  if (updateError) return { ok: false, error: updateError.message };

  await writeAuditLog(supabase, {
    entityType: "order",
    entityId: order.id,
    action: "status_change",
    actor,
    fromValue: from,
    toValue: to,
    remark: reason,
  });

  return { ok: true };
}

const REOPENABLE_STATUSES = new Set<OrderStatus>([
  "awaiting_review",
  "awaiting_confirm",
  "awaiting_shipment",
]);

/** 从审计日志推断无效前的履约状态；找不到则回退待审核 */
async function resolveStatusBeforeInvalid(
  supabase: ServiceClient,
  orderId: string,
): Promise<OrderStatus> {
  const { data, error } = await supabase
    .from("audit_logs")
    .select("from_value")
    .eq("entity_type", "order")
    .eq("entity_id", orderId)
    .eq("action", "status_change")
    .eq("to_value", "cancelled")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    console.error("resolveStatusBeforeInvalid failed:", error.message);
    return "awaiting_review";
  }

  const from = data?.from_value;
  if (
    typeof from === "string" &&
    REOPENABLE_STATUSES.has(from as OrderStatus)
  ) {
    return from as OrderStatus;
  }
  return "awaiting_review";
}

const REVERT_TARGET_STATUSES = new Set<OrderStatus>([
  "awaiting_review",
  "awaiting_confirm",
  "awaiting_shipment",
  "cod_shipped",
]);

function isValidRevertTarget(
  currentStatus: OrderStatus,
  previousStatus: OrderStatus,
): boolean {
  if (currentStatus === "cancelled") {
    return REOPENABLE_STATUSES.has(previousStatus);
  }
  return REVERT_TARGET_STATUSES.has(previousStatus);
}

/** 从审计日志推断上一步履约状态 */
async function resolvePreviousStatus(
  supabase: ServiceClient,
  orderId: string,
  currentStatus: OrderStatus,
): Promise<OrderStatus | null> {
  if (!canRevertCodOrder("cod", currentStatus)) return null;

  if (currentStatus === "cancelled") {
    return resolveStatusBeforeInvalid(supabase, orderId);
  }

  const { data, error } = await supabase
    .from("audit_logs")
    .select("from_value")
    .eq("entity_type", "order")
    .eq("entity_id", orderId)
    .eq("action", "status_change")
    .eq("to_value", currentStatus)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    console.error("resolvePreviousStatus failed:", error.message);
  } else if (typeof data?.from_value === "string") {
    const from = data.from_value as OrderStatus;
    if (isValidRevertTarget(currentStatus, from)) {
      return from;
    }
  }

  return COD_REVERT_FALLBACK[currentStatus] ?? null;
}

function buildCodRevertPatch(
  currentStatus: OrderStatus,
  previousStatus: OrderStatus,
  actor: Actor,
): Record<string, unknown> {
  const now = new Date().toISOString();
  const patch: Record<string, unknown> = {
    status: previousStatus,
    updated_by: actor.id,
  };
  const backToReview = previousStatus === "awaiting_review";

  if (currentStatus === "cancelled") {
    patch.review_status = backToReview ? "pending" : "approved";
    patch.reject_reason = null;
    patch.reviewed_by = backToReview ? null : actor.id;
    patch.reviewed_at = backToReview ? null : now;
  } else if (backToReview) {
    patch.review_status = "pending";
    patch.reviewed_by = null;
    patch.reviewed_at = null;
  } else {
    patch.review_status = "approved";
  }

  if (currentStatus === "cod_shipped" && previousStatus === "awaiting_shipment") {
    patch.shipper_id = null;
    patch.shipper_name = null;
    patch.shipper_phone = null;
    patch.shipper_province = null;
    patch.shipper_city = null;
    patch.shipper_district = null;
    patch.shipper_address = null;
    patch.shipper_address_info = null;
    patch.shipping_order_no = null;
    patch.consignor_flag = null;
    patch.consignor_name = null;
    patch.consignor_phone = null;
  }

  return patch;
}

/** COD 订单恢复上一步状态 */
async function applyCodRevertStep(
  supabase: ServiceClient,
  order: {
    id: string;
    status: string;
    payment_type: string;
    review_status: string;
  },
  actor: Actor,
  remark?: string | null,
): Promise<
  { ok: true; previousStatus: OrderStatus } | { ok: false; error: string }
> {
  if (order.payment_type !== "cod") {
    return { ok: false, error: "非货到付款订单不支持恢复上一步" };
  }

  const currentStatus = order.status as OrderStatus;
  if (!canRevertCodOrder("cod", currentStatus)) {
    return { ok: false, error: "当前状态不可恢复上一步" };
  }

  const previousStatus = await resolvePreviousStatus(
    supabase,
    order.id,
    currentStatus,
  );
  if (!previousStatus) {
    return { ok: false, error: "无法确定上一步状态" };
  }

  const patch = buildCodRevertPatch(currentStatus, previousStatus, actor);
  const auditRemark = remark ?? "恢复上一步状态";

  const { error: updateError } = await supabase
    .from("orders")
    .update(patch)
    .eq("id", order.id);

  if (updateError) return { ok: false, error: updateError.message };

  const prevReview = order.review_status as ReviewStatus;
  const nextReview = patch.review_status as ReviewStatus | undefined;
  if (nextReview && nextReview !== prevReview) {
    await writeAuditLog(supabase, {
      entityType: "order",
      entityId: order.id,
      action: "review",
      actor,
      fromValue: prevReview,
      toValue: nextReview,
      remark: auditRemark,
    });
  }

  if (currentStatus !== previousStatus) {
    await writeAuditLog(supabase, {
      entityType: "order",
      entityId: order.id,
      action: "status_change",
      actor,
      fromValue: currentStatus,
      toValue: previousStatus,
      remark: auditRemark,
    });
  }

  return { ok: true, previousStatus };
}

/** COD 无效订单 → 恢复作废前状态 */
async function applyCodReopen(
  supabase: ServiceClient,
  order: {
    id: string;
    status: string;
    payment_type: string;
    review_status: string;
  },
  actor: Actor,
  remark?: string | null,
): Promise<{ ok: true; restoredStatus: OrderStatus } | { ok: false; error: string }> {
  if (order.payment_type !== "cod") {
    return { ok: false, error: "非货到付款订单无需恢复" };
  }
  if (order.review_status !== "rejected" && order.status !== "cancelled") {
    return { ok: false, error: "仅无效订单可恢复" };
  }

  const result = await applyCodRevertStep(
    supabase,
    order,
    actor,
    remark ?? "无效订单恢复原先状态",
  );
  if (!result.ok) return result;
  return { ok: true, restoredStatus: result.previousStatus };
}

/** COD 待确认 → 待发货 */
async function applyCodConfirm(
  supabase: ServiceClient,
  order: {
    id: string;
    status: string;
    payment_type: string;
    review_status: string;
  },
  actor: Actor,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (order.payment_type !== "cod") {
    return { ok: false, error: "非货到付款订单不可确认" };
  }
  if (order.status !== "awaiting_confirm") {
    return { ok: false, error: "仅待确认订单可确认" };
  }
  if (order.review_status !== "approved") {
    return { ok: false, error: "订单审核未通过，无法确认" };
  }

  const from = order.status as OrderStatus;
  const to: OrderStatus = "awaiting_shipment";
  if (!canTransitionOrder(from, to)) {
    return { ok: false, error: `不允许从「${from}」变更为「${to}」` };
  }
  if (
    !canAdvanceCodOrder(
      order.payment_type as PaymentType,
      order.review_status as ReviewStatus,
      to,
    )
  ) {
    return { ok: false, error: "状态变更不符合支付类别或审核规则" };
  }

  const { error: updateError } = await supabase
    .from("orders")
    .update({
      status: to,
      updated_by: actor.id,
    })
    .eq("id", order.id);

  if (updateError) return { ok: false, error: updateError.message };

  await writeAuditLog(supabase, {
    entityType: "order",
    entityId: order.id,
    action: "status_change",
    actor,
    fromValue: from,
    toValue: to,
    remark: "确认订单，进入待发货",
  });

  return { ok: true };
}

/** COD 已发货 → 已签收 */
async function applyCodReceive(
  supabase: ServiceClient,
  order: {
    id: string;
    status: string;
    payment_type: string;
    review_status: string;
  },
  actor: Actor,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (order.payment_type !== "cod") {
    return { ok: false, error: "非货到付款订单不可 COD 签收" };
  }
  if (order.status !== "cod_shipped") {
    return { ok: false, error: "仅已发货订单可签收" };
  }
  if (order.review_status !== "approved") {
    return { ok: false, error: "订单审核未通过，无法签收" };
  }

  const from = order.status as OrderStatus;
  const to: OrderStatus = "cod_completed";
  if (!canTransitionOrder(from, to)) {
    return { ok: false, error: `不允许从「${from}」变更为「${to}」` };
  }
  if (
    !canAdvanceCodOrder(
      order.payment_type as PaymentType,
      order.review_status as ReviewStatus,
      to,
    )
  ) {
    return { ok: false, error: "状态变更不符合支付类别或审核规则" };
  }

  const { error: updateError } = await supabase
    .from("orders")
    .update({
      status: to,
      updated_by: actor.id,
    })
    .eq("id", order.id);

  if (updateError) return { ok: false, error: updateError.message };

  await writeAuditLog(supabase, {
    entityType: "order",
    entityId: order.id,
    action: "status_change",
    actor,
    fromValue: from,
    toValue: to,
    remark: "批量签收",
  });

  return { ok: true };
}

/** COD 已发货 → 拒绝签收 */
async function applyCodRefuse(
  supabase: ServiceClient,
  order: {
    id: string;
    status: string;
    payment_type: string;
    review_status: string;
  },
  actor: Actor,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (order.payment_type !== "cod") {
    return { ok: false, error: "非货到付款订单不可 COD 拒绝签收" };
  }
  if (order.status !== "cod_shipped") {
    return { ok: false, error: "仅已发货订单可拒绝签收" };
  }
  if (order.review_status !== "approved") {
    return { ok: false, error: "订单审核未通过，无法拒绝签收" };
  }

  const from = order.status as OrderStatus;
  const to: OrderStatus = "cod_refused";
  if (!canTransitionOrder(from, to)) {
    return { ok: false, error: `不允许从「${from}」变更为「${to}」` };
  }
  if (
    !canAdvanceCodOrder(
      order.payment_type as PaymentType,
      order.review_status as ReviewStatus,
      to,
    )
  ) {
    return { ok: false, error: "状态变更不符合支付类别或审核规则" };
  }

  const { error: updateError } = await supabase
    .from("orders")
    .update({
      status: to,
      updated_by: actor.id,
    })
    .eq("id", order.id);

  if (updateError) return { ok: false, error: updateError.message };

  await writeAuditLog(supabase, {
    entityType: "order",
    entityId: order.id,
    action: "status_change",
    actor,
    fromValue: from,
    toValue: to,
    remark: "批量拒绝签收",
  });

  return { ok: true };
}

type ShipperSnapshot = {
  id: string;
  name: string;
  phone: string | null;
  province: string | null;
  city: string | null;
  district: string | null;
  address: string | null;
  address_info: string | null;
  consignor_flag: string | null;
  consignor_name: string | null;
  consignor_phone: string | null;
};

/** COD 待发货 → 已发货 */
async function applyCodShip(
  supabase: ServiceClient,
  order: {
    id: string;
    status: string;
    payment_type: string;
    review_status: string;
    product_id?: string | null;
  },
  actor: Actor,
  input: {
    shipping_order_no: string;
    /** 优先使用；为空时按商品所属人自动填充 */
    owner_member?: string;
    /** 预解析的商品所属人映射，避免批量发货重复查询 */
    productOwnerLabels?: Map<string, string>;
    shipper: ShipperSnapshot;
  },
  options?: { skipAudit?: boolean },
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (order.payment_type !== "cod") {
    return { ok: false, error: "非货到付款订单不可 COD 发货" };
  }
  if (order.status !== "awaiting_shipment") {
    return { ok: false, error: "仅待发货订单可发货" };
  }
  if (order.review_status !== "approved") {
    return { ok: false, error: "订单审核未通过，无法发货" };
  }

  const shippingOrderNo = input.shipping_order_no.trim();
  if (!shippingOrderNo) {
    return { ok: false, error: "发货前请填写运单号" };
  }

  let ownerMember =
    typeof input.owner_member === "string" ? input.owner_member.trim() : "";
  if (!ownerMember) {
    const productId =
      typeof order.product_id === "string" ? order.product_id : "";
    if (productId) {
      const cached = input.productOwnerLabels?.get(productId);
      if (cached) {
        ownerMember = cached;
      } else {
        const labels = await mapProductOwnerMemberLabels(supabase, [
          productId,
        ]);
        ownerMember = labels.get(productId) ?? "";
      }
    }
  }
  if (!ownerMember) {
    return {
      ok: false,
      error: "发货前请确认商品已设置所属人（归属成员按商品所属人写入）",
    };
  }

  const from = order.status as OrderStatus;
  const to: OrderStatus = "cod_shipped";
  if (!canTransitionOrder(from, to)) {
    return { ok: false, error: `不允许从「${from}」变更为「${to}」` };
  }
  if (
    !canAdvanceCodOrder(
      order.payment_type as PaymentType,
      order.review_status as ReviewStatus,
      to,
    )
  ) {
    return { ok: false, error: "状态变更不符合支付类别或审核规则" };
  }

  const shipper = input.shipper;
  const { error: updateError } = await supabase
    .from("orders")
    .update({
      status: to,
      updated_by: actor.id,
      shipping_order_no: shippingOrderNo,
      owner_member: ownerMember,
      shipper_id: shipper.id,
      shipper_name: shipper.name,
      shipper_phone: shipper.phone,
      shipper_province: shipper.province,
      shipper_city: shipper.city,
      shipper_district: shipper.district,
      shipper_address: shipper.address,
      shipper_address_info: shipper.address_info,
      consignor_flag: shipper.consignor_flag,
      consignor_name: shipper.consignor_name,
      consignor_phone: shipper.consignor_phone,
    })
    .eq("id", order.id);

  if (updateError) return { ok: false, error: updateError.message };

  if (!options?.skipAudit) {
    await writeAuditLog(supabase, {
      entityType: "order",
      entityId: order.id,
      action: "status_change",
      actor,
      fromValue: from,
      toValue: to,
      remark: `批量发货；运单号：${shippingOrderNo}；归属成员：${ownerMember}；寄件人：${shipper.name}`,
    });
  }

  return { ok: true };
}

const BATCH_CONCURRENCY = 15;

type BatchOrderRow = {
  id: string;
  status: string;
  payment_type: string;
  review_status: string;
  product_id: string | null;
};

type BatchAccessOrder = Pick<BatchOrderRow, "id" | "product_id">;

type BatchOutcome = {
  succeeded: string[];
  failed: Array<{ id: string; error: string }>;
};

async function runParallel<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < items.length; i += concurrency) {
    await Promise.all(items.slice(i, i + concurrency).map(fn));
  }
}

function auditStatusChange(
  actor: Actor,
  orderId: string,
  fromValue: string,
  toValue: string,
  remark?: string | null,
): WriteAuditInput {
  return {
    entityType: "order",
    entityId: orderId,
    action: "status_change",
    actor,
    fromValue,
    toValue,
    remark: remark ?? null,
  };
}

function auditReviewChange(
  actor: Actor,
  orderId: string,
  fromValue: string,
  toValue: string,
  remark?: string | null,
): WriteAuditInput {
  return {
    entityType: "order",
    entityId: orderId,
    action: "review",
    actor,
    fromValue,
    toValue,
    remark: remark ?? null,
  };
}

async function bulkUpdateOrders(
  supabase: ServiceClient,
  ids: string[],
  patch: Record<string, unknown>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (ids.length === 0) return { ok: true };
  const { error } = await supabase.from("orders").update(patch).in("id", ids);
  if (error) return { ok: false, error: error.message };
  return { ok: true };
}

/** 批量推断无效前的履约状态 */
async function resolveStatusBeforeInvalidBatch(
  supabase: ServiceClient,
  orderIds: string[],
): Promise<Map<string, OrderStatus>> {
  const result = new Map<string, OrderStatus>();
  for (const id of orderIds) {
    result.set(id, "awaiting_review");
  }
  if (orderIds.length === 0) return result;

  const { data, error } = await supabase
    .from("audit_logs")
    .select("entity_id, from_value, created_at")
    .eq("entity_type", "order")
    .in("entity_id", orderIds)
    .eq("action", "status_change")
    .eq("to_value", "cancelled")
    .order("created_at", { ascending: false })
    .limit(Math.max(orderIds.length * 3, 50));

  if (error) {
    console.error("resolveStatusBeforeInvalidBatch failed:", error.message);
    return result;
  }

  for (const row of data ?? []) {
    const entityId = row.entity_id as string;
    if (result.get(entityId) !== "awaiting_review") continue;
    const from = row.from_value;
    if (
      typeof from === "string" &&
      REOPENABLE_STATUSES.has(from as OrderStatus)
    ) {
      result.set(entityId, from as OrderStatus);
    }
  }
  return result;
}

/** 批量推断上一步履约状态 */
async function resolvePreviousStatusBatch(
  supabase: ServiceClient,
  orders: Array<{ id: string; status: OrderStatus }>,
): Promise<Map<string, OrderStatus | null>> {
  const result = new Map<string, OrderStatus | null>();

  for (const order of orders) {
    if (!canRevertCodOrder("cod", order.status)) {
      result.set(order.id, null);
      continue;
    }
    result.set(order.id, COD_REVERT_FALLBACK[order.status] ?? null);
  }

  const cancelledIds = orders
    .filter((o) => o.status === "cancelled")
    .map((o) => o.id);
  if (cancelledIds.length > 0) {
    const cancelledMap = await resolveStatusBeforeInvalidBatch(
      supabase,
      cancelledIds,
    );
    for (const [id, status] of cancelledMap) {
      result.set(id, status);
    }
  }

  const revertibleIds = orders
    .filter((o) => canRevertCodOrder("cod", o.status) && o.status !== "cancelled")
    .map((o) => o.id);
  if (revertibleIds.length === 0) return result;

  const { data, error } = await supabase
    .from("audit_logs")
    .select("entity_id, from_value, to_value, created_at")
    .eq("entity_type", "order")
    .in("entity_id", revertibleIds)
    .eq("action", "status_change")
    .order("created_at", { ascending: false })
    .limit(Math.max(revertibleIds.length * 5, 100));

  if (error) {
    console.error("resolvePreviousStatusBatch failed:", error.message);
    return result;
  }

  const currentById = new Map(orders.map((o) => [o.id, o.status]));
  const resolved = new Set<string>();

  for (const row of data ?? []) {
    const entityId = row.entity_id as string;
    if (resolved.has(entityId)) continue;
    const currentStatus = currentById.get(entityId);
    if (!currentStatus || row.to_value !== currentStatus) continue;

    const from = row.from_value;
    if (
      typeof from === "string" &&
      isValidRevertTarget(currentStatus, from as OrderStatus)
    ) {
      result.set(entityId, from as OrderStatus);
      resolved.add(entityId);
    }
  }

  return result;
}

function partitionBatchOrders<T extends BatchAccessOrder>(
  ids: string[],
  byId: Map<string, T>,
  accessChecker: Awaited<ReturnType<typeof createOrderAccessChecker>>,
): {
  eligible: T[];
  outcome: BatchOutcome;
} {
  const outcome: BatchOutcome = { succeeded: [], failed: [] };
  const eligible: T[] = [];

  for (const id of ids) {
    const order = byId.get(id);
    if (!order) {
      outcome.failed.push({ id, error: "订单不存在" });
      continue;
    }
    const access = accessChecker.check(order);
    if (!access.ok) {
      outcome.failed.push({ id, error: access.error });
      continue;
    }
    eligible.push(order);
  }

  return { eligible, outcome };
}

function markBulkUpdateFailure(
  orders: BatchAccessOrder[],
  outcome: BatchOutcome,
  error: string,
): void {
  for (const order of orders) {
    outcome.failed.push({ id: order.id, error });
  }
}

export const ordersRoutes = new Hono<{
  Bindings: Env;
  Variables: Variables;
}>();

ordersRoutes.get("/", async (c) => {
  const page = parsePage(c.req.query("page"));
  const pageSize = parsePageSize(c.req.query("pageSize"));
  const status = c.req.query("status");
  const orderNo = c.req.query("order_no")?.trim();
  const orderNos = parseOrderNos(c.req.query("order_nos"));
  const customerPhone = phoneSearchDigits(c.req.query("customer_phone") ?? "");
  const customerPhones = parsePhones(c.req.query("customer_phones"));
  const shippingOrderNo = c.req.query("shipping_order_no")?.trim();
  const shippingOrderNos = parseOrderNos(c.req.query("shipping_order_nos"));
  const reviewStatus = c.req.query("review_status")?.trim();
  const paymentType = c.req.query("payment_type")?.trim();
  const dateFrom = c.req.query("date_from")?.trim();
  const dateTo = c.req.query("date_to")?.trim();
  const regionId = c.req.query("region_id")?.trim();
  const categoryId = c.req.query("category_id")?.trim();
  const productIds = parseCsvIds(c.req.query("product_ids"));
  const ownerMemberNames = parseCsvIds(c.req.query("owner_members"));
  if (ownerMemberNames.length > 0 && !canViewAllOrders(c)) {
    return c.json({ error: "仅管理员或主管可按员工筛选订单" }, 403);
  }
  const ownerMemberFilter = buildOwnerMemberFilter(ownerMemberNames);
  const sortRaw = c.req.query("sort")?.trim() ?? "created_at.desc";
  const sortAsc = sortRaw === "created_at.asc";
  const includeCounts = c.req.query("include_counts") === "1";

  const dateFromParsed = parseOptionalDateBound(dateFrom, "开始日期");
  if (!dateFromParsed.ok) {
    return c.json({ error: dateFromParsed.error }, 400);
  }
  const dateToParsed = parseOptionalDateBound(dateTo, "结束日期");
  if (!dateToParsed.ok) {
    return c.json({ error: dateToParsed.error }, 400);
  }
  if (
    dateFromParsed.iso &&
    dateToParsed.iso &&
    dateFromParsed.iso > dateToParsed.iso
  ) {
    return c.json({ error: "开始日期不能晚于结束日期" }, 400);
  }

  const dateFromIso = dateFromParsed.iso;
  const dateToIso = dateToParsed.iso;

  // 批量匹配只替换匹配字段，仍叠加当前 Tab 的 status / review_status；
  // 「全部订单」Tab 不带状态，因此仍能跨状态查看。
  const batchByOrderNo = orderNos.length > 0;
  const batchByPhone = !batchByOrderNo && customerPhones.length > 0;
  const batchByShipping =
    !batchByOrderNo && !batchByPhone && shippingOrderNos.length > 0;

  if (status && !isOrderStatus(status)) {
    return c.json({ error: `无效的订单状态：${status}` }, 400);
  }
  if (
    reviewStatus &&
    reviewStatus !== "not_required" &&
    reviewStatus !== "pending" &&
    reviewStatus !== "approved" &&
    reviewStatus !== "rejected"
  ) {
    return c.json({ error: `无效的审核状态：${reviewStatus}` }, 400);
  }

  const supabase = createServiceClient(c.env);
  const useProductInner = needsProductInnerJoin(regionId, categoryId);
  const listSelect: string = useProductInner
    ? ORDER_LIST_SELECT_PRODUCT_INNER
    : ORDER_LIST_SELECT;

  let filterProductIds: string[] | null | "empty";
  try {
    // 地区/分类不走超大 IN：下面用 products!inner 过滤
    filterProductIds = await resolveFilterProductIds(supabase, c, {
      productIds,
      regionId: regionId || undefined,
      categoryId: categoryId || undefined,
      expandRegion: false,
      expandCategory: false,
    });
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "权限校验失败" },
      500,
    );
  }

  const zeroCounts = (): Record<string, number> => {
    const next: Record<string, number> = { all: 0 };
    for (const tab of COD_ORDER_COUNT_TABS) next[tab.key] = 0;
    return next;
  };
  const emptyBatchSummary = () => {
    if (!includeCounts) return null;
    if (batchByOrderNo) {
      return { total: 0, missing_order_nos: orderNos };
    }
    if (batchByPhone) {
      return { total: 0, missing_phones: customerPhones };
    }
    if (batchByShipping) {
      return { total: 0, missing_shipping_order_nos: shippingOrderNos };
    }
    return null;
  };

  if (filterProductIds === "empty") {
    return c.json({
      data: [],
      total: 0,
      page,
      pageSize,
      ...(includeCounts
        ? { counts: zeroCounts(), counts_error: null, batch: emptyBatchSummary() }
        : {}),
    });
  }
  if (filterProductIds) {
    // PostgREST URL 过长保护：所属人商品过多时分批不现实，仍用 IN，但已去掉地区展开
    if (filterProductIds.length > 800) {
      return c.json(
        {
          error:
            "可访问商品过多，请再选具体商品或收窄权限后再查询订单",
        },
        400,
      );
    }
  }

  const productIdFilter = filterProductIds as string[] | null;

  /** 列表与计数共用同一套基础筛选，避免「数字 7、列表 6」 */
  const applyBaseFilters = (source: any) => {
    let query = source;
    if (productIdFilter) {
      query = query.in("product_id", productIdFilter);
    }
    if (ownerMemberFilter) {
      query = applyOwnerMemberFilter(query, ownerMemberFilter);
    }
    if (regionId === REGION_UNSET) {
      query = query.is("product.region_id", null);
    } else if (regionId) {
      query = query.eq("product.region_id", regionId);
    }
    if (categoryId === CATEGORY_UNSET) {
      query = query.is("product.category_id", null);
    } else if (categoryId) {
      query = query.eq("product.category_id", categoryId);
    }
    if (batchByOrderNo) {
      query = query.in("order_no", orderNos);
    } else if (batchByPhone) {
      const phoneFilter = phoneLookupOrFilter(customerPhones);
      if (phoneFilter) query = query.or(phoneFilter);
    } else if (batchByShipping) {
      query = query.in("shipping_order_no", shippingOrderNos);
    } else if (orderNo) {
      // 前缀匹配可走 order_no btree；中间模糊会全表扫描
      query = query.ilike("order_no", `${orderNo}%`);
    } else if (customerPhone) {
      const phoneFilter = phoneLookupOrFilter([customerPhone]);
      if (phoneFilter) query = query.or(phoneFilter);
    } else if (shippingOrderNo) {
      query = query.ilike("shipping_order_no", `${shippingOrderNo}%`);
    }
    if (paymentType === "cod" || paymentType === "non_cod") {
      query = query.eq("payment_type", paymentType);
    }
    if (dateFromIso) query = query.gte("created_at", dateFromIso);
    if (dateToIso) query = query.lte("created_at", dateToIso);
    return query;
  };

  let listQuery: any = supabase
    .from("orders")
    // exact：后台「共 N 条」需准确；estimated 依赖 PG 表统计，插入后长期滞后会冻在旧值
    .select(listSelect, { count: "exact" });
  listQuery = applyBaseFilters(listQuery);
  if (status) listQuery = listQuery.eq("status", status);
  if (reviewStatus) listQuery = listQuery.eq("review_status", reviewStatus);
  listQuery = listQuery
    .order("created_at", { ascending: sortAsc })
    .order("id", { ascending: sortAsc })
    .range((page - 1) * pageSize, page * pageSize - 1);

  const countsPromise: Promise<{
    counts: Record<string, number> | null;
    error: string | null;
  }> = includeCounts
    ? (async () => {
        const countSelect = useProductInner
          ? "id, product:products!orders_product_id_fkey!inner(region_id, category_id)"
          : "id";
        const countOne = async (predicate?: {
          status?: OrderStatus;
          reviewStatus?: ReviewStatus;
        }) => {
          let query: any = supabase
            .from("orders")
            .select(countSelect, { count: "exact" })
            .limit(1);
          query = applyBaseFilters(query);
          if (predicate?.status) query = query.eq("status", predicate.status);
          if (predicate?.reviewStatus) {
            query = query.eq("review_status", predicate.reviewStatus);
          }
          const { count: nextCount, error: countError } = await query;
          if (countError) throw new Error(countError.message);
          return nextCount ?? 0;
        };
        try {
          const [allCount, ...tabCounts] = await Promise.all([
            countOne(),
            ...COD_ORDER_COUNT_TABS.map((tab) => countOne(tab)),
          ]);
          const next: Record<string, number> = { all: allCount };
          COD_ORDER_COUNT_TABS.forEach((tab, index) => {
            next[tab.key] = tabCounts[index] ?? 0;
          });
          return { counts: next, error: null };
        } catch (e) {
          return {
            counts: null,
            error: e instanceof Error ? e.message : "状态计数失败",
          };
        }
      })()
    : Promise.resolve({ counts: null, error: null });

  const [listResult, countResult] = await Promise.all([
    listQuery,
    countsPromise,
  ]);
  const { data, error, count } = listResult;

  let batchSummary: {
    total: number;
    matched_all?: number;
    query_count?: number;
    missing_order_nos?: string[];
    missing_phones?: string[];
    missing_shipping_order_nos?: string[];
    truncated?: boolean;
  } | null = null;
  if (
    includeCounts &&
    (batchByOrderNo || batchByPhone || batchByShipping)
  ) {
    // total 取当前 Tab（status/review_status）下的命中数，与列表「共 N 条」一致；
    // matched_all 为忽略 Tab 状态的命中数，用于解释「提交 149 个、本 Tab 只有 55 笔」
    const scopedTotal = count ?? 0;
    const matchedAll = countResult.counts?.all;
    const queryCount = batchByOrderNo
      ? orderNos.length
      : batchByPhone
        ? customerPhones.length
        : shippingOrderNos.length;
    const field = batchByOrderNo
      ? "order_no"
      : batchByPhone
        ? "customer_phone"
        : "shipping_order_no";
    const batchSelect = useProductInner
      ? `${field}, product:products!orders_product_id_fkey!inner(region_id, category_id)`
      : field;
    let batchQuery: any = supabase
      .from("orders")
      .select(batchSelect)
      .limit(1000);
    batchQuery = applyBaseFilters(batchQuery);
    const { data: batchData, error: batchError } = await batchQuery;
    if (!batchError) {
      const values = ((batchData ?? []) as Array<Record<string, unknown>>)
        .map((row) => (typeof row[field] === "string" ? row[field].trim() : ""))
        .filter(Boolean);
      if (values.length >= 1000) {
        batchSummary = {
          total: scopedTotal,
          matched_all: matchedAll,
          query_count: queryCount,
          truncated: true,
        };
      } else if (batchByOrderNo) {
        const found = new Set(values);
        batchSummary = {
          total: scopedTotal,
          matched_all: matchedAll,
          query_count: queryCount,
          missing_order_nos: orderNos.filter((no) => !found.has(no)),
        };
      } else if (batchByShipping) {
        const found = new Set(values);
        batchSummary = {
          total: scopedTotal,
          matched_all: matchedAll,
          query_count: queryCount,
          missing_shipping_order_nos: shippingOrderNos.filter(
            (no) => !found.has(no),
          ),
        };
      } else {
        const foundPhones = values.map((value) => phoneSearchDigits(value));
        batchSummary = {
          total: scopedTotal,
          matched_all: matchedAll,
          query_count: queryCount,
          missing_phones: customerPhones.filter(
            (phone) =>
              !foundPhones.some(
                (found) => found === phone || found.startsWith(phone),
              ),
          ),
        };
      }
    }
  }

  if (error) {
    // 页码超出结果集（筛选变少、批量处理后仍停在高页等）→ 回落到第 1 页，避免把 PGRST103 当 500
    if (isPostgrestRangeNotSatisfiable(error)) {
      return c.json({
        data: [],
        total: 0,
        page: 1,
        pageSize,
        ...(includeCounts
          ? {
              counts: countResult.counts,
              counts_error: countResult.error,
              batch: batchSummary,
            }
          : {}),
      });
    }
    return c.json({ error: error.message }, 500);
  }

  const dataRows = (data ?? []) as unknown as Array<Record<string, unknown>>;
  const filled = await persistOrderOwnerMembers(supabase, dataRows);
  const manageable = await listAccessibleProductIds(supabase, c);
  const manageableSet =
    manageable === "all" ? null : new Set(manageable);
  const giftLookup = await buildGiftPkgLookup(
    supabase,
    dataRows
      .map((row) =>
        typeof row.product_id === "string" ? row.product_id : "",
      )
      .filter(Boolean),
  );
  const dataOut = dataRows.map((row) => {
    const flat = flattenOrderListRow(row as OrderListEmbedRow);
    const id = typeof flat.id === "string" ? flat.id : "";
    const fromProduct = id ? filled.get(id) : "";
    const stored =
      typeof flat.owner_member === "string" ? flat.owner_member.trim() : "";
    const productId =
      typeof flat.product_id === "string" ? flat.product_id : "";
    return {
      ...flat,
      gift_snapshot: withResolvedGiftPkgCount(
        flat.gift_snapshot,
        giftLookup(productId),
      ),
      owner_member: fromProduct || stored || null,
      can_edit:
        manageableSet === null ||
        (productId !== "" && manageableSet.has(productId)),
    };
  });

  return c.json({
    data: dataOut,
    total: count ?? 0,
    page,
    pageSize,
    ...(includeCounts
      ? {
          counts: countResult.counts,
          counts_error: countResult.error,
          batch: batchSummary,
        }
      : {}),
  });
});

const COD_STATS_SELECT =
  "id, status, total_amount, created_at, product:products!orders_product_id_fkey!inner(region_id, category_id)";
const DAY_MS = 86_400_000;

type LocalYmd = { y: number; m: number; d: number };

/** 将 UTC 时间戳转为客户端本地日历分量（offset 与 Date#getTimezoneOffset 同义） */
function localYmdFromUtcMs(utcMs: number, tzOffsetMinutes: number): LocalYmd {
  const local = new Date(utcMs - tzOffsetMinutes * 60_000);
  return {
    y: local.getUTCFullYear(),
    m: local.getUTCMonth() + 1,
    d: local.getUTCDate(),
  };
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function formatYmd(parts: LocalYmd): string {
  return `${parts.y}-${pad2(parts.m)}-${pad2(parts.d)}`;
}

function ymdToUtcMs(parts: LocalYmd, tzOffsetMinutes: number): number {
  // 本地 00:00 → UTC：utc = local + offsetMinutes
  return Date.UTC(parts.y, parts.m - 1, parts.d) + tzOffsetMinutes * 60_000;
}

function addLocalDays(parts: LocalYmd, days: number): LocalYmd {
  const utc = Date.UTC(parts.y, parts.m - 1, parts.d + days);
  const d = new Date(utc);
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
  };
}

/** 本地周一（ISO 周一起） */
function startOfLocalWeek(parts: LocalYmd): LocalYmd {
  const dow = new Date(Date.UTC(parts.y, parts.m - 1, parts.d)).getUTCDay(); // 0=Sun
  const delta = dow === 0 ? -6 : 1 - dow;
  return addLocalDays(parts, delta);
}

function startOfLocalMonth(parts: LocalYmd): LocalYmd {
  return { y: parts.y, m: parts.m, d: 1 };
}

function addLocalMonths(parts: LocalYmd, months: number): LocalYmd {
  const utc = Date.UTC(parts.y, parts.m - 1 + months, 1);
  const d = new Date(utc);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: 1 };
}

function monthDiffInclusive(from: LocalYmd, to: LocalYmd): number {
  return (to.y - from.y) * 12 + (to.m - from.m) + 1;
}

function bucketKeyForOrder(
  createdAtIso: string,
  granularity: CodStatsGranularity,
  tzOffsetMinutes: number,
): string {
  const parts = localYmdFromUtcMs(
    new Date(createdAtIso).getTime(),
    tzOffsetMinutes,
  );
  if (granularity === "day") return formatYmd(parts);
  if (granularity === "week") return formatYmd(startOfLocalWeek(parts));
  return `${parts.y}-${pad2(parts.m)}`;
}

function buildEmptyBuckets(
  dateFromIso: string,
  dateToIso: string,
  granularity: CodStatsGranularity,
  tzOffsetMinutes: number,
): CodStatsSeriesPoint[] {
  const fromParts = localYmdFromUtcMs(
    new Date(dateFromIso).getTime(),
    tzOffsetMinutes,
  );
  const toParts = localYmdFromUtcMs(
    new Date(dateToIso).getTime(),
    tzOffsetMinutes,
  );
  const series: CodStatsSeriesPoint[] = [];

  if (granularity === "day") {
    let cur = fromParts;
    const endKey = formatYmd(toParts);
    for (let i = 0; i < 40; i++) {
      const key = formatYmd(cur);
      series.push({
        bucket: key,
        label: `${pad2(cur.m)}-${pad2(cur.d)}`,
        order_count: 0,
        invalid_count: 0,
        refused_count: 0,
        sales_amount: 0,
        confirmed_amount: 0,
        signed_amount: 0,
      });
      if (key === endKey) break;
      cur = addLocalDays(cur, 1);
    }
    return series;
  }

  if (granularity === "week") {
    let cur = startOfLocalWeek(fromParts);
    const endWeek = startOfLocalWeek(toParts);
    const endKey = formatYmd(endWeek);
    for (let i = 0; i < 60; i++) {
      const key = formatYmd(cur);
      const weekEnd = addLocalDays(cur, 6);
      series.push({
        bucket: key,
        label: `${pad2(cur.m)}-${pad2(cur.d)}~${pad2(weekEnd.m)}-${pad2(weekEnd.d)}`,
        order_count: 0,
        invalid_count: 0,
        refused_count: 0,
        sales_amount: 0,
        confirmed_amount: 0,
        signed_amount: 0,
      });
      if (key === endKey) break;
      cur = addLocalDays(cur, 7);
    }
    return series;
  }

  let cur = startOfLocalMonth(fromParts);
  const endMonth = startOfLocalMonth(toParts);
  const endKey = `${endMonth.y}-${pad2(endMonth.m)}`;
  for (let i = 0; i < 16; i++) {
    const key = `${cur.y}-${pad2(cur.m)}`;
    series.push({
      bucket: key,
      label: key,
      order_count: 0,
      invalid_count: 0,
      refused_count: 0,
      sales_amount: 0,
      confirmed_amount: 0,
      signed_amount: 0,
    });
    if (key === endKey) break;
    cur = addLocalMonths(cur, 1);
  }
  return series;
}

function validateCodStatsRange(
  dateFromIso: string,
  dateToIso: string,
  granularity: CodStatsGranularity,
  tzOffsetMinutes: number,
): string | null {
  const fromMs = new Date(dateFromIso).getTime();
  const toMs = new Date(dateToIso).getTime();
  if (!(fromMs <= toMs)) return "开始日期不能晚于结束日期";

  const fromParts = localYmdFromUtcMs(fromMs, tzOffsetMinutes);
  const toParts = localYmdFromUtcMs(toMs, tzOffsetMinutes);

  if (granularity === "day") {
    const start = ymdToUtcMs(fromParts, tzOffsetMinutes);
    const end = ymdToUtcMs(toParts, tzOffsetMinutes);
    const days = Math.floor((end - start) / DAY_MS) + 1;
    if (days > 31) return "按日统计日期跨度不得超过 31 天";
    return null;
  }

  if (granularity === "week") {
    const nowParts = localYmdFromUtcMs(Date.now(), tzOffsetMinutes);
    const yearAgo = addLocalDays(nowParts, -365);
    if (formatYmd(fromParts) < formatYmd(yearAgo)) {
      return "按周统计仅支持近一年内的数据";
    }
    if (formatYmd(toParts) > formatYmd(nowParts)) {
      // 允许选到今天结束；不强制报错，前端默认不会超过今天
    }
    const start = ymdToUtcMs(fromParts, tzOffsetMinutes);
    const end = ymdToUtcMs(toParts, tzOffsetMinutes);
    if (end - start > 366 * DAY_MS) {
      return "按周统计日期跨度不得超过一年";
    }
    return null;
  }

  // month
  if (monthDiffInclusive(fromParts, toParts) > 12) {
    return "按月统计日期跨度不得超过 12 个月";
  }
  return null;
}

function asMoney(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function emptyPeriodSnapshot(
  key: string,
  label: string,
): CodStatsPeriodSnapshot {
  return {
    key,
    label,
    total_count: 0,
    order_count: 0,
    sales_amount: 0,
    confirmed_amount: 0,
    signed_amount: 0,
    invalid_count: 0,
    refused_count: 0,
    refused_amount: 0,
    confirmed_count: 0,
    signed_count: 0,
    confirm_rate: null,
    signed_rate: null,
  };
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

/** 比率百分比，保留 1 位小数；总数为 0 时返回 null */
function ratePct(count: number, total: number): number | null {
  if (total <= 0) return null;
  return Math.round((count / total) * 1000) / 10;
}

/** (current - previous) / previous * 100；上一为 0 时当前>0 返回 null */
function changePct(current: number, previous: number): number | null {
  if (previous === 0) return current === 0 ? 0 : null;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

function rateDelta(
  current: number | null,
  previous: number | null,
): number | null {
  if (current == null || previous == null) return null;
  return Math.round((current - previous) * 10) / 10;
}

/** 签收率分母包含已发货、已签收和拒收订单。 */
function isShippedStatus(status: string): boolean {
  return status === "cod_shipped" || status === "cod_completed";
}

function isSignedStatus(status: string): boolean {
  return status === "cod_completed";
}

function finalizePeriodSnapshot(
  snap: CodStatsPeriodSnapshot,
): CodStatsPeriodSnapshot {
  return {
    ...snap,
    sales_amount: roundMoney(snap.sales_amount),
    confirmed_amount: roundMoney(snap.confirmed_amount),
    signed_amount: roundMoney(snap.signed_amount),
    refused_amount: roundMoney(snap.refused_amount),
    confirm_rate: ratePct(snap.total_count - snap.invalid_count, snap.total_count),
    signed_rate: ratePct(
      snap.signed_count,
      snap.confirmed_count + snap.refused_count,
    ),
  };
}

function buildPeriodCompare(
  kind: CodStatsGranularity,
  currentTitle: string,
  previousTitle: string,
  current: CodStatsPeriodSnapshot,
  previous: CodStatsPeriodSnapshot,
): CodStatsPeriodCompare {
  const cur = finalizePeriodSnapshot(current);
  const prev = finalizePeriodSnapshot(previous);
  return {
    kind,
    current_title: currentTitle,
    previous_title: previousTitle,
    current: cur,
    previous: prev,
    order_count_delta: cur.order_count - prev.order_count,
    order_count_change_pct: changePct(cur.order_count, prev.order_count),
    sales_amount_delta: roundMoney(cur.sales_amount - prev.sales_amount),
    sales_amount_change_pct: changePct(cur.sales_amount, prev.sales_amount),
    confirmed_amount_delta: roundMoney(cur.confirmed_amount - prev.confirmed_amount),
    confirmed_amount_change_pct: changePct(cur.confirmed_amount, prev.confirmed_amount),
    signed_amount_delta: roundMoney(cur.signed_amount - prev.signed_amount),
    signed_amount_change_pct: changePct(cur.signed_amount, prev.signed_amount),
    invalid_count_delta: cur.invalid_count - prev.invalid_count,
    refused_amount_delta: roundMoney(cur.refused_amount - prev.refused_amount),
    refused_count_delta: cur.refused_count - prev.refused_count,
    confirm_rate_delta: rateDelta(cur.confirm_rate, prev.confirm_rate),
    signed_rate_delta: rateDelta(cur.signed_rate, prev.signed_rate),
  };
}

type PeriodComparePlan = {
  kind: CodStatsGranularity;
  currentTitle: string;
  previousTitle: string;
  currentKey: string;
  previousKey: string;
  currentLabel: string;
  previousLabel: string;
  /** 扩展查询下界（含上一周期起点） */
  extendFromIso: string;
  /** 扩展查询上界（含当前周期终点） */
  extendToIso: string;
  matchKey: (createdMs: number, tzOffsetMinutes: number) => string;
};

function buildPeriodComparePlan(
  granularity: CodStatsGranularity,
  nowParts: LocalYmd,
  tzOffsetMinutes: number,
): PeriodComparePlan {
  if (granularity === "day") {
    const todayKey = formatYmd(nowParts);
    const yesterdayParts = addLocalDays(nowParts, -1);
    const yesterdayKey = formatYmd(yesterdayParts);
    return {
      kind: "day",
      currentTitle: "今日",
      previousTitle: "昨日",
      currentKey: todayKey,
      previousKey: yesterdayKey,
      currentLabel: todayKey,
      previousLabel: yesterdayKey,
      extendFromIso: new Date(
        ymdToUtcMs(yesterdayParts, tzOffsetMinutes),
      ).toISOString(),
      extendToIso: new Date(
        ymdToUtcMs(addLocalDays(nowParts, 1), tzOffsetMinutes) - 1,
      ).toISOString(),
      matchKey: (createdMs, tz) => formatYmd(localYmdFromUtcMs(createdMs, tz)),
    };
  }

  if (granularity === "week") {
    const thisMonday = startOfLocalWeek(nowParts);
    const lastMonday = addLocalDays(thisMonday, -7);
    const thisSunday = addLocalDays(thisMonday, 6);
    const lastSunday = addLocalDays(lastMonday, 6);
    const currentKey = formatYmd(thisMonday);
    const previousKey = formatYmd(lastMonday);
    const fmtRange = (a: LocalYmd, b: LocalYmd) =>
      `${pad2(a.m)}-${pad2(a.d)}~${pad2(b.m)}-${pad2(b.d)}`;
    return {
      kind: "week",
      currentTitle: "本周",
      previousTitle: "上周",
      currentKey,
      previousKey,
      currentLabel: fmtRange(thisMonday, thisSunday),
      previousLabel: fmtRange(lastMonday, lastSunday),
      extendFromIso: new Date(
        ymdToUtcMs(lastMonday, tzOffsetMinutes),
      ).toISOString(),
      extendToIso: new Date(
        ymdToUtcMs(addLocalDays(thisSunday, 1), tzOffsetMinutes) - 1,
      ).toISOString(),
      matchKey: (createdMs, tz) =>
        formatYmd(startOfLocalWeek(localYmdFromUtcMs(createdMs, tz))),
    };
  }

  // month
  const thisMonth = startOfLocalMonth(nowParts);
  const lastMonth = addLocalMonths(thisMonth, -1);
  const currentKey = `${thisMonth.y}-${pad2(thisMonth.m)}`;
  const previousKey = `${lastMonth.y}-${pad2(lastMonth.m)}`;
  const nextMonthStart = addLocalMonths(thisMonth, 1);
  return {
    kind: "month",
    currentTitle: "本月",
    previousTitle: "上月",
    currentKey,
    previousKey,
    currentLabel: currentKey,
    previousLabel: previousKey,
    extendFromIso: new Date(
      ymdToUtcMs(lastMonth, tzOffsetMinutes),
    ).toISOString(),
    extendToIso: new Date(
      ymdToUtcMs(nextMonthStart, tzOffsetMinutes) - 1,
    ).toISOString(),
    matchKey: (createdMs, tz) => {
      const p = localYmdFromUtcMs(createdMs, tz);
      return `${p.y}-${pad2(p.m)}`;
    },
  };
}

/**
 * COD 订单统计：按创建时间分桶折线数据 + 区间汇总。
 * 无效订单（cancelled）与拒绝签收（cod_refused）不计入有效订单数 / 销售额，
 * 但分别计入 invalid_count 与 refused_amount，并计入 total_count。
 * 确认率 =（全部订单 - 无效订单）/ 全部订单；签收率 = 已签收 /（已发货 + 已签收 + 拒收）。
 * 额外返回当前周期 vs 上一周期对比（日/周/月）。
 */
ordersRoutes.get("/cod-stats", async (c) => {
  const granularityRaw = c.req.query("granularity")?.trim() || "day";
  if (!isCodStatsGranularity(granularityRaw)) {
    return c.json({ error: "无效的统计粒度，仅支持 day / week / month" }, 400);
  }
  const granularity = granularityRaw as CodStatsGranularity;

  const dateFromParsed = parseOptionalDateBound(
    c.req.query("date_from"),
    "开始日期",
  );
  if (!dateFromParsed.ok) return c.json({ error: dateFromParsed.error }, 400);
  const dateToParsed = parseOptionalDateBound(c.req.query("date_to"), "结束日期");
  if (!dateToParsed.ok) return c.json({ error: dateToParsed.error }, 400);
  if (!dateFromParsed.iso || !dateToParsed.iso) {
    return c.json({ error: "请提供开始与结束日期" }, 400);
  }

  const tzRaw = c.req.query("tz_offset")?.trim() ?? "0";
  const tzOffsetMinutes = Number(tzRaw);
  if (
    !Number.isFinite(tzOffsetMinutes) ||
    Math.abs(tzOffsetMinutes) > 14 * 60
  ) {
    return c.json({ error: "时区偏移无效" }, 400);
  }

  const rangeError = validateCodStatsRange(
    dateFromParsed.iso,
    dateToParsed.iso,
    granularity,
    tzOffsetMinutes,
  );
  if (rangeError) return c.json({ error: rangeError }, 400);

  const regionId = c.req.query("region_id")?.trim();
  if (!regionId) {
    return c.json({ error: "请先选择地区" }, 400);
  }
  const categoryId = c.req.query("category_id")?.trim();

  const productIds = parseCsvIds(c.req.query("product_ids"));
  const ownerMemberNames = parseCsvIds(c.req.query("owner_members"));
  if (ownerMemberNames.length > 0 && !canViewAllOrders(c)) {
    return c.json({ error: "仅管理员或主管可按员工筛选统计" }, 403);
  }
  const ownerMemberFilter = buildOwnerMemberFilter(ownerMemberNames);
  const supabase = createServiceClient(c.env);

  let filterProductIds: string[] | null | "empty";
  try {
    filterProductIds = await resolveFilterProductIds(supabase, c, {
      productIds,
      regionId,
      categoryId: categoryId || undefined,
      expandRegion: false,
      expandCategory: false,
    });
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "权限校验失败" },
      500,
    );
  }

  const nowParts = localYmdFromUtcMs(Date.now(), tzOffsetMinutes);
  const periodPlan = buildPeriodComparePlan(
    granularity,
    nowParts,
    tzOffsetMinutes,
  );
  const currentSnap = emptyPeriodSnapshot(
    periodPlan.currentKey,
    periodPlan.currentLabel,
  );
  const previousSnap = emptyPeriodSnapshot(
    periodPlan.previousKey,
    periodPlan.previousLabel,
  );

  // 查询窗口覆盖当前+上一周期，保证对比块有数；折线/汇总仍按用户筛选区间
  let queryFromIso = dateFromParsed.iso!;
  let queryToIso = dateToParsed.iso!;
  if (periodPlan.extendFromIso < queryFromIso) {
    queryFromIso = periodPlan.extendFromIso;
  }
  if (periodPlan.extendToIso > queryToIso) {
    queryToIso = periodPlan.extendToIso;
  }

  const buildCompare = () =>
    buildPeriodCompare(
      periodPlan.kind,
      periodPlan.currentTitle,
      periodPlan.previousTitle,
      currentSnap,
      previousSnap,
    );

  const emptyResponse = (): CodOrderStatsResponse => ({
    granularity,
    date_from: dateFromParsed.iso!,
    date_to: dateToParsed.iso!,
    summary: {
      total_count: 0,
      order_count: 0,
      sales_amount: 0,
      confirmed_amount: 0,
      signed_amount: 0,
      invalid_count: 0,
      refused_count: 0,
      refused_amount: 0,
      confirmed_count: 0,
      signed_count: 0,
      confirm_rate: null,
      signed_rate: null,
    },
    series: buildEmptyBuckets(
      dateFromParsed.iso!,
      dateToParsed.iso!,
      granularity,
      tzOffsetMinutes,
    ),
    period_compare: buildCompare(),
  });

  if (filterProductIds === "empty") {
    return c.json(emptyResponse());
  }
  if (filterProductIds && filterProductIds.length > 800) {
    return c.json(
      {
        error: "可访问商品过多，请再选具体商品或收窄权限后再查询统计",
      },
      400,
    );
  }

  const series = buildEmptyBuckets(
    dateFromParsed.iso!,
    dateToParsed.iso!,
    granularity,
    tzOffsetMinutes,
  );
  const seriesMap = new Map(series.map((p) => [p.bucket, p]));
  const rangeFromMs = new Date(dateFromParsed.iso!).getTime();
  const rangeToMs = new Date(dateToParsed.iso!).getTime();

  let totalCount = 0;
  let orderCount = 0;
  let salesAmount = 0;
  let confirmedAmount = 0;
  let signedAmount = 0;
  let invalidCount = 0;
  let refusedCount = 0;
  let refusedAmount = 0;
  let shippedCount = 0;
  let signedCount = 0;

  let from = 0;
  for (;;) {
    let query: any = supabase
      .from("orders")
      .select(COD_STATS_SELECT)
      .eq("payment_type", "cod")
      .gte("created_at", queryFromIso)
      .lte("created_at", queryToIso)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + EXPORT_FETCH_PAGE - 1);

    if (filterProductIds) {
      query = query.in("product_id", filterProductIds);
    }
    if (ownerMemberFilter) {
      query = applyOwnerMemberFilter(query, ownerMemberFilter);
    }
    if (regionId === REGION_UNSET) {
      query = query.is("product.region_id", null);
    } else {
      query = query.eq("product.region_id", regionId);
    }
    if (categoryId === CATEGORY_UNSET) {
      query = query.is("product.category_id", null);
    } else if (categoryId) {
      query = query.eq("product.category_id", categoryId);
    }

    const { data, error } = await query;
    if (error) {
      if (isPostgrestRangeNotSatisfiable(error)) break;
      return c.json({ error: error.message }, 500);
    }
    const rows = (data ?? []) as Array<{
      id: string;
      status: string;
      total_amount: unknown;
      created_at: string;
    }>;
    if (rows.length === 0) break;

    for (const row of rows) {
      const amount = asMoney(row.total_amount);
      const status = row.status;
      const createdMs = new Date(row.created_at).getTime();
      const inSelectedRange =
        createdMs >= rangeFromMs && createdMs <= rangeToMs;
      const periodKey = periodPlan.matchKey(createdMs, tzOffsetMinutes);
      const periodTarget =
        periodKey === periodPlan.currentKey
          ? currentSnap
          : periodKey === periodPlan.previousKey
            ? previousSnap
            : null;
      const shipped = isShippedStatus(status);
      const signed = isSignedStatus(status);

      if (inSelectedRange) {
        // 订单数口径：全部订单（含无效、拒收），与确认率分母、卡片口径一致
        totalCount += 1;
        orderCount += 1;
        if (shipped) shippedCount += 1;
        if (signed) signedCount += 1;
        if (status !== "cancelled") confirmedAmount += amount;
        if (signed) signedAmount += amount;

        const key = bucketKeyForOrder(
          row.created_at,
          granularity,
          tzOffsetMinutes,
        );
        const point = seriesMap.get(key);
        if (point) point.order_count += 1;

        if (status === "cancelled") {
          invalidCount += 1;
          if (point) point.invalid_count += 1;
        } else if (status === "cod_refused") {
          refusedCount += 1;
          refusedAmount += amount;
          if (point) point.refused_count += 1;
        } else {
          salesAmount += amount;
          if (point) point.sales_amount += amount;
        }
        if (status !== "cancelled") {
          if (point) point.confirmed_amount += amount;
        }
        if (signed && point) point.signed_amount += amount;
      }

      if (periodTarget) {
        periodTarget.total_count += 1;
        periodTarget.order_count += 1;
        if (shipped) periodTarget.confirmed_count += 1;
        if (signed) periodTarget.signed_count += 1;
        if (status !== "cancelled") periodTarget.confirmed_amount += amount;
        if (signed) periodTarget.signed_amount += amount;
        if (status === "cancelled") {
          periodTarget.invalid_count += 1;
        } else if (status === "cod_refused") {
          periodTarget.refused_count += 1;
          periodTarget.refused_amount += amount;
        } else {
          periodTarget.sales_amount += amount;
        }
      }
    }

    if (rows.length < EXPORT_FETCH_PAGE) break;
    from += EXPORT_FETCH_PAGE;
  }

  const response: CodOrderStatsResponse = {
    granularity,
    date_from: dateFromParsed.iso!,
    date_to: dateToParsed.iso!,
    summary: {
      total_count: totalCount,
      order_count: orderCount,
      sales_amount: roundMoney(salesAmount),
      confirmed_amount: roundMoney(confirmedAmount),
      signed_amount: roundMoney(signedAmount),
      invalid_count: invalidCount,
      refused_count: refusedCount,
      refused_amount: roundMoney(refusedAmount),
      confirmed_count: shippedCount,
      signed_count: signedCount,
      confirm_rate: ratePct(totalCount - invalidCount, totalCount),
      signed_rate: ratePct(signedCount, shippedCount + refusedCount),
    },
    series: series.map((p) => ({
      ...p,
      sales_amount: roundMoney(p.sales_amount),
      confirmed_amount: roundMoney(p.confirmed_amount),
      signed_amount: roundMoney(p.signed_amount),
    })),
    period_compare: buildCompare(),
  };
  return c.json(response);
});

/** 财务导出筛选项：有权限的商品 +（管理员）已出现的归属成员 */
/**
 * 员工（归属成员）筛选项。
 * owner_member 是「张三、李四」拼接标签，这里拆成单个姓名去重；
 * 非超管只返回自己的姓名，避免越权挑选他人。
 */
ordersRoutes.get("/owner-member-options", async (c) => {
  if (!canViewAllOrders(c)) {
    const own = c.get("userName")?.trim();
    return c.json({ owner_members: own ? [own] : [] });
  }

  const supabase = createServiceClient(c.env);
  const { data, error } = await supabase
    .from("orders")
    .select("owner_member")
    .eq("payment_type", "cod")
    .not("owner_member", "is", null)
    .neq("owner_member", "")
    .limit(5000);
  if (error) return c.json({ error: error.message }, 500);

  const names = new Set<string>();
  for (const row of (data ?? []) as Array<{ owner_member: string | null }>) {
    const raw = typeof row.owner_member === "string" ? row.owner_member : "";
    for (const part of raw.split("、")) {
      const name = part.trim();
      if (name) names.add(name);
    }
  }

  return c.json({
    owner_members: [...names].sort((a, b) => a.localeCompare(b, "zh-CN")),
  });
});

ordersRoutes.get("/finance-export/meta", async (c) => {
  const statusRaw = c.req.query("status")?.trim() ?? "";
  const status = (ORDER_STATUSES as readonly string[]).includes(statusRaw)
    ? statusRaw
    : "";
  const regionId = c.req.query("region_id")?.trim();
  const categoryId = c.req.query("category_id")?.trim();

  const supabase = createServiceClient(c.env);

  let productQuery = supabase
    .from("products")
    .select("id, name")
    .neq("status", "off_sale")
    .order("name", { ascending: true })
    .limit(2000);

  try {
    const scoped = await scopeProductsByOwner(productQuery, supabase, c);
    if (!scoped.ok) {
      return c.json({ products: [], owner_members: [] as string[] });
    }
    productQuery = scoped.query;
    if (regionId) {
      if (regionId === REGION_UNSET) {
        productQuery = productQuery.is("region_id", null);
      } else {
        productQuery = productQuery.eq("region_id", regionId);
      }
    }
    if (categoryId) {
      if (categoryId === CATEGORY_UNSET) {
        productQuery = productQuery.is("category_id", null);
      } else {
        productQuery = productQuery.eq("category_id", categoryId);
      }
    }
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "权限校验失败" },
      500,
    );
  }

  const { data: products, error: productError } = await productQuery;
  if (productError) return c.json({ error: productError.message }, 500);

  let ownerMembers: string[] = [];
  if (canViewAllOrders(c)) {
    // 去重下推到库端，避免拉 5000 行再在内存 Set（有 status 时才走 RPC）
    if (status) {
      const { data: rows, error: ownerError } = await supabase.rpc(
        "distinct_order_owner_members",
        { p_status: status },
      );
      if (!ownerError && Array.isArray(rows)) {
        ownerMembers = (rows as Array<{ owner_member: string }>)
          .map((r) =>
            typeof r.owner_member === "string" ? r.owner_member.trim() : "",
          )
          .filter(Boolean)
          .sort((a, b) => a.localeCompare(b, "zh-CN"));
      }
    }
    if (ownerMembers.length === 0) {
      let ownerQuery = supabase
        .from("orders")
        .select("owner_member")
        .eq("payment_type", "cod")
        .not("owner_member", "is", null)
        .neq("owner_member", "")
        .limit(1000);
      if (status) ownerQuery = ownerQuery.eq("status", status);
      const { data: fallbackRows, error: fallbackError } = await ownerQuery;
      if (fallbackError) return c.json({ error: fallbackError.message }, 500);
      ownerMembers = [
        ...new Set(
          (fallbackRows ?? [])
            .map((r) =>
              typeof r.owner_member === "string" ? r.owner_member.trim() : "",
            )
            .filter(Boolean),
        ),
      ].sort((a, b) => a.localeCompare(b, "zh-CN"));
    }
  }

  return c.json({
    products: (products ?? []).map((p) => ({
      id: p.id as string,
      name: (p.name as string) || "",
    })),
    owner_members: ownerMembers,
  });
});

/**
 * COD 订单财务导出数据（对齐财务系统导出模板列）。
 * 沿用列表页当前 Tab / 筛选（状态 / 审核状态 / 日期 / 订单号 / 手机号等），弹窗仅再选商品。
 */
ordersRoutes.post("/finance-export", async (c) => {
  const body = (await c.req.json()) as {
    status?: unknown;
    review_status?: unknown;
    date_from?: unknown;
    date_to?: unknown;
    product_ids?: unknown;
    owner_members?: unknown;
    region_id?: unknown;
    category_id?: unknown;
    order_no?: unknown;
    order_nos?: unknown;
    customer_phone?: unknown;
    customer_phones?: unknown;
    shipping_order_no?: unknown;
    shipping_order_nos?: unknown;
  };

  const statusRaw =
    typeof body.status === "string" ? body.status.trim() : "";
  const reviewStatusRaw =
    typeof body.review_status === "string" ? body.review_status.trim() : "";
  if (
    statusRaw &&
    !(ORDER_STATUSES as readonly string[]).includes(statusRaw)
  ) {
    return c.json({ error: "无效的订单状态" }, 400);
  }
  if (
    reviewStatusRaw &&
    !(REVIEW_STATUSES as readonly string[]).includes(reviewStatusRaw)
  ) {
    return c.json({ error: "无效的审核状态" }, 400);
  }

  const listFilters = parseExportListFilters(body);
  if (!listFilters.ok) return c.json({ error: listFilters.error }, 400);

  const productIds = parseCsvIds(body.product_ids);
  const ownerMembers = parseCsvIds(body.owner_members);
  const regionId =
    typeof body.region_id === "string" ? body.region_id.trim() : "";
  const categoryId =
    typeof body.category_id === "string" ? body.category_id.trim() : "";

  if (ownerMembers.length > 0 && !canViewAllOrders(c)) {
    return c.json({ error: "仅管理员或主管可按归属成员筛选导出" }, 403);
  }

  const supabase = createServiceClient(c.env);

  let filterProductIds: string[] | null | "empty";
  try {
    filterProductIds = await resolveFilterProductIds(supabase, c, {
      productIds,
      regionId: regionId || undefined,
      categoryId: categoryId || undefined,
    });
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "权限校验失败" },
      500,
    );
  }
  if (filterProductIds === "empty") {
    return c.json({ data: [], total: 0 });
  }

  const { rows: data, error } = await fetchAllExportRows(() => {
    let query = supabase
      .from("orders")
      .select(FINANCE_EXPORT_SELECT)
      .eq("payment_type", "cod")
      .order("created_at", { ascending: false });
    if (statusRaw) query = query.eq("status", statusRaw);
    if (reviewStatusRaw) query = query.eq("review_status", reviewStatusRaw);
    query = applyExportListFilters(query, listFilters.filters);
    if (filterProductIds) {
      query = query.in("product_id", filterProductIds);
    }
    query = applyOwnerMemberFilter(query, buildOwnerMemberFilter(ownerMembers));
    return query;
  });
  if (error) return c.json({ error }, 500);

  const rowProductIds = data
    .map((row) =>
      typeof row.product_id === "string" ? row.product_id : "",
    )
    .filter(Boolean);
  const productOwnerLabels = await mapProductOwnerMemberLabels(
    supabase,
    rowProductIds,
  );

  const giftLookup = await buildGiftPkgLookup(supabase, rowProductIds);

  const rows = data.map((row) => {
    const qty = orderPurchaseQty(row);
    const productId =
      typeof row.product_id === "string" ? row.product_id : "";
    const fromProduct = productId
      ? productOwnerLabels.get(productId) ?? ""
      : "";
    const stored =
      typeof row.owner_member === "string" ? row.owner_member : "";
    const status =
      typeof row.status === "string" ? (row.status as OrderStatus) : null;
    return {
      order_no: typeof row.order_no === "string" ? row.order_no : "",
      shipping_order_no:
        typeof row.shipping_order_no === "string" ? row.shipping_order_no : "",
      product_name:
        typeof row.product_name === "string" ? row.product_name : "",
      created_at: typeof row.created_at === "string" ? row.created_at : "",
      total_amount:
        typeof row.total_amount === "number"
          ? row.total_amount
          : Number(row.total_amount) || 0,
      owner_member: fromProduct || stored,
      sku_quantity: formatSkuQuantityWithGifts(row, giftLookup(productId)),
      quantity: qty,
      status_label: status ? (ORDER_STATUS_LABELS[status] ?? status) : "",
    };
  });

  return c.json({
    data: rows,
    total: rows.length,
    truncated: false,
  });
});

function asText(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function asNumberOrEmpty(value: unknown): number | "" {
  if (value == null || value === "") return "";
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : "";
}

/** 购买份数（套餐份数）；无效时按 1 */
function orderPurchaseQty(row: { quantity?: unknown }): number {
  const n =
    typeof row.quantity === "number" ? row.quantity : Number(row.quantity);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1;
}

/**
 * 「中文属性*数量」用件数：套餐明细数量(package_count) × 购买份数(quantity)。
 * 下单时 package_count 存的是套餐内 SUM(item.quantity)，不是快递件数。
 */
function orderSkuUnits(row: {
  quantity?: unknown;
  package_count?: unknown;
}): number {
  const purchaseQty = orderPurchaseQty(row);
  const pkg =
    typeof row.package_count === "number"
      ? row.package_count
      : Number(row.package_count);
  const perPackage = Number.isFinite(pkg) && pkg > 0 ? Math.floor(pkg) : 1;
  return perPackage * purchaseQty;
}

function formatSkuQuantity(row: {
  sku_code?: unknown;
  quantity?: unknown;
  package_count?: unknown;
}): string {
  const sku = asText(row.sku_code);
  if (!sku) return "";
  return `${sku}*${orderSkuUnits(row)}`;
}

type ParsedSkuSnapshot = {
  sku_code: string;
  sku_display: string | null;
  quantity: number;
};

/** 解析订单独立属性快照（兼容 jsonb 数组 / JSON 字符串） */
function parseSkuSnapshot(raw: unknown): ParsedSkuSnapshot[] {
  let items: unknown = raw;
  if (typeof raw === "string" && raw.trim()) {
    try {
      items = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(items)) return [];
  const list: ParsedSkuSnapshot[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const skuCode = asText(row.sku_code);
    if (!skuCode) continue;
    const rawQty = Number(row.quantity);
    const quantity =
      Number.isFinite(rawQty) && rawQty > 0 ? Math.floor(rawQty) : 1;
    list.push({
      sku_code: skuCode,
      sku_display: asText(row.sku_display) || null,
      quantity,
    });
  }
  return list;
}

/** 订单详情展示：1-红色 2-蓝色（仅用于页面展示，导出不要使用） */
function formatSkuSnapshotLabels(snapshot: ParsedSkuSnapshot[]): string {
  return snapshot
    .map((item, index) => `${index + 1}-${item.sku_code}`)
    .join(" ");
}

/** 物流/财务：红色*1+蓝色*1（赠品追加在后方） */
function formatSkuSnapshotUnits(snapshot: ParsedSkuSnapshot[]): string {
  return snapshot
    .map((item) => `${item.sku_code}*${item.quantity}`)
    .join("+");
}

/** 快照缺 package_count 时，按订单商品当前赠品配置解析「赠品套餐内件数」 */
type GiftPkgLookup = (label: string, giftQty: number) => number | undefined;

/**
 * 预加载一批订单商品的赠品配置，返回「按 productId 取套餐内件数解析器」。
 * 仅用于历史/新建快照缺 package_count 的订单导出时按真实配置回退（避免被当 ×1）。
 * 任何查询异常都退化为「无解析器」，导出仍按 ×1 兜底，不阻断导出。
 */
async function buildGiftPkgLookup(
  supabase: ServiceClient,
  productIds: string[],
): Promise<(productId: string) => GiftPkgLookup | undefined> {
  try {
    const unique = [...new Set(productIds.filter(Boolean))];
    if (unique.length === 0) return () => undefined;

    const { data: gifts, error } = await supabase
      .from("product_gifts")
      .select("product_id, gift_product_id, package_id, quantity")
      .in("product_id", unique);
    if (error) throw new Error(error.message);
    if (!gifts || gifts.length === 0) return () => undefined;

    const giftProductIds = [
      ...new Set(
        gifts
          .map((g) => g.gift_product_id as string)
          .filter((id) => typeof id === "string" && id.length > 0),
      ),
    ];
    const productMap = new Map<string, { name: string; sku_code: string }>();
    if (giftProductIds.length > 0) {
      const { data: products } = await supabase
        .from("products")
        .select("id, name, sku_code")
        .in("id", giftProductIds);
      for (const p of products ?? []) {
        productMap.set(p.id as string, {
          name: (p.name as string) ?? "",
          sku_code: (p.sku_code as string) ?? "",
        });
      }
    }

    const pkgCountCache = new Map<string, number>();
    const pkgCount = async (packageId: string | null): Promise<number> => {
      if (!packageId) return 1;
      const cached = pkgCountCache.get(packageId);
      if (cached !== undefined) return cached;
      const n = await resolvePackageItemCount(supabase, packageId);
      pkgCountCache.set(packageId, n);
      return n;
    };

    // productId -> label(中文属性/名称) -> [{ pkgCount, qty }]
    const byProduct = new Map<
      string,
      Map<string, Array<{ pkgCount: number; qty: number }>>
    >();
    for (const g of gifts) {
      const ref = productMap.get(g.gift_product_id as string);
      if (!ref) continue;
      const label = ref.sku_code.trim() || ref.name.trim();
      if (!label) continue;
      const qty = Math.max(1, Math.floor(Number(g.quantity) || 1));
      const pc = await pkgCount((g.package_id as string | null) ?? null);
      let m = byProduct.get(g.product_id as string);
      if (!m) {
        m = new Map();
        byProduct.set(g.product_id as string, m);
      }
      const arr = m.get(label) ?? [];
      arr.push({ pkgCount: pc, qty });
      m.set(label, arr);
    }

    return (productId: string) => {
      const m = byProduct.get(productId);
      if (!m) return undefined;
      return (label, giftQty) => {
        const candidates = m.get(label);
        if (!candidates || candidates.length === 0) return undefined;
        const distinct = new Set(candidates.map((c) => c.pkgCount));
        if (distinct.size === 1) return candidates[0]!.pkgCount;
        const byQty = candidates.filter((c) => c.qty === giftQty);
        if (byQty.length > 0 && new Set(byQty.map((c) => c.pkgCount)).size === 1) {
          return byQty[0]!.pkgCount;
        }
        return Math.max(...candidates.map((c) => c.pkgCount));
      };
    };
  } catch {
    return () => undefined;
  }
}

/**
 * 为订单赠品快照补齐缺失的 package_count（仅用于返回前端展示对象，不落库）。
 * 已带合法 package_count 的条目保持不变；补不到则原样返回，前端按 ×1 兜底。
 */
function withResolvedGiftPkgCount(
  giftSnapshot: unknown,
  lookup?: GiftPkgLookup,
): unknown {
  if (!lookup) return giftSnapshot;
  let items: unknown = giftSnapshot;
  if (typeof items === "string" && items.trim()) {
    try {
      items = JSON.parse(items);
    } catch {
      return giftSnapshot;
    }
  }
  if (!Array.isArray(items)) return giftSnapshot;
  return items.map((raw) => {
    if (!raw || typeof raw !== "object") return raw;
    const item = raw as Record<string, unknown>;
    const existing = Number(item.package_count);
    if (Number.isFinite(existing) && existing > 0) return item;
    const label =
      (typeof item.sku_code === "string" ? item.sku_code.trim() : "") ||
      (typeof item.name === "string" ? item.name.trim() : "");
    if (!label) return item;
    const qty = Math.max(1, Math.floor(Number(item.quantity) || 1));
    const resolved = lookup(label, qty);
    if (resolved && resolved > 0) {
      return { ...item, package_count: Math.floor(resolved) };
    }
    return item;
  });
}

/**
 * 赠品快照 → 合并后的「中文属性 + 件数」列表。
 * 快照形如 [{ sku_code, name, quantity, package_count }]，缺 sku_code 时回退赠品名。
 * 件数 = 赠品数量 × 赠品自身套餐内件数（package_count，不乘购买数量）。
 * 快照缺 package_count 时用 lookup 按赠品配置解析真实套餐内件数，仍取不到再兜底 1。
 * 注：每条快照各自带套餐内件数（不同赠品套餐件数可能不同），不能再统一乘订单套餐件数。
 */
function mergeGiftSkuUnits(
  giftSnapshot: unknown,
  lookup?: GiftPkgLookup,
): Array<{ label: string; units: number }> {
  let items: unknown;
  if (Array.isArray(giftSnapshot)) {
    items = giftSnapshot;
  } else if (typeof giftSnapshot === "string" && giftSnapshot.trim()) {
    try {
      const parsed: unknown = JSON.parse(giftSnapshot);
      if (Array.isArray(parsed)) items = parsed;
    } catch {
      return [];
    }
  }
  if (!Array.isArray(items) || items.length === 0) return [];

  // 同一赠品商品可能配置多次（不同套餐 / 数量），按文案合并数量
  const merged = new Map<string, number>();
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as {
      sku_code?: unknown;
      name?: unknown;
      quantity?: unknown;
      package_count?: unknown;
    };
    const label = asText(item.sku_code) || asText(item.name);
    if (!label) continue;
    const perUnit =
      typeof item.quantity === "number"
        ? item.quantity
        : Number(item.quantity);
    const giftQty =
      Number.isFinite(perUnit) && perUnit > 0 ? Math.floor(perUnit) : 1;
    const rawUnits =
      typeof item.package_count === "number"
        ? item.package_count
        : Number(item.package_count);
    let pkgUnits: number;
    if (Number.isFinite(rawUnits) && rawUnits > 0) {
      pkgUnits = Math.floor(rawUnits);
    } else {
      const resolved = lookup?.(label, giftQty);
      pkgUnits = resolved && resolved > 0 ? Math.floor(resolved) : 1;
    }
    merged.set(label, (merged.get(label) ?? 0) + giftQty * pkgUnits);
  }
  return [...merged.entries()].map(([label, units]) => ({ label, units }));
}

/**
 * 「中文属性*数量」：主品与赠品统一为「SKU*件数」，用「+」拼接。
 * 例：s121*1+s122*2+whg-8dz*1
 * 主品件数 = 套餐内件数 × 购买数量；赠品件数 = 赠品自身套餐内件数 × 赠品数量（不乘购买数量）。
 */
function formatSkuQuantityWithGifts(
  row: {
    sku_code?: unknown;
    sku_snapshot?: unknown;
    quantity?: unknown;
    package_count?: unknown;
    gift_snapshot?: unknown;
  },
  giftLookup?: GiftPkgLookup,
): string {
  const snapshot = parseSkuSnapshot(row.sku_snapshot);
  const gifts = mergeGiftSkuUnits(row.gift_snapshot, giftLookup);

  if (snapshot.length > 0) {
    const parts = [formatSkuSnapshotUnits(snapshot)];
    for (const { label, units } of gifts) {
      parts.push(`${label}*${units}`);
    }
    return parts.join("+");
  }

  const parts: string[] = [];
  const base = formatSkuQuantity(row);
  if (base) parts.push(base);
  for (const { label, units } of gifts) {
    parts.push(`${label}*${units}`);
  }
  return parts.join("+");
}

/**
 * 按商品当前赠品配置重建订单赠品快照（与下单口径一致：每单商品件数）。
 * 更换商品时调用，避免订单仍带旧商品的赠品；无赠品返回 null。
 */
async function rebuildGiftSnapshot(
  supabase: ServiceClient,
  productId: string,
): Promise<
  Array<{
    sku_code: string | null;
    name: string | null;
    quantity: number;
    package_count: number;
  }> | null
> {
  const { data: gifts, error } = await supabase
    .from("product_gifts")
    .select("gift_product_id, quantity, package_id")
    .eq("product_id", productId)
    .order("sort_order", { ascending: true });
  if (error) throw new Error(error.message);
  if (!gifts || gifts.length === 0) return null;

  const giftProductIds = [
    ...new Set(
      gifts
        .map((g) => g.gift_product_id as string)
        .filter((id) => typeof id === "string" && id.length > 0),
    ),
  ];
  if (giftProductIds.length === 0) return null;

  const { data: products, error: productsError } = await supabase
    .from("products")
    .select("id, name, sku_code, status")
    .in("id", giftProductIds);
  if (productsError) throw new Error(productsError.message);

  const productMap = new Map(
    (products ?? []).map((p) => [p.id as string, p]),
  );
  // 赠品所选套餐的套餐内件数（缓存，避免重复查询）
  const packageCountCache = new Map<string, number>();
  const giftPkgCount = async (packageId: string | null): Promise<number> => {
    if (!packageId) return 1;
    const cached = packageCountCache.get(packageId);
    if (cached !== undefined) return cached;
    const count = await resolvePackageItemCount(supabase, packageId);
    packageCountCache.set(packageId, count);
    return count;
  };

  const merged = new Map<
    string,
    {
      sku_code: string | null;
      name: string | null;
      quantity: number;
      package_count: number;
    }
  >();
  for (const gift of gifts) {
    const ref = productMap.get(gift.gift_product_id as string);
    if (!ref) continue;
    if (ref.status !== "on_sale") continue;
    const sku = typeof ref.sku_code === "string" ? ref.sku_code.trim() : "";
    const name = typeof ref.name === "string" ? ref.name.trim() : "";
    if (!sku && !name) continue;
    const quantity = Math.max(1, Math.floor(Number(gift.quantity) || 1));
    const packageCount = await giftPkgCount(
      (gift.package_id as string | null) ?? null,
    );
    const key = `${sku || name}|${packageCount}`;
    const exist = merged.get(key);
    if (exist) {
      exist.quantity += quantity;
    } else {
      merged.set(key, {
        sku_code: sku || null,
        name: name || null,
        quantity,
        package_count: packageCount,
      });
    }
  }
  const list = [...merged.values()];
  return list.length > 0 ? list : null;
}

/**
 * 待确认 / 已发货 / 已签收物流导出。
 * 仅返回极兔模板标红列所需订单数据（收件人/电话/地区/地址/中文属性*数量/备注/电商订单号/代收货款）；
 * 寄件人等非标红列由前端按模板固定文本填充。
 * 沿用列表页当前筛选（日期 / 订单号 / 手机号等），弹窗仅再选商品。
 */
ordersRoutes.post("/logistics-export", async (c) => {
  const body = (await c.req.json()) as {
    status?: unknown;
    date_from?: unknown;
    date_to?: unknown;
    product_ids?: unknown;
    owner_members?: unknown;
    region_id?: unknown;
    category_id?: unknown;
    order_no?: unknown;
    order_nos?: unknown;
    customer_phone?: unknown;
    customer_phones?: unknown;
    shipping_order_no?: unknown;
    shipping_order_nos?: unknown;
  };

  const status =
    body.status === "cod_shipped" ||
    body.status === "cod_completed" ||
    body.status === "awaiting_confirm"
      ? body.status
      : null;
  if (!status) {
    return c.json({ error: "仅支持待确认、已发货或已签收导出" }, 400);
  }

  const listFilters = parseExportListFilters(body);
  if (!listFilters.ok) return c.json({ error: listFilters.error }, 400);

  const productIds = parseCsvIds(body.product_ids);
  const ownerMembers = parseCsvIds(body.owner_members);
  const regionId =
    typeof body.region_id === "string" ? body.region_id.trim() : "";
  const categoryId =
    typeof body.category_id === "string" ? body.category_id.trim() : "";

  if (ownerMembers.length > 0 && !canViewAllOrders(c)) {
    return c.json({ error: "仅管理员或主管可按归属成员筛选导出" }, 403);
  }

  const supabase = createServiceClient(c.env);

  let filterProductIds: string[] | null | "empty";
  try {
    filterProductIds = await resolveFilterProductIds(supabase, c, {
      productIds,
      regionId: regionId || undefined,
      categoryId: categoryId || undefined,
    });
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "权限校验失败" },
      500,
    );
  }
  if (filterProductIds === "empty") {
    return c.json({ data: [], total: 0 });
  }

  const { rows: data, error } = await fetchAllExportRows(() => {
    let query = supabase
      .from("orders")
      .select(LOGISTICS_EXPORT_SELECT)
      .eq("payment_type", "cod")
      .eq("status", status)
      .order("created_at", { ascending: false });
    query = applyExportListFilters(query, listFilters.filters);
    if (filterProductIds) {
      query = query.in("product_id", filterProductIds);
    }
    query = applyOwnerMemberFilter(query, buildOwnerMemberFilter(ownerMembers));
    return query;
  });
  if (error) return c.json({ error }, 500);

  const rowProductIds = data
    .map((row) => (typeof row.product_id === "string" ? row.product_id : ""))
    .filter(Boolean);
  const giftLookup = await buildGiftPkgLookup(supabase, rowProductIds);

  const rows = data.map((row) => {
    const province = asText(row.shipping_province);
    const city = asText(row.shipping_city);
    const district = asText(row.shipping_district);
    const detail =
      asText(row.shipping_detail) || asText(row.shipping_address);
    // 模板样例：「省,市,区,明细」
    const shippingAddress = [province, city, district, detail]
      .filter(Boolean)
      .join(",");
    const codAmount = asNumberOrEmpty(row.cod_amount);
    const totalAmount = asNumberOrEmpty(row.total_amount);
    const codPaid = row.cod_paid === true;
    const productId =
      typeof row.product_id === "string" ? row.product_id : "";

    return {
      customer_name: asText(row.customer_name),
      customer_phone: asText(row.customer_phone),
      shipping_district: district,
      shipping_address: shippingAddress,
      sku_quantity: formatSkuQuantityWithGifts(row, giftLookup(productId)),
      remark: asText(row.remark),
      order_no: asText(row.order_no),
      // 已标记付款：代收货款留空（勿写 0）
      cod_amount: codPaid ? "" : codAmount === "" ? totalAmount : codAmount,
    };
  });

  return c.json({
    data: rows,
    total: rows.length,
    truncated: false,
  });
});

/**
 * 全部订单导出：按当前列表筛选导出 COD 订单完整业务字段。
 * 沿用列表页筛选（日期 / 订单号 / 手机号等），弹窗可再按商品收窄。
 */
ordersRoutes.post("/full-export", async (c) => {
  const body = (await c.req.json()) as {
    date_from?: unknown;
    date_to?: unknown;
    product_ids?: unknown;
    region_id?: unknown;
    category_id?: unknown;
    order_no?: unknown;
    order_nos?: unknown;
    customer_phone?: unknown;
    customer_phones?: unknown;
    shipping_order_no?: unknown;
    shipping_order_nos?: unknown;
  };

  const listFilters = parseExportListFilters(body);
  if (!listFilters.ok) return c.json({ error: listFilters.error }, 400);

  const productIds = parseCsvIds(body.product_ids);
  const regionId =
    typeof body.region_id === "string" ? body.region_id.trim() : "";
  const categoryId =
    typeof body.category_id === "string" ? body.category_id.trim() : "";

  const supabase = createServiceClient(c.env);

  let filterProductIds: string[] | null | "empty";
  try {
    filterProductIds = await resolveFilterProductIds(supabase, c, {
      productIds,
      regionId: regionId || undefined,
      categoryId: categoryId || undefined,
    });
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "权限校验失败" },
      500,
    );
  }
  if (filterProductIds === "empty") {
    return c.json({ data: [], total: 0 });
  }

  const { rows: data, error } = await fetchAllExportRows(() => {
    let query = supabase
      .from("orders")
      .select(FULL_EXPORT_SELECT)
      .eq("payment_type", "cod")
      .order("created_at", { ascending: false });
    query = applyExportListFilters(query, listFilters.filters);
    if (filterProductIds) {
      query = query.in("product_id", filterProductIds);
    }
    return query;
  });
  if (error) return c.json({ error }, 500);

  const rawRows = data as Array<
    Record<string, unknown> & {
      product_id?: string | null;
      sku_code?: unknown;
      quantity?: unknown;
      package_count?: unknown;
    }
  >;
  const withCurrency = await attachOrderCurrency(supabase, rawRows);
  const productIdsForLookup = withCurrency
    .map((row) =>
      typeof row.product_id === "string" ? row.product_id : "",
    )
    .filter(Boolean);
  const productOwnerLabels = await mapProductOwnerMemberLabels(
    supabase,
    productIdsForLookup,
  );
  const productCategoryLabels = await mapProductCategoryLabels(
    supabase,
    productIdsForLookup,
  );
  const giftLookup = await buildGiftPkgLookup(
    supabase,
    productIdsForLookup,
  );

  const rows = withCurrency.map((row) => {
    const status = asText(row.status) as OrderStatus;
    const reviewStatus = asText(row.review_status) as ReviewStatus;
    const paymentType = asText(row.payment_type) as PaymentType;
    const province = asText(row.shipping_province);
    const city = asText(row.shipping_city);
    const district = asText(row.shipping_district);
    const detail =
      asText(row.shipping_detail) || asText(row.shipping_address);
    const shippingFull = [province, city, district, detail]
      .filter(Boolean)
      .join(" ");
    const currency = row.currency;
    const productId =
      typeof row.product_id === "string" ? row.product_id : "";
    const ownerFromProduct = productId
      ? productOwnerLabels.get(productId) ?? ""
      : "";
    const productCategory = productId
      ? productCategoryLabels.get(productId) ?? ""
      : "";
    const skuSnapshot = parseSkuSnapshot(row.sku_snapshot);

    return {
      order_no: asText(row.order_no),
      shipping_order_no: asText(row.shipping_order_no),
      status_label: ORDER_STATUS_LABELS[status] ?? asText(row.status),
      review_status_label:
        REVIEW_STATUS_LABELS[reviewStatus] ?? asText(row.review_status),
      payment_type_label:
        PAYMENT_TYPE_LABELS[paymentType] ?? asText(row.payment_type),
      payment_method: asText(row.payment_method),
      customer_name: asText(row.customer_name),
      customer_phone: asText(row.customer_phone),
      shipping_province: province,
      shipping_city: city,
      shipping_district: district,
      shipping_detail: asText(row.shipping_detail),
      shipping_address: asText(row.shipping_address),
      shipping_full: shippingFull,
      product_name: asText(row.product_name),
      product_category: productCategory,
      package_name: asText(row.package_name),
      package_name_external: asText(row.package_name_external),
      sku_code:
        skuSnapshot.length > 0
          ? formatSkuSnapshotLabels(skuSnapshot)
          : asText(row.sku_code),
      // 导出统一固定为「SKU*数量+SKU*数量」，不要复用订单详情的「1-红色 2-蓝色 2件」展示格式
      sku_quantity: formatSkuQuantityWithGifts(row, giftLookup(productId)),
      unit_price: asNumberOrEmpty(row.unit_price),
      quantity: orderPurchaseQty(row),
      package_count: asNumberOrEmpty(row.package_count),
      total_amount: asNumberOrEmpty(row.total_amount),
      // 已标记付款：代收货款留空（勿写 0）
      cod_paid: row.cod_paid === true ? 1 : 0,
      cod_amount:
        row.cod_paid === true ? "" : asNumberOrEmpty(row.cod_amount),
      shipping_fee: asNumberOrEmpty(row.shipping_fee),
      shipping_amount: asNumberOrEmpty(row.shipping_amount ?? row.shipping_fee),
      other_fee: asNumberOrEmpty(row.other_fee),
      currency_code: asText(currency?.code),
      currency_symbol: asText(currency?.symbol),
      owner_member: ownerFromProduct || asText(row.owner_member),
      remark: asText(row.remark),
      reject_reason: asText(row.reject_reason),
      weight: asNumberOrEmpty(row.weight),
      express_type: asText(row.express_type),
      insurance_type: asText(row.insurance_type),
      insurance_flag: asText(row.insurance_flag),
      item_value: asNumberOrEmpty(row.item_value),
      product_amount: asNumberOrEmpty(row.product_amount ?? row.item_value),
      product_link: asText(row.product_link),
      item_category: asText(row.item_category),
      item_type: asText(row.item_type),
      consignor_flag: asText(row.consignor_flag),
      consignor_name: asText(row.consignor_name),
      consignor_phone: asText(row.consignor_phone),
      shipper_name: asText(row.shipper_name),
      shipper_phone: asText(row.shipper_phone),
      shipper_province: asText(row.shipper_province),
      shipper_city: asText(row.shipper_city),
      shipper_district: asText(row.shipper_district),
      shipper_address: asText(row.shipper_address),
      shipper_address_info: asText(row.shipper_address_info),
      reviewed_at: asText(row.reviewed_at),
      created_at: asText(row.created_at),
      updated_at: asText(row.updated_at),
    };
  });

  return c.json({
    data: rows,
    total: rows.length,
    truncated: false,
  });
});

ordersRoutes.get("/:id/logs", async (c) => {
  const id = c.req.param("id");
  const supabase = createServiceClient(c.env);

  const { data: order, error: orderError } = await supabase
    .from("orders")
    .select("id, product_id")
    .eq("id", id)
    .maybeSingle();
  if (orderError) return c.json({ error: orderError.message }, 500);
  if (!order) return c.json({ error: "订单不存在" }, 404);

  try {
    const access = await assertOrderReadAccess(supabase, order, c);
    if (!access.ok) return c.json({ error: access.error }, access.status);
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "权限校验失败" },
      500,
    );
  }

  const { data, error } = await listAuditLogs(supabase, "order", id);
  if (error) return c.json({ error: error.message }, 500);
  return c.json({ data: data ?? [] });
});

ordersRoutes.get("/:id", async (c) => {
  const id = c.req.param("id");
  const supabase = createServiceClient(c.env);

  const { data: order, error } = await supabase
    .from("orders")
    .select("*")
    .eq("id", id)
    .maybeSingle();

  if (error) return c.json({ error: error.message }, 500);
  if (!order) return c.json({ error: "订单不存在" }, 404);

  try {
    const access = await assertOrderReadAccess(supabase, order, c);
    if (!access.ok) return c.json({ error: access.error }, access.status);
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "权限校验失败" },
      500,
    );
  }

  const filled = await persistOrderOwnerMembers(supabase, [order]);
  const fromProduct =
    typeof order.id === "string" ? filled.get(order.id) ?? "" : "";
  const stored =
    typeof order.owner_member === "string" ? order.owner_member.trim() : "";
  const withActors = await attachActorsOne(supabase, {
    ...order,
    owner_member: fromProduct || stored || null,
  });
  const enriched = await attachOrderCurrencyOne(supabase, withActors);
  const productId =
    typeof order.product_id === "string" ? order.product_id : "";
  const giftLookup = await buildGiftPkgLookup(
    supabase,
    productId ? [productId] : [],
  );
  return c.json({
    ...enriched,
    can_edit: await canManageOrderProduct(supabase, productId || null, c),
    gift_snapshot: withResolvedGiftPkgCount(
      enriched.gift_snapshot,
      giftLookup(productId),
    ),
  });
});

function optionalTrimmedString(
  value: unknown,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const t = value.trim();
  return t || null;
}

function requiredTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const t = value.trim();
  return t || null;
}

/** 编辑订单时写入的赠品快照；空列表存 null */
function parseGiftSnapshotInput(
  value: unknown,
):
  | {
      ok: true;
      value: Array<{
        sku_code: string | null;
        name: string | null;
        package_name: string | null;
        quantity: number;
        package_count?: number;
      }> | null;
    }
  | { ok: false; error: string } {
  if (value === null) return { ok: true, value: null };
  if (!Array.isArray(value)) return { ok: false, error: "赠品格式无效" };
  if (value.length > 20) return { ok: false, error: "赠品最多 20 条" };
  const list: Array<{
    sku_code: string | null;
    name: string | null;
    package_name: string | null;
    quantity: number;
    package_count?: number;
  }> = [];
  for (let index = 0; index < value.length; index += 1) {
    const raw = value[index];
    if (!raw || typeof raw !== "object") {
      return { ok: false, error: `第 ${index + 1} 条赠品无效` };
    }
    const row = raw as {
      sku_code?: unknown;
      name?: unknown;
      package_name?: unknown;
      quantity?: unknown;
      package_count?: unknown;
    };
    const sku = typeof row.sku_code === "string" ? row.sku_code.trim() : "";
    const name = typeof row.name === "string" ? row.name.trim() : "";
    const packageName =
      typeof row.package_name === "string" ? row.package_name.trim() : "";
    if (sku.length > 64 || name.length > 120 || packageName.length > 120) {
      return { ok: false, error: `第 ${index + 1} 条赠品内容过长` };
    }
    if (!sku && !name) {
      return {
        ok: false,
        error: `第 ${index + 1} 条赠品需填写名称或中文属性`,
      };
    }
    const qty =
      typeof row.quantity === "number" ? row.quantity : Number(row.quantity);
    if (!Number.isInteger(qty) || qty <= 0 || qty > 9999) {
      return { ok: false, error: `第 ${index + 1} 条赠品数量须为 1–9999 的整数` };
    }
    const rawPkgCount =
      typeof row.package_count === "number"
        ? row.package_count
        : Number(row.package_count);
    const packageCount =
      Number.isFinite(rawPkgCount) && rawPkgCount > 0
        ? Math.min(9999, Math.floor(rawPkgCount))
        : undefined;
    const entry: {
      sku_code: string | null;
      name: string | null;
      package_name: string | null;
      quantity: number;
      package_count?: number;
    } = {
      sku_code: sku || null,
      name: name || null,
      package_name: packageName || null,
      quantity: qty,
    };
    if (packageCount !== undefined) entry.package_count = packageCount;
    list.push(entry);
  }
  return { ok: true, value: list.length > 0 ? list : null };
}

/** 套餐内商品件数：SUM(item.quantity)，至少为 1 */
async function resolvePackageItemCount(
  supabase: ServiceClient,
  packageId: string,
): Promise<number> {
  const { data: items, error } = await supabase
    .from("product_package_items")
    .select("quantity")
    .eq("package_id", packageId);
  if (error) throw new Error(error.message);
  const sum = (items ?? []).reduce((acc, row) => {
    const n =
      typeof row.quantity === "number" ? row.quantity : Number(row.quantity);
    return acc + (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);
  }, 0);
  return Math.max(1, sum || 1);
}

/**
 * 编辑订单基础信息。
 * 仅当商品/套餐相对订单原值真正变更时，才按商品库当前数据同步
 * product_name、sku_code、套餐名、单价、package_count 等快照；
 * 未更换时保留下单时的单价与套餐信息。
 */
ordersRoutes.patch("/:id", async (c) => {
  const id = c.req.param("id");
  const body = (await c.req.json()) as Record<string, unknown>;
  const actor = actorFrom(c);

  const supabase = createServiceClient(c.env);
  const { data: before, error: beforeError } = await supabase
    .from("orders")
    .select("*")
    .eq("id", id)
    .maybeSingle();

  if (beforeError) return c.json({ error: beforeError.message }, 500);
  if (!before) return c.json({ error: "订单不存在" }, 404);

  try {
    const access = await assertOrderAccess(supabase, before, c);
    if (!access.ok) return c.json({ error: access.error }, access.status);
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "权限校验失败" },
      500,
    );
  }

  const patch: Record<string, unknown> = { updated_by: actor.id };
  let touched = false;

  if (body.customer_name !== undefined) {
    const name = requiredTrimmedString(body.customer_name);
    if (!name) return c.json({ error: "收件人不能为空" }, 400);
    patch.customer_name = name;
    touched = true;
  }

  for (const key of [
    "customer_phone",
    "shipping_province",
    "shipping_city",
    "shipping_district",
    "shipping_detail",
    "shipping_address",
    "owner_member",
    "shipping_order_no",
    "remark",
    "product_link",
  ] as const) {
    if (body[key] === undefined) continue;
    const v = optionalTrimmedString(body[key]);
    if (v === undefined) return c.json({ error: `${key} 格式无效` }, 400);
    patch[key] = v;
    touched = true;
  }

  let quantity =
    typeof before.quantity === "number"
      ? before.quantity
      : Number(before.quantity) || 1;
  if (body.quantity !== undefined) {
    const q =
      typeof body.quantity === "number"
        ? body.quantity
        : Number(body.quantity);
    if (!Number.isFinite(q) || q <= 0 || !Number.isInteger(q)) {
      return c.json({ error: "购买数量须为正整数" }, 400);
    }
    quantity = q;
    patch.quantity = quantity;
    touched = true;
  }

  // 仅当商品/套餐相对订单原值真正变更时，才用商品库当前价同步快照；
  // 请求里带了相同的 product_id/package_id 不算更换（避免编辑地址等操作覆盖下单价）。
  const beforeProductId =
    typeof before.product_id === "string" ? before.product_id : null;
  const beforePackageId =
    typeof before.package_id === "string" ? before.package_id : null;

  let requestedProductId: string | undefined;
  if (body.product_id !== undefined) {
    const nextProductId = requiredTrimmedString(body.product_id);
    if (!nextProductId) return c.json({ error: "请选择商品" }, 400);
    requestedProductId = nextProductId;
  }

  let requestedPackageId: string | null | undefined;
  if (body.package_id !== undefined) {
    if (body.package_id === null || body.package_id === "") {
      requestedPackageId = null;
    } else {
      const nextPackageId = requiredTrimmedString(body.package_id);
      if (!nextPackageId) return c.json({ error: "套餐无效" }, 400);
      requestedPackageId = nextPackageId;
    }
  }

  const productIdChanging =
    requestedProductId !== undefined && requestedProductId !== beforeProductId;
  const packageIdChanging =
    requestedPackageId !== undefined && requestedPackageId !== beforePackageId;

  let productId = beforeProductId;
  let unitPrice =
    typeof before.unit_price === "number"
      ? before.unit_price
      : Number(before.unit_price) || 0;
  let packageCount =
    typeof before.package_count === "number"
      ? before.package_count
      : Number(before.package_count) || 1;
  let productWeight = 1;

  if (productIdChanging || packageIdChanging) {
    if (productIdChanging) {
      productId = requestedProductId ?? null;
    }
    if (!productId) {
      return c.json({ error: "订单未关联商品，无法更换套餐" }, 400);
    }

    try {
      const access = await assertProductAccess(supabase, productId, c);
      if (!access.ok) return c.json({ error: access.error }, access.status);
    } catch (e) {
      return c.json(
        { error: e instanceof Error ? e.message : "权限校验失败" },
        500,
      );
    }

    const { data: product, error: productError } = await supabase
      .from("products")
      .select("id, name, sku_code, price, packages_enabled, weight, status")
      .eq("id", productId)
      .maybeSingle();
    if (productError) return c.json({ error: productError.message }, 500);
    if (!product) return c.json({ error: "商品不存在" }, 404);
    if (
      product.status === "off_sale" &&
      product.id !== before.product_id
    ) {
      return c.json({ error: "商品已删除，无法选用" }, 400);
    }

    productWeight =
      typeof product.weight === "number" && product.weight >= 0
        ? product.weight
        : Number(product.weight) || 1;

    patch.product_id = product.id;
    patch.product_name = product.name;
    patch.sku_code =
      typeof product.sku_code === "string" && product.sku_code.trim()
        ? product.sku_code.trim()
        : null;
    touched = true;

    // 换商品且未单独提交赠品时，按新商品当前赠品配置重建快照
    if (productIdChanging && body.gift_snapshot === undefined) {
      try {
        patch.gift_snapshot = await rebuildGiftSnapshot(supabase, product.id);
      } catch (e) {
        return c.json(
          { error: e instanceof Error ? e.message : "读取商品赠品失败" },
          500,
        );
      }
    }

    const { data: packages, error: packagesError } = await supabase
      .from("product_packages")
      .select("id, name, name_external, original_price, discount_price")
      .eq("product_id", product.id)
      .order("sort_order", { ascending: true });
    if (packagesError) return c.json({ error: packagesError.message }, 500);

    const usePackages =
      Boolean(product.packages_enabled) && (packages ?? []).length > 0;

    let nextPackageId: string | null = null;
    if (requestedPackageId !== undefined) {
      nextPackageId = requestedPackageId;
    } else if (productIdChanging) {
      // 换商品且未指定套餐：有套餐则要求显式选择
      nextPackageId = null;
    } else {
      nextPackageId = beforePackageId;
    }

    if (usePackages) {
      if (!nextPackageId) {
        return c.json({ error: "该商品已开启套餐，请选择套餐" }, 400);
      }
      const pkg = (packages ?? []).find((p) => p.id === nextPackageId);
      if (!pkg) {
        return c.json({ error: "套餐不存在或不属于该商品" }, 400);
      }
      try {
        packageCount = await resolvePackageItemCount(supabase, pkg.id);
      } catch (e) {
        return c.json(
          { error: e instanceof Error ? e.message : "读取套餐明细失败" },
          500,
        );
      }
      const priceRaw =
        pkg.discount_price != null ? pkg.discount_price : pkg.original_price;
      unitPrice =
        typeof priceRaw === "number" ? priceRaw : Number(priceRaw) || 0;
      if (!Number.isFinite(unitPrice) || unitPrice < 0) {
        return c.json({ error: "套餐价格无效" }, 400);
      }
      patch.package_id = pkg.id;
      patch.package_name = pkg.name;
      patch.package_name_external = pkg.name_external;
      patch.unit_price = unitPrice;
      patch.package_count = packageCount;
    } else {
      if (nextPackageId) {
        return c.json({ error: "该商品未开启套餐，无需选择套餐" }, 400);
      }
      unitPrice =
        typeof product.price === "number"
          ? product.price
          : Number(product.price) || 0;
      if (!Number.isFinite(unitPrice) || unitPrice < 0) {
        return c.json({ error: "商品价格无效" }, 400);
      }
      packageCount = 1;
      patch.package_id = null;
      patch.package_name = null;
      patch.package_name_external = null;
      patch.unit_price = unitPrice;
      patch.package_count = packageCount;
    }

    patch.weight = Number((productWeight * packageCount).toFixed(2));
    patch.sku_snapshot = null;
  }

  if (body.gift_snapshot !== undefined) {
    const parsedGifts = parseGiftSnapshotInput(body.gift_snapshot);
    if (!parsedGifts.ok) return c.json({ error: parsedGifts.error }, 400);
    patch.gift_snapshot = parsedGifts.value;
    touched = true;
  }

  const parseNonNegMoney = (
    value: unknown,
    label: string,
  ): { ok: true; value: number } | { ok: false; error: string } => {
    const n = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(n) || n < 0) {
      return { ok: false, error: `${label}须为非负数` };
    }
    return { ok: true, value: Number(n.toFixed(2)) };
  };

  // shipping_amount 优先于 shipping_fee（同义字段）
  const shippingAmountInput =
    body.shipping_amount !== undefined
      ? body.shipping_amount
      : body.shipping_fee;
  let shippingFee =
    typeof before.shipping_amount === "number"
      ? before.shipping_amount
      : typeof before.shipping_fee === "number"
        ? before.shipping_fee
        : Number(before.shipping_amount ?? before.shipping_fee) || 0;
  if (shippingAmountInput !== undefined) {
    if (shippingAmountInput === null) {
      patch.shipping_fee = null;
      patch.shipping_amount = null;
      shippingFee = 0;
      touched = true;
    } else {
      const parsed = parseNonNegMoney(shippingAmountInput, "运费");
      if (!parsed.ok) return c.json({ error: parsed.error }, 400);
      patch.shipping_fee = parsed.value;
      patch.shipping_amount = parsed.value;
      shippingFee = parsed.value;
      touched = true;
    }
  }

  // product_amount 优先于 item_value（同义字段）
  const productAmountInput =
    body.product_amount !== undefined ? body.product_amount : body.item_value;
  let itemValue =
    typeof before.product_amount === "number"
      ? before.product_amount
      : typeof before.item_value === "number"
        ? before.item_value
        : Number(before.product_amount ?? before.item_value);
  if (!Number.isFinite(itemValue) || itemValue < 0) {
    itemValue = Number((unitPrice * quantity).toFixed(2));
  }
  if (productAmountInput !== undefined) {
    if (productAmountInput === null) {
      patch.item_value = null;
      patch.product_amount = null;
      itemValue = Number((unitPrice * quantity).toFixed(2));
      touched = true;
    } else {
      const parsed = parseNonNegMoney(productAmountInput, "商品金额");
      if (!parsed.ok) return c.json({ error: parsed.error }, 400);
      patch.item_value = parsed.value;
      patch.product_amount = parsed.value;
      itemValue = parsed.value;
      touched = true;
    }
  } else if (productIdChanging || packageIdChanging || body.quantity !== undefined) {
    // 更换商品/套餐或改数量且未显式传商品金额时，按单价×数量同步
    itemValue = Number((unitPrice * quantity).toFixed(2));
    patch.item_value = itemValue;
    patch.product_amount = itemValue;
    touched = true;
  }

  const applyTotalAmount = (totalAmount: number) => {
    patch.total_amount = totalAmount;
    if (before.payment_type === "cod") {
      patch.cod_amount = totalAmount;
    }
    touched = true;
  };

  // 商品金额/运费/数量/商品变更时，总金额一律按 商品金额+运费 重算（不可手工覆盖）
  if (
    body.quantity !== undefined ||
    shippingAmountInput !== undefined ||
    productAmountInput !== undefined ||
    productIdChanging ||
    packageIdChanging
  ) {
    applyTotalAmount(Number((itemValue + shippingFee).toFixed(2)));
  } else if (body.total_amount !== undefined) {
    // 兼容仅传总金额的旧调用：回填商品金额 = 总金额 - 运费
    const parsed = parseNonNegMoney(body.total_amount, "总金额");
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    applyTotalAmount(parsed.value);
    if (productAmountInput === undefined && patch.item_value === undefined) {
      const derived = Number(Math.max(0, parsed.value - shippingFee).toFixed(2));
      patch.item_value = derived;
      patch.product_amount = derived;
    }
  }

  // 结构化地址变更且未显式传 shipping_address 时自动拼接
  if (
    body.shipping_address === undefined &&
    (body.shipping_province !== undefined ||
      body.shipping_city !== undefined ||
      body.shipping_district !== undefined ||
      body.shipping_detail !== undefined)
  ) {
    const province =
      (patch.shipping_province as string | null | undefined) !== undefined
        ? (patch.shipping_province as string | null)
        : (before.shipping_province as string | null);
    const city =
      (patch.shipping_city as string | null | undefined) !== undefined
        ? (patch.shipping_city as string | null)
        : (before.shipping_city as string | null);
    const district =
      (patch.shipping_district as string | null | undefined) !== undefined
        ? (patch.shipping_district as string | null)
        : (before.shipping_district as string | null);
    const detail =
      (patch.shipping_detail as string | null | undefined) !== undefined
        ? (patch.shipping_detail as string | null)
        : (before.shipping_detail as string | null);
    // 与店面下单一致：明细, 区, 市, 省
    const composed = [detail, district, city, province]
      .map((x) => (x == null ? "" : String(x).trim()))
      .filter(Boolean)
      .join(", ");
    patch.shipping_address = composed || null;
  }

  if (!touched) {
    return c.json({ error: "没有需要更新的字段" }, 400);
  }

  const { data, error } = await supabase
    .from("orders")
    .update(patch)
    .eq("id", id)
    .select("*")
    .maybeSingle();

  if (error) return c.json({ error: error.message }, 500);
  if (!data) return c.json({ error: "订单不存在" }, 404);

  const beforeSnap: Record<string, unknown> = {
    customer_name: before.customer_name,
    customer_phone: before.customer_phone,
    product_id: before.product_id,
    product_name: before.product_name,
    package_id: before.package_id,
    package_name: before.package_name,
    sku_code: before.sku_code,
    quantity: before.quantity,
    unit_price: before.unit_price,
    item_value: before.item_value,
    product_amount: before.product_amount,
    shipping_fee: before.shipping_fee,
    shipping_amount: before.shipping_amount,
    product_link: before.product_link,
    total_amount: before.total_amount,
    shipping_province: before.shipping_province,
    shipping_city: before.shipping_city,
    shipping_district: before.shipping_district,
    shipping_detail: before.shipping_detail,
    shipping_address: before.shipping_address,
    shipping_order_no: before.shipping_order_no,
    owner_member: before.owner_member,
    remark: before.remark,
    gift_snapshot: before.gift_snapshot ?? null,
  };
  const afterSnap: Record<string, unknown> = {
    customer_name: data.customer_name,
    customer_phone: data.customer_phone,
    product_id: data.product_id,
    product_name: data.product_name,
    package_id: data.package_id,
    package_name: data.package_name,
    sku_code: data.sku_code,
    quantity: data.quantity,
    unit_price: data.unit_price,
    item_value: data.item_value,
    product_amount: data.product_amount,
    shipping_fee: data.shipping_fee,
    shipping_amount: data.shipping_amount,
    product_link: data.product_link,
    total_amount: data.total_amount,
    shipping_province: data.shipping_province,
    shipping_city: data.shipping_city,
    shipping_district: data.shipping_district,
    shipping_detail: data.shipping_detail,
    shipping_address: data.shipping_address,
    shipping_order_no: data.shipping_order_no,
    owner_member: data.owner_member,
    remark: data.remark,
    gift_snapshot: data.gift_snapshot ?? null,
  };
  const fieldDiffs = buildFieldDiffs(beforeSnap, afterSnap);

  await writeAuditLog(supabase, {
    entityType: "order",
    entityId: id,
    action: "order_update",
    actor,
    changes: {
      fields: fieldDiffs,
      before: beforeSnap,
      after: afterSnap,
    },
    remark:
      fieldDiffs.length > 0
        ? summarizeFieldDiffs(fieldDiffs)
        : "保存订单（无字段差异）",
  });

  return c.json(
    await attachOrderCurrencyOne(
      supabase,
      await attachActorsOne(supabase, data),
    ),
  );
});

ordersRoutes.patch("/:id/status", async (c) => {
  const id = c.req.param("id");
  const body = (await c.req.json()) as {
    status?: OrderStatus;
    remark?: string | null;
    reject_reason?: string | null;
    shipper_id?: string | null;
    shipping_order_no?: string | null;
    owner_member?: string | null;
    shipper?: {
      name?: string;
      phone?: string | null;
      province?: string | null;
      city?: string | null;
      district?: string | null;
      address?: string | null;
      address_info?: string | null;
      consignor_flag?: string | null;
      consignor_name?: string | null;
      consignor_phone?: string | null;
    } | null;
  };
  const actor = actorFrom(c);

  if (!isOrderStatus(body.status)) {
    return c.json({ error: "状态无效" }, 400);
  }

  const supabase = createServiceClient(c.env);
  const { data: order, error } = await supabase
    .from("orders")
    .select("id, status, payment_type, review_status, shipper_id, product_id")
    .eq("id", id)
    .maybeSingle();

  if (error) return c.json({ error: error.message }, 500);
  if (!order) return c.json({ error: "订单不存在" }, 404);

  try {
    const access = await assertOrderAccess(supabase, order, c);
    if (!access.ok) return c.json({ error: access.error }, access.status);
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "权限校验失败" },
      500,
    );
  }

  const from = order.status as OrderStatus;
  const to = body.status;
  if (!canTransitionOrder(from, to)) {
    return c.json(
      { error: `不允许从「${from}」变更为「${to}」` },
      400,
    );
  }

  if (
    !canAdvanceCodOrder(
      order.payment_type as PaymentType,
      order.review_status as ReviewStatus,
      to,
    )
  ) {
    return c.json(
      {
        error:
          "状态变更不符合支付类别或审核规则（COD 须审核通过后才可待发货/发货）",
      },
      400,
    );
  }

  const invalidReason = (
    typeof body.reject_reason === "string"
      ? body.reject_reason
      : typeof body.remark === "string"
        ? body.remark
        : ""
  ).trim();
  if (to === "cancelled" && !invalidReason) {
    return c.json({ error: "标记无效订单前请填写拒绝理由" }, 400);
  }

  const needsShipper = to === "shipped" || to === "cod_shipped";
  const patch: Record<string, unknown> = {
    status: to,
    updated_by: actor.id,
  };

  if (to === "cancelled") {
    patch.reject_reason = invalidReason;
    if (order.payment_type === "cod") {
      patch.review_status = "rejected";
      patch.reviewed_by = actor.id;
      patch.reviewed_at = new Date().toISOString();
    }
  }

  if (needsShipper) {
    const shippingOrderNo =
      typeof body.shipping_order_no === "string"
        ? body.shipping_order_no.trim()
        : "";
    // 归属成员按商品所属人写入；客户端传入仅作商品无所属人时的兜底
    let ownerMember =
      typeof body.owner_member === "string" ? body.owner_member.trim() : "";
    const productId =
      typeof order.product_id === "string" ? order.product_id : "";
    if (productId) {
      const labels = await mapProductOwnerMemberLabels(supabase, [productId]);
      const fromProduct = labels.get(productId) ?? "";
      if (fromProduct) ownerMember = fromProduct;
    }

    if (!shippingOrderNo) {
      return c.json({ error: "发货前请填写发货订单号" }, 400);
    }
    if (!ownerMember) {
      return c.json(
        {
          error:
            "发货前请确认商品已设置所属人（归属成员按商品所属人写入）",
        },
        400,
      );
    }

    patch.shipping_order_no = shippingOrderNo;
    patch.owner_member = ownerMember;

    const bodyShipper =
      body.shipper && typeof body.shipper === "object"
        ? (body.shipper as Record<string, unknown>)
        : null;
    const shipperName =
      typeof bodyShipper?.name === "string" ? bodyShipper.name.trim() : "";

    // 优先使用发货表单填写的寄件人快照；也可仅传 shipper_id 从配置带出
    if (shipperName) {
      const trim = (v: unknown) =>
        typeof v === "string" && v.trim() ? v.trim() : null;
      patch.shipper_id =
        typeof body.shipper_id === "string" && body.shipper_id.trim()
          ? body.shipper_id.trim()
          : order.shipper_id;
      patch.shipper_name = shipperName;
      patch.shipper_phone = trim(bodyShipper?.phone);
      patch.shipper_province = trim(bodyShipper?.province);
      patch.shipper_city = trim(bodyShipper?.city);
      patch.shipper_district = trim(bodyShipper?.district);
      patch.shipper_address = trim(bodyShipper?.address);
      patch.shipper_address_info = trim(bodyShipper?.address_info);
      patch.consignor_flag = trim(bodyShipper?.consignor_flag) ?? "0";
      patch.consignor_name = trim(bodyShipper?.consignor_name);
      patch.consignor_phone = trim(bodyShipper?.consignor_phone);
    } else {
      const shipperId =
        typeof body.shipper_id === "string" && body.shipper_id.trim()
          ? body.shipper_id.trim()
          : order.shipper_id;

      if (!shipperId) {
        return c.json({ error: "发货前请填写寄件人信息" }, 400);
      }

      const { data: shipper, error: shipperError } = await supabase
        .from("logistics_shipper")
        .select("*")
        .eq("id", shipperId)
        .maybeSingle();

      if (shipperError) return c.json({ error: shipperError.message }, 500);
      if (!shipper) return c.json({ error: "寄件人不存在" }, 400);

      patch.shipper_id = shipper.id;
      patch.shipper_name = shipper.name;
      patch.shipper_phone = shipper.phone;
      patch.shipper_province = shipper.province;
      patch.shipper_city = shipper.city;
      patch.shipper_district = shipper.district;
      patch.shipper_address = shipper.address;
      patch.shipper_address_info = shipper.address_info;
      patch.consignor_flag = shipper.consignor_flag;
      patch.consignor_name = shipper.consignor_name;
      patch.consignor_phone = shipper.consignor_phone;
    }
  }

  const { data, error: updateError } = await supabase
    .from("orders")
    .update(patch)
    .eq("id", id)
    .select("*")
    .single();

  if (updateError) return c.json({ error: updateError.message }, 500);

  await writeAuditLog(supabase, {
    entityType: "order",
    entityId: id,
    action: "status_change",
    actor,
    fromValue: from,
    toValue: to,
    remark: needsShipper
      ? `发货订单号：${String(patch.shipping_order_no ?? "")}；归属成员：${String(patch.owner_member ?? "")}；寄件人：${String(patch.shipper_name ?? "")}`
      : to === "cancelled"
        ? invalidReason
        : null,
  });

  const withActors = await attachActorsOne(supabase, data);
  return c.json(await attachOrderCurrencyOne(supabase, withActors));
});

ordersRoutes.post("/batch-review", async (c) => {
  const body = (await c.req.json()) as {
    ids?: unknown;
    decision?: "approved" | "rejected";
    remark?: string | null;
  };
  const actor = actorFrom(c);

  if (body.decision !== "approved" && body.decision !== "rejected") {
    return c.json({ error: "审核结论无效" }, 400);
  }
  if (!Array.isArray(body.ids) || body.ids.length === 0) {
    return c.json({ error: "请选择要审核的订单" }, 400);
  }
  const ids = body.ids.filter((id): id is string => typeof id === "string");
  if (ids.length !== body.ids.length) {
    return c.json({ error: "订单 ID 格式无效" }, 400);
  }

  const reason =
    typeof body.remark === "string" ? body.remark.trim() : body.remark == null ? "" : "";
  if (body.decision === "rejected" && !reason) {
    return c.json({ error: "标记无效订单前请填写拒绝理由" }, 400);
  }

  const supabase = createServiceClient(c.env);
  const [accessChecker, ordersResult] = await Promise.all([
    createOrderAccessChecker(supabase, c),
    supabase
      .from("orders")
      .select("id, status, payment_type, review_status, product_id")
      .in("id", ids),
  ]);
  const { data: orders, error } = ordersResult;
  if (error) return c.json({ error: error.message }, 500);

  const byId = new Map((orders ?? []).map((o) => [o.id, o]));
  const { eligible, outcome } = partitionBatchOrders(ids, byId, accessChecker);
  const toUpdate: BatchOrderRow[] = [];
  const auditEntries: WriteAuditInput[] = [];
  const nextReview = body.decision as ReviewStatus;
  const nextFulfillment =
    nextReview === "approved" ? "awaiting_confirm" : "cancelled";
  const now = new Date().toISOString();

  for (const order of eligible) {
    if (order.payment_type !== "cod") {
      outcome.failed.push({ id: order.id, error: "非货到付款订单无需审核" });
      continue;
    }
    if (order.review_status !== "pending") {
      outcome.failed.push({ id: order.id, error: "当前订单不在待审核状态" });
      continue;
    }
    toUpdate.push(order);
  }

  if (toUpdate.length > 0) {
    const updateIds = toUpdate.map((o) => o.id);
    const patch: Record<string, unknown> = {
      review_status: nextReview,
      status: nextFulfillment,
      reviewed_by: actor.id,
      reviewed_at: now,
      updated_by: actor.id,
    };
    if (body.decision === "rejected") {
      patch.reject_reason = reason;
    }

    const bulk = await bulkUpdateOrders(supabase, updateIds, patch);
    if (!bulk.ok) {
      markBulkUpdateFailure(toUpdate, outcome, bulk.error);
    } else {
      for (const order of toUpdate) {
        outcome.succeeded.push(order.id);
        auditEntries.push(
          auditReviewChange(actor, order.id, "pending", nextReview, reason || null),
        );
        if (order.status !== nextFulfillment) {
          auditEntries.push(
            auditStatusChange(
              actor,
              order.id,
              order.status,
              nextFulfillment,
              nextReview === "approved"
                ? "COD 审核通过，自动进入待确认"
                : reason || "标记为无效订单",
            ),
          );
        }
      }
      await writeAuditLogs(supabase, auditEntries);
    }
  }

  return c.json({ succeeded: outcome.succeeded, failed: outcome.failed });
});

/**
 * 批量标记付款：只写入付款标记，不改订单状态、订单金额或代收货款原值。
 * 导出时由各导出接口把已标记订单的「代收货款」留空。
 */
ordersRoutes.post("/batch-mark-paid", async (c) => {
  const body = (await c.req.json()) as { ids?: unknown };
  const actor = actorFrom(c);

  if (!Array.isArray(body.ids) || body.ids.length === 0) {
    return c.json({ error: "请选择要标记付款的订单" }, 400);
  }
  const ids = body.ids.filter((id): id is string => typeof id === "string");
  if (ids.length !== body.ids.length) {
    return c.json({ error: "订单 ID 格式无效" }, 400);
  }

  const supabase = createServiceClient(c.env);
  const [accessChecker, ordersResult] = await Promise.all([
    createOrderAccessChecker(supabase, c),
    supabase
      .from("orders")
      .select("id, status, payment_type, review_status, product_id, cod_paid")
      .in("id", ids),
  ]);
  const { data: orders, error } = ordersResult;
  if (error) return c.json({ error: error.message }, 500);

  type MarkPaidOrder = BatchOrderRow & { cod_paid?: boolean };
  const byId = new Map((orders ?? []).map((o) => [o.id, o]));
  const { eligible, outcome } = partitionBatchOrders(ids, byId, accessChecker);
  const toUpdate: MarkPaidOrder[] = [];

  for (const order of eligible) {
    if (order.payment_type !== "cod") {
      outcome.failed.push({
        id: order.id,
        error: "非货到付款订单不可标记付款",
      });
      continue;
    }
    // 幂等：重复标记不重复写库，也不报错。
    if (order.cod_paid === true) {
      outcome.succeeded.push(order.id);
      continue;
    }
    toUpdate.push(order);
  }

  if (toUpdate.length > 0) {
    const now = new Date().toISOString();
    const bulk = await bulkUpdateOrders(
      supabase,
      toUpdate.map((order) => order.id),
      {
        cod_paid: true,
        cod_paid_at: now,
        cod_paid_by: actor.id,
        updated_by: actor.id,
      },
    );
    if (!bulk.ok) {
      markBulkUpdateFailure(toUpdate, outcome, bulk.error);
    } else {
      const auditEntries: WriteAuditInput[] = [];
      for (const order of toUpdate) {
        outcome.succeeded.push(order.id);
        auditEntries.push({
          entityType: "order",
          entityId: order.id,
          action: "cod_paid",
          actor,
          fromValue: "未付款",
          toValue: "已付款",
          remark: "标记付款；导出「代收货款」留空",
        });
      }
      await writeAuditLogs(supabase, auditEntries);
    }
  }

  return c.json({ succeeded: outcome.succeeded, failed: outcome.failed });
});

/**
 * 批量取消标记付款：清除付款标记，不改订单状态、订单金额或代收货款原值。
 * 取消后导出时「代收货款」恢复为原金额。
 */
ordersRoutes.post("/batch-unmark-paid", async (c) => {
  const body = (await c.req.json()) as { ids?: unknown };
  const actor = actorFrom(c);

  if (!Array.isArray(body.ids) || body.ids.length === 0) {
    return c.json({ error: "请选择要取消标记付款的订单" }, 400);
  }
  const ids = body.ids.filter((id): id is string => typeof id === "string");
  if (ids.length !== body.ids.length) {
    return c.json({ error: "订单 ID 格式无效" }, 400);
  }

  const supabase = createServiceClient(c.env);
  const [accessChecker, ordersResult] = await Promise.all([
    createOrderAccessChecker(supabase, c),
    supabase
      .from("orders")
      .select("id, status, payment_type, review_status, product_id, cod_paid")
      .in("id", ids),
  ]);
  const { data: orders, error } = ordersResult;
  if (error) return c.json({ error: error.message }, 500);

  type UnmarkPaidOrder = BatchOrderRow & { cod_paid?: boolean };
  const byId = new Map((orders ?? []).map((o) => [o.id, o]));
  const { eligible, outcome } = partitionBatchOrders(ids, byId, accessChecker);
  const toUpdate: UnmarkPaidOrder[] = [];

  for (const order of eligible) {
    if (order.payment_type !== "cod") {
      outcome.failed.push({
        id: order.id,
        error: "非货到付款订单不可取消标记付款",
      });
      continue;
    }
    // 幂等：未标记的订单直接视为成功。
    if (order.cod_paid !== true) {
      outcome.succeeded.push(order.id);
      continue;
    }
    toUpdate.push(order);
  }

  if (toUpdate.length > 0) {
    const bulk = await bulkUpdateOrders(
      supabase,
      toUpdate.map((order) => order.id),
      {
        cod_paid: false,
        cod_paid_at: null,
        cod_paid_by: null,
        updated_by: actor.id,
      },
    );
    if (!bulk.ok) {
      markBulkUpdateFailure(toUpdate, outcome, bulk.error);
    } else {
      const auditEntries: WriteAuditInput[] = [];
      for (const order of toUpdate) {
        outcome.succeeded.push(order.id);
        auditEntries.push({
          entityType: "order",
          entityId: order.id,
          action: "cod_unpaid",
          actor,
          fromValue: "已付款",
          toValue: "未付款",
          remark: "取消标记付款；导出「代收货款」恢复原金额",
        });
      }
      await writeAuditLogs(supabase, auditEntries);
    }
  }

  return c.json({ succeeded: outcome.succeeded, failed: outcome.failed });
});

/** 批量填写订单备注 */
ordersRoutes.post("/batch-remark", async (c) => {
  const body = (await c.req.json()) as { ids?: unknown; remark?: unknown };
  const actor = actorFrom(c);

  if (!Array.isArray(body.ids) || body.ids.length === 0) {
    return c.json({ error: "请选择要填写备注的订单" }, 400);
  }
  const ids = body.ids.filter((id): id is string => typeof id === "string");
  if (ids.length !== body.ids.length) {
    return c.json({ error: "订单 ID 格式无效" }, 400);
  }

  if (body.remark !== undefined && body.remark !== null && typeof body.remark !== "string") {
    return c.json({ error: "备注格式无效" }, 400);
  }
  const remark =
    typeof body.remark === "string" ? body.remark.trim() || null : null;
  if (remark && remark.length > 500) {
    return c.json({ error: "备注过长" }, 400);
  }

  const supabase = createServiceClient(c.env);
  const [accessChecker, ordersResult] = await Promise.all([
    createOrderAccessChecker(supabase, c),
    supabase.from("orders").select("id, remark, product_id").in("id", ids),
  ]);
  const { data: orders, error } = ordersResult;
  if (error) return c.json({ error: error.message }, 500);

  const byId = new Map((orders ?? []).map((o) => [o.id, o]));
  const { eligible, outcome } = partitionBatchOrders(ids, byId, accessChecker);
  const auditEntries: WriteAuditInput[] = [];

  if (eligible.length > 0) {
    const updateIds = eligible.map((o) => o.id);
    const bulk = await bulkUpdateOrders(supabase, updateIds, {
      remark,
      updated_by: actor.id,
    });
    if (!bulk.ok) {
      markBulkUpdateFailure(eligible, outcome, bulk.error);
    } else {
      for (const order of eligible) {
        outcome.succeeded.push(order.id);
        auditEntries.push({
          entityType: "order",
          entityId: order.id,
          action: "remark_update",
          actor,
          fromValue: (order as { remark?: string | null }).remark ?? null,
          toValue: remark,
        });
      }
      await writeAuditLogs(supabase, auditEntries);
    }
  }

  return c.json({ succeeded: outcome.succeeded, failed: outcome.failed });
});

/** COD 待确认批量确认 → 待发货 */
ordersRoutes.post("/batch-confirm", async (c) => {
  const body = (await c.req.json()) as { ids?: unknown };
  const actor = actorFrom(c);

  if (!Array.isArray(body.ids) || body.ids.length === 0) {
    return c.json({ error: "请选择要确认的订单" }, 400);
  }
  const ids = body.ids.filter((id): id is string => typeof id === "string");
  if (ids.length !== body.ids.length) {
    return c.json({ error: "订单 ID 格式无效" }, 400);
  }

  const supabase = createServiceClient(c.env);
  const [accessChecker, ordersResult] = await Promise.all([
    createOrderAccessChecker(supabase, c),
    supabase
      .from("orders")
      .select("id, status, payment_type, review_status, product_id")
      .in("id", ids),
  ]);
  const { data: orders, error } = ordersResult;
  if (error) return c.json({ error: error.message }, 500);

  const byId = new Map((orders ?? []).map((o) => [o.id, o]));
  const { eligible, outcome } = partitionBatchOrders(ids, byId, accessChecker);
  const toUpdate: BatchOrderRow[] = [];
  const auditEntries: WriteAuditInput[] = [];
  const to: OrderStatus = "awaiting_shipment";

  for (const order of eligible) {
    if (order.payment_type !== "cod") {
      outcome.failed.push({ id: order.id, error: "非货到付款订单不可确认" });
      continue;
    }
    if (order.status !== "awaiting_confirm") {
      outcome.failed.push({ id: order.id, error: "仅待确认订单可确认" });
      continue;
    }
    if (order.review_status !== "approved") {
      outcome.failed.push({ id: order.id, error: "订单审核未通过，无法确认" });
      continue;
    }
    toUpdate.push(order);
  }

  if (toUpdate.length > 0) {
    const bulk = await bulkUpdateOrders(
      supabase,
      toUpdate.map((o) => o.id),
      { status: to, updated_by: actor.id },
    );
    if (!bulk.ok) {
      markBulkUpdateFailure(toUpdate, outcome, bulk.error);
    } else {
      for (const order of toUpdate) {
        outcome.succeeded.push(order.id);
        auditEntries.push(
          auditStatusChange(
            actor,
            order.id,
            order.status,
            to,
            "确认订单，进入待发货",
          ),
        );
      }
      await writeAuditLogs(supabase, auditEntries);
    }
  }

  return c.json({ succeeded: outcome.succeeded, failed: outcome.failed });
});

/** COD 批量转无效订单（待审核 / 待确认 / 待发货） */
ordersRoutes.post("/batch-invalidate", async (c) => {
  const body = (await c.req.json()) as {
    ids?: unknown;
    reject_reason?: unknown;
  };
  const actor = actorFrom(c);

  if (!Array.isArray(body.ids) || body.ids.length === 0) {
    return c.json({ error: "请选择要标记无效的订单" }, 400);
  }
  const ids = body.ids.filter((id): id is string => typeof id === "string");
  if (ids.length !== body.ids.length) {
    return c.json({ error: "订单 ID 格式无效" }, 400);
  }

  const rejectReason =
    typeof body.reject_reason === "string" ? body.reject_reason.trim() : "";
  if (!rejectReason) {
    return c.json({ error: "标记无效订单前请填写拒绝理由" }, 400);
  }
  if (rejectReason.length > 500) {
    return c.json({ error: "拒绝理由过长" }, 400);
  }

  const supabase = createServiceClient(c.env);
  const [accessChecker, ordersResult] = await Promise.all([
    createOrderAccessChecker(supabase, c),
    supabase
      .from("orders")
      .select("id, status, payment_type, review_status, product_id")
      .in("id", ids),
  ]);
  const { data: orders, error } = ordersResult;
  if (error) return c.json({ error: error.message }, 500);

  const byId = new Map((orders ?? []).map((o) => [o.id, o]));
  const { eligible, outcome } = partitionBatchOrders(ids, byId, accessChecker);
  const pendingReview: BatchOrderRow[] = [];
  const cancelDirect: BatchOrderRow[] = [];
  const auditEntries: WriteAuditInput[] = [];
  const now = new Date().toISOString();

  for (const order of eligible) {
    if (order.payment_type !== "cod") {
      outcome.failed.push({ id: order.id, error: "非货到付款订单不可标记无效" });
      continue;
    }
    const from = order.status as OrderStatus;
    if (
      from !== "awaiting_review" &&
      from !== "awaiting_confirm" &&
      from !== "awaiting_shipment"
    ) {
      outcome.failed.push({
        id: order.id,
        error: "仅待审核、待确认、待发货订单可标记为无效",
      });
      continue;
    }
    if (from === "awaiting_review" || order.review_status === "pending") {
      pendingReview.push(order);
      continue;
    }
    const to: OrderStatus = "cancelled";
    if (!canTransitionOrder(from, to)) {
      outcome.failed.push({
        id: order.id,
        error: `不允许从「${from}」变更为无效订单`,
      });
      continue;
    }
    if (
      !canAdvanceCodOrder(
        order.payment_type as PaymentType,
        order.review_status as ReviewStatus,
        to,
      )
    ) {
      outcome.failed.push({
        id: order.id,
        error: "当前审核状态不允许标记为无效订单",
      });
      continue;
    }
    cancelDirect.push(order);
  }

  if (pendingReview.length > 0) {
    const updateIds = pendingReview.map((o) => o.id);
    const bulk = await bulkUpdateOrders(supabase, updateIds, {
      review_status: "rejected",
      status: "cancelled",
      reject_reason: rejectReason,
      reviewed_by: actor.id,
      reviewed_at: now,
      updated_by: actor.id,
    });
    if (!bulk.ok) {
      markBulkUpdateFailure(pendingReview, outcome, bulk.error);
    } else {
      for (const order of pendingReview) {
        outcome.succeeded.push(order.id);
        auditEntries.push(
          auditReviewChange(
            actor,
            order.id,
            "pending",
            "rejected",
            rejectReason,
          ),
        );
        if (order.status !== "cancelled") {
          auditEntries.push(
            auditStatusChange(
              actor,
              order.id,
              order.status,
              "cancelled",
              rejectReason,
            ),
          );
        }
      }
    }
  }

  if (cancelDirect.length > 0) {
    const updateIds = cancelDirect.map((o) => o.id);
    const bulk = await bulkUpdateOrders(supabase, updateIds, {
      status: "cancelled",
      review_status: "rejected",
      reject_reason: rejectReason,
      reviewed_by: actor.id,
      reviewed_at: now,
      updated_by: actor.id,
    });
    if (!bulk.ok) {
      markBulkUpdateFailure(cancelDirect, outcome, bulk.error);
    } else {
      for (const order of cancelDirect) {
        outcome.succeeded.push(order.id);
        auditEntries.push(
          auditStatusChange(
            actor,
            order.id,
            order.status,
            "cancelled",
            rejectReason,
          ),
        );
      }
    }
  }

  if (auditEntries.length > 0) {
    await writeAuditLogs(supabase, auditEntries);
  }

  return c.json({ succeeded: outcome.succeeded, failed: outcome.failed });
});

/** COD 已发货批量签收 → 已签收 */
ordersRoutes.post("/batch-complete", async (c) => {
  const body = (await c.req.json()) as { ids?: unknown };
  const actor = actorFrom(c);

  if (!Array.isArray(body.ids) || body.ids.length === 0) {
    return c.json({ error: "请选择要签收的订单" }, 400);
  }
  const ids = body.ids.filter((id): id is string => typeof id === "string");
  if (ids.length !== body.ids.length) {
    return c.json({ error: "订单 ID 格式无效" }, 400);
  }

  const supabase = createServiceClient(c.env);
  const [accessChecker, ordersResult] = await Promise.all([
    createOrderAccessChecker(supabase, c),
    supabase
      .from("orders")
      .select("id, status, payment_type, review_status, product_id")
      .in("id", ids),
  ]);
  const { data: orders, error } = ordersResult;
  if (error) return c.json({ error: error.message }, 500);

  const byId = new Map((orders ?? []).map((o) => [o.id, o]));
  const { eligible, outcome } = partitionBatchOrders(ids, byId, accessChecker);
  const toUpdate: BatchOrderRow[] = [];
  const auditEntries: WriteAuditInput[] = [];
  const to: OrderStatus = "cod_completed";

  for (const order of eligible) {
    if (order.payment_type !== "cod") {
      outcome.failed.push({ id: order.id, error: "非货到付款订单不可 COD 签收" });
      continue;
    }
    if (order.status !== "cod_shipped") {
      outcome.failed.push({ id: order.id, error: "仅已发货订单可签收" });
      continue;
    }
    if (order.review_status !== "approved") {
      outcome.failed.push({ id: order.id, error: "订单审核未通过，无法签收" });
      continue;
    }
    toUpdate.push(order);
  }

  if (toUpdate.length > 0) {
    const bulk = await bulkUpdateOrders(
      supabase,
      toUpdate.map((o) => o.id),
      { status: to, updated_by: actor.id },
    );
    if (!bulk.ok) {
      markBulkUpdateFailure(toUpdate, outcome, bulk.error);
    } else {
      for (const order of toUpdate) {
        outcome.succeeded.push(order.id);
        auditEntries.push(
          auditStatusChange(actor, order.id, order.status, to, "批量签收"),
        );
      }
      await writeAuditLogs(supabase, auditEntries);
    }
  }

  return c.json({ succeeded: outcome.succeeded, failed: outcome.failed });
});

/** COD 已发货批量拒绝签收 → 拒绝签收 */
ordersRoutes.post("/batch-refuse", async (c) => {
  const body = (await c.req.json()) as { ids?: unknown };
  const actor = actorFrom(c);

  if (!Array.isArray(body.ids) || body.ids.length === 0) {
    return c.json({ error: "请选择要拒绝签收的订单" }, 400);
  }
  const ids = body.ids.filter((id): id is string => typeof id === "string");
  if (ids.length !== body.ids.length) {
    return c.json({ error: "订单 ID 格式无效" }, 400);
  }

  const supabase = createServiceClient(c.env);
  const [accessChecker, ordersResult] = await Promise.all([
    createOrderAccessChecker(supabase, c),
    supabase
      .from("orders")
      .select("id, status, payment_type, review_status, product_id")
      .in("id", ids),
  ]);
  const { data: orders, error } = ordersResult;
  if (error) return c.json({ error: error.message }, 500);

  const byId = new Map((orders ?? []).map((o) => [o.id, o]));
  const { eligible, outcome } = partitionBatchOrders(ids, byId, accessChecker);
  const toUpdate: BatchOrderRow[] = [];
  const auditEntries: WriteAuditInput[] = [];
  const to: OrderStatus = "cod_refused";

  for (const order of eligible) {
    if (order.payment_type !== "cod") {
      outcome.failed.push({
        id: order.id,
        error: "非货到付款订单不可 COD 拒绝签收",
      });
      continue;
    }
    if (order.status !== "cod_shipped") {
      outcome.failed.push({ id: order.id, error: "仅已发货订单可拒绝签收" });
      continue;
    }
    if (order.review_status !== "approved") {
      outcome.failed.push({
        id: order.id,
        error: "订单审核未通过，无法拒绝签收",
      });
      continue;
    }
    toUpdate.push(order);
  }

  if (toUpdate.length > 0) {
    const bulk = await bulkUpdateOrders(
      supabase,
      toUpdate.map((o) => o.id),
      { status: to, updated_by: actor.id },
    );
    if (!bulk.ok) {
      markBulkUpdateFailure(toUpdate, outcome, bulk.error);
    } else {
      for (const order of toUpdate) {
        outcome.succeeded.push(order.id);
        auditEntries.push(
          auditStatusChange(
            actor,
            order.id,
            order.status,
            to,
            "批量拒绝签收",
          ),
        );
      }
      await writeAuditLogs(supabase, auditEntries);
    }
  }

  return c.json({ succeeded: outcome.succeeded, failed: outcome.failed });
});

/** COD 待发货批量发货 → 已发货 */
ordersRoutes.post("/batch-ship", async (c) => {
  const body = (await c.req.json()) as {
    items?: unknown;
    shipper_id?: unknown;
    /** 已废弃：归属成员按各订单商品所属人写入，忽略此字段 */
    owner_member?: unknown;
  };
  const actor = actorFrom(c);

  if (!Array.isArray(body.items) || body.items.length === 0) {
    return c.json({ error: "请提供要发货的订单列表" }, 400);
  }

  const shipperId =
    typeof body.shipper_id === "string" ? body.shipper_id.trim() : "";
  if (!shipperId) {
    return c.json({ error: "请选择寄件人" }, 400);
  }

  const items: Array<{ order_no: string; shipping_order_no: string }> = [];
  for (const raw of body.items) {
    if (!raw || typeof raw !== "object") {
      return c.json({ error: "发货列表格式无效" }, 400);
    }
    const row = raw as Record<string, unknown>;
    const orderNo =
      typeof row.order_no === "string" ? row.order_no.trim() : "";
    const shippingOrderNo =
      typeof row.shipping_order_no === "string"
        ? row.shipping_order_no.trim()
        : "";
    if (!orderNo || !shippingOrderNo) {
      return c.json({ error: "每笔发货须包含订单号与运单号" }, 400);
    }
    items.push({ order_no: orderNo, shipping_order_no: shippingOrderNo });
  }

  const supabase = createServiceClient(c.env);

  const [{ data: shipper, error: shipperError }, accessChecker] =
    await Promise.all([
      supabase.from("logistics_shipper").select("*").eq("id", shipperId).maybeSingle(),
      createOrderAccessChecker(supabase, c),
    ]);

  if (shipperError) return c.json({ error: shipperError.message }, 500);
  if (!shipper) return c.json({ error: "寄件人不存在" }, 400);

  const shipperSnap: ShipperSnapshot = {
    id: shipper.id,
    name: shipper.name,
    phone: shipper.phone,
    province: shipper.province,
    city: shipper.city,
    district: shipper.district,
    address: shipper.address,
    address_info: shipper.address_info,
    consignor_flag: shipper.consignor_flag,
    consignor_name: shipper.consignor_name,
    consignor_phone: shipper.consignor_phone,
  };

  const orderNos = items.map((i) => i.order_no);
  const { data: orders, error } = await supabase
    .from("orders")
    .select("id, order_no, status, payment_type, review_status, product_id")
    .in("order_no", orderNos);

  if (error) return c.json({ error: error.message }, 500);

  const byOrderNo = new Map((orders ?? []).map((o) => [o.order_no, o]));
  const succeeded: Array<{ id: string; order_no: string }> = [];
  const failed: Array<{ order_no: string; error: string }> = [];
  const auditEntries: WriteAuditInput[] = [];

  type ShipTask = {
    order: BatchOrderRow & { order_no: string; product_id?: string | null };
    item: { order_no: string; shipping_order_no: string };
  };
  const tasks: ShipTask[] = [];

  for (const item of items) {
    const order = byOrderNo.get(item.order_no);
    if (!order) {
      failed.push({ order_no: item.order_no, error: "订单不存在" });
      continue;
    }
    const access = accessChecker.check(order);
    if (!access.ok) {
      failed.push({ order_no: item.order_no, error: access.error });
      continue;
    }
    tasks.push({ order, item });
  }

  const productOwnerLabels = await mapProductOwnerMemberLabels(
    supabase,
    tasks
      .map(({ order }) =>
        typeof order.product_id === "string" ? order.product_id : "",
      )
      .filter(Boolean),
  );

  await runParallel(tasks, BATCH_CONCURRENCY, async ({ order, item }) => {
    const productId =
      typeof order.product_id === "string" ? order.product_id : "";
    const ownerMember = productId
      ? productOwnerLabels.get(productId) ?? ""
      : "";
    const result = await applyCodShip(
      supabase,
      order,
      actor,
      {
        shipping_order_no: item.shipping_order_no,
        owner_member: ownerMember,
        productOwnerLabels,
        shipper: shipperSnap,
      },
      { skipAudit: true },
    );
    if (result.ok) {
      succeeded.push({ id: order.id, order_no: item.order_no });
      auditEntries.push(
        auditStatusChange(
          actor,
          order.id,
          order.status,
          "cod_shipped",
          `批量发货；运单号：${item.shipping_order_no}；归属成员：${ownerMember || "（按商品所属人）"}；寄件人：${shipperSnap.name}`,
        ),
      );
    } else {
      failed.push({ order_no: item.order_no, error: result.error });
    }
  });

  if (auditEntries.length > 0) {
    await writeAuditLogs(supabase, auditEntries);
  }

  return c.json({ succeeded, failed });
});

/** COD 无效订单批量恢复原先状态 */
ordersRoutes.post("/batch-reopen", async (c) => {
  const body = (await c.req.json()) as { ids?: unknown };
  const actor = actorFrom(c);

  if (!Array.isArray(body.ids) || body.ids.length === 0) {
    return c.json({ error: "请选择要恢复的订单" }, 400);
  }
  const ids = body.ids.filter((id): id is string => typeof id === "string");
  if (ids.length !== body.ids.length) {
    return c.json({ error: "订单 ID 格式无效" }, 400);
  }

  const supabase = createServiceClient(c.env);
  const [accessChecker, ordersResult] = await Promise.all([
    createOrderAccessChecker(supabase, c),
    supabase
      .from("orders")
      .select("id, status, payment_type, review_status, product_id")
      .in("id", ids),
  ]);
  const { data: orders, error } = ordersResult;
  if (error) return c.json({ error: error.message }, 500);

  const byId = new Map((orders ?? []).map((o) => [o.id, o]));
  const { eligible, outcome } = partitionBatchOrders(ids, byId, accessChecker);
  const toReopen: BatchOrderRow[] = [];

  for (const order of eligible) {
    if (order.payment_type !== "cod") {
      outcome.failed.push({ id: order.id, error: "非货到付款订单无需恢复" });
      continue;
    }
    if (order.review_status !== "rejected" && order.status !== "cancelled") {
      outcome.failed.push({ id: order.id, error: "仅无效订单可恢复" });
      continue;
    }
    toReopen.push(order);
  }

  const restoredById =
    toReopen.length > 0
      ? await resolveStatusBeforeInvalidBatch(
          supabase,
          toReopen.map((o) => o.id),
        )
      : new Map<string, OrderStatus>();

  type ReopenGroup = {
    restoredStatus: OrderStatus;
    nextReview: ReviewStatus;
    orders: BatchOrderRow[];
  };
  const groups = new Map<string, ReopenGroup>();
  const auditEntries: WriteAuditInput[] = [];
  const now = new Date().toISOString();

  for (const order of toReopen) {
    const restoredStatus = restoredById.get(order.id) ?? "awaiting_review";
    const nextReview: ReviewStatus =
      restoredStatus === "awaiting_review" ? "pending" : "approved";
    const key = `${restoredStatus}:${nextReview}`;
    if (!groups.has(key)) {
      groups.set(key, { restoredStatus, nextReview, orders: [] });
    }
    groups.get(key)!.orders.push(order);
  }

  for (const group of groups.values()) {
    const updateIds = group.orders.map((o) => o.id);
    const bulk = await bulkUpdateOrders(supabase, updateIds, {
      status: group.restoredStatus,
      review_status: group.nextReview,
      reject_reason: null,
      reviewed_by: group.nextReview === "approved" ? actor.id : null,
      reviewed_at: group.nextReview === "approved" ? now : null,
      updated_by: actor.id,
    });
    if (!bulk.ok) {
      markBulkUpdateFailure(group.orders, outcome, bulk.error);
      continue;
    }
    for (const order of group.orders) {
      outcome.succeeded.push(order.id);
      auditEntries.push(
        auditReviewChange(
          actor,
          order.id,
          order.review_status,
          group.nextReview,
          "无效订单恢复原先状态",
        ),
      );
      if (order.status !== group.restoredStatus) {
        auditEntries.push(
          auditStatusChange(
            actor,
            order.id,
            order.status,
            group.restoredStatus,
            "COD 无效订单恢复原先状态",
          ),
        );
      }
    }
  }

  if (auditEntries.length > 0) {
    await writeAuditLogs(supabase, auditEntries);
  }

  const succeeded = outcome.succeeded.map((id) => ({
    id,
    restored_status: restoredById.get(id) ?? ("awaiting_review" as OrderStatus),
  }));

  return c.json({ succeeded, failed: outcome.failed });
});

/** COD 订单批量恢复上一步状态 */
ordersRoutes.post("/batch-revert", async (c) => {
  const body = (await c.req.json()) as { ids?: unknown };
  const actor = actorFrom(c);

  if (!Array.isArray(body.ids) || body.ids.length === 0) {
    return c.json({ error: "请选择要恢复的订单" }, 400);
  }
  const ids = body.ids.filter((id): id is string => typeof id === "string");
  if (ids.length !== body.ids.length) {
    return c.json({ error: "订单 ID 格式无效" }, 400);
  }

  const supabase = createServiceClient(c.env);
  const accessChecker = await createOrderAccessChecker(supabase, c);

  const { data: orders, error } = await supabase
    .from("orders")
    .select("id, status, payment_type, review_status, product_id")
    .in("id", ids);

  if (error) return c.json({ error: error.message }, 500);

  const byId = new Map((orders ?? []).map((o) => [o.id, o]));
  const { eligible, outcome } = partitionBatchOrders(ids, byId, accessChecker);
  const previousById = await resolvePreviousStatusBatch(
    supabase,
    eligible.map((o) => ({
      id: o.id,
      status: o.status as OrderStatus,
    })),
  );

  type RevertGroup = {
    currentStatus: OrderStatus;
    previousStatus: OrderStatus;
    nextReview: ReviewStatus;
    patch: Record<string, unknown>;
    orders: BatchOrderRow[];
  };

  const groups = new Map<string, RevertGroup>();
  const auditEntries: WriteAuditInput[] = [];

  for (const order of eligible) {
    const currentStatus = order.status as OrderStatus;
    if (!canRevertCodOrder("cod", currentStatus)) {
      outcome.failed.push({ id: order.id, error: "当前状态不可恢复上一步" });
      continue;
    }

    const previousStatus = previousById.get(order.id);
    if (!previousStatus) {
      outcome.failed.push({ id: order.id, error: "无法确定上一步状态" });
      continue;
    }

    const patch = buildCodRevertPatch(currentStatus, previousStatus, actor);
    const nextReview = patch.review_status as ReviewStatus;
    const key = `${currentStatus}:${previousStatus}:${nextReview}`;
    if (!groups.has(key)) {
      groups.set(key, {
        currentStatus,
        previousStatus,
        nextReview,
        patch,
        orders: [],
      });
    }
    groups.get(key)!.orders.push(order);
  }

  for (const group of groups.values()) {
    const updateIds = group.orders.map((o) => o.id);
    const bulk = await bulkUpdateOrders(supabase, updateIds, group.patch);
    if (!bulk.ok) {
      markBulkUpdateFailure(group.orders, outcome, bulk.error);
      continue;
    }

    for (const order of group.orders) {
      outcome.succeeded.push(order.id);
      const prevReview = order.review_status as ReviewStatus;
      if (prevReview !== group.nextReview) {
        auditEntries.push(
          auditReviewChange(
            actor,
            order.id,
            prevReview,
            group.nextReview,
            "恢复上一步状态",
          ),
        );
      }
      if (group.currentStatus !== group.previousStatus) {
        auditEntries.push(
          auditStatusChange(
            actor,
            order.id,
            group.currentStatus,
            group.previousStatus,
            "恢复上一步状态",
          ),
        );
      }
    }
  }

  if (auditEntries.length > 0) {
    await writeAuditLogs(supabase, auditEntries);
  }

  const succeeded = outcome.succeeded.map((id) => ({
    id,
    previous_status: previousById.get(id) ?? null,
  }));

  return c.json({ succeeded, failed: outcome.failed });
});

function buildCodForceStatusPatch(
  to: OrderStatus,
  actor: Actor,
  opts: { rejectReason?: string },
):
  | { ok: true; patch: Record<string, unknown>; auditRemark: string }
  | { ok: false; error: string } {
  if (!isCodForceStatus(to)) {
    return { ok: false, error: "不支持强制流转到该状态" };
  }

  const now = new Date().toISOString();
  const patch: Record<string, unknown> = {
    status: to,
    updated_by: actor.id,
  };
  const auditRemark = "管理员强制流转";

  if (to === "awaiting_review") {
    patch.review_status = "pending";
    patch.reviewed_by = null;
    patch.reviewed_at = null;
    patch.reject_reason = null;
  } else if (to === "cancelled") {
    const reason = opts.rejectReason?.trim() ?? "";
    if (!reason) {
      return { ok: false, error: "流转到无效订单时请填写理由" };
    }
    patch.review_status = "rejected";
    patch.reject_reason = reason;
    patch.reviewed_by = actor.id;
    patch.reviewed_at = now;
  } else {
    patch.review_status = "approved";
    patch.reviewed_by = actor.id;
    patch.reviewed_at = now;
    patch.reject_reason = null;
  }

  return { ok: true, patch, auditRemark };
}

function nextReviewStatusForForceTarget(to: OrderStatus): ReviewStatus {
  if (to === "awaiting_review") return "pending";
  if (to === "cancelled") return "rejected";
  return "approved";
}

/** COD 全部订单：超级管理员批量强制流转到任意 COD 状态（跳过常规流转规则） */
ordersRoutes.post("/batch-force-status", requireSuperAdmin, async (c) => {
  const body = (await c.req.json()) as {
    ids?: unknown;
    status?: unknown;
    reject_reason?: unknown;
    remark?: unknown;
  };
  const actor = actorFrom(c);

  if (!isCodForceStatus(body.status)) {
    return c.json({ error: "目标状态无效" }, 400);
  }
  if (!Array.isArray(body.ids) || body.ids.length === 0) {
    return c.json({ error: "请选择要流转的订单" }, 400);
  }
  const ids = body.ids.filter((id): id is string => typeof id === "string");
  if (ids.length !== body.ids.length) {
    return c.json({ error: "订单 ID 格式无效" }, 400);
  }

  const to = body.status;
  const rejectReason =
    typeof body.reject_reason === "string" ? body.reject_reason.trim() : "";
  const remark =
    typeof body.remark === "string" ? body.remark.trim() : "";
  const built = buildCodForceStatusPatch(to, actor, { rejectReason });
  if (!built.ok) return c.json({ error: built.error }, 400);

  const auditRemark = remark || built.auditRemark;
  const nextReview = nextReviewStatusForForceTarget(to);

  const supabase = createServiceClient(c.env);
  const { data: orders, error } = await supabase
    .from("orders")
    .select("id, status, payment_type, review_status, product_id")
    .in("id", ids);

  if (error) return c.json({ error: error.message }, 500);

  const byId = new Map((orders ?? []).map((o) => [o.id, o]));
  const outcome: BatchOutcome = { succeeded: [], failed: [] };
  const toUpdate: BatchOrderRow[] = [];
  const auditEntries: WriteAuditInput[] = [];

  for (const id of ids) {
    const order = byId.get(id);
    if (!order) {
      outcome.failed.push({ id, error: "订单不存在" });
      continue;
    }
    if (order.payment_type !== "cod") {
      outcome.failed.push({ id, error: "仅支持货到付款订单" });
      continue;
    }
    if (order.status === to) {
      outcome.failed.push({ id, error: "订单已是该状态" });
      continue;
    }
    toUpdate.push(order);
  }

  if (toUpdate.length > 0) {
    const bulk = await bulkUpdateOrders(
      supabase,
      toUpdate.map((o) => o.id),
      built.patch,
    );
    if (!bulk.ok) {
      markBulkUpdateFailure(toUpdate, outcome, bulk.error);
    } else {
      for (const order of toUpdate) {
        outcome.succeeded.push(order.id);
        const prevReview = order.review_status;
        if (prevReview !== nextReview) {
          auditEntries.push(
            auditReviewChange(
              actor,
              order.id,
              prevReview,
              nextReview,
              auditRemark,
            ),
          );
        }
        auditEntries.push(
          auditStatusChange(
            actor,
            order.id,
            order.status,
            to,
            auditRemark,
          ),
        );
      }
      await writeAuditLogs(supabase, auditEntries);
    }
  }

  return c.json({ succeeded: outcome.succeeded, failed: outcome.failed });
});

/** COD 无效订单批量永久删除（仅超级管理员） */
ordersRoutes.post("/batch-delete", requireSuperAdmin, async (c) => {
  const body = (await c.req.json()) as { ids?: unknown };

  if (!Array.isArray(body.ids) || body.ids.length === 0) {
    return c.json({ error: "请选择要删除的订单" }, 400);
  }
  const ids = body.ids.filter((id): id is string => typeof id === "string");
  if (ids.length !== body.ids.length) {
    return c.json({ error: "订单 ID 格式无效" }, 400);
  }

  const supabase = createServiceClient(c.env);
  const { data: orders, error } = await supabase
    .from("orders")
    .select("id, status, payment_type, review_status")
    .in("id", ids);

  if (error) return c.json({ error: error.message }, 500);

  const byId = new Map((orders ?? []).map((o) => [o.id, o]));
  const succeeded: string[] = [];
  const failed: Array<{ id: string; error: string }> = [];
  const toDelete: string[] = [];

  for (const id of ids) {
    const order = byId.get(id);
    if (!order) {
      failed.push({ id, error: "订单不存在" });
      continue;
    }
    if (order.payment_type !== "cod") {
      failed.push({ id, error: "仅支持删除货到付款订单" });
      continue;
    }
    if (order.review_status !== "rejected" && order.status !== "cancelled") {
      failed.push({ id, error: "仅无效订单可删除" });
      continue;
    }
    toDelete.push(id);
  }

  if (toDelete.length > 0) {
    const { error: auditError } = await supabase
      .from("audit_logs")
      .delete()
      .eq("entity_type", "order")
      .in("entity_id", toDelete);

    if (auditError) return c.json({ error: auditError.message }, 500);

    const { error: deleteError } = await supabase
      .from("orders")
      .delete()
      .in("id", toDelete);

    if (deleteError) return c.json({ error: deleteError.message }, 500);

    succeeded.push(...toDelete);
  }

  return c.json({ succeeded, failed });
});

ordersRoutes.patch("/:id/review", async (c) => {
  const id = c.req.param("id");
  const body = (await c.req.json()) as {
    decision?: "approved" | "rejected" | "reopen";
    remark?: string | null;
    reject_reason?: string | null;
  };
  const actor = actorFrom(c);

  if (
    body.decision !== "approved" &&
    body.decision !== "rejected" &&
    body.decision !== "reopen"
  ) {
    return c.json({ error: "审核结论无效" }, 400);
  }

  const supabase = createServiceClient(c.env);
  const { data: order, error } = await supabase
    .from("orders")
    .select("id, status, payment_type, review_status, product_id")
    .eq("id", id)
    .maybeSingle();

  if (error) return c.json({ error: error.message }, 500);
  if (!order) return c.json({ error: "订单不存在" }, 404);

  try {
    const access = await assertOrderAccess(supabase, order, c);
    if (!access.ok) return c.json({ error: access.error }, access.status);
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "权限校验失败" },
      500,
    );
  }

  if (order.payment_type !== "cod") {
    return c.json({ error: "非货到付款订单无需审核" }, 400);
  }

  const rejectReason =
    typeof body.reject_reason === "string"
      ? body.reject_reason
      : typeof body.remark === "string"
        ? body.remark
        : null;

  // 无效订单 → 恢复作废前状态
  if (body.decision === "reopen") {
    const result = await applyCodReopen(supabase, order, actor, body.remark);
    if (!result.ok) return c.json({ error: result.error }, 400);

    const { data, error: reloadError } = await supabase
      .from("orders")
      .select("*")
      .eq("id", id)
      .single();

    if (reloadError) return c.json({ error: reloadError.message }, 500);

    return c.json(
      await attachOrderCurrencyOne(
        supabase,
        await attachActorsOne(supabase, data),
      ),
    );
  }

  const result = await applyCodPendingReview(
    supabase,
    order,
    body.decision,
    actor,
    rejectReason,
  );
  if (!result.ok) return c.json({ error: result.error }, 400);

  const { data, error: reloadError } = await supabase
    .from("orders")
    .select("*")
    .eq("id", id)
    .single();

  if (reloadError) return c.json({ error: reloadError.message }, 500);
  return c.json(
    await attachOrderCurrencyOne(
      supabase,
      await attachActorsOne(supabase, data),
    ),
  );
});

ordersRoutes.patch("/:id/revert", async (c) => {
  const id = c.req.param("id");
  const body = (await c.req.json().catch(() => ({}))) as {
    remark?: string | null;
  };
  const actor = actorFrom(c);

  const supabase = createServiceClient(c.env);
  const { data: order, error } = await supabase
    .from("orders")
    .select("id, status, payment_type, review_status, product_id")
    .eq("id", id)
    .maybeSingle();

  if (error) return c.json({ error: error.message }, 500);
  if (!order) return c.json({ error: "订单不存在" }, 404);

  try {
    const access = await assertOrderAccess(supabase, order, c);
    if (!access.ok) return c.json({ error: access.error }, access.status);
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "权限校验失败" },
      500,
    );
  }

  const result = await applyCodRevertStep(
    supabase,
    order,
    actor,
    body.remark ?? null,
  );
  if (!result.ok) return c.json({ error: result.error }, 400);

  const { data, error: reloadError } = await supabase
    .from("orders")
    .select("*")
    .eq("id", id)
    .single();

  if (reloadError) return c.json({ error: reloadError.message }, 500);

  return c.json(
    await attachOrderCurrencyOne(
      supabase,
      await attachActorsOne(supabase, data),
    ),
  );
});

ordersRoutes.patch("/:id/remark", async (c) => {
  const id = c.req.param("id");
  const body = (await c.req.json()) as { remark?: string | null };
  const actor = actorFrom(c);

  if (body.remark !== undefined && body.remark !== null && typeof body.remark !== "string") {
    return c.json({ error: "备注格式无效" }, 400);
  }

  const supabase = createServiceClient(c.env);
  const { data: before } = await supabase
    .from("orders")
    .select("id, remark, product_id")
    .eq("id", id)
    .maybeSingle();

  if (!before) return c.json({ error: "订单不存在" }, 404);

  try {
    const access = await assertOrderAccess(supabase, before, c);
    if (!access.ok) return c.json({ error: access.error }, access.status);
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "权限校验失败" },
      500,
    );
  }

  const { data, error } = await supabase
    .from("orders")
    .update({ remark: body.remark ?? null, updated_by: actor.id })
    .eq("id", id)
    .select("*")
    .maybeSingle();

  if (error) return c.json({ error: error.message }, 500);
  if (!data) return c.json({ error: "订单不存在" }, 404);

  await writeAuditLog(supabase, {
    entityType: "order",
    entityId: id,
    action: "remark_update",
    actor,
    fromValue: before?.remark ?? null,
    toValue: body.remark ?? null,
  });

  return c.json(
    await attachOrderCurrencyOne(
      supabase,
      await attachActorsOne(supabase, data),
    ),
  );
});
