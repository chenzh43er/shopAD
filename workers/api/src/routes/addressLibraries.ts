import { Hono } from "hono";
import type {
  AddressLibrary,
  CreateAddressLibraryInput,
  ImportAddressLibraryInput,
  UpdateAddressLibraryInput,
  UpsertAddressLibraryLocaleInput,
} from "@shopad/shared";
import { buildAddressLocaleNames, translateAddressPath } from "@shopad/shared";
import { createServiceClient } from "../lib/supabase";
import { isSuperAdmin, isSupervisor, listAllowedRegionIds } from "../lib/access";
import {
  clearAddressLocaleNames,
  deleteAddressLibraryLocale,
  deleteAllAddressLibraryLocales,
  listAddressLibraryLocaleMeta,
  listAddressLibraryLocales,
  upsertAddressLibraryLocale,
} from "../lib/addressLocales";
import {
  deleteAddressRegionTreeSnapshot,
  publishAddressRegionTreeSnapshot,
} from "../lib/addressRegionTree";
import { requireSuperAdmin } from "../middleware/auth";
import type { Env, Variables } from "../types";

const MAX_LIBRARY_NAME = 120;
const MAX_REGION_NAME = 120;
const MAX_LEVELS = 12;
const MAX_PATHS = 50000;
const INSERT_CHUNK = 400;
const DIAL_CODE_RE = /^[1-9][0-9]{0,3}$/;
/** 地区树不走 Redis：大 value + REST 往返会拖慢；仅鉴权/权限/限流用 Redis */

type RegionRow = {
  id: string;
  library_id: string;
  parent_id: string | null;
  name: string;
  level: number;
  sort_order: number;
  actual_shipping_fee: number | null;
  created_at: string;
  updated_at: string;
};

type LibraryRow = {
  id: string;
  name: string;
  dial_code: string | null;
  remark: string | null;
  created_at: string;
  updated_at: string;
};

function trimName(value: unknown, field: string, max: number): string | null {
  if (typeof value !== "string") return null;
  const t = value.trim();
  if (!t) return null;
  if (t.length > max) {
    throw new Error(`${field}不能超过 ${max} 个字符`);
  }
  return t;
}

async function assertLibraryAccess(
  supabase: ReturnType<typeof createServiceClient>,
  c: import("hono").Context<{ Bindings: import("../types").Env; Variables: import("../types").Variables }>,
  libraryId: string,
): Promise<{ ok: true } | { ok: false; status: 403 | 404; error: string }> {
  if (isSuperAdmin(c)) return { ok: true };
  const allowed = await listAllowedRegionIds(supabase, c);
  if (allowed === "all") return { ok: true };
  if (!allowed.includes(libraryId)) {
    return { ok: false, status: 403, error: "无权查看该地区" };
  }
  return { ok: true };
}

/** 解析国际电话区号（不含 +），如 62 */
function parseDialCode(
  value: unknown,
  opts?: { allowNull?: boolean },
): string | null {
  if (value === null || value === undefined || value === "") {
    if (opts?.allowNull) return null;
    throw new Error("区号不能为空");
  }
  if (typeof value !== "string" && typeof value !== "number") {
    throw new Error("区号格式无效");
  }
  const t = String(value).trim().replace(/^\+/, "");
  if (!t) {
    if (opts?.allowNull) return null;
    throw new Error("区号不能为空");
  }
  if (!DIAL_CODE_RE.test(t)) {
    throw new Error("区号须为 1–4 位数字，且不以 0 开头（如 62）");
  }
  return t;
}

function parseFeeValue(
  value: unknown,
  rowIndex: number,
): { ok: true; fee: number | null } | { ok: false; error: string } {
  if (value === null || value === undefined || value === "") {
    return { ok: true, fee: null };
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      return { ok: false, error: `第 ${rowIndex + 1} 行实际运费无效` };
    }
    return { ok: true, fee: value };
  }
  if (typeof value === "string") {
    const t = value.trim().replace(/,/g, "");
    if (!t) return { ok: true, fee: null };
    const n = Number(t);
    if (!Number.isFinite(n) || n < 0) {
      return { ok: false, error: `第 ${rowIndex + 1} 行实际运费无效` };
    }
    return { ok: true, fee: n };
  }
  return { ok: false, error: `第 ${rowIndex + 1} 行实际运费格式无效` };
}

