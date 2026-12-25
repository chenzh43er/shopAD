import { Hono } from "hono";
import type {
  CreateWhatsappNumberInput,
  UpdateWhatsappNumberInput,
} from "@shopad/shared";
import { createServiceClient, isPostgrestRangeNotSatisfiable } from "../lib/supabase";
import { requireSuperAdmin } from "../middleware/auth";
import type { Env, Variables } from "../types";

/**
 * WhatsApp 号码池：牛信云（NX）后台 62 开头的号码，手动维护。
 * 同一时刻只允许一个号码为「当前发送号码」，模板发送与客户建联都用它。
 * 计费：Meta 每自然月前 1000 条免费，之后 0.2 CNY/条，故记录每月已发条数供切换参考。
 */
export const whatsappRoutes = new Hono<{
  Bindings: Env;
  Variables: Variables;
}>();

/** 印尼号：62 开头，8~15 位数字 */
const PHONE_RE = /^62\d{7,14}$/;

/** Meta 每个自然月前 1000 条免费，之后约 0.2 CNY/条 */
const FREE_MONTHLY_QUOTA = 1000;

type WhatsappNumberRow = {
  id: string;
  phone: string;
  label: string | null;
  is_active: boolean;
  monthly_used: number;
  monthly_period: string | null;
  created_at: string;
};

function normalizePhone(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const digits = raw.replace(/[^\d]/g, "");
  return digits || null;
}

function currentPeriod(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * 跨月自动归零：任何涉及额度的读写前调用。
 * 不依赖定时任务，1 号后第一次访问就把所有号码的上月计数清掉。
 */
async function ensureMonthlyRollover(
  supabase: ReturnType<typeof createServiceClient>,
): Promise<string> {
  const period = currentPeriod();
  const now = new Date().toISOString();
  const { error } = await supabase
    .from("whatsapp_numbers")
    .update({ monthly_used: 0, monthly_period: period, updated_at: now })
    .or(`monthly_period.neq.${period},monthly_period.is.null`);
  if (error) {
    console.error("whatsapp monthly rollover failed:", error.message);
  }
  return period;
}

async function listNumbers(
  supabase: ReturnType<typeof createServiceClient>,
): Promise<WhatsappNumberRow[]> {
  const { data, error } = await supabase
    .from("whatsapp_numbers")
    .select("id, phone, label, is_active, monthly_used, monthly_period, created_at")
    .order("created_at", { ascending: true });
  if (error) throw error;
  return (data ?? []) as WhatsappNumberRow[];
}

/** 切换当前号：先清旧 active，再激活目标（部分唯一索引兜底） */
async function setActiveNumber(
  supabase: ReturnType<typeof createServiceClient>,
  id: string,
) {
  const now = new Date().toISOString();
  const { error: clearError } = await supabase
    .from("whatsapp_numbers")
    .update({ is_active: false })
    .eq("is_active", true)
    .neq("id", id);
  if (clearError) return { data: null, error: clearError };
  const { data, error } = await supabase
    .from("whatsapp_numbers")
    .update({ is_active: true, activated_at: now, updated_at: now })
    .eq("id", id)
    .select(
      "id, phone, label, is_active, monthly_used, monthly_period, activated_at",
    )
    .single();
  return { data, error };
}

function trimOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const t = value.trim();
  return t || null;
}

function parseMonthlyUsed(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.floor(value);
}

/** 后台列表 */
whatsappRoutes.get("/", async (c) => {
  const supabase = createServiceClient(c.env);
  const period = await ensureMonthlyRollover(supabase);
  const { data, error } = await supabase
    .from("whatsapp_numbers")
    .select(
      "id, phone, label, region_id, is_active, activated_at, monthly_period, monthly_used, note, created_at, updated_at",
    )
    .order("is_active", { ascending: false })
    .order("created_at", { ascending: true });
  if (error) return c.json({ error: error.message }, 500);

  // 跨月自动归零展示（写回留到下次修改，避免列表请求产生写操作）
  const rows = (data ?? []).map((row) => ({
    ...row,
    monthly_used:
      row.monthly_period === period ? Number(row.monthly_used ?? 0) : 0,
  }));

  return c.json({
    data: rows,
    period,
    free_quota: FREE_MONTHLY_QUOTA,
    all_exhausted:
      rows.length > 0 &&
      rows.every((row) => Number(row.monthly_used ?? 0) >= FREE_MONTHLY_QUOTA),
  });
});

