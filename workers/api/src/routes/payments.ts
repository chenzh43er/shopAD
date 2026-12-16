import { Hono } from "hono";
import type { Context } from "hono";
import {
  assertOrderAccess,
  isSuperAdmin,
  listAccessibleProductIds,
} from "../lib/access";
import { writeAuditLog } from "../lib/audit";
import {
  createServiceClient,
  isPostgrestRangeNotSatisfiable,
} from "../lib/supabase";
import type { Env, Variables } from "../types";

type AppContext = Context<{ Bindings: Env; Variables: Variables }>;
type JsonRecord = Record<string, unknown>;

const PAYMENT_PAGE_MAX = 100;
const PENDING_ORDER_PAGE_SIZE = 30;
const REMARK_MAX_LEN = 500;
/** PostgREST 单次最多约 1000 行；导出用 range 分页拉全量 */
const EXPORT_FETCH_PAGE = 1000;

const PAYMENT_EXPORT_SELECT =
  "id, source, provider_transaction_id, event_id, event_name, account_id, reference, amount, currency, provider_status, provider_type, payer_name, payer_country_code, provider_created_at, settled_at, order_id, bound_order_no, bound_at, bound_by, remark, received_at, created_at, updated_at";

type ExportRangeQuery = {
  range: (
    from: number,
    to: number,
  ) => PromiseLike<{
    data: unknown[] | null;
    error: { message: string } | null;
  }>;
};

async function fetchAllPaymentRows(
  buildQuery: () => ExportRangeQuery,
): Promise<{ rows: JsonRecord[]; error: string | null }> {
  const all: JsonRecord[] = [];
  for (let from = 0; ; from += EXPORT_FETCH_PAGE) {
    const { data, error } = await buildQuery().range(
      from,
      from + EXPORT_FETCH_PAGE - 1,
    );
    if (error) {
      if (isPostgrestRangeNotSatisfiable(error)) break;
      return { rows: all, error: error.message };
    }
    const chunk = (data ?? []) as JsonRecord[];
    all.push(...chunk);
    if (chunk.length < EXPORT_FETCH_PAGE) break;
  }
  return { rows: all, error: null };
}

const PENDING_PAYMENT_ORDER_SELECT =
  "id, order_no, customer_name, customer_phone, total_amount, cod_amount, cod_paid, created_at, product_id, payment_records!payment_records_order_id_fkey(id), product:products!orders_product_id_fkey(currency:currencies!products_currency_id_fkey(id, code, name, name_zh, symbol, symbol_suffix))";

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function parsePageSize(value: string | undefined): number {
  return Math.min(parsePositiveInt(value, 20), PAYMENT_PAGE_MAX);
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );
}

/** PostgREST ilike 通配符转义 */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function actorFrom(c: AppContext) {
  return {
    id: c.get("userId"),
    email: c.get("userEmail"),
    name: c.get("userName"),
  };
}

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

type PaymentStatusFilter = "all" | "unbound" | "bound";

function parsePaymentStatus(
  raw: unknown,
): { ok: true; status: PaymentStatusFilter } | { ok: false; error: string } {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || value === "all") return { ok: true, status: "all" };
  if (value === "unbound" || value === "bound") {
    return { ok: true, status: value };
  }
  return { ok: false, error: "状态筛选无效，仅支持 all / unbound / bound" };
}

function parseRemarkBody(
  raw: unknown,
): { ok: true; remark: string | null } | { ok: false; error: string } {
  if (raw === null || raw === undefined || raw === "") {
    return { ok: true, remark: null };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "备注格式无效" };
  }
  const trimmed = raw.trim();
  if (trimmed.length > REMARK_MAX_LEN) {
    return { ok: false, error: `备注不能超过 ${REMARK_MAX_LEN} 个字符` };
  }
  return { ok: true, remark: trimmed || null };
}

type PaymentListFilters = {
  status: PaymentStatusFilter;
  keyword: string;
  dateFrom: string | null;
  dateTo: string | null;
};