function normalizePaths(
  paths: unknown,
  pathFees?: unknown,
):
  | {
      ok: true;
      paths: string[][];
      pathFees: Array<number | null>;
      maxLevel: number;
    }
  | { ok: false; error: string } {
  if (!Array.isArray(paths)) {
    return { ok: false, error: "paths 必须是数组" };
  }
  if (paths.length === 0) {
    return { ok: false, error: "导入数据为空" };
  }
  if (paths.length > MAX_PATHS) {
    return { ok: false, error: `单次最多导入 ${MAX_PATHS} 条` };
  }

  if (
    pathFees !== undefined &&
    pathFees !== null &&
    (!Array.isArray(pathFees) || pathFees.length !== paths.length)
  ) {
    return { ok: false, error: "path_fees 须与 paths 等长" };
  }

  const feesInput = Array.isArray(pathFees) ? pathFees : null;
  const normalized: string[][] = [];
  const normalizedFees: Array<number | null> = [];
  let maxLevel = 0;

  for (let i = 0; i < paths.length; i++) {
    const row = paths[i];
    if (!Array.isArray(row)) {
      return { ok: false, error: `第 ${i + 1} 行格式无效` };
    }
    const parts: string[] = [];
    for (const cell of row) {
      if (cell === null || cell === undefined) continue;
      const name =
        typeof cell === "string"
          ? cell.trim()
          : typeof cell === "number"
            ? String(cell).trim()
            : "";
      if (!name) {
        // 允许尾部空列，中间空列则截断
        break;
      }
      if (name.length > MAX_REGION_NAME) {
        return {
          ok: false,
          error: `第 ${i + 1} 行地域名称过长（>${MAX_REGION_NAME}）`,
        };
      }
      parts.push(name);
    }
    if (parts.length === 0) continue;
    if (parts.length > MAX_LEVELS) {
      return {
        ok: false,
        error: `第 ${i + 1} 行超过最大支持级数 ${MAX_LEVELS}`,
      };
    }
    maxLevel = Math.max(maxLevel, parts.length);
    normalized.push(parts);

    if (feesInput) {
      const parsed = parseFeeValue(feesInput[i], i);
      if (!parsed.ok) return parsed;
      normalizedFees.push(parsed.fee);
    } else {
      normalizedFees.push(null);
    }
  }

  if (normalized.length === 0) {
    return { ok: false, error: "没有有效的地域行" };
  }

  return {
    ok: true,
    paths: normalized,
    pathFees: normalizedFees,
    maxLevel,
  };
}

async function summarizeLibrary(
  supabase: ReturnType<typeof createServiceClient>,
  library: LibraryRow,
): Promise<AddressLibrary> {
  const [countRes, levelRes] = await Promise.all([
    supabase
      .from("address_regions")
      .select("id", { count: "exact", head: true })
      .eq("library_id", library.id),
    supabase
      .from("address_regions")
      .select("level")
      .eq("library_id", library.id)
      .order("level", { ascending: false })
      .limit(1),
  ]);

  if (countRes.error) throw new Error(countRes.error.message);
  if (levelRes.error) throw new Error(levelRes.error.message);

  let locales: AddressLibrary["locales"] = [];
  try {
    locales = await listAddressLibraryLocaleMeta(supabase, library.id);
  } catch (e) {
    console.warn(
      "address locales meta failed:",
      e instanceof Error ? e.message : e,
    );
  }

  return {
    id: library.id,
    name: library.name,
    dial_code: library.dial_code ?? null,
    remark: library.remark ?? null,
    max_level: levelRes.data?.[0]?.level ?? 0,
    region_count: countRes.count ?? 0,
    created_at: library.created_at,
    updated_at: library.updated_at,
    locales,
  };
}

