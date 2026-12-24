import { useCallback, useEffect, useState } from "react";
import {
  Button,
  Input,
  Popconfirm,
  Select,
  Space,
  Table,
  Tabs,
  Tag,
  message,
} from "antd";
import type { ColumnsType } from "antd/es/table";
import { ThumbImage } from "../components/ThumbImage";
import dayjs from "dayjs";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  PRODUCT_STATUS_LABELS,
  defaultPathPrefixForRegion,
  isSupervisor,
  type AddressLibrary,
  type Paginated,
  type Product,
  type ProductCategory,
  type ProductStatus,
} from "@shopad/shared";
import { apiFetch } from "../lib/api";
import { pickDefaultRegionId } from "../lib/defaultRegion";
import { INPUT_LIMITS } from "../lib/inputLimits";
import { productNewPath } from "../lib/productsPaths";
import { formatActor } from "../components/AuditLogPanel";
import { useAuth } from "../auth/AuthContext";

const statusColor: Record<ProductStatus, string> = {
  draft: "default",
  on_sale: "success",
  off_sale: "warning",
};

type ListTab = "active" | "deleted";

const ACTIVE_STATUS_OPTIONS = (
  Object.entries(PRODUCT_STATUS_LABELS) as [ProductStatus, string][]
)
  .filter(([value]) => value !== "off_sale")
  .map(([value, label]) => ({ value, label }));

/** 筛选未设置地区的商品 */
const REGION_UNSET = "__none__";
/** 全部地区（主管 / 超管查看全部商品链接） */
const ALL_REGIONS = "__all__";
/** 筛选未设置分类的商品 */
const CATEGORY_UNSET = "__none__";

/** 店面链接：https://{host}/{region}/{link_suffix}，如 /id/xxx、/sa/xxx */
function buildProductUrl(product: Product): string | null {
  const host = product.domain?.host?.trim();
  const suffix = product.link_suffix?.trim().replace(/^\/+/, "");
  if (!host || !suffix) return null;
  const regionPrefix = defaultPathPrefixForRegion(product.region?.name);
  return `https://${host}${regionPrefix}/${suffix}`;
}