function applyPaymentListFilters(source: any, filters: PaymentListFilters) {
  let query = source;
  if (filters.status === "unbound") query = query.is("order_id", null);
  if (filters.status === "bound") query = query.not("order_id", "is", null);
  if (filters.keyword) {
    const pattern = `%${escapeLike(filters.keyword)}%`;
    query = query.or(
      `reference.ilike.${pattern},bound_order_no.ilike.${pattern},provider_transaction_id.ilike.${pattern}`,
    );
  }
  if (filters.dateFrom) query = query.gte("received_at", filters.dateFrom);
  if (filters.dateTo) query = query.lte("received_at", filters.dateTo);
  return query;
}

function mapPendingOrder(row: JsonRecord) {
  const product = asRecord(row.product);
  const currency = asRecord(product?.currency);
  const paymentRecords = Array.isArray(row.payment_records)
    ? row.payment_records
    : [];
  const totalAmount = Number(row.total_amount ?? 0);
  const codAmount =
    row.cod_amount === null || row.cod_amount === undefined
      ? null
      : Number(row.cod_amount);
  return {
    id: asText(row.id),
    order_no: asText(row.order_no),
    customer_name: asText(row.customer_name),
    customer_phone: asText(row.customer_phone) || null,
    total_amount: Number.isFinite(totalAmount) ? totalAmount : 0,
    cod_amount:
      codAmount !== null && Number.isFinite(codAmount) ? codAmount : null,
    amount:
      codAmount !== null && Number.isFinite(codAmount)
        ? codAmount
        : Number.isFinite(totalAmount)
          ? totalAmount
          : 0,
    cod_paid: row.cod_paid === true,
    payment_bound: paymentRecords.length > 0,
    created_at: asText(row.created_at),
    currency: currency
      ? {
          id: asText(currency.id),
          code: asText(currency.code),
          name: asText(currency.name),
          name_zh: asText(currency.name_zh),
          symbol: asText(currency.symbol),
          symbol_suffix: currency.symbol_suffix === true,
        }
      : null,
  };
}

export const paymentsRoutes = new Hono<{
  Bindings: Env;
  Variables: Variables;
}>();

/** 收款记录列表 */
paymentsRoutes.get("/", async (c) => {
  const page = parsePositiveInt(c.req.query("page"), 1);
  const pageSize = parsePageSize(c.req.query("pageSize"));
  const statusParsed = parsePaymentStatus(c.req.query("status"));
  if (!statusParsed.ok) return c.json({ error: statusParsed.error }, 400);
  const keyword = (c.req.query("keyword") ?? "").replace(/[,，]/g, " ").trim();

  const dateFromParsed = parseOptionalDateBound(
    c.req.query("date_from"),
    "开始日期",
  );
  if (!dateFromParsed.ok) return c.json({ error: dateFromParsed.error }, 400);
  const dateToParsed = parseOptionalDateBound(c.req.query("date_to"), "结束日期");
  if (!dateToParsed.ok) return c.json({ error: dateToParsed.error }, 400);
  if (
    dateFromParsed.iso &&
    dateToParsed.iso &&
    dateFromParsed.iso > dateToParsed.iso
  ) {
    return c.json({ error: "开始日期不能晚于结束日期" }, 400);
  }

  const filters: PaymentListFilters = {
    status: statusParsed.status,
    keyword,
    dateFrom: dateFromParsed.iso,
    dateTo: dateToParsed.iso,
  };

  const supabase = createServiceClient(c.env);
  let query = supabase
    .from("payment_records")
    .select("*", { count: "exact" })
    .order("received_at", { ascending: false });
  query = applyPaymentListFilters(query, filters);

  const from = (page - 1) * pageSize;
  const { data, error, count } = await query.range(from, from + pageSize - 1);
  if (error) return c.json({ error: error.message }, 500);

  return c.json({
    data: data ?? [],
    total: count ?? 0,
    page,
    pageSize,
  });
});

/**
 * 导出收款记录（按当前日期筛选 + 可选绑定状态）
 * 返回 JSON，由前端生成 Excel。
 */