/** 批量汇总：优先 RPC 一次聚合；失败则并行逐库统计 */
async function summarizeLibraries(
  supabase: ReturnType<typeof createServiceClient>,
  libraries: LibraryRow[],
): Promise<AddressLibrary[]> {
  if (libraries.length === 0) return [];

  const ids = libraries.map((l) => l.id);
  const { data: stats, error: rpcError } = await supabase.rpc(
    "address_library_stats",
    { p_library_ids: ids },
  );

  if (!rpcError && Array.isArray(stats)) {
    const byId = new Map<
      string,
      { region_count: number; max_level: number }
    >();
    for (const row of stats as Array<{
      library_id: string;
      region_count: number | string;
      max_level: number | string;
    }>) {
      byId.set(row.library_id, {
        region_count: Number(row.region_count) || 0,
        max_level: Number(row.max_level) || 0,
      });
    }
    const withStats = libraries.map((library) => {
      const s = byId.get(library.id);
      return {
        id: library.id,
        name: library.name,
        dial_code: library.dial_code ?? null,
        remark: library.remark ?? null,
        max_level: s?.max_level ?? 0,
        region_count: s?.region_count ?? 0,
        created_at: library.created_at,
        updated_at: library.updated_at,
        locales: [] as AddressLibrary["locales"],
      };
    });

    // 列表页附带语言元信息（并行，失败不阻断）
    await Promise.all(
      withStats.map(async (lib) => {
        try {
          lib.locales = await listAddressLibraryLocaleMeta(supabase, lib.id);
        } catch {
          lib.locales = [];
        }
      }),
    );
    return withStats;
  }

  return Promise.all(libraries.map((row) => summarizeLibrary(supabase, row)));
}

async function insertRegionsTree(
  supabase: ReturnType<typeof createServiceClient>,
  libraryId: string,
  paths: string[][],
  maxLevel: number,
  pathFees: Array<number | null> = [],
): Promise<number> {
  // 仅叶子路径写入运费；同路径后行覆盖前行
  const feeByLeafKey = new Map<string, number | null>();
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i]!;
    feeByLeafKey.set(path.join("\0"), pathFees[i] ?? null);
  }

  // parentKey (joined path of ancestors) -> id
  let parentMap = new Map<string, string>();
  let inserted = 0;

  for (let level = 1; level <= maxLevel; level++) {
    const unique = new Map<
      string,
      {
        parentId: string | null;
        name: string;
        sortOrder: number;
        actualShippingFee: number | null;
      }
    >();

    for (const path of paths) {
      if (path.length < level) continue;
      const name = path[level - 1]!;
      const parentKey = path.slice(0, level - 1).join("\0");
      const key = path.slice(0, level).join("\0");
      if (unique.has(key)) continue;

      const parentId =
        level === 1 ? null : (parentMap.get(parentKey) ?? null);
      if (level > 1 && !parentId) {
        throw new Error(`无法解析上级地域：${path.slice(0, level - 1).join(" / ")}`);
      }

      unique.set(key, {
        parentId,
        name,
        sortOrder: unique.size,
        // 仅当该 key 恰好是某行完整路径时写运费（叶子）
        actualShippingFee: feeByLeafKey.has(key)
          ? (feeByLeafKey.get(key) ?? null)
          : null,
      });
    }

    const rows = [...unique.entries()].map(([key, v]) => ({
      key,
      library_id: libraryId,
      parent_id: v.parentId,
      name: v.name,
      level,
      sort_order: v.sortOrder,
      actual_shipping_fee: v.actualShippingFee,
    }));

    const nextMap = new Map<string, string>();

    for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
      const chunk = rows.slice(i, i + INSERT_CHUNK);
      const { data, error } = await supabase
        .from("address_regions")
        .insert(
          chunk.map(
            ({
              library_id,
              parent_id,
              name,
              level: lv,
              sort_order,
              actual_shipping_fee,
            }) => ({
              library_id,
              parent_id,
              name,
              level: lv,
              sort_order,
              actual_shipping_fee,
            }),
          ),
        )
        .select("id");

      if (error) throw new Error(error.message);
      const ids = data ?? [];
      if (ids.length !== chunk.length) {
        throw new Error("写入地域节点数量不匹配");
      }
      for (let j = 0; j < chunk.length; j++) {
        nextMap.set(chunk[j]!.key, ids[j]!.id as string);
      }
      inserted += ids.length;
    }

    parentMap = nextMap;
  }

  return inserted;
}

