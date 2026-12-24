import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Button,
  Form,
  Input,
  Modal,
  Popconfirm,
  Select,
  Space,
  Table,
  Transfer,
  message,
} from "antd";
import type { ColumnsType } from "antd/es/table";
import type {
  AddressLibrary,
  Paginated,
  Product,
  ProductCategory,
  UpsertProductCategoryInput,
} from "@shopad/shared";
import { apiFetch } from "../lib/api";
import { pickDefaultRegionId } from "../lib/defaultRegion";
import { INPUT_LIMITS } from "../lib/inputLimits";

type CategoryListRes = { data: ProductCategory[]; total: number };

type CategoryFormValues = {
  name: string;
  remark?: string | null;
};

const emptyForm: CategoryFormValues = {
  name: "",
  remark: "",
};

export function ProductCategoriesPage() {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [data, setData] = useState<ProductCategory[]>([]);
  const [total, setTotal] = useState(0);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<ProductCategory | null>(null);
  const [form] = Form.useForm<CategoryFormValues>();
  const [selectedProductIds, setSelectedProductIds] = useState<string[]>([]);
  const [regions, setRegions] = useState<AddressLibrary[]>([]);
  const [regionId, setRegionId] = useState<string | undefined>();
  const [productOptions, setProductOptions] = useState<
    Array<{ key: string; title: string; description?: string }>
  >([]);
  const [productsLoading, setProductsLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch<CategoryListRes>("/api/product-categories");
      setData(res.data);
      setTotal(res.total);
    } catch (e) {
      message.error(e instanceof Error ? e.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await apiFetch<{ data: AddressLibrary[] }>(
          "/api/address-libraries",
        );
        if (cancelled) return;
        const list = res.data ?? [];
        setRegions(list);
        setRegionId((prev) => prev ?? pickDefaultRegionId(list));
      } catch (e) {
        if (!cancelled) {
          message.error(e instanceof Error ? e.message : "加载地区失败");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const loadProductsForPicker = useCallback(async (rid?: string) => {
    if (!rid) {
      setProductOptions([]);
      return;
    }
    setProductsLoading(true);
    try {
      const params = new URLSearchParams({
        page: "1",
        pageSize: "200",
        region_id: rid,
        fields: "options",
      });
      const res = await apiFetch<Paginated<Pick<Product, "id" | "name">>>(
        `/api/products?${params.toString()}`,
      );
      setProductOptions(
        (res.data ?? []).map((p) => ({
          key: p.id,
          title: p.name || p.id,
        })),
      );
    } catch (e) {
      message.error(e instanceof Error ? e.message : "加载商品失败");
      setProductOptions([]);
    } finally {
      setProductsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void loadProductsForPicker(regionId);
  }, [open, regionId, loadProductsForPicker]);

  const openCreate = () => {
    setEditing(null);
    form.setFieldsValue({ ...emptyForm });
    setSelectedProductIds([]);
    setOpen(true);
  };

  const openEdit = async (row: ProductCategory) => {
    setEditing(row);
    form.setFieldsValue({
      name: row.name,
      remark: row.remark ?? "",
    });
    setSelectedProductIds([]);
    setOpen(true);
    try {
      const detail = await apiFetch<ProductCategory>(
        `/api/product-categories/${row.id}`,
      );
      setSelectedProductIds(detail.product_ids ?? []);
    } catch (e) {
      message.error(e instanceof Error ? e.message : "加载分类详情失败");
    }
  };

  const transferData = useMemo(() => {
    const map = new Map(productOptions.map((p) => [p.key, p]));
    // 已勾选但不在当前地区列表中的商品仍展示，避免误取消
    for (const id of selectedProductIds) {
      if (!map.has(id)) {
        map.set(id, { key: id, title: `其他地区商品（${id.slice(0, 8)}…）` });
      }
    }
    return Array.from(map.values());
  }, [productOptions, selectedProductIds]);

  const columns: ColumnsType<ProductCategory> = [
    {
      title: "分类名称",
      dataIndex: "name",
    },
    {
      title: "备注",
      dataIndex: "remark",
      render: (v: string | null) => v || "—",
    },
    {
      title: "商品数",
      dataIndex: "product_count",
      width: 90,
      render: (v: number | undefined) => v ?? 0,
    },
    {
      title: "操作",
      key: "actions",
      width: 160,
      render: (_, row) => (
        <Space>
          <Button size="small" onClick={() => void openEdit(row)}>
            编辑
          </Button>
          <Popconfirm
            title="确认删除该分类？关联商品将变为未分类"
            onConfirm={async () => {
              try {
                await apiFetch(`/api/product-categories/${row.id}`, {
                  method: "DELETE",
                });
                message.success("已删除");
                await load();
              } catch (e) {
                message.error(e instanceof Error ? e.message : "删除失败");
              }
            }}
          >
            <Button size="small" danger>
              删除
            </Button>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  return (
    <div>
      <div className="page-header">
        <div className="page-header-title">
          <h1>分类管理</h1>
          <span className="list-count">共 {total} 条</span>
        </div>
        <Button type="primary" onClick={openCreate}>
          新增分类
        </Button>
      </div>
      <p style={{ color: "#666", marginTop: -8, marginBottom: 12 }}>
        一个商品只能归属一个分类。可在此勾选商品批量归类，也可在商品编辑页单独选择分类。
      </p>
      <Table
        rowKey="id"
        loading={loading}
        columns={columns}
        dataSource={data}
        scroll={{ x: "max-content" }}
        pagination={false}
      />

      <Modal
        title={editing ? "编辑分类" : "新增分类"}
        open={open}
        onCancel={() => setOpen(false)}
        confirmLoading={saving}
        destroyOnClose
        width={720}
        onOk={async () => {
          try {
            const values = await form.validateFields();
            setSaving(true);
            const payload: UpsertProductCategoryInput = {
              name: values.name.trim(),
              remark: values.remark?.trim() || null,
              product_ids: selectedProductIds,
            };
            if (editing) {
              await apiFetch(`/api/product-categories/${editing.id}`, {
                method: "PUT",
                body: JSON.stringify(payload),
              });
              message.success("已保存");
            } else {
              await apiFetch("/api/product-categories", {
                method: "POST",
                body: JSON.stringify(payload),
              });
              message.success("已创建");
            }
            setOpen(false);
            await load();
          } catch (e) {
            if (e && typeof e === "object" && "errorFields" in e) return;
            message.error(e instanceof Error ? e.message : "保存失败");
          } finally {
            setSaving(false);
          }
        }}
      >
        <Form form={form} layout="vertical" initialValues={emptyForm}>
          <Form.Item
            name="name"
            label="分类名称"
            rules={[{ required: true, message: "请填写分类名称" }]}
          >
            <Input maxLength={INPUT_LIMITS.name} placeholder="例如 美妆个护" />
          </Form.Item>
          <Form.Item name="remark" label="备注">
            <Input.TextArea
              rows={2}
              maxLength={INPUT_LIMITS.remark}
              placeholder="可选"
            />
          </Form.Item>
          <Form.Item
            label="关联商品"
            extra="右侧为已归属本分类的商品；切换地区可勾选不同地区的商品。一个商品只能属于一个分类，勾选后会从原分类移出。"
          >
            <Space style={{ marginBottom: 8 }} wrap>
              <Select
                showSearch
                optionFilterProp="label"
                placeholder="筛选地区"
                style={{ width: 180 }}
                value={regionId}
                onChange={(v) => setRegionId(v)}
                options={regions.map((r) => ({ value: r.id, label: r.name }))}
              />
              <span style={{ color: "#888" }}>
                已选 {selectedProductIds.length} 个
              </span>
            </Space>
            <Transfer
              dataSource={transferData}
              targetKeys={selectedProductIds}
              onChange={(keys) => setSelectedProductIds(keys as string[])}
              render={(item) => item.title}
              listStyle={{ width: 280, height: 320 }}
              titles={["可选商品", "本分类"]}
              showSearch
              filterOption={(input, item) =>
                (item.title ?? "").toLowerCase().includes(input.toLowerCase())
              }
              disabled={productsLoading}
            />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