/** 发送记录：先筛选、再分页，保留原发送号码和计费月查询。 */
whatsappRoutes.get("/messages", requireSuperAdmin, async (c) => {
  const phone = normalizePhone(c.req.query("phone") ?? "") ?? undefined;
  const period = c.req.query("period")?.trim();
  const orderNo = c.req.query("order_no")?.trim();
  const recipientRaw = c.req.query("recipient_phone")?.trim();
  const recipient = normalizePhone(recipientRaw);
  const dateFrom = c.req.query("date_from")?.trim();
  const dateTo = c.req.query("date_to")?.trim();
  const validTime = (value: string) =>
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
  if (orderNo && orderNo.length > 64) {
    return c.json({ error: "订单号不能超过 64 个字符" }, 400);
  }
  if (recipientRaw && (!/^[+\d\s()-]+$/.test(recipientRaw) || !recipient || !/^\d{7,15}$/.test(recipient))) {
    return c.json({ error: "请输入完整的客户号码（7–15 位数字）" }, 400);
  }
  if ((dateFrom && !validTime(dateFrom)) || (dateTo && !validTime(dateTo)) ||
      (dateFrom && dateTo && dateFrom >= dateTo)) {
    return c.json({ error: "发送时间范围无效" }, 400);
  }
  const limitRaw = Number(c.req.query("limit") ?? "100");
  const limit = Math.min(
    Math.max(Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 100, 1),
    500,
  );
  const page = Number(c.req.query("page") ?? "1");
  const offset = (page - 1) * limit;
  if (!Number.isSafeInteger(page) || page < 1 || offset > 2_147_483_647 - limit) {
    return c.json({ error: "页码无效" }, 400);
  }

  const supabase = createServiceClient(c.env);
  let query = supabase
    .from("whatsapp_messages")
    .select(
      "id, phone, recipient_phone, order_no, template, source, period, status, monthly_seq, billable, created_at",
      { count: "exact" },
    )
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .range(offset, offset + limit - 1);
  if (phone) query = query.eq("phone", phone);
  if (period) query = query.eq("period", period);
  if (orderNo) query = query.eq("order_no", orderNo);
  if (recipient) {
    const canonical = recipient.startsWith("08") ? `62${recipient.slice(1)}` : recipient;
    const local = canonical.startsWith("628") ? `0${canonical.slice(2)}` : canonical;
    query = canonical === local
      ? query.eq("recipient_phone", canonical)
      : query.in("recipient_phone", [canonical, local]);
  }
  if (dateFrom) query = query.gte("created_at", dateFrom);
  if (dateTo) query = query.lt("created_at", dateTo);

  const { data, count, error } = await query;
  if (isPostgrestRangeNotSatisfiable(error)) {
    return c.json({ data: [], total: count ?? 0, period: currentPeriod() });
  }
  if (error) return c.json({ error: error.message }, 500);
  return c.json({ data: data ?? [], total: count ?? 0, period: currentPeriod() });
});

/** 新增号码（手动从 NX 后台抄进来） */
whatsappRoutes.post("/", requireSuperAdmin, async (c) => {
  const body = (await c.req.json()) as CreateWhatsappNumberInput;
  const phone = normalizePhone(body.phone);
  if (!phone) return c.json({ error: "请输入号码" }, 400);
  if (!PHONE_RE.test(phone)) {
    return c.json({ error: "号码须为 62 开头的印尼号码（纯数字）" }, 400);
  }

  const monthlyUsed = parseMonthlyUsed(body.monthly_used) ?? 0;
  const supabase = createServiceClient(c.env);
  const { data, error } = await supabase
    .from("whatsapp_numbers")
    .insert({
      phone,
      label: trimOrNull(body.label),
      region_id: trimOrNull(body.region_id),
      is_active: false,
      monthly_period: currentPeriod(),
      monthly_used: monthlyUsed,
      note: trimOrNull(body.note),
    })
    .select(
      "id, phone, label, region_id, is_active, activated_at, monthly_period, monthly_used, note, created_at, updated_at",
    )
    .single();
  if (error) {
    if (/duplicate|unique/i.test(error.message)) {
      return c.json({ error: "该号码已在号码池中" }, 409);
    }
    return c.json({ error: error.message }, 500);
  }
  return c.json({ data }, 201);
});