function buildLeafPaths(regions: RegionRow[]): {
  id: string;
  path: string[];
  level: number;
  actual_shipping_fee: number | null;
}[] {
  const byId = new Map(regions.map((r) => [r.id, r]));
  const children = new Map<string | null, RegionRow[]>();
  for (const r of regions) {
    const key = r.parent_id;
    const list = children.get(key) ?? [];
    list.push(r);
    children.set(key, list);
  }
  for (const list of children.values()) {
    list.sort(
      (a, b) =>
        a.sort_order - b.sort_order ||
        a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
    );
  }

  const leaves: {
    id: string;
    path: string[];
    level: number;
    actual_shipping_fee: number | null;
  }[] = [];

  const walk = (node: RegionRow, prefix: string[]) => {
    const path = [...prefix, node.name];
    const kids = children.get(node.id) ?? [];
    if (kids.length === 0) {
      const raw = node.actual_shipping_fee as number | string | null;
      let fee: number | null = null;
      if (typeof raw === "number" && Number.isFinite(raw)) fee = raw;
      else if (raw != null && raw !== "") {
        const n = Number(raw);
        fee = Number.isFinite(n) ? n : null;
      }
      leaves.push({
        id: node.id,
        path,
        level: node.level,
        actual_shipping_fee: fee,
      });
      return;
    }
    for (const kid of kids) walk(kid, path);
  };

  for (const root of children.get(null) ?? []) {
    walk(root, []);
  }

  // 孤儿节点若无子节点已作为叶子；保证与 byId 无悬空
  void byId;
  return leaves;
}

export const addressLibrariesRoutes = new Hono<{
  Bindings: Env;
  Variables: Variables;
}>();

addressLibrariesRoutes.get("/", async (c) => {
  const supabase = createServiceClient(c.env);
  let query = supabase
    .from("address_libraries")
    .select("*")
    .order("updated_at", { ascending: false });

  if (!isSuperAdmin(c) && !isSupervisor(c)) {
    try {
      const allowed = await listAllowedRegionIds(supabase, c);
      if (allowed !== "all") {
        if (allowed.length === 0) {
          return c.json({ data: [], total: 0 });
        }
        query = query.in("id", allowed);
      }
    } catch (e) {
      return c.json(
        { error: e instanceof Error ? e.message : "权限校验失败" },
        500,
      );
    }
  }

  const { data, error } = await query;

  if (error) return c.json({ error: error.message }, 500);

  let libraries: AddressLibrary[];
  try {
    libraries = await summarizeLibraries(supabase, (data ?? []) as LibraryRow[]);
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "加载地区失败" },
      500,
    );
  }

  return c.json({ data: libraries, total: libraries.length });
});

addressLibrariesRoutes.post("/", requireSuperAdmin, async (c) => {
  let name: string;
  let dialCode: string;
  let remark: string | null = null;
  try {
    const body = (await c.req.json()) as CreateAddressLibraryInput;
    const parsed = trimName(body.name, "地区名称", MAX_LIBRARY_NAME);
    if (!parsed) return c.json({ error: "地区名称不能为空" }, 400);
    name = parsed;
    dialCode = parseDialCode(body.dial_code)!;
    if (body.remark !== undefined && body.remark !== null) {
      if (typeof body.remark !== "string") {
        return c.json({ error: "备注格式无效" }, 400);
      }
      const t = body.remark.trim();
      if (t.length > 500) return c.json({ error: "备注不能超过 500 个字符" }, 400);
      remark = t || null;
    }
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "请求无效" },
      400,
    );
  }

  const supabase = createServiceClient(c.env);
  const { data, error } = await supabase
    .from("address_libraries")
    .insert({ name, dial_code: dialCode, remark })
    .select("*")
    .single();

  if (error) {
    if (error.code === "23505") {
      return c.json({ error: "该地区名称已存在" }, 409);
    }
    return c.json({ error: error.message }, 500);
  }

  return c.json(await summarizeLibrary(supabase, data as LibraryRow), 201);
});

