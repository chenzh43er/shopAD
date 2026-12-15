import type { Env } from "../types";

function normalizeBaseUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const withScheme = /^https?:\/\//i.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
    const url = new URL(withScheme);
    if (!url.hostname) return null;
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
}

function parseConfiguredBases(env: Env): string[] {
  const raw = env.STOREFRONT_REVALIDATE_URLS?.trim();
  if (!raw) return [];
  const bases: string[] = [];
  for (const part of raw.split(",")) {
    const base = normalizeBaseUrl(part);
    if (base) bases.push(base);
  }
  return [...new Set(bases)];
}

function basesFromHosts(
  hosts: Array<string | null | undefined> | undefined,
): string[] {
  if (!hosts?.length) return [];
  const bases: string[] = [];
  for (const host of hosts) {
    if (!host?.trim()) continue;
    const base = normalizeBaseUrl(host);
    if (base) bases.push(base);
  }
  return [...new Set(bases)];
}

function normalizeSuffixes(
  linkSuffixes: Array<string | null | undefined>,
): string[] {
  return [
    ...new Set(
      linkSuffixes
        .map((s) => (typeof s === "string" ? s.trim() : ""))
        .filter(Boolean),
    ),
  ];
}

/**
 * 后台改商品后，通知落地页 Next.js 失效 ISR / tag 缓存。
 * 未配置 SECRET 时静默跳过；失败只打日志，不影响后台保存。
 */
export async function notifyStorefrontRevalidate(
  env: Env,
  opts: {
    linkSuffixes: Array<string | null | undefined>;
    /** 商品绑定域名 host；未配 STOREFRONT_REVALIDATE_URLS 时用 https://{host} */
    hosts?: Array<string | null | undefined>;
  },
): Promise<void> {
  const secretRaw = env.STOREFRONT_REVALIDATE_SECRET?.trim();
  if (!secretRaw) return;
  const secret: string = secretRaw;

  const suffixes = normalizeSuffixes(opts.linkSuffixes);
  if (suffixes.length === 0) return;

  const bases = [
    ...parseConfiguredBases(env),
    ...basesFromHosts(opts.hosts),
  ];
  const uniqueBases = [...new Set(bases)];
  if (uniqueBases.length === 0) {
    console.warn(
      "storefront revalidate skipped: set STOREFRONT_REVALIDATE_URLS or product domain host",
    );
    return;
  }

  async function postRevalidate(
    base: string,
    linkSuffix: string,
  ): Promise<boolean> {
    const res = await fetch(`${base}/api/revalidate`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-revalidate-secret": secret,
      },
      body: JSON.stringify({ linkSuffix }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      console.warn(
        `storefront revalidate ${base} ${linkSuffix}: ${res.status} ${text.slice(0, 200)}`,
      );
      return false;
    }
    return true;
  }

  await Promise.all(
    uniqueBases.flatMap((base) =>
      suffixes.map(async (linkSuffix) => {
        try {
          const ok = await postRevalidate(base, linkSuffix);
          // 失败再试一次，降低赠品等刚保存后仍读到旧 ISR 的概率
          if (!ok) {
            await new Promise((r) => setTimeout(r, 300));
            await postRevalidate(base, linkSuffix);
          }
        } catch (e) {
          console.warn(
            `storefront revalidate ${base} ${linkSuffix} failed:`,
            e instanceof Error ? e.message : e,
          );
          try {
            await new Promise((r) => setTimeout(r, 300));
            await postRevalidate(base, linkSuffix);
          } catch (retryErr) {
            console.warn(
              `storefront revalidate retry ${base} ${linkSuffix} failed:`,
              retryErr instanceof Error ? retryErr.message : retryErr,
            );
          }
        }
      }),
    ),
  );
}

/** 在 Worker 请求生命周期内尽量跑完；失败忽略 */
export function scheduleStorefrontRevalidate(
  c: {
    env: Env;
    executionCtx?: { waitUntil: (promise: Promise<unknown>) => void };
  },
  opts: {
    linkSuffixes: Array<string | null | undefined>;
    hosts?: Array<string | null | undefined>;
  },
): void {
  const task = notifyStorefrontRevalidate(c.env, opts);
  if (c.executionCtx?.waitUntil) {
    c.executionCtx.waitUntil(task);
  } else {
    void task;
  }
}

/**
 * 域名 / pixel 变更：保存响应前等失效跑完，避免「后台已改、落地页还要等 ISR」。
 * 失败不阻断保存（仍返回成功），但会尽量打完双域名。
 */
export async function awaitStorefrontRevalidate(
  c: {
    env: Env;
    executionCtx?: { waitUntil: (promise: Promise<unknown>) => void };
  },
  opts: {
    linkSuffixes: Array<string | null | undefined>;
    hosts?: Array<string | null | undefined>;
  },
): Promise<void> {
  const task = notifyStorefrontRevalidate(c.env, opts);
  if (c.executionCtx?.waitUntil) {
    c.executionCtx.waitUntil(task);
  }
  try {
    await Promise.race([
      task,
      new Promise<void>((resolve) => setTimeout(resolve, 2500)),
    ]);
  } catch {
    // 失效失败不回滚商品保存
  }
}

export function hostFromProductDomain(
  domain: unknown,
): string | null {
  if (!domain || typeof domain !== "object") return null;
  const host = (domain as { host?: unknown }).host;
  return typeof host === "string" && host.trim() ? host.trim() : null;
}

type DomainsLookup = {
  from: (table: "domains") => {
    select: (columns: string) => {
      in: (
        column: string,
        values: string[],
      ) => PromiseLike<{
        data: Array<{ host?: string | null }> | null;
        error: { message: string } | null;
      }>;
    };
  };
};

/**
 * 按 domain_id 查 host。换域名时须同时刷旧站 + 新站，否则新域名 ISR 会继续吐旧 pixel。
 */
export async function resolveDomainHosts(
  supabase: DomainsLookup,
  domainIds: Array<string | null | undefined>,
): Promise<string[]> {
  const ids = [
    ...new Set(
      domainIds
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter(Boolean),
    ),
  ];
  if (ids.length === 0) return [];
  const { data, error } = await supabase
    .from("domains")
    .select("host")
    .in("id", ids);
  if (error || !data) return [];
  return [
    ...new Set(
      data
        .map((row) =>
          typeof row.host === "string" && row.host.trim()
            ? row.host.trim()
            : "",
        )
        .filter(Boolean),
    ),
  ];
}
