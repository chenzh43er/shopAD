import { Hono } from "hono";
import type { UpsertProductCategoryInput } from "@shopad/shared";
import {
  assertProductAccess,
  scopeProductsByOwner,
} from "../lib/access";
import { createServiceClient } from "../lib/supabase";
import type { Env, Variables } from "../types";

function trimRequired(
  value: unknown,
  label: string,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof value !== "string" || !value.trim()) {
    return { ok: false, error: `${label}不能为空` };
  }
  return { ok: true, value: value.trim() };
}

function parseCategoryBody(
  body: UpsertProductCategoryInput,
  partial = false,
): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  const data: Record<string, unknown> = {};

  if (!partial || body.name !== undefined) {
    const name = trimRequired(body.name, "分类名称");
    if (!name.ok) return name;
    if (name.value.length > 120) {
      return { ok: false, error: "分类名称过长" };
    }
    data.name = name.value;
  }

  if (body.remark !== undefined) {
    if (body.remark === null || body.remark === "") {
      data.remark = null;
    } else if (typeof body.remark !== "string") {
      return { ok: false, error: "备注无效" };
    } else {
      const remark = body.remark.trim();
      if (remark.length > 500) {
        return { ok: false, error: "备注过长" };
      }
      data.remark = remark || null;
    }
  }

  return { ok: true, data };
}

function parseProductIds(
  value: unknown,
): { ok: true; ids: string[] | undefined } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, ids: undefined };
  if (!Array.isArray(value)) {
    return { ok: false, error: "商品列表无效" };
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) {
      return { ok: false, error: "商品列表无效" };
    }
    const id = item.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return { ok: true, ids };
}

async function syncCategoryProducts(
  supabase: ReturnType<typeof createServiceClient>,
  categoryId: string,
  productIds: string[],
  c: import("hono").Context<{ Bindings: Env; Variables: Variables }>,
): Promise<{ ok: true } | { ok: false; error: string; status: 400 | 403 | 500 }> {
  for (const productId of productIds) {
    try {
      const access = await assertProductAccess(supabase, productId, c);
      if (!access.ok) {
        return {
          ok: false,
          error: access.error || "无权操作所选商品",
          status: access.status === 404 ? 400 : access.status,
        };
      }
    } catch (e) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : "权限校验失败",
        status: 500,
      };
    }
  }

  let accessibleCurrentIds: string[] = [];
  try {
    const scopedQuery = supabase
      .from("products")
      .select("id")
      .eq("category_id", categoryId);
    const scoped = await scopeProductsByOwner(scopedQuery, supabase, c);
    if (scoped.ok) {
      const { data: scopedRows, error: scopedError } = await scoped.query;
      if (scopedError) {
        return { ok: false, error: scopedError.message, status: 500 };
      }
      accessibleCurrentIds = (scopedRows ?? []).map(
        (r: { id: string }) => r.id,
      );
    }
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "权限校验失败",
      status: 500,
    };
  }

  const nextSet = new Set(productIds);
  const toClear = accessibleCurrentIds.filter((id) => !nextSet.has(id));

  if (toClear.length > 0) {
    const { error: clearError } = await supabase
      .from("products")
      .update({ category_id: null })
      .in("id", toClear);
    if (clearError) {
      return { ok: false, error: clearError.message, status: 500 };
    }
  }

  if (productIds.length > 0) {
    const { error: assignError } = await supabase
      .from("products")
      .update({ category_id: categoryId })
      .in("id", productIds);
    if (assignError) {
      return { ok: false, error: assignError.message, status: 500 };
    }
  }

  return { ok: true };
}

async function attachProductMeta(
  supabase: ReturnType<typeof createServiceClient>,
  rows: Array<Record<string, unknown> & { id: string }>,
  withIds: boolean,
) {
  if (rows.length === 0) return rows;
  const ids = rows.map((r) => r.id);
  const { data: products, error } = await supabase
    .from("products")
    .select("id, category_id")
    .in("category_id", ids)
    .neq("status", "off_sale");
  if (error) throw new Error(error.message);

  const byCategory = new Map<string, string[]>();
  for (const p of products ?? []) {
    const cid = p.category_id as string | null;
    if (!cid) continue;
    const list = byCategory.get(cid) ?? [];
    list.push(p.id as string);
    byCategory.set(cid, list);
  }

  return rows.map((row) => {
    const productIds = byCategory.get(row.id) ?? [];
    return {
      ...row,
      product_count: productIds.length,
      ...(withIds ? { product_ids: productIds } : {}),
    };
  });
}

export const productCategoriesRoutes = new Hono<{
  Bindings: Env;
  Variables: Variables;
}>();

productCategoriesRoutes.get("/", async (c) => {
  const supabase = createServiceClient(c.env);
  const q = supabase
    .from("product_categories")
    .select("*")
    .order("name", { ascending: true });

  const { data, error } = await q;
  if (error) return c.json({ error: error.message }, 500);

  try {
    const withMeta = await attachProductMeta(
      supabase,
      (data as Array<Record<string, unknown> & { id: string }>) ?? [],
      false,
    );
    return c.json({ data: withMeta, total: withMeta.length });
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "加载分类失败" },
      500,
    );
  }
});