/** 向已有地区导入 / 覆盖地域树（须在 /:id 通配之前注册） */
addressLibrariesRoutes.post("/:id/import", requireSuperAdmin, async (c) => {
  const id = c.req.param("id");
  let body: { paths?: unknown; path_fees?: unknown };
  try {
    body = (await c.req.json()) as { paths?: unknown; path_fees?: unknown };
  } catch {
    return c.json({ error: "请求体无效" }, 400);
  }

  const normalized = normalizePaths(body.paths, body.path_fees);
  if (!normalized.ok) return c.json({ error: normalized.error }, 400);

  const supabase = createServiceClient(c.env);
  const { data: existing, error: findError } = await supabase
    .from("address_libraries")
    .select("*")
    .eq("id", id)
    .maybeSingle();

  if (findError) return c.json({ error: findError.message }, 500);
  if (!existing) return c.json({ error: "地区不存在" }, 404);

  const { error: delError } = await supabase
    .from("address_regions")
    .delete()
    .eq("library_id", id);
  if (delError) return c.json({ error: delError.message }, 500);

  // 触碰 updated_at
  const { data: library, error: touchError } = await supabase
    .from("address_libraries")
    .update({ name: (existing as LibraryRow).name })
    .eq("id", id)
    .select("*")
    .single();
  if (touchError) return c.json({ error: touchError.message }, 500);

  try {
    const regionCount = await insertRegionsTree(
      supabase,
      id,
      normalized.paths,
      normalized.maxLevel,
      normalized.pathFees,
    );
    // 默认树已替换，旧路径 key 失效 → 清空各语言译名（保留语言条目）
    try {
      await clearAddressLocaleNames(supabase, id);
    } catch (e) {
      console.warn(
        "clear address locale names failed:",
        e instanceof Error ? e.message : e,
      );
    }
    try {
      await publishAddressRegionTreeSnapshot(supabase, id);
    } catch (e) {
      console.warn(
        "publish region tree snapshot failed:",
        e instanceof Error ? e.message : e,
      );
    }
    const summary = await summarizeLibrary(supabase, library as LibraryRow);
    return c.json({
      library: summary,
      imported_paths: normalized.paths.length,
      region_count: regionCount,
      max_level: normalized.maxLevel,
    });
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "导入失败" },
      500,
    );
  }
});

/** 全量导入：按地区名称 upsert，覆盖该库全部地域（须在 /:id 之前注册） */
addressLibrariesRoutes.post("/import", requireSuperAdmin, async (c) => {
  let body: ImportAddressLibraryInput;
  try {
    body = (await c.req.json()) as ImportAddressLibraryInput;
  } catch {
    return c.json({ error: "请求体无效" }, 400);
  }

  let name: string;
  try {
    const parsed = trimName(body.name, "地区名称", MAX_LIBRARY_NAME);
    if (!parsed) return c.json({ error: "请填写地区名称" }, 400);
    name = parsed;
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "请求无效" },
      400,
    );
  }

  const normalized = normalizePaths(body.paths, body.path_fees);
  if (!normalized.ok) return c.json({ error: normalized.error }, 400);

  const supabase = createServiceClient(c.env);

  // 按名称查找（大小写不敏感）
  const { data: existingList, error: findError } = await supabase
    .from("address_libraries")
    .select("*");

  if (findError) return c.json({ error: findError.message }, 500);

  const existing = ((existingList ?? []) as LibraryRow[]).find(
    (row) => row.name.trim().toLowerCase() === name.toLowerCase(),
  );

  let library: LibraryRow;
  if (existing) {
    const { data: updated, error: updateError } = await supabase
      .from("address_libraries")
      .update({ name })
      .eq("id", existing.id)
      .select("*")
      .single();
    if (updateError) return c.json({ error: updateError.message }, 500);
    library = updated as LibraryRow;

    const { error: delError } = await supabase
      .from("address_regions")
      .delete()
      .eq("library_id", library.id);
    if (delError) return c.json({ error: delError.message }, 500);
  } else {
    const { data: created, error: createError } = await supabase
      .from("address_libraries")
      .insert({ name })
      .select("*")
      .single();
    if (createError) {
      if (createError.code === "23505") {
        return c.json({ error: "该地区名称已存在，请重试" }, 409);
      }
      return c.json({ error: createError.message }, 500);
    }
    library = created as LibraryRow;
  }

  try {
    const regionCount = await insertRegionsTree(
      supabase,
      library.id,
      normalized.paths,
      normalized.maxLevel,
      normalized.pathFees,
    );
    try {
      await clearAddressLocaleNames(supabase, library.id);
    } catch (e) {
      console.warn(
        "clear address locale names failed:",
        e instanceof Error ? e.message : e,
      );
    }
    try {
      await publishAddressRegionTreeSnapshot(supabase, library.id);
    } catch (e) {
      console.warn(
        "publish region tree snapshot failed:",
        e instanceof Error ? e.message : e,
      );
    }
    const summary = await summarizeLibrary(supabase, library);
    return c.json({
      library: summary,
      imported_paths: normalized.paths.length,
      region_count: regionCount,
      max_level: normalized.maxLevel,
    });
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "导入失败" },
      500,
    );
  }
});