paymentsRoutes.post("/export", async (c) => {
  let body: JsonRecord;
  try {
    const parsed = asRecord(await c.req.json<unknown>());
    if (!parsed) return c.json({ error: "请求体格式无效" }, 400);
    body = parsed;
  } catch {
    return c.json({ error: "请求体格式无效" }, 400);
  }

  const statusParsed = parsePaymentStatus(body.status);
  if (!statusParsed.ok) return c.json({ error: statusParsed.error }, 400);

  const keyword =
    typeof body.keyword === "string"
      ? body.keyword.replace(/[,，]/g, " ").trim()
      : "";

  const dateFromParsed = parseOptionalDateBound(body.date_from, "开始日期");
  if (!dateFromParsed.ok) return c.json({ error: dateFromParsed.error }, 400);
  const dateToParsed = parseOptionalDateBound(body.date_to, "结束日期");
  if (!dateToParsed.ok) return c.json({ error: dateToParsed.error }, 400);
  if (
    dateFromParsed.iso &&
    dateToParsed.iso &&
    dateFromParsed.iso > dateToParsed.iso
  ) {
    return c.json({ error: "开始日期不能晚于结束日期" }, 400);
  }

  const filters: PaymentListFilters = {
    status: statusParsed.status,
    keyword,
    dateFrom: dateFromParsed.iso,
    dateTo: dateToParsed.iso,
  };

  const supabase = createServiceClient(c.env);
  const { rows, error } = await fetchAllPaymentRows(() => {
    let query = supabase
      .from("payment_records")
      .select(PAYMENT_EXPORT_SELECT)
      .order("received_at", { ascending: false });
    query = applyPaymentListFilters(query, filters);
    return query;
  });
  if (error) return c.json({ error }, 500);

  return c.json({
    data: rows,
    total: rows.length,
    status: filters.status,
    date_from: filters.dateFrom,
    date_to: filters.dateTo,
  });
});

/** 绑定弹窗：30 条/页待审核 COD 订单 */
paymentsRoutes.get("/pending-orders", async (c) => {
  const page = parsePositiveInt(c.req.query("page"), 1);
  const orderNo = c.req.query("order_no")?.trim() ?? "";
  const customerName = c.req.query("customer_name")?.trim() ?? "";
  const amountRaw = c.req.query("amount")?.trim() ?? "";
  let amount: number | null = null;
  if (amountRaw) {
    const parsedAmount = Number(amountRaw.replace(/,/g, ""));
    if (!Number.isFinite(parsedAmount) || parsedAmount < 0) {
      return c.json({ error: "金额格式无效" }, 400);
    }
    amount = parsedAmount;
  }
  const supabase = createServiceClient(c.env);

  let query = supabase
    .from("orders")
    .select(PENDING_PAYMENT_ORDER_SELECT, { count: "exact" })
    .eq("payment_type", "cod")
    .eq("status", "awaiting_review")
    .eq("review_status", "pending")
    // 已标记收款或已绑定收款的订单不再出现在绑定弹窗
    .eq("cod_paid", false)
    .order("created_at", { ascending: false });

  // 员工只能看到自己有权限的商品订单
  if (!isSuperAdmin(c)) {
    const accessible = await listAccessibleProductIds(supabase, c);
    if (accessible === "all") {
      // 超管分支已在上面排除，这里仅类型收窄
    } else if (accessible.length === 0) {
      return c.json({
        data: [],
        total: 0,
        page: 1,
        pageSize: PENDING_ORDER_PAGE_SIZE,
      });
    } else {
      query = query.in("product_id", accessible);
    }
  }

  if (orderNo) query = query.eq("order_no", orderNo);
  if (customerName) {
    query = query.ilike("customer_name", `%${escapeLike(customerName)}%`);
  }
  if (amount !== null) {
    const value = String(amount);
    // 弹窗展示金额优先取 cod_amount，缺失时回退 total_amount
    query = query.or(
      `cod_amount.eq.${value},and(cod_amount.is.null,total_amount.eq.${value})`,
    );
  }

  const from = (page - 1) * PENDING_ORDER_PAGE_SIZE;
  const { data, error, count } = await query.range(
    from,
    from + PENDING_ORDER_PAGE_SIZE - 1,
  );
  if (error) return c.json({ error: error.message }, 500);

  return c.json({
    data: ((data ?? []) as JsonRecord[]).map(mapPendingOrder),
    total: count ?? 0,
    page,
    pageSize: PENDING_ORDER_PAGE_SIZE,
  });
});