/** 改备注名 / 本月已发条数 / 备注 */
whatsappRoutes.patch("/:id", requireSuperAdmin, async (c) => {
  const id = c.req.param("id");
  const body = (await c.req.json()) as UpdateWhatsappNumberInput;
  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };

  if (body.label !== undefined) patch.label = trimOrNull(body.label);
  if (body.note !== undefined) patch.note = trimOrNull(body.note);
  if (body.monthly_used !== undefined) {
    const used = parseMonthlyUsed(body.monthly_used);
    if (used === null) return c.json({ error: "已发条数须为非负整数" }, 400);
    patch.monthly_used = used;
    patch.monthly_period = currentPeriod();
  }

  const supabase = createServiceClient(c.env);
  const { data, error } = await supabase
    .from("whatsapp_numbers")
    .update(patch)
    .eq("id", id)
    .select(
      "id, phone, label, region_id, is_active, activated_at, monthly_period, monthly_used, note, created_at, updated_at",
    )
    .maybeSingle();
  if (error) return c.json({ error: error.message }, 500);
  if (!data) return c.json({ error: "号码不存在" }, 404);
  return c.json({ data });
});

/** 切换当前发送号码：先把旧号全部置 false，再激活目标号 */
whatsappRoutes.post("/:id/activate", requireSuperAdmin, async (c) => {
  const id = c.req.param("id");
  const supabase = createServiceClient(c.env);
  const period = await ensureMonthlyRollover(supabase);

  const { data: target, error: targetError } = await supabase
    .from("whatsapp_numbers")
    .select("id, phone, monthly_period, monthly_used")
    .eq("id", id)
    .maybeSingle();
  if (targetError) return c.json({ error: targetError.message }, 500);
  if (!target) return c.json({ error: "号码不存在" }, 404);

  const { error: clearError } = await supabase
    .from("whatsapp_numbers")
    .update({ is_active: false })
    .eq("is_active", true)
    .neq("id", id);
  if (clearError) return c.json({ error: clearError.message }, 500);

  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from("whatsapp_numbers")
    .update({
      is_active: true,
      activated_at: now,
      updated_at: now,
      monthly_period: period,
      monthly_used:
        target.monthly_period === period ? Number(target.monthly_used ?? 0) : 0,
    })
    .eq("id", id)
    .select(
      "id, phone, label, region_id, is_active, activated_at, monthly_period, monthly_used, note, created_at, updated_at",
    )
    .single();
  if (error) return c.json({ error: error.message }, 500);
  return c.json({ data });
});

/** 删除号码（当前使用中的不可删） */
whatsappRoutes.delete("/:id", requireSuperAdmin, async (c) => {
  const id = c.req.param("id");
  const supabase = createServiceClient(c.env);

  const { data: row, error: readError } = await supabase
    .from("whatsapp_numbers")
    .select("id, is_active")
    .eq("id", id)
    .maybeSingle();
  if (readError) return c.json({ error: readError.message }, 500);
  if (!row) return c.json({ error: "号码不存在" }, 404);
  if (row.is_active) {
    return c.json({ error: "当前使用中的号码不能删除，请先切换到其他号码" }, 400);
  }

  const { error } = await supabase.from("whatsapp_numbers").delete().eq("id", id);
  if (error) return c.json({ error: error.message }, 500);
  return c.json({ ok: true });
});

/**
 * 公开读当前号码：前台商城下单成功页 / wa.me 链接用。
 * 无需登录，只暴露号码与备注名。
 */
async function authorizeWhatsappWrite(provided: string | undefined, secret: string | undefined) {
  if (!provided || !secret || provided.length > 256) return false;
  const bytes = new TextEncoder();
  const [actual, expected] = await Promise.all([
    crypto.subtle.digest("SHA-256", bytes.encode(provided)),
    crypto.subtle.digest("SHA-256", bytes.encode(secret)),
  ]);
  return crypto.subtle.timingSafeEqual(actual, expected);
}