export function ProductsPage() {
  const navigate = useNavigate();
  const { profile, isSuperAdmin } = useAuth();
  /** 可跨地区查看全部商品链接：超管 + 主管 */
  const canViewAllRegions = isSuperAdmin || isSupervisor(profile?.role);
  const [searchParams, setSearchParams] = useSearchParams();
  const [loading, setLoading] = useState(false);
  const [tab, setTab] = useState<ListTab>("active");
  const [q, setQ] = useState("");
  const [status, setStatus] = useState<ProductStatus | undefined>();
  const [regionId, setRegionId] = useState<string | undefined>(() => {
    const fromUrl = searchParams.get("region_id") ?? undefined;
    if (fromUrl === ALL_REGIONS && !canViewAllRegions) return undefined;
    return fromUrl;
  });
  const [categoryId, setCategoryId] = useState<string | undefined>(
    () => searchParams.get("category_id") ?? undefined,
  );
  const [regions, setRegions] = useState<AddressLibrary[]>([]);
  const [regionsLoading, setRegionsLoading] = useState(false);
  const [categories, setCategories] = useState<ProductCategory[]>([]);
  const [categoriesLoading, setCategoriesLoading] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [total, setTotal] = useState(0);
  const [data, setData] = useState<Product[]>([]);

  const isDeletedTab = tab === "deleted";

  const load = useCallback(async () => {
    // 必须先选定地区再拉列表（默认 ID / 无权限则其他）
    if (!regionId) {
      setData([]);
      setTotal(0);
      return;
    }
    setLoading(true);
    try {
      const params = new URLSearchParams({
        page: String(page),
        pageSize: String(pageSize),
      });
      if (regionId !== ALL_REGIONS) {
        params.set("region_id", regionId);
      }
      if (q.trim()) params.set("q", q.trim());
      if (categoryId) params.set("category_id", categoryId);
      if (isDeletedTab) {
        params.set("status", "off_sale");
      } else if (status) {
        params.set("status", status);
      }

      const res = await apiFetch<Paginated<Product>>(
        `/api/products?${params.toString()}`,
      );
      setData(res.data);
      setTotal(res.total);
      if (res.page !== page) {
        setPage(res.page);
        return;
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : "";
      if (page > 1 && /requested range not satisfiable/i.test(msg)) {
        setPage(1);
        return;
      }
      message.error(msg || "加载失败");
    } finally {
      setLoading(false);
    }
  }, [page, pageSize, q, status, regionId, categoryId, isDeletedTab]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setRegionsLoading(true);
      try {
        const res = await apiFetch<{ data: AddressLibrary[] }>(
          "/api/address-libraries",
        );
        if (cancelled) return;
        const list = res.data ?? [];
        setRegions(list);
        setRegionId((prev) => {
          if (
            prev &&
            (prev === REGION_UNSET ||
              (prev === ALL_REGIONS && canViewAllRegions) ||
              list.some((r) => r.id === prev))
          ) {
            return prev;
          }
          return pickDefaultRegionId(list);
        });
      } catch (e) {
        if (!cancelled) {
          message.error(e instanceof Error ? e.message : "加载地区失败");
        }
      } finally {
        if (!cancelled) setRegionsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [canViewAllRegions]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setCategoriesLoading(true);
      try {
        const res = await apiFetch<{ data: ProductCategory[] }>(
          "/api/product-categories",
        );
        if (cancelled) return;
        setCategories(res.data ?? []);
      } catch (e) {
        if (!cancelled) {
          message.error(e instanceof Error ? e.message : "加载分类失败");
        }
      } finally {
        if (!cancelled) setCategoriesLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const columns: ColumnsType<Product> = [
    {
      title: "操作",
      key: "actions",
      width: 260,
      fixed: "left",
      render: (_, record) => {
        const canManage =
          isSuperAdmin ||
          isSupervisor(profile?.role) ||
          (record.owner_ids ?? []).includes(profile?.id ?? "");
        return (
          <Space wrap>
            {canManage ? (
              <Button
                size="small"
                onClick={() => navigate(`/products/${record.id}/edit`)}
              >
                编辑
              </Button>
            ) : (
              <Tag>只读</Tag>
            )}
            <Button
              size="small"
              onClick={async () => {
                const url = buildProductUrl(record);
                if (!url) {
                  message.warning("请先配置域名和链接后缀");
                  return;
                }
                try {
                  await navigator.clipboard.writeText(url);
                  message.success("已复制产品链接");
                } catch {
                  message.error("复制失败");
                }
              }}
            >
              复制链接
            </Button>
            {canManage && isDeletedTab ? (
              <Button
                size="small"
                type="primary"
                onClick={async () => {
                  try {
                    await apiFetch(`/api/products/${record.id}/status`, {
                      method: "PATCH",
                      body: JSON.stringify({ status: "on_sale" }),
                    });
                    message.success("已恢复并上架");
                    void load();
                  } catch (e) {
                    message.error(e instanceof Error ? e.message : "操作失败");
                  }
                }}
              >
                恢复
              </Button>
            ) : null}
            {canManage && !isDeletedTab ? (
              <Popconfirm
                title="确认删除该商品？"
                onConfirm={async () => {
                  try {
                    await apiFetch(`/api/products/${record.id}`, {
                      method: "DELETE",
                    });
                    message.success("已删除");
                    void load();
                  } catch (e) {
                    message.error(
                      e instanceof Error ? e.message : "删除失败",
                    );
                  }
                }}
              >
                <Button size="small" danger>
                  删除
                </Button>
              </Popconfirm>
            ) : null}
          </Space>
        );
      },
    },
    {
      title: "封面",
      dataIndex: "cover_url",
      width: 72,
      render: (url: string | null) =>
        url ? (
          <ThumbImage src={url} className="cover-thumb" width={48} height={48} />
        ) : (
          <div className="cover-placeholder">无图</div>
        ),
    },
    {
      title: "内部标题",
      dataIndex: "name",
      render: (v: string) => v || "—",
    },
    {
      title: "地区",
      key: "region",
      width: 140,
      render: (_, row) => row.region?.name || "—",
    },
    {
      title: "分类",
      key: "category",
      width: 140,
      render: (_, row) => row.category?.name || "—",
    },
    {
      title: "域名",
      key: "domain",
      width: 180,
      render: (_, row) => row.domain?.host || "—",
    },
    {
      title: "链接后缀",
      dataIndex: "link_suffix",
      width: 280,
      render: (v) => v || "—",
    },
    {
      title: "属性码",
      dataIndex: "sku_code",
      width: 120,
      render: (v) => v || "—",
    },
    {
      title: "状态",
      dataIndex: "status",
      width: 100,
      render: (s: ProductStatus) => (
        <Tag color={statusColor[s]}>{PRODUCT_STATUS_LABELS[s]}</Tag>
      ),
    },
    {
      title: "所属人",
      width: 160,
      render: (_, row) =>
        row.owners?.length
          ? row.owners.map((o) => formatActor(o)).join("、")
          : formatActor(row.creator),
    },
    {
      title: "修改人",
      width: 110,
      render: (_, row) => formatActor(row.updater),
    },
    {
      title: "最近更新时间",
      dataIndex: "updated_at",
      width: 170,
      render: (v: string) => dayjs(v).format("YYYY-MM-DD HH:mm"),
    },
  ];

  return (
    <div>
      <div className="page-header">
        <div className="page-header-title">
          <h1>商品列表</h1>
          <span className="list-count">共 {total} 条</span>
        </div>
        {!isDeletedTab && (
          <Button
            type="primary"
            onClick={() => {
              const newRegionId =
                regionId && regionId !== REGION_UNSET && regionId !== ALL_REGIONS
                  ? regionId
                  : undefined;
              navigate(productNewPath(newRegionId));
            }}
          >
            新建商品
          </Button>
        )}
      </div>
      <Tabs
        activeKey={tab}
        onChange={(key) => {
          setTab(key as ListTab);
          setPage(1);
          setStatus(undefined);
          setQ("");
        }}
        items={[
          { key: "active", label: "商品列表" },
          { key: "deleted", label: "已删除" },
        ]}
        style={{ marginBottom: 8 }}
      />
      <Space style={{ marginBottom: 16 }} wrap>
        <Input.Search
          key={tab}
          placeholder="搜索商品名称"
          allowClear
          maxLength={INPUT_LIMITS.search}
          style={{ width: 240 }}
          onSearch={(value) => {
            setPage(1);
            setQ(value);
          }}
        />
        {!isDeletedTab && (
          <Select
            allowClear
            placeholder="状态"
            style={{ width: 140 }}
            value={status}
            onChange={(v) => {
              setPage(1);
              setStatus(v);
            }}
            options={ACTIVE_STATUS_OPTIONS}
          />
        )}
        <Select
          showSearch
          optionFilterProp="label"
          placeholder="地区"
          loading={regionsLoading}
          style={{ width: 180 }}
          value={regionId}
          onChange={(v) => {
            setPage(1);
            setRegionId(v);
            setSearchParams(
              (prev) => {
                const next = new URLSearchParams(prev);
                if (v) next.set("region_id", v);
                else next.delete("region_id");
                return next;
              },
              { replace: true },
            );
          }}
          options={[
            ...(canViewAllRegions
              ? [{ value: ALL_REGIONS, label: "全部地区" }]
              : []),
            ...regions.map((r) => ({ value: r.id, label: r.name })),
            { value: REGION_UNSET, label: "未设置地区" },
          ]}
        />
        <Select
          allowClear
          showSearch
          optionFilterProp="label"
          placeholder="分类"
          loading={categoriesLoading}
          style={{ width: 180 }}
          value={categoryId}
          onChange={(v) => {
            setPage(1);
            setCategoryId(v);
            setSearchParams(
              (prev) => {
                const next = new URLSearchParams(prev);
                if (v) next.set("category_id", v);
                else next.delete("category_id");
                return next;
              },
              { replace: true },
            );
          }}
          options={[
            ...categories.map((c) => ({ value: c.id, label: c.name })),
            { value: CATEGORY_UNSET, label: "未设置分类" },
          ]}
        />
        <Button onClick={() => void load()}>刷新</Button>
      </Space>
      <Table
        rowKey="id"
        loading={loading}
        columns={columns}
        dataSource={data}
        scroll={{ x: "max-content" }}
        pagination={{
          current: page,
          pageSize,
          total,
          showSizeChanger: true,
          showTotal: (n) => `共 ${n} 条`,
          onChange: (p, ps) => {
            setPage(p);
            setPageSize(ps);
          },
        }}
      />
    </div>
  );
}
