import { useEffect, useState } from "react";
import {
  Button,
  Col,
  Form,
  Input,
  InputNumber,
  Modal,
  Row,
  Select,
  Switch,
  Upload,
  Space,
  Spin,
  Tabs,
  message,
} from "antd";
import {
  CopyOutlined,
  UploadOutlined,
  PlusOutlined,
  DeleteOutlined,
} from "@ant-design/icons";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  normalizeKwaiPixelIdInput,
  type AddressLibrary,
  type Currency,
  type Domain,
  type Product,
  type ProductCategory,
  type ProductLocale,
  type Profile,
} from "@shopad/shared";
import { apiFetch } from "../lib/api";
import { INPUT_LIMITS } from "../lib/inputLimits";
import { productsListPath } from "../lib/productsPaths";
import { useAuth } from "../auth/AuthContext";
import { ProductPackageSettings } from "../components/ProductPackageSettings";
import { ProductGiftSettings } from "../components/ProductGiftSettings";
import {
  emptyLocaleDraft,
  localeFromApi,
  ProductLocaleEditor,
  ProductLocaleToolbar,
  type LocaleDraft,
} from "../components/ProductLocaleEditor";
import { AuditLogPanel, formatActor } from "../components/AuditLogPanel";
import { SortableImageList } from "../components/SortableImageList";
import { ThumbImage } from "../components/ThumbImage";
import dayjs from "dayjs";

const MAX_GALLERY = 20;
const MAX_DETAIL_IMAGES = 30;
const MAX_EXTRA_HTML = 20;
const MAX_DESCRIPTION_ENTRIES = 30;

function normalizeStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }
  if (typeof value !== "string") return [];
  const trimmed = value.trim();
  if (!trimmed) return [];
  // DB 未迁到 text[] 时，数组常被存成 JSON 字符串
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === "string");
      }
    } catch {
      /* fall through */
    }
  }
  return [trimmed];
}

function normalizeExtraHtmlList(value: unknown): string[] {
  return normalizeStringList(value);
}

function normalizeDescriptionEntriesList(value: unknown): string[] {
  return normalizeStringList(value);
}

interface FormValues {
  name: string;
  description?: string;
  description_entries?: string[];
  price: number;
  cover_url?: string | null;
  link_suffix?: string;
  title_external?: string;
  facebook_pixel_id?: string;
  facebook_access_token?: string;
  google_conversion_id?: string;
  google_label?: string;
  kwai_pixel_id?: string;
  extra_html?: string[];
  sku_code?: string;
  sku_display?: string;
  packages_enabled?: boolean;
  sales_count?: number;
  weight?: number;
  /** 是否包邮；默认 false */
  free_shipping?: boolean;
  region_id?: string | null;
  currency_id?: string | null;
  domain_id?: string | null;
  category_id?: string | null;
  owner_ids?: string[];
}