addressLibrariesRoutes.get("/:id", async (c) => {
  const id = c.req.param("id");
  const supabase = createServiceClient(c.env);
  try {
    const access = await assertLibraryAccess(supabase, c, id);
    if (!access.ok) return c.json({ error: access.error }, access.status);
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "权限校验失败" },
      500,
    );
  }
  const { data, error } = await supabase
    .from("address_libraries")
    .select("*")
    .eq("id", id)
    .maybeSingle();

  if (error) return c.json({ error: error.message }, 500);
  if (!data) return c.json({ error: "地区不存在" }, 404);
  return c.json(await summarizeLibrary(supabase, data as LibraryRow));
});

addressLibrariesRoutes.patch("/:id", requireSuperAdmin, async (c) => {
  const id = c.req.param("id");
  const patch: Record<string, unknown> = {};
  try {
    const body = (await c.req.json()) as UpdateAddressLibraryInput;
    if (body.name !== undefined) {
      const parsed = trimName(body.name, "地区名称", MAX_LIBRARY_NAME);
      if (!parsed) return c.json({ error: "地区名称不能为空" }, 400);
      patch.name = parsed;
    }
    if (body.dial_code !== undefined) {
      patch.dial_code = parseDialCode(body.dial_code, { allowNull: true });
    }
    if (body.remark !== undefined) {
      if (body.remark === null) {
        patch.remark = null;
      } else if (typeof body.remark !== "string") {
        return c.json({ error: "备注格式无效" }, 400);
      } else {
        const t = body.remark.trim();
        if (t.length > 500) {
          return c.json({ error: "备注不能超过 500 个字符" }, 400);
        }
        patch.remark = t || null;
      }
    }
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "请求无效" },
      400,
    );
  }

  if (Object.keys(patch).length === 0) {
    return c.json({ error: "没有可更新的字段" }, 400);
  }

  const supabase = createServiceClient(c.env);
  const { data, error } = await supabase
    .from("address_libraries")
    .update(patch)
    .eq("id", id)
    .select("*")
    .maybeSingle();

  if (error) {
    if (error.code === "23505") {
      return c.json({ error: "该地区名称已存在" }, 409);
    }
    return c.json({ error: error.message }, 500);
  }
  if (!data) return c.json({ error: "地区不存在" }, 404);
  return c.json(await summarizeLibrary(supabase, data as LibraryRow));
});

addressLibrariesRoutes.delete("/:id", requireSuperAdmin, async (c) => {
  const id = c.req.param("id");
  const supabase = createServiceClient(c.env);
  const { data, error } = await supabase
    .from("address_libraries")
    .delete()
    .eq("id", id)
    .select("id")
    .maybeSingle();

  if (error) return c.json({ error: error.message }, 500);
  if (!data) return c.json({ error: "地区不存在" }, 404);
  try {
    await deleteAllAddressLibraryLocales(supabase, id);
  } catch (e) {
    console.warn(
      "delete address locales failed:",
      e instanceof Error ? e.message : e,
    );
  }
  try {
    await deleteAddressRegionTreeSnapshot(supabase, id);
  } catch (e) {
    console.warn(
      "delete region tree snapshot failed:",
      e instanceof Error ? e.message : e,
    );
  }
  return c.json({ ok: true });
});

