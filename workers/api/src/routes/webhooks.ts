import { Hono } from "hono";
import type { Context } from "hono";
import { createServiceClient } from "../lib/supabase";
import type { Env } from "../types";

type JsonRecord = Record<string, unknown>;
type WebhookContext = Context<{ Bindings: Env }>;

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function parseAmount(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== "string") return null;
  const normalized = value.replace(/,/g, "").trim();
  if (!normalized) return null;
  const amount = Number(normalized);
  return Number.isFinite(amount) ? amount : null;
}

function parseProviderDate(value: unknown): string | null {
  const raw = asText(value);
  if (!raw) return null;
  // 样本：2017-03-20T14:00:01+1100（ISO 时区缺少冒号）
  const normalized = raw.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function providedToken(c: WebhookContext): string {
  const auth = c.req.header("Authorization") ?? "";
  return (
    c.req.param("token") ||
    c.req.query("token") ||
    c.req.header("x-webhook-token") ||
    (auth.startsWith("Bearer ") ? auth.slice(7) : "")
  ).trim();
}

async function handleBankWebhook(c: WebhookContext) {
  const expected = c.env.BANK_WEBHOOK_SECRET?.trim() ?? "";
  if (expected) {
    const token = providedToken(c);
    if (!token || !timingSafeEqual(token, expected)) {
      return c.json({ error: "invalid webhook token" }, 401);
    }
  } else {
    console.warn(
      "BANK_WEBHOOK_SECRET is not configured; bank webhook is unauthenticated",
    );
  }

  let payload: JsonRecord;
  try {
    const body = await c.req.json<unknown>();
    const record = asRecord(body);
    if (!record) return c.json({ error: "invalid JSON payload" }, 400);
    payload = record;
  } catch {
    return c.json({ error: "invalid JSON payload" }, 400);
  }

  const data = asRecord(payload.data) ?? payload;
  const eventName = asText(payload.name) || asText(payload.event);
  if (eventName && eventName !== "deposit.settled") {
    return c.json({ ok: true, ignored: true, reason: "event_not_supported" });
  }

  const providerStatus = asText(data.status).toUpperCase();
  if (providerStatus && providerStatus !== "SETTLED") {
    return c.json({ ok: true, ignored: true, reason: "not_settled" });
  }

  const expectedGlobalAccountId =
    c.env.BANK_GLOBAL_ACCOUNT_ID?.trim() ?? "";
  if (!expectedGlobalAccountId) {
    console.error(
      "BANK_GLOBAL_ACCOUNT_ID is not configured; rejecting bank webhook",
    );
    return c.json({ error: "bank webhook is not configured" }, 500);
  }

  const globalAccountId = asText(data.global_account_id);
  if (globalAccountId !== expectedGlobalAccountId) {
    console.warn("bank webhook ignored by global_account_id", {
      event_id: asText(payload.id) || null,
      global_account_id: globalAccountId || null,
    });
    return c.json({
      ok: true,
      ignored: true,
      reason: "global_account_not_allowed",
    });
  }

  const amount = parseAmount(data.amount);
  if (amount === null || amount <= 0) {
    return c.json({ error: "amount must be a positive number" }, 400);
  }

  const fee = asRecord(data.fee);
  const currency = (
    asText(data.currency) || asText(fee?.currency)
  ).toUpperCase();
  if (!/^[A-Z]{2,8}$/.test(currency)) {
    return c.json({ error: "currency is required" }, 400);
  }

  const providerTransactionId =
    asText(data.provider_transaction_id) ||
    asText(data.id) ||
    asText(payload.id);
  if (!providerTransactionId) {
    return c.json({ error: "provider_transaction_id is required" }, 400);
  }

  const reference =
    asText(data.reference) ||
    asText(data.provider_transaction_id) ||
    asText(data.id) ||
    providerTransactionId;
  const payer = asRecord(data.payer);
  const supabase = createServiceClient(c.env);
  const source = "bank_webhook";

  const { data: existing, error: existingError } = await supabase
    .from("payment_records")
    .select("id, order_id")
    .eq("source", source)
    .eq("provider_transaction_id", providerTransactionId)
    .maybeSingle();
  if (existingError) {
    console.error("payment_records duplicate lookup failed:", existingError.message);
    return c.json({ error: "failed to check duplicate webhook" }, 500);
  }
  if (existing) {
    return c.json({
      ok: true,
      duplicate: true,
      id: existing.id,
      bound: Boolean(existing.order_id),
    });
  }

  const row = {
    source,
    provider_transaction_id: providerTransactionId,
    event_id: asText(payload.id) || null,
    event_name: eventName || null,
    account_id: asText(payload.account_id) || null,
    reference,
    amount,
    currency,
    provider_status: providerStatus || null,
    provider_type: asText(data.type) || null,
    payer_name: asText(payer?.name) || null,
    payer_country_code: asText(payer?.country_code) || null,
    provider_created_at: parseProviderDate(data.created_at),
    settled_at: parseProviderDate(data.settled_at),
    raw_payload: payload,
  };

  const { data: inserted, error: insertError } = await supabase
    .from("payment_records")
    .insert(row)
    .select("id")
    .single();

  if (insertError) {
    if (insertError.code === "23505") {
      const { data: duplicate } = await supabase
        .from("payment_records")
        .select("id, order_id")
        .eq("source", source)
        .eq("provider_transaction_id", providerTransactionId)
        .maybeSingle();
      if (duplicate) {
        return c.json({
          ok: true,
          duplicate: true,
          id: duplicate.id,
          bound: Boolean(duplicate.order_id),
        });
      }
    }
    console.error("payment_records insert failed:", insertError.message);
    return c.json({ error: "failed to save payment record" }, 500);
  }

  return c.json({
    ok: true,
    duplicate: false,
    id: inserted.id,
    amount,
    currency,
    reference,
  });
}

export const webhookRoutes = new Hono<{ Bindings: Env }>();

// 兼容两种配置：token 放路径（推荐）或 query/header。
webhookRoutes.post("/bank", handleBankWebhook);
webhookRoutes.post("/bank/:token", handleBankWebhook);