export function registerPublicWhatsappRoutes(
  app: Hono<{ Bindings: Env; Variables: Variables }>,
) {
  app.get("/api/public/whatsapp", async (c) => {
    c.header("Cache-Control", "no-store");
    const supabase = createServiceClient(c.env);
    const { data, error } = await supabase
      .from("whatsapp_numbers")
      .select("phone, label")
      .eq("is_active", true)
      .maybeSingle();
    if (error) return c.json({ phone: null, label: null }, 200);
    return c.json({ phone: data?.phone ?? null, label: data?.label ?? null });
  });

  /**
   * 发送前取号（前台商城下单链路调用）：
   * 当前号当月未满 1000 条就继续用；满了自动切到剩余额度最多的号；
   * 所有号码都满 1000 条时不切换，返回 over_quota 让调用方照常发但计费。
   */
  app.post("/api/public/whatsapp/next", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!(await authorizeWhatsappWrite(c.req.header("x-whatsapp-internal-secret"), c.env.WHATSAPP_INTERNAL_SECRET))) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const supabase = createServiceClient(c.env);
    const period = await ensureMonthlyRollover(supabase);
    let rows: WhatsappNumberRow[];
    try {
      rows = await listNumbers(supabase);
    } catch (e) {
      return c.json({
        phone: null,
        switched: false,
        over_quota: false,
        period,
        error: e instanceof Error ? e.message : "读取号码池失败",
      });
    }

    const used = (row: WhatsappNumberRow) => Number(row.monthly_used ?? 0);
    const current = rows.find((row) => row.is_active) ?? null;

    if (current && used(current) < FREE_MONTHLY_QUOTA) {
      return c.json({
        phone: current.phone,
        label: current.label,
        switched: false,
        previous_phone: null,
        over_quota: false,
        monthly_used: used(current),
        period,
      });
    }

    const candidates = rows
      .filter((row) => !row.is_active && used(row) < FREE_MONTHLY_QUOTA)
      .sort(
        (a, b) =>
          used(a) - used(b) || a.created_at.localeCompare(b.created_at),
      );
    const target = candidates[0] ?? null;

    if (!target) {
      return c.json({
        phone: current?.phone ?? null,
        label: current?.label ?? null,
        switched: false,
        previous_phone: null,
        over_quota: true,
        all_exhausted: true,
        monthly_used: current ? used(current) : 0,
        period,
      });
    }

    const activated = await setActiveNumber(supabase, target.id);
    if (activated.error || !activated.data) {
      return c.json({
        phone: current?.phone ?? null,
        label: current?.label ?? null,
        switched: false,
        previous_phone: null,
        over_quota: true,
        period,
        error: activated.error?.message ?? "切换号码失败",
      });
    }

    const picked = activated.data as {
      phone: string;
      label: string | null;
      monthly_used: number;
    };
    return c.json({
      phone: picked.phone,
      label: picked.label,
      switched: true,
      previous_phone: current?.phone ?? null,
      over_quota: false,
      monthly_used: Number(picked.monthly_used ?? 0),
      period,
    });
  });

  /**
   * 模板发送成功后回传计数（前台商城服务端调用）。
   * 只给已登记的号码 +1，跨月自动归零；表未迁移或号码不存在时返回 ok:false，
   * 调用方按「计数失败不影响下单」处理。
   */
  app.post("/api/public/whatsapp/sent", async (c) => {
    if (!(await authorizeWhatsappWrite(c.req.header("x-whatsapp-internal-secret"), c.env.WHATSAPP_INTERNAL_SECRET))) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const body = (await c.req.json().catch(() => null)) as {
      phone?: unknown;
      to?: unknown;
      order_no?: unknown;
      template?: unknown;
      source?: unknown;
      status?: unknown;
    } | null;
    const phone = normalizePhone(body?.phone);
    if (!phone) return c.json({ ok: false, error: "phone required" }, 400);

    const status = body?.status ?? "success";
    if (status !== "success" && status !== "failed") {
      return c.json({ ok: false, error: "invalid status" }, 400);
    }
    const smallText = (value: unknown) =>
      typeof value === "string" ? value.trim().slice(0, 64) || null : null;
    const supabase = createServiceClient(c.env);
    const { error } = await supabase.rpc("record_whatsapp_send", {
      p_phone: phone,
      p_recipient: normalizePhone(body?.to),
      p_order_no: smallText(body?.order_no),
      p_template: smallText(body?.template),
      p_source: smallText(body?.source),
      p_period: currentPeriod(),
      p_status: status,
    });
    if (error) {
      console.error("whatsapp message log failed:", error.message);
      return c.json({ ok: false, error: "recording failed" }, 502);
    }
    return c.json({ ok: true });
  });
}