/** 列出地址库语言覆盖 */
addressLibrariesRoutes.get("/:id/locales", async (c) => {
  const id = c.req.param("id");
  const supabase = createServiceClient(c.env);
  try {
    const access = await assertLibraryAccess(supabase, c, id);
    if (!access.ok) return c.json({ error: access.error }, access.status);
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "权限校验失败" },
      500,
    );
  }
  try {
    const locales = await listAddressLibraryLocales(supabase, id);
    return c.json({ data: locales });
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "读取语言失败" },
      500,
    );
  }
});

/** 创建/更新语言覆盖（可只写 label，或整表替换 names） */
addressLibrariesRoutes.put(
  "/:id/locales/:locale",
  requireSuperAdmin,
  async (c) => {
    const id = c.req.param("id");
    const localeParam = c.req.param("locale");
    let body: UpsertAddressLibraryLocaleInput;
    try {
      body = (await c.req.json()) as UpsertAddressLibraryLocaleInput;
    } catch {
      return c.json({ error: "请求体无效" }, 400);
    }

    const supabase = createServiceClient(c.env);
    const { data: library, error: libError } = await supabase
      .from("address_libraries")
      .select("id")
      .eq("id", id)
      .maybeSingle();
    if (libError) return c.json({ error: libError.message }, 500);
    if (!library) return c.json({ error: "地区不存在" }, 404);

    const result = await upsertAddressLibraryLocale(supabase, id, {
      ...body,
      locale: localeParam || body.locale,
    });
    if (!result.ok) return c.json({ error: result.error }, 400);
    return c.json(result.data);
  },
);

addressLibrariesRoutes.delete(
  "/:id/locales/:locale",
  requireSuperAdmin,
  async (c) => {
    const id = c.req.param("id");
    const locale = c.req.param("locale");
    const supabase = createServiceClient(c.env);
    const result = await deleteAddressLibraryLocale(supabase, id, locale);
    if (!result.ok) return c.json({ error: result.error }, 400);
    return c.json({ ok: true, locale: result.locale });
  },
);

/**
 * 导入某语言译文路径：Excel 解析后的 paths 须与当前默认叶路径行数、级数一致（按叶子顺序一一对应）
 */
addressLibrariesRoutes.post(
  "/:id/locales/:locale/import",
  requireSuperAdmin,
  async (c) => {
    const id = c.req.param("id");
    const localeParam = c.req.param("locale");
    let body: { paths?: unknown; label?: string | null };
    try {
      body = (await c.req.json()) as {
        paths?: unknown;
        label?: string | null;
      };
    } catch {
      return c.json({ error: "请求体无效" }, 400);
    }

    const normalized = normalizePaths(body.paths);
    if (!normalized.ok) return c.json({ error: normalized.error }, 400);

    const supabase = createServiceClient(c.env);
    const { data: library, error: libError } = await supabase
      .from("address_libraries")
      .select("id")
      .eq("id", id)
      .maybeSingle();
    if (libError) return c.json({ error: libError.message }, 500);
    if (!library) return c.json({ error: "地区不存在" }, 404);

    const all: RegionRow[] = [];
    const fetchSize = 1000;
    for (let from = 0; ; from += fetchSize) {
      const { data, error } = await supabase
        .from("address_regions")
        .select(
          "id, library_id, parent_id, name, level, sort_order, actual_shipping_fee, created_at, updated_at",
        )
        .eq("library_id", id)
        .order("level", { ascending: true })
        .order("sort_order", { ascending: true })
        .range(from, from + fetchSize - 1);
      if (error) return c.json({ error: error.message }, 500);
      const chunk = (data ?? []) as RegionRow[];
      all.push(...chunk);
      if (chunk.length < fetchSize) break;
    }

    const defaultLeaves = buildLeafPaths(all).map((leaf) => leaf.path);
    if (defaultLeaves.length === 0) {
      return c.json({ error: "请先导入默认语言区域数据" }, 400);
    }

    const built = buildAddressLocaleNames(defaultLeaves, normalized.paths);
    if (!built.ok) return c.json({ error: built.error }, 400);

    const result = await upsertAddressLibraryLocale(supabase, id, {
      locale: localeParam,
      label: body.label,
      names: built.names,
    });
    if (!result.ok) return c.json({ error: result.error }, 400);

    return c.json({
      locale: result.data,
      imported_paths: normalized.paths.length,
      name_keys: Object.keys(built.names).length,
    });
  },
);

