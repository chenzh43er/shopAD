import type { Context } from "hono";

import type { ActorRef, UserRole } from "@shopad/shared";

import { isSuperAdmin as checkSuper } from "@shopad/shared";

import type { Env, Variables } from "../types";

import {
  RedisKeys,
  cacheDel,
  cacheGetJson,
  cacheSetJson,
} from "./redis";
import { createServiceClient } from "./supabase";

type AppContext = Context<{ Bindings: Env; Variables: Variables }>;

type ServiceClient = ReturnType<typeof createServiceClient>;

/** Worker isolate 内短时缓存；Redis 开启时跨 isolate 共享 */
const SCOPE_CACHE_TTL_MS = 60_000;
const SCOPE_CACHE_TTL_SEC = 60;

type ScopeCacheEntry<T> = { value: T; expiresAt: number };
type ScopeValue = string[] | "all";

const regionIdsCache = new Map<string, ScopeCacheEntry<ScopeValue>>();
const accessibleProductsCache = new Map<string, ScopeCacheEntry<ScopeValue>>();

function readScopeCacheMemory(
  cache: Map<string, ScopeCacheEntry<ScopeValue>>,
  key: string,
): ScopeValue | null {
  const hit = cache.get(key);
  if (!hit || hit.expiresAt <= Date.now()) return null;
  return hit.value;
}

function writeScopeCacheMemory(
  cache: Map<string, ScopeCacheEntry<ScopeValue>>,
  key: string,
  value: ScopeValue,
): void {
  cache.set(key, { value, expiresAt: Date.now() + SCOPE_CACHE_TTL_MS });
}

async function readRegionScope(
  env: Env,
  userId: string,
): Promise<ScopeValue | null> {
  const mem = readScopeCacheMemory(regionIdsCache, userId);
  if (mem !== null) return mem;
  const remote = await cacheGetJson<ScopeValue>(
    env,
    RedisKeys.scopeRegions(userId),
  );
  if (remote === null) return null;
  writeScopeCacheMemory(regionIdsCache, userId, remote);
  return remote;
}

async function writeRegionScope(
  env: Env,
  userId: string,
  value: ScopeValue,
): Promise<void> {
  writeScopeCacheMemory(regionIdsCache, userId, value);
  await cacheSetJson(
    env,
    RedisKeys.scopeRegions(userId),
    value,
    SCOPE_CACHE_TTL_SEC,
  );
}

async function readProductScope(
  env: Env,
  userId: string,
): Promise<ScopeValue | null> {
  const mem = readScopeCacheMemory(accessibleProductsCache, userId);
  if (mem !== null) return mem;
  const remote = await cacheGetJson<ScopeValue>(
    env,
    RedisKeys.scopeProducts(userId),
  );
  if (remote === null) return null;
  writeScopeCacheMemory(accessibleProductsCache, userId, remote);
  return remote;
}

async function writeProductScope(
  env: Env,
  userId: string,
  value: ScopeValue,
): Promise<void> {
  writeScopeCacheMemory(accessibleProductsCache, userId, value);
  await cacheSetJson(
    env,
    RedisKeys.scopeProducts(userId),
    value,
    SCOPE_CACHE_TTL_SEC,
  );
}

/** 权限变更后主动失效（内存 + Redis） */
export async function invalidateUserScopeCache(
  env: Env,
  ...userIds: string[]
): Promise<void> {
  const unique = [...new Set(userIds.filter(Boolean))];
  if (unique.length === 0) return;
  const keys: string[] = [];
  for (const userId of unique) {
    regionIdsCache.delete(userId);
    accessibleProductsCache.delete(userId);
    keys.push(
      RedisKeys.scopeRegions(userId),
      RedisKeys.scopeProducts(userId),
    );
  }
  await cacheDel(env, ...keys);
}

