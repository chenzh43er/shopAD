import { createMiddleware } from "hono/factory";
import { normalizeUserRole, type UserRole } from "@shopad/shared";
import {
  RedisKeys,
  cacheGetJson,
  cacheSetJson,
  sha256Hex,
} from "../lib/redis";
import { createServiceClient } from "../lib/supabase";
import type { Env, Variables } from "../types";

type ProfileRow = {
  id: string;
  role: string;
  display_name: string | null;
  is_active?: boolean | null;
};

type CachedAuth = {
  userId: string;
  userEmail: string;
  userName: string;
  userRole: UserRole;
  expiresAt: number;
};

/** Isolate 内短缓存；Redis 开启时跨 isolate 共享（JWT 仅存 hash） */
const AUTH_CACHE_TTL_MS = 30_000;
const AUTH_CACHE_TTL_SEC = 30;
const AUTH_CACHE_MAX = 200;
const authCache = new Map<string, CachedAuth>();

function getCachedAuthMemory(token: string): CachedAuth | null {
  const hit = authCache.get(token);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    authCache.delete(token);
    return null;
  }
  return hit;
}

function setCachedAuthMemory(
  token: string,
  value: Omit<CachedAuth, "expiresAt">,
) {
  if (authCache.size >= AUTH_CACHE_MAX) {
    const oldest = authCache.keys().next().value;
    if (oldest) authCache.delete(oldest);
  }
  authCache.set(token, { ...value, expiresAt: Date.now() + AUTH_CACHE_TTL_MS });
}

async function getCachedAuth(
  env: Env,
  token: string,
): Promise<Omit<CachedAuth, "expiresAt"> | null> {
  const mem = getCachedAuthMemory(token);
  if (mem) {
    return {
      userId: mem.userId,
      userEmail: mem.userEmail,
      userName: mem.userName,
      userRole: mem.userRole,
    };
  }

  const tokenHash = await sha256Hex(token);
  const remote = await cacheGetJson<Omit<CachedAuth, "expiresAt">>(
    env,
    RedisKeys.auth(tokenHash),
  );
  if (!remote) return null;
  setCachedAuthMemory(token, remote);
  return remote;
}

async function setCachedAuth(
  env: Env,
  token: string,
  value: Omit<CachedAuth, "expiresAt">,
) {
  setCachedAuthMemory(token, value);
  const tokenHash = await sha256Hex(token);
  await cacheSetJson(env, RedisKeys.auth(tokenHash), value, AUTH_CACHE_TTL_SEC);
}

/** Authenticated staff: super_admin / supervisor / employee */
export const requireStaff = createMiddleware<{
  Bindings: Env;
  Variables: Variables;
}>(async (c, next) => {
  const header = c.req.header("Authorization");
  if (!header?.startsWith("Bearer ")) {
    return c.json({ error: "未登录或缺少凭证" }, 401);
  }

  const token = header.slice(7);
  const cached = await getCachedAuth(c.env, token);
  if (cached) {
    c.set("userId", cached.userId);
    c.set("userEmail", cached.userEmail);
    c.set("userName", cached.userName);
    c.set("userRole", cached.userRole);
    await next();
    return;
  }

  const supabase = createServiceClient(c.env);

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser(token);

  if (authError || !user) {
    return c.json({ error: "无效或过期的登录凭证" }, 401);
  }

  // 先查基础字段（兼容尚未跑角色迁移的库）；再尽量带上 is_active
  let profile: ProfileRow | null = null;
  let profileError: { message: string } | null = null;

  {
    const withActive = await supabase
      .from("profiles")
      .select("id, role, display_name, is_active")
      .eq("id", user.id)
      .maybeSingle();

    if (
      withActive.error &&
      /is_active|column/i.test(withActive.error.message)
    ) {
      const fallback = await supabase
        .from("profiles")
        .select("id, role, display_name")
        .eq("id", user.id)
        .maybeSingle();
      profile = fallback.data;
      profileError = fallback.error;
    } else {
      profile = withActive.data;
      profileError = withActive.error;
    }
  }

  if (profileError) {
    console.error("profiles lookup failed:", profileError.message);
    return c.json(
      { error: `无法验证登录身份：${profileError.message}` },
      500,
    );
  }

  const role = normalizeUserRole(profile?.role);
  if (!profile || !role) {
    return c.json(
      {
        error:
          "账号未授权访问后台（请确认已执行角色迁移，并将 profiles.role 设为 super_admin、supervisor 或 employee）",
      },
      403,
    );
  }

  if (profile.is_active === false) {
    return c.json({ error: "账号已停用，请联系超级管理员" }, 403);
  }

  const userName =
    profile.display_name || user.email?.split("@")[0] || user.id;
  const userEmail = user.email ?? "";
  const userRole = role as UserRole;

  c.set("userId", user.id);
  c.set("userEmail", userEmail);
  c.set("userName", userName);
  c.set("userRole", userRole);

  await setCachedAuth(c.env, token, {
    userId: user.id,
    userEmail,
    userName,
    userRole,
  });

  await next();
});

/** Super admin only (employee management + global settings writes) */
export const requireSuperAdmin = createMiddleware<{
  Bindings: Env;
  Variables: Variables;
}>(async (c, next) => {
  if (c.get("userRole") !== "super_admin") {
    return c.json({ error: "需要超级管理员权限" }, 403);
  }
  await next();
});

/** @deprecated Use requireStaff — kept as alias for gradual rename */
export const requireAdmin = requireStaff;