export function ProductFormPage() {
  const { id } = useParams<{ id: string }>();
  const isEdit = Boolean(id);
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { isSuperAdmin, profile } = useAuth();
  const [form] = Form.useForm<FormValues>();
  const [copyForm] = Form.useForm<{ link_suffix: string }>();
  const [loading, setLoading] = useState(isEdit);
  const [saving, setSaving] = useState(false);
  const [copyOpen, setCopyOpen] = useState(false);
  const [copying, setCopying] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [galleryUploading, setGalleryUploading] = useState(false);
  const [detailUploading, setDetailUploading] = useState(false);
  const [coverUrl, setCoverUrl] = useState<string | null>(null);
  const [galleryUrls, setGalleryUrls] = useState<string[]>([]);
  const [detailImageUrls, setDetailImageUrls] = useState<string[]>([]);
  const [product, setProduct] = useState<Product | null>(null);
  const [activeTab, setActiveTab] = useState("basic");
  const [regions, setRegions] = useState<AddressLibrary[]>([]);
  const [regionsLoading, setRegionsLoading] = useState(false);
  const [currencies, setCurrencies] = useState<Currency[]>([]);
  const [currenciesLoading, setCurrenciesLoading] = useState(false);
  const [domains, setDomains] = useState<Domain[]>([]);
  const [domainsLoading, setDomainsLoading] = useState(false);
  const [categories, setCategories] = useState<ProductCategory[]>([]);
  const [categoriesLoading, setCategoriesLoading] = useState(false);
  const [owners, setOwners] = useState<Profile[]>([]);
  const [ownersLoading, setOwnersLoading] = useState(false);
  const [contentLocale, setContentLocale] = useState<"default" | string>(
    "default",
  );
  /** 套餐页独立语言，避免切语言时卸载基本信息 Form 导致跳回基本信息 */
  const [packageContentLocale, setPackageContentLocale] = useState<
    "default" | string
  >("default");
  /** 赠品页独立语言，与套餐页同理 */
  const [giftContentLocale, setGiftContentLocale] = useState<
    "default" | string
  >("default");
  const [addedLocales, setAddedLocales] = useState<string[]>([]);
  const [localeLabels, setLocaleLabels] = useState<Record<string, string>>({});
  const [localeDrafts, setLocaleDrafts] = useState<
    Record<string, LocaleDraft>
  >({});
  /** 操作日志面板刷新键（语言/套餐变更后立即刷新） */
  const [logRefreshKey, setLogRefreshKey] = useState(0);
  const packagesEnabled = Form.useWatch("packages_enabled", form) ?? false;
  const watchedLinkSuffix = Form.useWatch("link_suffix", form) as
    | string
    | undefined;
  const watchedRegionId = Form.useWatch("region_id", form) as
    | string
    | null
    | undefined;
  const watchedCurrencyId = Form.useWatch("currency_id", form) as
    | string
    | null
    | undefined;
  /** 只有已保存过基本信息的商品才能配置套餐 */
  const canEditPackages = Boolean(isEdit && id && product);
  const selectedCurrency =
    currencies.find((c) => c.id === watchedCurrencyId) ??
    product?.currency ??
    null;
  const selectedRegionName =
    regions.find((r) => r.id === watchedRegionId)?.name ??
    product?.region?.name ??
    null;
  const listRegionId =
    watchedRegionId || product?.region_id || searchParams.get("region_id");
  const goToProductsList = (regionId?: string | null) => {
    navigate(productsListPath(regionId ?? listRegionId));
  };

  useEffect(() => {
    if ((!packagesEnabled || !canEditPackages) && activeTab === "packages") {
      setActiveTab("basic");
    }
  }, [packagesEnabled, canEditPackages, activeTab]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setRegionsLoading(true);
      try {
        const res = await apiFetch<{ data: AddressLibrary[] }>(
          "/api/address-libraries",
        );
        if (!cancelled) setRegions(res.data);
        if (!cancelled && !id) {
          const fromUrl = searchParams.get("region_id");
          if (fromUrl && res.data.some((r) => r.id === fromUrl)) {
            form.setFieldValue("region_id", fromUrl);
          }
        }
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
  }, [form, id, searchParams]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setCurrenciesLoading(true);
      try {
        const res = await apiFetch<{ data: Currency[] }>(
          "/api/currencies?enabled=1",
        );
        if (cancelled) return;
        setCurrencies(res.data);
        if (!id) {
          const def = res.data.find((c) => c.is_default) ?? res.data[0];
          if (def) form.setFieldValue("currency_id", def.id);
        }
      } catch (e) {
        if (!cancelled) {
          message.error(e instanceof Error ? e.message : "加载币种失败");
        }
      } finally {
        if (!cancelled) setCurrenciesLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, form]);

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

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setDomainsLoading(true);
      try {
        const res = await apiFetch<{ data: Domain[] }>(
          "/api/domains?enabled=1",
        );
        if (cancelled) return;
        setDomains(res.data);
      } catch (e) {
        if (!cancelled) {
          message.error(e instanceof Error ? e.message : "加载域名失败");
        }
      } finally {
        if (!cancelled) setDomainsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!isSuperAdmin) return;
    let cancelled = false;
    (async () => {
      setOwnersLoading(true);
      try {
        const res = await apiFetch<{ data: Profile[] }>("/api/employees");
        if (cancelled) return;
        setOwners(
          res.data.filter(
            (p) =>
              p.is_active &&
              (p.role === "employee" || p.role === "supervisor"),
          ),
        );
      } catch (e) {
        if (!cancelled) {
          message.error(e instanceof Error ? e.message : "加载员工列表失败");
        }
      } finally {
        if (!cancelled) setOwnersLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isSuperAdmin]);

  const ownerOptions = (() => {
    const map = new Map(
      owners.map((p) => [
        p.id,
        {
          value: p.id,
          label: p.display_name || p.email || p.id,
        },
      ]),
    );
    for (const o of product?.owners ?? []) {
      if (!map.has(o.id)) {
        map.set(o.id, {
          value: o.id,
          label: o.display_name || o.id,
        });
      }
    }
    if (!isSuperAdmin && profile?.id && !map.has(profile.id)) {
      map.set(profile.id, {
        value: profile.id,
        label: profile.display_name || profile.email || profile.id,
      });
    }
    return [...map.values()];
  })();

  // 员工新建时锁定所属人为自己
  useEffect(() => {
    if (isSuperAdmin || isEdit || !profile?.id) return;
    form.setFieldsValue({ owner_ids: [profile.id] });
  }, [isSuperAdmin, isEdit, profile?.id, form]);

  useEffect(() => {
    const cur = product?.currency;
    if (!cur) return;
    setCurrencies((prev) =>
      prev.some((c) => c.id === cur.id)
        ? prev
        : [
            ...prev,
            {
              id: cur.id,
              code: cur.code,
              name: cur.name,
              name_zh: cur.name_zh,
              symbol: cur.symbol,
              symbol_suffix: cur.symbol_suffix,
              numeric_code: null,
              is_default: false,
              enabled: false,
              sort_order: 0,
              created_at: "",
              updated_at: "",
            },
          ],
    );
  }, [product?.currency]);

  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const data = await apiFetch<Product>(`/api/products/${id}`);
        if (cancelled) return;
        setProduct(data);
        form.setFieldsValue({
          name: data.name,
          description: data.description ?? undefined,
          description_entries: normalizeDescriptionEntriesList(
            data.description_entries,
          ),
          price: Number(data.price),
          cover_url: data.cover_url,
          link_suffix: data.link_suffix ?? undefined,
          title_external: data.title_external ?? undefined,
          facebook_pixel_id: data.facebook_pixel_id ?? undefined,
          facebook_access_token: data.facebook_access_token ?? undefined,
          google_conversion_id: data.google_conversion_id ?? undefined,
          google_label: data.google_label ?? undefined,
          kwai_pixel_id: data.kwai_pixel_id ?? undefined,
          extra_html: normalizeExtraHtmlList(data.extra_html),
          sku_code: data.sku_code ?? undefined,
          sku_display: data.sku_display ?? undefined,
          packages_enabled: data.packages_enabled ?? false,
          sales_count: Number(data.sales_count ?? 0),
          weight: Number(data.weight ?? 1),
          free_shipping: Boolean(data.free_shipping),
          region_id: data.region_id ?? undefined,
          currency_id: data.currency_id ?? undefined,
          domain_id: data.domain_id ?? undefined,
          category_id: data.category_id ?? undefined,
          owner_ids: data.owner_ids ?? data.owners?.map((o) => o.id) ?? [],
        });
        setCoverUrl(data.cover_url);
        setGalleryUrls(data.gallery_urls ?? []);
        setDetailImageUrls(data.detail_image_urls ?? []);
        const locales = data.locales ?? [];
        const codes = locales.map((l) => l.locale);
        setAddedLocales(codes);
        const labels: Record<string, string> = {};
        for (const row of locales) {
          if (row.label?.trim()) labels[row.locale] = row.label.trim();
        }
        setLocaleLabels(labels);
        const drafts: Record<string, LocaleDraft> = {};
        for (const row of locales) {
          drafts[row.locale] = localeFromApi(row);
        }
        setLocaleDrafts(drafts);
        setContentLocale("default");
        setPackageContentLocale("default");
        if (!data.packages_enabled) setActiveTab("basic");
      } catch (e) {
        message.error(e instanceof Error ? e.message : "加载失败");
        navigate("/products");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, form, navigate]);

  const uploadImage = async (file: File) => {
    setUploading(true);
    try {
      const body = new FormData();
      body.append("file", file);
      const res = await apiFetch<{ url: string; path: string }>(
        "/api/uploads/product-image",
        { method: "POST", body },
      );
      setCoverUrl(res.url);
      form.setFieldValue("cover_url", res.url);
      message.success("图片上传成功");
    } catch (e) {
      message.error(e instanceof Error ? e.message : "上传失败");
    } finally {
      setUploading(false);
    }
  };

  const uploadGalleryImage = async (file: File) => {
    if (galleryUrls.length >= MAX_GALLERY) {
      message.warning(`轮播图最多 ${MAX_GALLERY} 张`);
      return;
    }
    setGalleryUploading(true);
    try {
      const body = new FormData();
      body.append("file", file);
      const res = await apiFetch<{ url: string; path: string }>(
        "/api/uploads/product-image",
        { method: "POST", body },
      );
      setGalleryUrls((prev) => [...prev, res.url].slice(0, MAX_GALLERY));
      message.success("轮播图已添加");
    } catch (e) {
      message.error(e instanceof Error ? e.message : "上传失败");
    } finally {
      setGalleryUploading(false);
    }
  };

  const uploadDetailImage = async (file: File) => {
    if (detailImageUrls.length >= MAX_DETAIL_IMAGES) {
      message.warning(`详情图最多 ${MAX_DETAIL_IMAGES} 张`);
      return;
    }
    setDetailUploading(true);
    try {
      const body = new FormData();
      body.append("file", file);
      const res = await apiFetch<{ url: string; path: string }>(
        "/api/uploads/product-image",
        { method: "POST", body },
      );
      setDetailImageUrls((prev) =>
        [...prev, res.url].slice(0, MAX_DETAIL_IMAGES),
      );
      message.success("详情图已添加");
    } catch (e) {
      message.error(e instanceof Error ? e.message : "上传失败");
    } finally {
      setDetailUploading(false);
    }
  };

  const buildPayload = (
    values: FormValues,
    options?: { asDraft?: boolean },
  ) => {
    const suffix = values.link_suffix?.trim() || "";
    const asDraft = Boolean(options?.asDraft);
    const name = asDraft
      ? suffix
      : values.name?.trim() || suffix || "未命名商品";

    return {
      name,
      description: values.description?.trim() || null,
      description_entries: (values.description_entries ?? [])
        .map((item) => item?.trim() || "")
        .filter(Boolean)
        .slice(0, MAX_DESCRIPTION_ENTRIES),
      price: values.price ?? 0,
      status: asDraft ? "draft" : "on_sale",
      cover_url: coverUrl,
      gallery_urls: galleryUrls,
      detail_image_urls: detailImageUrls,
      link_suffix: suffix || null,
      title_external: values.title_external?.trim() || null,
      facebook_pixel_id: values.facebook_pixel_id?.trim() || null,
      facebook_access_token: values.facebook_access_token?.trim() || null,
      google_conversion_id: values.google_conversion_id?.trim() || null,
      google_label: values.google_label?.trim() || null,
      kwai_pixel_id: normalizeKwaiPixelIdInput(values.kwai_pixel_id).value,
      extra_html: (values.extra_html ?? [])
        .map((item) => item?.trim() || "")
        .filter(Boolean)
        .slice(0, MAX_EXTRA_HTML),
      sku_code: values.sku_code?.trim() || null,
      sku_display: values.sku_display?.trim() || null,
      packages_enabled: Boolean(values.packages_enabled),
      sales_count: Math.max(0, Math.floor(Number(values.sales_count ?? 0))),
      weight: values.weight ?? 1,
      free_shipping: Boolean(values.free_shipping),
      region_id: values.region_id || null,
      currency_id: values.currency_id || null,
      domain_id: values.domain_id || null,
      category_id: values.category_id || null,
      ...(isSuperAdmin ? { owner_ids: values.owner_ids ?? [] } : {}),
    };
  };

  const persistProduct = async (
    payload: ReturnType<typeof buildPayload>,
    opts?: { afterSave?: "packages" | "stay" | "list" },
  ) => {
    if (isEdit && id) {
      let updated = await apiFetch<Product>(`/api/products/${id}`, {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      // 全量保存若未带上状态变更，再用专用接口确保草稿→在售生效
      if (payload.status && updated.status !== payload.status) {
        updated = await apiFetch<Product>(`/api/products/${id}/status`, {
          method: "PATCH",
          body: JSON.stringify({ status: payload.status }),
        });
      }
      if (opts?.afterSave === "list") {
        navigate(productsListPath(payload.region_id));
        return updated;
      }
      setProduct(updated);
      form.setFieldsValue({
        name: updated.name,
        link_suffix: updated.link_suffix ?? undefined,
        description_entries: normalizeDescriptionEntriesList(
          updated.description_entries,
        ),
        extra_html: normalizeExtraHtmlList(updated.extra_html),
        owner_ids: updated.owner_ids ?? updated.owners?.map((o) => o.id) ?? [],
      });
      if (!updated.packages_enabled) setActiveTab("basic");
      else if (opts?.afterSave === "packages") setActiveTab("packages");
      return updated;
    }

    const created = await apiFetch<Product>("/api/products", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (opts?.afterSave === "list") {
      navigate(productsListPath(payload.region_id));
      return created;
    }
    navigate(`/products/${created.id}/edit`, { replace: true });
    if (created.packages_enabled && opts?.afterSave === "packages") {
      setActiveTab("packages");
    }
    return created;
  };

  const saveDraft = async () => {
    try {
      const values = await form.validateFields(["link_suffix"]);
      const suffix = values.link_suffix?.trim();
      if (!suffix) {
        message.error("填写链接后缀后才能保存草稿");
        return;
      }
      const allValues = form.getFieldsValue(true) as FormValues;
      if (product?.status === "on_sale") {
        message.warning("当前商品为在售。保存草稿会改为草稿状态；上架请点「保存并上架」");
      }
      setSaving(true);
      const payload = buildPayload(
        { ...allValues, link_suffix: suffix },
        { asDraft: true },
      );
      await persistProduct(payload, { afterSave: "stay" });
      message.success(`草稿已保存（名称：${suffix}）`);
    } catch (e) {
      if (e && typeof e === "object" && "errorFields" in e) return;
      message.error(e instanceof Error ? e.message : "保存草稿失败");
    } finally {
      setSaving(false);
    }
  };

  const openCopyModal = () => {
    copyForm.resetFields();
    setCopyOpen(true);
  };

  const submitCopy = async () => {
    if (!id) return;
    try {
      const values = await copyForm.validateFields();
      const suffix = values.link_suffix?.trim();
      if (!suffix) {
        message.error("请填写新的链接后缀");
        return;
      }
      setCopying(true);
      const created = await apiFetch<Product>(`/api/products/${id}/copy`, {
        method: "POST",
        body: JSON.stringify({ link_suffix: suffix }),
      });
      setCopyOpen(false);
      message.success("商品已复制为草稿，可继续编辑");
      navigate(`/products/${created.id}/edit`);
    } catch (e) {
      if (e && typeof e === "object" && "errorFields" in e) return;
      message.error(e instanceof Error ? e.message : "复制失败");
    } finally {
      setCopying(false);
    }
  };

  if (loading) {
    return (
      <div style={{ padding: 48, textAlign: "center" }}>
        <Spin />
      </div>
    );
  }

  const handleAddLocale = async (code: string, label: string) => {
    if (!id) throw new Error("请先保存商品");
    const saved = await apiFetch<ProductLocale>(
      `/api/products/${id}/locales/${encodeURIComponent(code)}`,
      {
        method: "PUT",
        body: JSON.stringify({
          locale: code,
          label,
          title_external: null,
          facebook_pixel_id: null,
          google_conversion_id: null,
          google_label: null,
          kwai_pixel_id: null,
          description: null,
          description_entries: [],
          cover_url: null,
          gallery_urls: [],
          detail_image_urls: [],
        }),
      },
    );
    setAddedLocales((prev) => (prev.includes(code) ? prev : [...prev, code]));
    setLocaleLabels((prev) => ({ ...prev, [code]: label }));
    setLocaleDrafts((prev) =>
      prev[code] ? prev : { ...prev, [code]: emptyLocaleDraft() },
    );
    setProduct((p) => {
      if (!p) return p;
      const others = (p.locales ?? []).filter((l) => l.locale !== code);
      return {
        ...p,
        locales: [...others, saved],
        updated_at: new Date().toISOString(),
      };
    });
    setLogRefreshKey((n) => n + 1);
  };

  const handleRenameLocale = async (oldCode: string, newCode: string, label: string) => {
    if (!id) throw new Error("请先保存商品");
    const cleanLabel = label.trim() || newCode;
    if (oldCode === newCode) {
      // 仅改显示名：直接 PUT 同码更新 label
      const saved = await apiFetch<ProductLocale>(
        `/api/products/${id}/locales/${encodeURIComponent(oldCode)}`,
        {
          method: "PUT",
          body: JSON.stringify({ locale: oldCode, label: cleanLabel }),
        },
      );
      const to = saved.locale;
      setLocaleLabels((prev) => ({ ...prev, [to]: cleanLabel }));
      setLocaleDrafts((prev) => ({ ...prev, [to]: localeFromApi(saved) }));
      setProduct((p) => {
        if (!p) return p;
        const others = (p.locales ?? []).filter((l) => l.locale !== to);
        return { ...p, locales: [...others, saved], updated_at: new Date().toISOString() };
      });
      setLogRefreshKey((n) => n + 1);
      return;
    }
    // 改码：先 PUT 新码（带当前草稿兜底，旧文件缺失也能建出来），再 DELETE 旧码；
    // 只用已发布的 PUT/DELETE 接口，无需等后端改名接口上线
    const draft = localeDrafts[oldCode] ?? emptyLocaleDraft();
    const saved = await apiFetch<ProductLocale>(
      `/api/products/${id}/locales/${encodeURIComponent(newCode)}`,
      {
        method: "PUT",
        body: JSON.stringify({
          locale: newCode,
          label: cleanLabel,
          title_external: draft.title_external.trim() || null,
          facebook_pixel_id: draft.facebook_pixel_id.trim() || null,
          google_conversion_id: draft.google_conversion_id.trim() || null,
          google_label: draft.google_label.trim() || null,
          kwai_pixel_id: normalizeKwaiPixelIdInput(draft.kwai_pixel_id).value,
          description: draft.description.trim() || null,
          description_entries: draft.description_entries,
          cover_url: draft.cover_url,
          gallery_urls: draft.gallery_urls,
          detail_image_urls: draft.detail_image_urls,
        }),
      },
    );
    const to = saved.locale;
    try {
      await apiFetch(`/api/products/${id}/locales/${encodeURIComponent(oldCode)}`, {
        method: "DELETE",
      });
    } catch {
      /* 旧文件缺失时删除会 400，忽略（新文件已建好） */
    }
    setAddedLocales((prev) =>
      prev.includes(oldCode)
        ? prev.map((c) => (c === oldCode ? to : c))
        : [...prev, to],
    );
    setLocaleLabels((prev) => {
      const next = { ...prev };
      delete next[oldCode];
      next[to] = label.trim() || saved.label?.trim() || to;
      return next;
    });
    setLocaleDrafts((prev) => {
      const next = { ...prev };
      delete next[oldCode];
      next[to] = localeFromApi(saved);
      return next;
    });
    setContentLocale((cur) => (cur === oldCode ? to : cur));
    setPackageContentLocale((cur) => (cur === oldCode ? to : cur));
    setProduct((p) => {
      if (!p) return p;
      const others = (p.locales ?? []).filter(
        (l) => l.locale !== oldCode && l.locale !== to,
      );
      return {
        ...p,
        locales: [...others, saved],
        updated_at: new Date().toISOString(),
      };
    });
    setLogRefreshKey((n) => n + 1);
  };

  const handleRemoveLocale = async (code: string) => {    if (!id) throw new Error("请先保存商品");
    await apiFetch(
      `/api/products/${id}/locales/${encodeURIComponent(code)}`,
      { method: "DELETE" },
    );
    setAddedLocales((prev) => prev.filter((c) => c !== code));
    setLocaleLabels((prev) => {
      const next = { ...prev };
      delete next[code];
      return next;
    });
    setLocaleDrafts((prev) => {
      const next = { ...prev };
      delete next[code];
      return next;
    });
    if (contentLocale === code) setContentLocale("default");
    if (packageContentLocale === code) setPackageContentLocale("default");
    if (giftContentLocale === code) setGiftContentLocale("default");
    setProduct((p) =>
      p
        ? {
            ...p,
            locales: (p.locales ?? []).filter((l) => l.locale !== code),
            updated_at: new Date().toISOString(),
          }
        : p,
    );
    setLogRefreshKey((n) => n + 1);
  };

  const basicForm = (
    <>
      {isEdit && id ? (
        <ProductLocaleToolbar
          contentLocale={contentLocale}
          addedLocales={addedLocales}
          linkSuffix={watchedLinkSuffix ?? product?.link_suffix}
          regionName={selectedRegionName}
          localeLabels={localeLabels}
          onChangeLocale={setContentLocale}
          onAddLocale={handleAddLocale}
          onRenameLocale={handleRenameLocale}
          onRemoveLocale={handleRemoveLocale}
        />
      ) : (
        <div
          style={{
            marginBottom: 16,
            color: "#888",
            fontSize: 13,
          }}
        >
          请先保存商品后，再添加语言覆盖（路径 = /地区_语言字段，如 /sa_en、/id_en、/id_fr）。
        </div>
      )}

      {contentLocale !== "default" && isEdit && id ? (
        <ProductLocaleEditor
          productId={id}
          locale={contentLocale}
          localeLabel={localeLabels[contentLocale]}
          draft={localeDrafts[contentLocale] ?? emptyLocaleDraft()}
          onChange={(next) =>
            setLocaleDrafts((prev) => ({ ...prev, [contentLocale]: next }))
          }
          onSaved={(row: ProductLocale) => {
            setLocaleDrafts((prev) => ({
              ...prev,
              [row.locale]: localeFromApi(row),
            }));
            if (row.label?.trim()) {
              setLocaleLabels((prev) => ({
                ...prev,
                [row.locale]: row.label!.trim(),
              }));
            }
            setProduct((p) => {
              if (!p) return p;
              const others = (p.locales ?? []).filter(
                (l) => l.locale !== row.locale,
              );
              return {
                ...p,
                locales: [...others, row],
                updated_at: new Date().toISOString(),
              };
            });
            setLogRefreshKey((n) => n + 1);
          }}
        />
      ) : null}

      {/* 语言切换时不卸载 Form，避免套餐 Tab 因 packages_enabled 监听丢失而退回基本信息 */}
    <Form<FormValues>
      form={form}
      layout="vertical"
      style={{
        maxWidth: 720,
        display:
          contentLocale !== "default" && isEdit && id ? "none" : undefined,
      }}
      initialValues={{
        price: 0,
        sales_count: 0,
        weight: 1,
        free_shipping: false,
        packages_enabled: false,
        description_entries: [],
        extra_html: [],
        ...(!isSuperAdmin && profile?.id
          ? { owner_ids: [profile.id] }
          : {}),
      }}
      onFinish={async (values) => {
        const suffix = values.link_suffix?.trim();
        if (!suffix) {
          message.error("请先填写链接后缀");
          return;
        }
        setSaving(true);
        try {
          const payload = buildPayload({ ...values, link_suffix: suffix });
          await persistProduct(payload, { afterSave: "list" });
          message.success("已保存并上架");
        } catch (e) {
          message.error(e instanceof Error ? e.message : "保存失败");
        } finally {
          setSaving(false);
        }
      }}
    >
      <Form.Item
        label="链接后缀"
        name="link_suffix"
        rules={[{ required: true, message: "请填写链接后缀" }]}
        extra="落地页路径后缀，如 jhbg；保存草稿时商品名称使用此后缀"
      >
        <Input maxLength={INPUT_LIMITS.shortId} placeholder="例如 jhbg" />
      </Form.Item>
      {isSuperAdmin ? (
        <Form.Item
          label="所属人"
          name="owner_ids"
          rules={[
            {
              required: true,
              type: "array",
              min: 1,
              message: "请至少选择一名所属人",
            },
          ]}
          extra="可多选；被指定的员工/主管可管理此商品及关联订单"
        >
          <Select
            mode="multiple"
            showSearch
            optionFilterProp="label"
            loading={ownersLoading}
            placeholder="请选择所属员工/主管（可多选）"
            options={ownerOptions}
          />
        </Form.Item>
      ) : (
        <Form.Item
          label="所属人"
          name="owner_ids"
          extra="所属人为当前登录账号，不可修改"
        >
          <Select
            mode="multiple"
            disabled
            options={ownerOptions}
            placeholder={
              profile?.display_name || profile?.email || "当前员工"
            }
          />
        </Form.Item>
      )}
      <Form.Item
        label="地区"
        name="region_id"
        rules={[{ required: true, message: "请选择地区" }]}
        extra={
          regions.length === 0 && !regionsLoading ? (
            <span>
              暂无地区，请先到{" "}
              <Link to="/address-regions">地区管理</Link> 新增
            </span>
          ) : (
            "上架前须选择地区"
          )
        }
      >
        <Select
          allowClear
          showSearch
          optionFilterProp="label"
          loading={regionsLoading}
          placeholder="请选择地区"
          options={regions.map((r) => {
            const parts = [
              r.name,
              r.dial_code ? `+${r.dial_code}` : null,
              r.remark || null,
            ].filter(Boolean);
            return {
              value: r.id,
              label:
                parts.length > 1
                  ? `${parts[0]}（${parts.slice(1).join(" · ")}）`
                  : parts[0],
            };
          })}
        />
      </Form.Item>
      <Form.Item
        label="币种"
        name="currency_id"
        rules={[{ required: true, message: "请选择币种" }]}
        extra={
          currencies.length === 0 && !currenciesLoading ? (
            <span>
              暂无币种，请先到 <Link to="/currencies">币种管理</Link> 新增
            </span>
          ) : (
            "上架前须选择币种；价格按所选币种展示"
          )
        }
      >
        <Select
          showSearch
          optionFilterProp="label"
          loading={currenciesLoading}
          placeholder="请选择币种"
          options={currencies.map((c) => ({
            value: c.id,
            label: `${c.code} ${c.symbol} · ${c.name_zh}`,
          }))}
        />
      </Form.Item>
      <Form.Item
        label="域名"
        name="domain_id"
        rules={[{ required: true, message: "请选择域名" }]}
        extra={
          domains.length === 0 && !domainsLoading ? (
            <span>
              暂无域名，请先到 <Link to="/domains">域名管理</Link> 新增
            </span>
          ) : (
            "上架前须选择落地页域名"
          )
        }
      >
        <Select
          showSearch
          optionFilterProp="label"
          loading={domainsLoading}
          placeholder="请选择域名"
          options={domains.map((d) => ({
            value: d.id,
            label: d.name ? `${d.host}（${d.name}）` : d.host,
          }))}
        />
      </Form.Item>
      <Form.Item
        label="分类"
        name="category_id"
        extra={
          categories.length === 0 && !categoriesLoading ? (
            <span>
              暂无分类，可到{" "}
              <Link to="/products/categories">分类管理</Link> 新增；也可稍后选择
            </span>
          ) : (
            "一个商品对应一个分类；可在分类管理中批量勾选归属"
          )
        }
      >
        <Select
          allowClear
          showSearch
          optionFilterProp="label"
          loading={categoriesLoading}
          placeholder="请选择分类（可选）"
          options={categories.map((c) => ({
            value: c.id,
            label: c.name,
          }))}
        />
      </Form.Item>
      <Form.Item label="商品标题(内部)" name="name">
        <Input maxLength={INPUT_LIMITS.name} placeholder="例如 九黑饼干" />
      </Form.Item>
      <Form.Item label="商品标题(外部)" name="title_external">
        <Input
          maxLength={INPUT_LIMITS.mediumText}
          placeholder="面向站点展示的标题"
        />
      </Form.Item>
      <Row gutter={24} align="top">
        <Col xs={24} md={12}>
          <Form.Item
            label="Facebook像素id"
            name="facebook_pixel_id"
            extra="多个用 # 隔开"
          >
            <Input
              maxLength={INPUT_LIMITS.mediumText}
              placeholder="请输入，多个用#隔开"
            />
          </Form.Item>
        </Col>
        <Col xs={24} md={12}>
          <Form.Item
            label="Facebook CAPI Token"
            name="facebook_access_token"
            extra="Conversions API 访问口令；每个像素口令不同，多个用 # 按像素顺序隔开（不填仅浏览器像素）"
          >
            <Input
              maxLength={512}
              placeholder="EAAB...（Events Manager → 设置 → 生成访问口令）"
            />
          </Form.Item>
        </Col>
      </Row>
      <Row gutter={24} align="top">
        <Col xs={24} md={12}>
          <Form.Item label="Google转化ID" name="google_conversion_id">
            <Input
              maxLength={INPUT_LIMITS.shortId}
              placeholder="例如 11083389190"
            />
          </Form.Item>
        </Col>
        <Col xs={24} md={12}>
          <Form.Item label="Google Label" name="google_label">
            <Input
              maxLength={INPUT_LIMITS.mediumText}
              placeholder="例如 purchase / AW-xxx/label"
            />
          </Form.Item>
        </Col>
      </Row>
      <Row gutter={24} align="top">
        <Col xs={24} md={12}>
          <Form.Item
            label="Kwai像素id"
            name="kwai_pixel_id"
            extra="1-18位数字，多个用 # 隔开"
            rules={[
              {
                validator: async (_, value: string | undefined) => {
                  if (!value?.trim()) return;
                  const { invalid } = normalizeKwaiPixelIdInput(value);
                  if (invalid.length > 0) {
                    throw new Error(
                      `无效：${invalid.slice(0, 3).join("、")}（需为1-18位数字）`,
                    );
                  }
                },
              },
            ]}
          >
            <Input
              maxLength={INPUT_LIMITS.mediumText}
              placeholder="例如 563028887941689429，多个用#隔开"
            />
          </Form.Item>
        </Col>
      </Row>
      <Form.Item
        label="附加HTML代码"
        extra={`可添加多段，落地页按顺序注入，最多 ${MAX_EXTRA_HTML} 条`}
      >
        <Form.List name="extra_html">
          {(fields, { add, remove }) => (
            <Space direction="vertical" size="middle" style={{ width: "100%" }}>
              {fields.map((field, index) => (
                <div
                  key={field.key}
                  style={{
                    display: "flex",
                    gap: 8,
                    alignItems: "flex-start",
                    width: "100%",
                  }}
                >
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <Form.Item
                      {...field}
                      noStyle
                      rules={[
                        {
                          validator: async (_, value) => {
                            if (
                              typeof value === "string" &&
                              value.length > INPUT_LIMITS.extraHtml
                            ) {
                              throw new Error("单段 HTML 过长");
                            }
                          },
                        },
                      ]}
                    >
                      <Input.TextArea
                        rows={6}
                        maxLength={INPUT_LIMITS.extraHtml}
                        showCount
                        placeholder={`粘贴 HTML / 脚本代码 #${index + 1}`}
                        style={{
                          width: "100%",
                          fontFamily:
                            "ui-monospace, SFMono-Regular, Menlo, monospace",
                        }}
                      />
                    </Form.Item>
                  </div>
                  <Button
                    danger
                    type="text"
                    icon={<DeleteOutlined />}
                    onClick={() => remove(field.name)}
                    aria-label={`删除第 ${index + 1} 段 HTML`}
                  />
                </div>
              ))}
              {fields.length < MAX_EXTRA_HTML ? (
                <Button
                  type="dashed"
                  onClick={() => add("")}
                  icon={<PlusOutlined />}
                  block
                >
                  添加一条 HTML 代码
                </Button>
              ) : null}
            </Space>
          )}
        </Form.List>
      </Form.Item>
      <Form.Item
        label="规格值（后端SKU）"
        name="sku_code"
        extra="物流/财务导出「中文属性*数量」，如 jhbg、htb-dz"
      >
        <Input maxLength={INPUT_LIMITS.shortId} placeholder="例如 jhbg" />
      </Form.Item>
      <Form.Item label="对应外语（前端显示SKU）" name="sku_display">
        <Input
          maxLength={INPUT_LIMITS.mediumText}
          placeholder="例如 Produk Halal Aman untuk Dibeli"
        />
      </Form.Item>
      <Form.Item
        label="是否开启套餐"
        name="packages_enabled"
        valuePropName="checked"
        extra="开启后可在「套餐设置」中配置多档套餐；关闭则前台不展示套餐选项"
      >
        <Switch />
      </Form.Item>
      <Form.Item
        label="是否包邮"
        name="free_shipping"
        valuePropName="checked"
        extra="默认不包邮。包邮仅作商品配置与订单快照，不改变既有订单总价计算"
      >
        <Switch checkedChildren="包邮" unCheckedChildren="不包邮" />
      </Form.Item>
      <Form.Item
        label="商品描述条目"
        extra={`落地页卖点列表（印尼语 Yang Anda Dapatkan / 阿语 ما ستحصل عليه），最多 ${MAX_DESCRIPTION_ENTRIES} 条`}
      >
        <Form.List name="description_entries">
          {(fields, { add, remove }) => (
            <Space direction="vertical" size="middle" style={{ width: "100%" }}>
              {fields.map((field, index) => (
                <div
                  key={field.key}
                  style={{
                    display: "flex",
                    gap: 8,
                    alignItems: "flex-start",
                    width: "100%",
                  }}
                >
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <Form.Item
                      {...field}
                      noStyle
                      rules={[
                        {
                          validator: async (_, value) => {
                            if (
                              typeof value === "string" &&
                              value.length > INPUT_LIMITS.mediumText
                            ) {
                              throw new Error("单条描述过长");
                            }
                          },
                        },
                      ]}
                    >
                      <Input
                        maxLength={INPUT_LIMITS.mediumText}
                        showCount
                        placeholder={`描述条目 #${index + 1}`}
                      />
                    </Form.Item>
                  </div>
                  <Button
                    danger
                    type="text"
                    icon={<DeleteOutlined />}
                    onClick={() => remove(field.name)}
                    aria-label={`删除第 ${index + 1} 条描述`}
                  />
                </div>
              ))}
              {fields.length < MAX_DESCRIPTION_ENTRIES ? (
                <Button
                  type="dashed"
                  onClick={() => add("")}
                  icon={<PlusOutlined />}
                  block
                >
                  添加描述条目
                </Button>
              ) : null}
            </Space>
          )}
        </Form.List>
      </Form.Item>
      <Form.Item
        label="商品详情"
        name="description"
        extra="纯文字商品详情描述（无描述条目时，落地页可从此解析卖点）"
      >
        <Input.TextArea
          rows={6}
          maxLength={INPUT_LIMITS.longText}
          showCount
        />
      </Form.Item>
      <Space size="large" style={{ display: "flex" }} wrap>
        <Form.Item
          label={
            selectedCurrency
              ? `价格（${selectedCurrency.code} ${selectedCurrency.symbol}）`
              : "价格"
          }
          name="price"
          rules={[{ required: true, message: "请输入价格" }]}
          extra="开启套餐后，实际售价以套餐折扣价为准"
        >
          <InputNumber min={0} precision={2} style={{ width: 160 }} />
        </Form.Item>
        <Form.Item
          label="虚拟销量"
          name="sales_count"
          extra="落地页展示用，不会随真实订单增减"
        >
          <InputNumber min={0} precision={0} step={1} style={{ width: 160 }} />
        </Form.Item>
        <Form.Item label="默认重量" name="weight">
          <InputNumber min={0} precision={2} style={{ width: 160 }} />
        </Form.Item>
      </Space>
      <Form.Item
        label="商品封面"
        name="cover_url"
        extra="运用于聚合页和后台列表，单张不超过 5MB，建议 1:1"
      >
        <Space direction="vertical">
          {coverUrl ? (
            <ThumbImage src={coverUrl} width={160} style={{ borderRadius: 4 }} />
          ) : null}
          <Upload
            accept="image/jpeg,image/png,image/webp,image/gif"
            showUploadList={false}
            beforeUpload={(file) => {
              void uploadImage(file);
              return false;
            }}
          >
            <Button icon={<UploadOutlined />} loading={uploading}>
              上传图片
            </Button>
          </Upload>
        </Space>
      </Form.Item>

      <Form.Item
        label="商品轮播图"
        extra={`落地页轮播展示，最多 ${MAX_GALLERY} 张，单张不超过 5MB，建议 1:1`}
      >
        <Space wrap size={12} align="start">
          {galleryUrls.map((url, index) => (
            <div
              key={`${url}-${index}`}
              style={{
                position: "relative",
                width: 96,
                height: 96,
                border: "1px solid #f0f0f0",
                borderRadius: 6,
                overflow: "hidden",
              }}
            >
              <ThumbImage
                src={url}
                width={96}
                height={96}
                style={{ objectFit: "cover" }}
              />
              <Button
                size="small"
                danger
                type="primary"
                icon={<DeleteOutlined />}
                style={{ position: "absolute", top: 4, right: 4 }}
                onClick={() =>
                  setGalleryUrls((prev) => prev.filter((_, i) => i !== index))
                }
              />
            </div>
          ))}
          {galleryUrls.length < MAX_GALLERY ? (
            <Upload
              accept="image/jpeg,image/png,image/webp,image/gif"
              showUploadList={false}
              beforeUpload={(file) => {
                void uploadGalleryImage(file);
                return false;
              }}
            >
              <Button
                style={{ width: 96, height: 96 }}
                icon={<PlusOutlined />}
                loading={galleryUploading}
              >
                上传
              </Button>
            </Upload>
          ) : null}
        </Space>
      </Form.Item>

      <Form.Item
        label="商品详情图片"
        extra={`详情页按此顺序展示；可拖拽图片或点左右箭头调整顺序。最多 ${MAX_DETAIL_IMAGES} 张，单张不超过 5MB`}
      >
        <SortableImageList
          urls={detailImageUrls}
          onChange={setDetailImageUrls}
          max={MAX_DETAIL_IMAGES}
          uploading={detailUploading}
          onUpload={(file) => {
            void uploadDetailImage(file);
          }}
        />
      </Form.Item>

      <Space wrap>
        <Button loading={saving} onClick={() => void saveDraft()}>
          保存草稿
        </Button>
        <Button type="primary" htmlType="submit" loading={saving}>
          保存并上架
        </Button>
        <Button onClick={() => goToProductsList()}>取消</Button>
      </Space>
      {!canEditPackages ? (
        <div style={{ marginTop: 12, color: "#999", fontSize: 13 }}>
          请先保存草稿（至少填写链接后缀），再进入「套餐设置」。
        </div>
      ) : null}
    </Form>
    </>
  );

  return (
    <div>
      <div className="page-header">
        <h1>{isEdit ? "编辑商品" : "新建商品"}</h1>
        <Space>
          {isEdit && id ? (
            <Button icon={<CopyOutlined />} onClick={openCopyModal}>
              复制商品
            </Button>
          ) : null}
          <Button>
            <Link to={productsListPath(listRegionId)}>返回列表</Link>
          </Button>
        </Space>
      </div>

      <Modal
        title="复制商品"
        open={copyOpen}
        onCancel={() => {
          if (!copying) setCopyOpen(false);
        }}
        onOk={() => void submitCopy()}
        confirmLoading={copying}
        okText="确认复制"
        cancelText="取消"
        destroyOnClose
      >
        <p style={{ marginBottom: 16, color: "#666" }}>
          将复制当前商品的基本信息、套餐、多语言与赠品设置，新商品保存为草稿。请填写一个尚未使用的链接后缀。
        </p>
        <Form form={copyForm} layout="vertical">
          <Form.Item
            label="新链接后缀"
            name="link_suffix"
            rules={[{ required: true, message: "请填写新的链接后缀" }]}
            extra={
              product?.link_suffix
                ? `原后缀：${product.link_suffix}（不可重复使用）`
                : undefined
            }
          >
            <Input
              maxLength={INPUT_LIMITS.shortId}
              placeholder="例如 jhbg-copy"
              autoFocus
            />
          </Form.Item>
        </Form>
      </Modal>

      <Tabs
        activeKey={activeTab}
        onChange={setActiveTab}
        items={[
          {
            key: "basic",
            label: "基本信息",
            children: (
              <>
                {isEdit && product && !isSuperAdmin ? (
                  <div
                    style={{
                      marginBottom: 16,
                      color: "#666",
                      fontSize: 13,
                    }}
                  >
                    最后修改人：{formatActor(product.updater)}　更新于：
                    {dayjs(product.updated_at).format("YYYY-MM-DD HH:mm:ss")}
                  </div>
                ) : null}
                {isEdit && product && isSuperAdmin ? (
                  <div
                    style={{
                      marginBottom: 16,
                      color: "#666",
                      fontSize: 13,
                    }}
                  >
                    最后修改人：{formatActor(product.updater)}　更新于：
                    {dayjs(product.updated_at).format("YYYY-MM-DD HH:mm:ss")}
                  </div>
                ) : null}
                {basicForm}
              </>
            ),
          },
          ...(packagesEnabled
            ? [
                {
                  key: "packages",
                  label: "套餐设置",
                  disabled: !canEditPackages,
                  children: canEditPackages && id && product ? (
                    <>
                      <ProductLocaleToolbar
                        contentLocale={packageContentLocale}
                        addedLocales={addedLocales}
                        linkSuffix={
                          watchedLinkSuffix ?? product.link_suffix
                        }
                        regionName={selectedRegionName}
                        localeLabels={localeLabels}
                        onChangeLocale={setPackageContentLocale}
                        onAddLocale={handleAddLocale}
                        onRenameLocale={handleRenameLocale}
                        onRemoveLocale={handleRemoveLocale}
                      />
                      <ProductPackageSettings
                        productId={id}
                        contentLocale={packageContentLocale}
                        addedLocales={addedLocales}
                        regionName={selectedRegionName}
                        localeLabels={localeLabels}
                        currentProduct={{
                          id: product.id,
                          name: product.name,
                          cover_url: product.cover_url,
                        }}
                      />
                    </>
                  ) : (
                    <div style={{ color: "#999", padding: "24px 0" }}>
                      请先填写并保存草稿后，再配置套餐。套餐商品默认为当前商品。
                    </div>
                  ),
                },
              ]
            : []),
          ...(isEdit && id
            ? [
                {
                  key: "gifts",
                  label: "赠品设置",
                  disabled: !canEditPackages,
                  children: canEditPackages && id && product ? (
                    <>
                      <ProductLocaleToolbar
                        contentLocale={giftContentLocale}
                        addedLocales={addedLocales}
                        linkSuffix={
                          watchedLinkSuffix ?? product.link_suffix
                        }
                        regionName={selectedRegionName}
                        localeLabels={localeLabels}
                        onChangeLocale={setGiftContentLocale}
                        onAddLocale={handleAddLocale}
                        onRenameLocale={handleRenameLocale}
                        onRemoveLocale={handleRemoveLocale}
                      />
                      <ProductGiftSettings
                        productId={id}
                        currentProduct={{ id: product.id, name: product.name }}
                        regionName={selectedRegionName}
                        contentLocale={giftContentLocale}
                        addedLocales={addedLocales}
                        localeLabels={localeLabels}
                        onChanged={() => setLogRefreshKey((n) => n + 1)}
                      />
                    </>
                  ) : (
                    <div style={{ color: "#999", padding: "24px 0" }}>
                      请先填写并保存草稿后，再配置赠品。
                    </div>
                  ),
                },
              ]
            : []),
          ...(isEdit && id
            ? [
                {
                  key: "logs",
                  label: "操作日志",
                  children: (
                    <AuditLogPanel
                      entityType="product"
                      entityId={id}
                      refreshKey={`${product?.updated_at ?? ""}:${logRefreshKey}`}
                    />
                  ),
                },
              ]
            : []),
        ]}
      />
    </div>
  );
}