export function parseRegionIdsFromMetadata(meta: unknown): string[] {
  if (!meta || typeof meta !== "object") return [];
  const raw = (meta as Record<string, unknown>).region_ids;
  if (!Array.isArray(raw)) return [];
  return [
    ...new Set(
      raw
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}


export function getUserRole(c: AppContext): UserRole {

  return c.get("userRole");

}



export function isSuperAdmin(c: AppContext): boolean {

  return checkSuper(c.get("userRole"));

}

export function isSupervisor(c: AppContext): boolean {

  return c.get("userRole") === "supervisor";

}

/** 商品与订单全局读写权限，不授予员工管理等系统权限。 */
export function canManageAllProductsAndOrders(c: AppContext): boolean {
  return isSuperAdmin(c) || isSupervisor(c);
}

/** 可读取全部订单（超级管理员 / 主管） */
export function canViewAllOrders(c: AppContext): boolean {

  return isSuperAdmin(c) || isSupervisor(c);

}

/** 可读取全部商品链接（超级管理员 / 主管） */
export function canViewAllProductLinks(c: AppContext): boolean {

  return canViewAllOrders(c);

}



/** Load region ids assigned to current employee (empty => no regions). */

export async function listAllowedRegionIds(

  supabase: ServiceClient,

  c: AppContext,

): Promise<string[] | "all"> {

  if (canManageAllProductsAndOrders(c)) return "all";

  const userId = c.get("userId");
  const cached = await readRegionScope(c.env, userId);
  if (cached !== null) return cached;

  const { data, error } = await supabase.auth.admin.getUserById(userId);

  if (error) throw new Error(error.message);

  const regions = parseRegionIdsFromMetadata(data.user?.user_metadata);
  await writeRegionScope(c.env, userId, regions);
  return regions;

}



export async function assertRegionAccess(

  supabase: ServiceClient,

  regionId: string | null,

  c: AppContext,

): Promise<{ ok: true } | { ok: false; error: string }> {

  if (canManageAllProductsAndOrders(c)) return { ok: true };

  if (!regionId) {

    return { ok: false, error: "无权操作未分配地区的商品" };

  }

  const allowed = await listAllowedRegionIds(supabase, c);

  if (allowed === "all") return { ok: true };

  if (!allowed.includes(regionId)) {

    return { ok: false, error: "无权操作该地区的商品" };

  }

  return { ok: true };

}



/** Load product ids owned by current employee (empty => no owned products). */

export async function listOwnedProductIds(

  supabase: ServiceClient,

  c: AppContext,

): Promise<string[] | "all"> {

  if (canManageAllProductsAndOrders(c)) return "all";

  const { data, error } = await supabase

    .from("product_owners")

    .select("product_id")

    .eq("profile_id", c.get("userId"));

  if (error) throw new Error(error.message);

  return [...new Set((data ?? []).map((row) => row.product_id as string))];

}



/**

 * Owned products intersected with allowed regions.

 * Employees with no region or no owned products get [].

 */

export async function listAccessibleProductIds(

  supabase: ServiceClient,

  c: AppContext,

): Promise<string[] | "all"> {

  if (canManageAllProductsAndOrders(c)) return "all";



  const userId = c.get("userId");

  const cached = await readProductScope(c.env, userId);

  if (cached !== null) return cached;



  const [allowedRegions, owned] = await Promise.all([

    listAllowedRegionIds(supabase, c),

    listOwnedProductIds(supabase, c),

  ]);



  if (allowedRegions === "all") {

    await writeProductScope(c.env, userId, owned);

    return owned;

  }

  if (allowedRegions.length === 0) {

    await writeProductScope(c.env, userId, []);

    return [];

  }

  if (owned === "all") {

    await writeProductScope(c.env, userId, "all");

    return "all";

  }

  if (owned.length === 0) {

    await writeProductScope(c.env, userId, []);

    return [];

  }



  const { data, error } = await supabase

    .from("products")

    .select("id")

    .in("id", owned)

    .in("region_id", allowedRegions);

  if (error) throw new Error(error.message);



  const accessible = [

    ...new Set((data ?? []).map((row) => row.id as string)),

  ];

  await writeProductScope(c.env, userId, accessible);

  return accessible;

}

/**
 * 读取范围：主管 / 超管可读全部商品；员工仍按所属人 × 地区收窄。
 * 仅用于列表、统计、导出等读操作，写操作继续使用 listAccessibleProductIds。
 */
export async function listReadableProductIds(

  supabase: ServiceClient,

  c: AppContext,

): Promise<string[] | "all"> {

  if (canViewAllProductLinks(c)) return "all";

  return listAccessibleProductIds(supabase, c);

}



/**

 * Scope a products list query to the current employee's accessible products.

 * Returns null when the employee has nothing accessible (caller should return empty list).

 */

export async function scopeProductsByOwner(

  // eslint-disable-next-line @typescript-eslint/no-explicit-any

  query: any,

  supabase: ServiceClient,

  c: AppContext,

  // eslint-disable-next-line @typescript-eslint/no-explicit-any

): Promise<{ ok: true; query: any } | { ok: false; empty: true }> {

  const accessible = await listReadableProductIds(supabase, c);

  if (accessible === "all") return { ok: true, query };

  if (accessible.length === 0) return { ok: false, empty: true };

  return { ok: true, query: query.in("id", accessible) };

}



export async function assertProductAccess(

  supabase: ServiceClient,

  productId: string,

  c: AppContext,

): Promise<

  | { ok: true; created_by: string | null }

  | { ok: false; status: 403 | 404; error: string }

> {

  const { data, error } = await supabase

    .from("products")

    .select("id, created_by, region_id")

    .eq("id", productId)

    .maybeSingle();



  if (error) throw new Error(error.message);

  if (!data) return { ok: false, status: 404, error: "商品不存在" };

  if (canManageAllProductsAndOrders(c)) return { ok: true, created_by: data.created_by };



  const regionAccess = await assertRegionAccess(

    supabase,

    data.region_id as string | null,

    c,

  );

  if (!regionAccess.ok) {

    return { ok: false, status: 403, error: regionAccess.error };

  }



  const { data: ownership, error: ownErr } = await supabase

    .from("product_owners")

    .select("product_id")

    .eq("product_id", productId)

    .eq("profile_id", c.get("userId"))

    .maybeSingle();

  if (ownErr) throw new Error(ownErr.message);

  if (!ownership) {

    return { ok: false, status: 403, error: "无权操作该商品" };

  }

  return { ok: true, created_by: data.created_by };

}



export async function assertOrderAccess(

  supabase: ServiceClient,

  order: { id: string; product_id: string | null },

  c: AppContext,

): Promise<{ ok: true } | { ok: false; status: 403 | 404; error: string }> {

  if (canManageAllProductsAndOrders(c)) return { ok: true };

  if (!order.product_id) {

    return { ok: false, status: 403, error: "无权操作该订单" };

  }

  const access = await assertProductAccess(supabase, order.product_id, c);

  if (!access.ok) {

    return { ok: false, status: 403, error: "无权操作该订单" };

  }

  return { ok: true };

}

/** 当前登录人能否编辑该订单对应商品（写权限）；主管可编辑全部订单。 */
export async function canManageOrderProduct(

  supabase: ServiceClient,

  productId: string | null,

  c: AppContext,

): Promise<boolean> {

  if (canManageAllProductsAndOrders(c)) return true;

  if (!productId) return false;

  const accessible = await listAccessibleProductIds(supabase, c);

  if (accessible === "all") return true;

  return accessible.includes(productId);

}

/** 读权限：主管 / 超管可查看全部订单；其他角色沿用写权限范围。 */
export async function assertOrderReadAccess(

  supabase: ServiceClient,

  order: { id: string; product_id: string | null },

  c: AppContext,

): Promise<{ ok: true } | { ok: false; status: 403 | 404; error: string }> {

  if (canViewAllOrders(c)) return { ok: true };

  return assertOrderAccess(supabase, order, c);

}



/** Pre-load employee product accessibility once for batch order operations. */

export type OrderAccessChecker = {

  check: (

    order: { id: string; product_id: string | null },

  ) => { ok: true } | { ok: false; error: string };

};



export async function createOrderAccessChecker(

  supabase: ServiceClient,

  c: AppContext,

): Promise<OrderAccessChecker> {

  if (canManageAllProductsAndOrders(c)) {

    return { check: () => ({ ok: true }) };

  }

  const accessible = await listAccessibleProductIds(supabase, c);

  if (accessible === "all") {

    return { check: () => ({ ok: true }) };

  }

  const accessibleSet = new Set(accessible);

  return {

    check(order) {

      if (!order.product_id) {

        return { ok: false, error: "无权操作该订单" };

      }

      if (!accessibleSet.has(order.product_id)) {

        return { ok: false, error: "无权操作该订单" };

      }

      return { ok: true };

    },

  };

}



/** Filter orders query to those whose product is accessible by the employee. */

export async function applyOrderOwnerScope(

  // eslint-disable-next-line @typescript-eslint/no-explicit-any

  query: any,

  supabase: ServiceClient,

  c: AppContext,

  // eslint-disable-next-line @typescript-eslint/no-explicit-any

): Promise<{ ok: true; query: any } | { ok: false; empty: true }> {

  const accessible = await listReadableProductIds(supabase, c);

  if (accessible === "all") return { ok: true, query };

  if (accessible.length === 0) return { ok: false, empty: true };

  return { ok: true, query: query.in("product_id", accessible) };

}



type RowWithOwners = Record<string, unknown> & {

  id: string;

  owner_ids?: string[];

  owners?: ActorRef[];

};



/** Attach owner_ids + owners (ActorRef[]) onto product rows. */

export async function attachProductOwners<T extends RowWithOwners>(

  supabase: ServiceClient,

  rows: T[],

): Promise<T[]> {

  if (rows.length === 0) return rows;



  const productIds = rows.map((r) => r.id);

  const { data: links, error } = await supabase

    .from("product_owners")

    .select("product_id, profile_id")

    .in("product_id", productIds);

  if (error) {

    console.error("attachProductOwners failed:", error.message);

    return rows.map((row) => ({

      ...row,

      owner_ids: row.owner_ids ?? [],

      owners: row.owners ?? [],

    }));

  }



  const byProduct = new Map<string, string[]>();

  const profileIds = new Set<string>();

  for (const link of links ?? []) {

    const pid = link.product_id as string;

    const uid = link.profile_id as string;

    if (!byProduct.has(pid)) byProduct.set(pid, []);

    byProduct.get(pid)!.push(uid);

    profileIds.add(uid);

  }



  const profileMap = new Map<string, ActorRef>();

  if (profileIds.size > 0) {

    const { data: profiles, error: pErr } = await supabase

      .from("profiles")

      .select("id, display_name")

      .in("id", [...profileIds]);

    if (pErr) {

      console.error("attachProductOwners profiles failed:", pErr.message);

    } else {

      for (const p of profiles ?? []) {

        profileMap.set(p.id, {

          id: p.id,

          display_name: p.display_name ?? null,

        });

      }

    }

  }



  return rows.map((row) => {

    const ownerIds = byProduct.get(row.id) ?? [];

    return {

      ...row,

      owner_ids: ownerIds,

      owners: ownerIds.map(

        (id) => profileMap.get(id) ?? { id, display_name: null },

      ),

    };

  });

}



export async function attachProductOwnersOne<T extends RowWithOwners>(

  supabase: ServiceClient,

  row: T | null,

): Promise<T | null> {

  if (!row) return null;

  const [next] = await attachProductOwners(supabase, [row]);

  return next ?? null;

}



/**

 * 按商品所属人生成财务/发货用的「归属成员」文案。

 * 多名所属人时以顿号连接 display_name。

 */

export async function mapProductOwnerMemberLabels(

  supabase: ServiceClient,

  productIds: string[],

): Promise<Map<string, string>> {

  const unique = [...new Set(productIds.filter(Boolean))];

  const result = new Map<string, string>();

  if (unique.length === 0) return result;



  const stubs: Array<{ id: string; owners?: ActorRef[] }> = unique.map(
    (id) => ({ id }),
  );

  const withOwners = await attachProductOwners(supabase, stubs);

  for (const row of withOwners) {

    const label = (row.owners ?? [])

      .map((o: ActorRef) =>

        typeof o.display_name === "string" ? o.display_name.trim() : "",

      )

      .filter(Boolean)

      .join("、");

    if (label) result.set(row.id, label);

  }

  return result;

}

/** productId → 商品分类名称 */
export async function mapProductCategoryLabels(
  supabase: ServiceClient,
  productIds: string[],
): Promise<Map<string, string>> {
  const unique = [...new Set(productIds.filter(Boolean))];
  const result = new Map<string, string>();
  if (unique.length === 0) return result;

  const { data, error } = await supabase
    .from("products")
    .select(
      "id, category:product_categories!products_category_id_fkey(id, name)",
    )
    .in("id", unique);

  if (error || !data) return result;

  for (const row of data as Array<{
    id?: unknown;
    category?: { name?: unknown } | { name?: unknown }[] | null;
  }>) {
    if (typeof row.id !== "string") continue;
    const cat = Array.isArray(row.category) ? row.category[0] : row.category;
    const name =
      cat && typeof cat.name === "string" ? cat.name.trim() : "";
    if (name) result.set(row.id, name);
  }

  return result;
}

/** 把订单归属成员写成商品所属人；返回 orderId → label（仅有所属人时）。 */
export async function persistOrderOwnerMembers(
  supabase: ServiceClient,
  orders: Array<{
    id?: unknown;
    product_id?: unknown;
    owner_member?: unknown;
  }>,
): Promise<Map<string, string>> {
  const labels = await mapProductOwnerMemberLabels(
    supabase,
    orders.map((o) => (typeof o.product_id === "string" ? o.product_id : "")),
  );
  const byOrderId = new Map<string, string>();
  const byLabel = new Map<string, string[]>();

  for (const order of orders) {
    const id = typeof order.id === "string" ? order.id : "";
    const productId =
      typeof order.product_id === "string" ? order.product_id : "";
    const next = productId ? labels.get(productId) ?? "" : "";
    if (!id || !next) continue;
    byOrderId.set(id, next);
    const cur =
      typeof order.owner_member === "string" ? order.owner_member.trim() : "";
    if (cur === next) continue;
    if (!byLabel.has(next)) byLabel.set(next, []);
    byLabel.get(next)!.push(id);
  }

  for (const [ownerMember, ids] of byLabel) {
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      const { error } = await supabase
        .from("orders")
        .update({ owner_member: ownerMember })
        .in("id", chunk);
      if (error) {
        console.error("persistOrderOwnerMembers:", error.message);
      }
    }
  }

  return byOrderId;
}

/** Replace all owners for a product. */

export async function syncProductOwners(

  supabase: ServiceClient,

  productId: string,

  ownerIds: string[],

  actorId: string,

  env?: Env,

): Promise<{ ok: true } | { ok: false; error: string }> {

  const unique = [...new Set(ownerIds.filter(Boolean))];

  const { data: previousOwners } = await supabase

    .from("product_owners")

    .select("profile_id")

    .eq("product_id", productId);

  const { error: delErr } = await supabase

    .from("product_owners")

    .delete()

    .eq("product_id", productId);

  if (delErr) return { ok: false, error: delErr.message };



  if (unique.length > 0) {

    const { error: insErr } = await supabase.from("product_owners").insert(

      unique.map((profile_id) => ({

        product_id: productId,

        profile_id,

        created_by: actorId,

      })),

    );

    if (insErr) return { ok: false, error: insErr.message };
  }

  // 商品所属人变更后，同步刷新该商品下订单的归属成员
  const labels = await mapProductOwnerMemberLabels(supabase, [productId]);
  const ownerMember = labels.get(productId) ?? "";
  const { error: orderErr } = await supabase
    .from("orders")
    .update({ owner_member: ownerMember || null })
    .eq("product_id", productId);
  if (orderErr) {
    console.error(
      "syncProductOwners: update orders.owner_member failed:",
      orderErr.message,
    );
  }

  if (env) {
    const affected = [
      ...unique,
      ...((previousOwners ?? []).map((row) => row.profile_id as string)),
    ];
    await invalidateUserScopeCache(env, ...affected);
  }

  return { ok: true };

}



/** Load region ids for multiple profiles (from auth user_metadata). */
export async function loadProfileRegionIds(
  supabase: ServiceClient,
  profileIds: string[],
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  if (profileIds.length === 0) return result;

  const wanted = new Set(profileIds);
  const perPage = 200;
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({
      page,
      perPage,
    });
    if (error) throw new Error(error.message);
    const users = data.users ?? [];
    for (const user of users) {
      if (!wanted.has(user.id)) continue;
      result.set(user.id, parseRegionIdsFromMetadata(user.user_metadata));
      wanted.delete(user.id);
    }
    if (users.length < perPage || wanted.size === 0) break;
  }

  if (wanted.size > 0) {
    await Promise.all(
      [...wanted].map(async (profileId) => {
        const { data, error } = await supabase.auth.admin.getUserById(profileId);
        if (error) throw new Error(error.message);
        result.set(
          profileId,
          parseRegionIdsFromMetadata(data.user?.user_metadata),
        );
      }),
    );
  }

  return result;
}