productCategoriesRoutes.get("/:id", async (c) => {
  const id = c.req.param("id");
  const supabase = createServiceClient(c.env);
  const { data, error } = await supabase
    .from("product_categories")
    .select("*")
    .eq("id", id)
    .maybeSingle();

  if (error) return c.json({ error: error.message }, 500);
  if (!data) return c.json({ error: "分类不存在" }, 404);

  try {
    const [withMeta] = await attachProductMeta(
      supabase,
      [data as Record<string, unknown> & { id: string }],
      true,
    );
    return c.json(withMeta);
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "加载分类失败" },
      500,
    );
  }
});

productCategoriesRoutes.post("/", async (c) => {
  const body = (await c.req.json()) as UpsertProductCategoryInput;
  const parsed = parseCategoryBody(body, false);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);

  const productIdsParsed = parseProductIds(body.product_ids);
  if (!productIdsParsed.ok) {
    return c.json({ error: productIdsParsed.error }, 400);
  }

  const supabase = createServiceClient(c.env);
  const row = {
    remark: null,
    ...parsed.data,
  };

  const { data, error } = await supabase
    .from("product_categories")
    .insert(row)
    .select("*")
    .single();

  if (error) {
    if (/product_categories_name_unique|duplicate key/i.test(error.message)) {
      return c.json({ error: "分类名称已存在" }, 400);
    }
    return c.json({ error: error.message }, 500);
  }

  if (productIdsParsed.ids) {
    const synced = await syncCategoryProducts(
      supabase,
      data.id,
      productIdsParsed.ids,
      c,
    );
    if (!synced.ok) {
      return c.json({ error: synced.error }, synced.status);
    }
  }

  try {
    const [withMeta] = await attachProductMeta(
      supabase,
      [data as Record<string, unknown> & { id: string }],
      true,
    );
    return c.json(withMeta, 201);
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "创建分类失败" },
      500,
    );
  }
});

productCategoriesRoutes.put("/:id", async (c) => {
  const id = c.req.param("id");
  const body = (await c.req.json()) as UpsertProductCategoryInput;
  const parsed = parseCategoryBody(body, true);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);

  const productIdsParsed = parseProductIds(body.product_ids);
  if (!productIdsParsed.ok) {
    return c.json({ error: productIdsParsed.error }, 400);
  }

  if (
    Object.keys(parsed.data).length === 0 &&
    productIdsParsed.ids === undefined
  ) {
    return c.json({ error: "没有可更新的字段" }, 400);
  }

  const supabase = createServiceClient(c.env);

  let data = null as Record<string, unknown> & { id: string } | null;
  if (Object.keys(parsed.data).length > 0) {
    const updated = await supabase
      .from("product_categories")
      .update(parsed.data)
      .eq("id", id)
      .select("*")
      .maybeSingle();
    if (updated.error) {
      if (
        /product_categories_name_unique|duplicate key/i.test(
          updated.error.message,
        )
      ) {
        return c.json({ error: "分类名称已存在" }, 400);
      }
      return c.json({ error: updated.error.message }, 500);
    }
    if (!updated.data) return c.json({ error: "分类不存在" }, 404);
    data = updated.data as Record<string, unknown> & { id: string };
  } else {
    const existing = await supabase
      .from("product_categories")
      .select("*")
      .eq("id", id)
      .maybeSingle();
    if (existing.error) return c.json({ error: existing.error.message }, 500);
    if (!existing.data) return c.json({ error: "分类不存在" }, 404);
    data = existing.data as Record<string, unknown> & { id: string };
  }

  if (productIdsParsed.ids) {
    const synced = await syncCategoryProducts(
      supabase,
      id,
      productIdsParsed.ids,
      c,
    );
    if (!synced.ok) {
      return c.json({ error: synced.error }, synced.status);
    }
  }

  try {
    const [withMeta] = await attachProductMeta(supabase, [data], true);
    return c.json(withMeta);
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "更新分类失败" },
      500,
    );
  }
});

productCategoriesRoutes.delete("/:id", async (c) => {
  const id = c.req.param("id");
  const supabase = createServiceClient(c.env);

  const { data: existing, error: findError } = await supabase
    .from("product_categories")
    .select("id")
    .eq("id", id)
    .maybeSingle();

  if (findError) return c.json({ error: findError.message }, 500);
  if (!existing) return c.json({ error: "分类不存在" }, 404);

  // 先清空关联（on delete set null 也会处理，这里显式清空便于审计）
  const { error: clearError } = await supabase
    .from("products")
    .update({ category_id: null })
    .eq("category_id", id);
  if (clearError) return c.json({ error: clearError.message }, 500);

  const { error } = await supabase
    .from("product_categories")
    .delete()
    .eq("id", id);
  if (error) return c.json({ error: error.message }, 500);

  return c.json({ ok: true });
});