addressLibrariesRoutes.get("/:id/regions", async (c) => {
  const id = c.req.param("id");
  const q = (c.req.query("q") ?? "").trim();
  const localeRaw = (c.req.query("locale") ?? "").trim().toLowerCase();
  const contentLocale =
    localeRaw && localeRaw !== "default" && localeRaw !== "id" && localeRaw !== "ar"
      ? localeRaw
      : null;
  const page = Math.max(1, Number(c.req.query("page") ?? 1) || 1);
  const pageSize = Math.min(
    200,
    Math.max(1, Number(c.req.query("pageSize") ?? 50) || 50),
  );

  const supabase = createServiceClient(c.env);
  try {
    const access = await assertLibraryAccess(supabase, c, id);
    if (!access.ok) return c.json({ error: access.error }, access.status);
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : "权限校验失败" },
      500,
    );
  }
  const { data: library, error: libError } = await supabase
    .from("address_libraries")
    .select("id")
    .eq("id", id)
    .maybeSingle();

  if (libError) return c.json({ error: libError.message }, 500);
  if (!library) return c.json({ error: "地区不存在" }, 404);

  // PostgREST 默认有行数上限；分页拉取建树所需列（不含无用大字段）
  // 刻意不走 Redis：整树体积大，REST 缓存往往比直打同区 Postgres 更慢
  const all: RegionRow[] = [];
  const fetchSize = 1000;
  for (let from = 0; ; from += fetchSize) {
    const { data, error } = await supabase
      .from("address_regions")
      .select(
        "id, library_id, parent_id, name, level, sort_order, actual_shipping_fee, created_at, updated_at",
      )
      .eq("library_id", id)
      .order("level", { ascending: true })
      .order("sort_order", { ascending: true })
      .range(from, from + fetchSize - 1);

    if (error) return c.json({ error: error.message }, 500);
    const chunk = (data ?? []) as RegionRow[];
    all.push(...chunk);
    if (chunk.length < fetchSize) break;
  }

  let names: Record<string, string> = {};
  if (contentLocale) {
    try {
      const locales = await listAddressLibraryLocales(supabase, id);
      const row = locales.find(
        (item) => String(item.locale).toLowerCase() === contentLocale,
      );
      names =
        row && row.names && typeof row.names === "object"
          ? (row.names as Record<string, string>)
          : {};
    } catch (e) {
      console.warn(
        "address locale names load failed:",
        e instanceof Error ? e.message : e,
      );
    }
  }

  let leaves = buildLeafPaths(all).map((leaf) => {
    const defaultPath = leaf.path;
    const path = contentLocale
      ? translateAddressPath(defaultPath, names)
      : defaultPath;
    return {
      id: leaf.id,
      path,
      default_path: defaultPath,
      level: leaf.level,
      actual_shipping_fee: leaf.actual_shipping_fee,
    };
  });

  if (q) {
    const needle = q.toLowerCase();
    leaves = leaves.filter(
      (leaf) =>
        leaf.path.some((part) => part.toLowerCase().includes(needle)) ||
        leaf.default_path.some((part) => part.toLowerCase().includes(needle)),
    );
  }

  const total = leaves.length;
  const start = (page - 1) * pageSize;
  const pageRows = leaves.slice(start, start + pageSize);
  const maxLevel = all.reduce((m, r) => Math.max(m, r.level), 0);

  return c.json({
    data: pageRows,
    total,
    page,
    pageSize,
    max_level: maxLevel,
    locale: contentLocale ?? "default",
  });
});
