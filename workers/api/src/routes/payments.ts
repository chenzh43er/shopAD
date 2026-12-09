import { Hono } from "hono";
import type { Context } from "hono";
import {
  assertOrderAccess,
  isSuperAdmin,
  listAccessibleProductIds,
} from "../lib/access";
import { writeAuditLog } from "../lib/audit";
import { createServiceClient } from "../lib/supabase";
import type { Env, Variables } from "../types";

type AppContext = Context<{ Bindings: Env; Variables: Variables }>;
type JsonRecord = Record<string, unknown>;

const PAYMENT_PAGE_MAX = 100;
const PENDING_ORDER_PAGE_SIZE = 30;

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
  const status = c.req.query("status")?.trim() ?? "";
  const keyword = (c.req.query("keyword") ?? "").replace(/[,，]/g, " ").trim();

  const supabase = createServiceClient(c.env);
  let query = supabase
    .from("payment_records")
    .select("*", { count: "exact" })
    .order("received_at", { ascending: false });

  if (status === "unbound") query = query.is("order_id", null);
  if (status === "bound") query = query.not("order_id", "is", null);
  if (keyword) {
    const pattern = `%${escapeLike(keyword)}%`;
    query = query.or(
      `reference.ilike.${pattern},bound_order_no.ilike.${pattern},provider_transaction_id.ilike.${pattern}`,
    );
  }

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