/** Replace all region permissions for a profile (stored in auth user_metadata). */
export async function syncProfileRegions(
  supabase: ServiceClient,
  profileId: string,
  regionIds: string[],
  _actorId: string,
  env?: Env,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const unique = [...new Set(regionIds.filter(Boolean))];

  if (unique.length > 0) {
    const { data: libs, error: libErr } = await supabase
      .from("address_libraries")
      .select("id")
      .in("id", unique);
    if (libErr) return { ok: false, error: libErr.message };
    const found = new Set((libs ?? []).map((row) => row.id as string));
    const missing = unique.filter((id) => !found.has(id));
    if (missing.length > 0) {
      return { ok: false, error: "所选地区不存在" };
    }
  }

  const { data: existing, error: getErr } =
    await supabase.auth.admin.getUserById(profileId);
  if (getErr || !existing.user) {
    return { ok: false, error: getErr?.message ?? "用户不存在" };
  }

  const currentMeta =
    (existing.user.user_metadata as Record<string, unknown> | undefined) ?? {};
  const { error: updErr } = await supabase.auth.admin.updateUserById(
    profileId,
    {
      user_metadata: {
        ...currentMeta,
        region_ids: unique,
      },
    },
  );
  if (updErr) return { ok: false, error: updErr.message };
  if (env) {
    await invalidateUserScopeCache(env, profileId);
  }
  return { ok: true };
}