/** 添加 / 修改收款备注（留空则清空） */
paymentsRoutes.patch("/:id/remark", async (c) => {
  const paymentId = c.req.param("id");
  if (!isUuid(paymentId)) {
    return c.json({ error: "收款记录 ID 格式无效" }, 400);
  }

  let body: JsonRecord;
  try {
    const parsed = asRecord(await c.req.json<unknown>());
    if (!parsed) return c.json({ error: "请求体格式无效" }, 400);
    body = parsed;
  } catch {
    return c.json({ error: "请求体格式无效" }, 400);
  }

  const remarkParsed = parseRemarkBody(body.remark);
  if (!remarkParsed.ok) return c.json({ error: remarkParsed.error }, 400);

  const supabase = createServiceClient(c.env);
  const { data: updated, error: updateError } = await supabase
    .from("payment_records")
    .update({ remark: remarkParsed.remark })
    .eq("id", paymentId)
    .select("*")
    .maybeSingle();
  if (updateError) return c.json({ error: updateError.message }, 500);
  if (!updated) return c.json({ error: "收款记录不存在" }, 404);

  return c.json({ ok: true, data: updated });
});

/** 绑定一笔收款到待审核订单，并标记付款 */
paymentsRoutes.post("/:id/bind", async (c) => {
  const paymentId = c.req.param("id");
  if (!isUuid(paymentId)) {
    return c.json({ error: "收款记录 ID 格式无效" }, 400);
  }

  let body: JsonRecord;
  try {
    const parsed = asRecord(await c.req.json<unknown>());
    if (!parsed) return c.json({ error: "请求体格式无效" }, 400);
    body = parsed;
  } catch {
    return c.json({ error: "请求体格式无效" }, 400);
  }

  const orderId = asText(body.order_id);
  if (!isUuid(orderId)) {
    return c.json({ error: "订单 ID 格式无效" }, 400);
  }

  const supabase = createServiceClient(c.env);
  const { data: payment, error: paymentError } = await supabase
    .from("payment_records")
    .select("id, order_id, amount, currency, reference")
    .eq("id", paymentId)
    .maybeSingle();
  if (paymentError) return c.json({ error: paymentError.message }, 500);
  if (!payment) return c.json({ error: "收款记录不存在" }, 404);
  if (payment.order_id) {
    return c.json(
      { error: "该收款记录已绑定订单", order_id: payment.order_id },
      409,
    );
  }

  const { data: order, error: orderError } = await supabase
    .from("orders")
    .select(
      "id, order_no, product_id, status, payment_type, review_status",
    )
    .eq("id", orderId)
    .maybeSingle();
  if (orderError) return c.json({ error: orderError.message }, 500);
  if (!order) return c.json({ error: "订单不存在" }, 404);

  const access = await assertOrderAccess(supabase, order, c);
  if (!access.ok) return c.json({ error: access.error }, access.status);

  if (order.payment_type !== "cod") {
    return c.json({ error: "仅支持绑定货到付款订单" }, 409);
  }
  if (order.status !== "awaiting_review" || order.review_status !== "pending") {
    return c.json({ error: "仅支持绑定待审核订单" }, 409);
  }

  const actor = actorFrom(c);
  const { data: resultRaw, error: rpcError } = await supabase.rpc(
    "bind_payment_to_order",
    {
      p_payment_id: paymentId,
      p_order_id: orderId,
      p_actor_id: actor.id,
    },
  );
  if (rpcError) return c.json({ error: rpcError.message }, 500);

  const result = asRecord(resultRaw);
  if (!result || result.ok !== true) {
    const message = asText(result?.error) || "绑定失败";
    const status = message.includes("不存在") ? 404 : 409;
    return c.json({ error: message }, status);
  }

  await writeAuditLog(supabase, {
    entityType: "order",
    entityId: orderId,
    action: "cod_paid",
    actor,
    fromValue: "未付款",
    toValue: "已付款",
    remark: `银行收款 ${asText(payment.currency)} ${Number(payment.amount).toFixed(2)}（Reference ${asText(payment.reference) || "—"}）已绑定；导出「代收货款」留空`,
  });

  return c.json({
    ok: true,
    payment_id: paymentId,
    order_id: orderId,
    order_no: asText(result.order_no) || asText(order.order_no),
    cod_paid: true,
  });
});

