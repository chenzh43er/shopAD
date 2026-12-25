export const PRODUCT_STATUSES = ["draft", "on_sale", "off_sale"] as const;
export type ProductStatus = (typeof PRODUCT_STATUSES)[number];

export const ORDER_STATUSES = [
  "pending",
  "paid",
  "awaiting_review",
  "awaiting_confirm",
  "awaiting_shipment",
  "shipped",
  "cod_shipped",
  "completed",
  "cod_completed",
  "cod_refused",
  "cancelled",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const PAYMENT_TYPES = ["cod", "non_cod"] as const;
export type PaymentType = (typeof PAYMENT_TYPES)[number];

export const REVIEW_STATUSES = [
  "not_required",
  "pending",
  "approved",
  "rejected",
] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export const PRODUCT_STATUS_LABELS: Record<ProductStatus, string> = {
  draft: "草稿",
  on_sale: "在售",
  off_sale: "已删除",
};

export const ORDER_STATUS_LABELS: Record<OrderStatus, string> = {
  pending: "待支付",
  paid: "已支付",
  awaiting_review: "待审核",
  awaiting_confirm: "待确认",
  awaiting_shipment: "待发货",
  shipped: "已发货",
  cod_shipped: "已发货",
  completed: "已完成",
  cod_completed: "已签收",
  cod_refused: "拒绝签收",
  cancelled: "无效订单",
};

export const PAYMENT_TYPE_LABELS: Record<PaymentType, string> = {
  cod: "货到付款",
  non_cod: "非货到付款",
};

export const REVIEW_STATUS_LABELS: Record<ReviewStatus, string> = {
  not_required: "无需审核",
  pending: "待审核",
  approved: "已通过",
  rejected: "无效",
};

/** Allowed next statuses for admin order transitions */
export const ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  pending: ["paid", "cancelled"],
  paid: ["shipped", "cancelled"],
  awaiting_review: ["awaiting_confirm", "cancelled"],
  awaiting_confirm: ["awaiting_shipment", "cancelled"],
  awaiting_shipment: ["shipped", "cod_shipped", "cancelled"],
  shipped: ["completed"],
  // 已发货仅可 → 已签收 / 拒绝签收（与「无效订单」无关）
  cod_shipped: ["cod_completed", "cod_refused"],
  completed: [],
  cod_completed: [],
  cod_refused: [],
  cancelled: [],
};

export function canTransitionOrder(
  from: OrderStatus,
  to: OrderStatus,
): boolean {
  return ORDER_TRANSITIONS[from]?.includes(to) ?? false;
}

/**
 * 按支付类别过滤可流转状态：
 * - COD：待审核 → 待确认 → 待发货 → 已发货 → 已签收 / 拒绝签收
 * - 无效订单（cancelled）仅用于待审核 / 待确认 / 待发货阶段，与拒绝签收（cod_refused）不同
 * - 非 COD：走 pending/paid/shipped/completed，不使用 COD 专用状态
 */
export function canAdvanceCodOrder(
  paymentType: PaymentType,
  reviewStatus: ReviewStatus,
  to: OrderStatus,
): boolean {
  if (paymentType === "cod") {
    // COD 货到付款，不走待支付 / 已支付 / 非 COD 履约状态
    if (
      to === "pending" ||
      to === "paid" ||
      to === "shipped" ||
      to === "completed"
    ) {
      return false;
    }
    if (to === "cancelled") return true;
    if (to === "awaiting_review") return true;
    if (
      to === "awaiting_confirm" ||
      to === "awaiting_shipment" ||
      to === "cod_shipped" ||
      to === "cod_completed" ||
      to === "cod_refused"
    ) {
      return reviewStatus === "approved";
    }
    return true;
  }
  if (
    to === "awaiting_review" ||
    to === "awaiting_confirm" ||
    to === "awaiting_shipment" ||
    to === "cod_shipped" ||
    to === "cod_completed" ||
    to === "cod_refused"
  ) {
    return false;
  }
  return true;
}

/** 结合审核规则后，允许的下一状态 */
export function getAllowedOrderTransitions(
  from: OrderStatus,
  paymentType: PaymentType = "cod",
  reviewStatus: ReviewStatus = "pending",
): OrderStatus[] {
  return (ORDER_TRANSITIONS[from] ?? []).filter(
    (to) =>
      canTransitionOrder(from, to) &&
      canAdvanceCodOrder(paymentType, reviewStatus, to),
  );
}

/** COD 订单可恢复上一步的当前状态（待审核为流程起点，不可恢复） */
export const COD_REVERTIBLE_STATUSES = [
  "awaiting_confirm",
  "awaiting_shipment",
  "cod_shipped",
  "cod_completed",
  "cod_refused",
  "cancelled",
] as const satisfies readonly OrderStatus[];

const COD_REVERTIBLE_STATUS_SET = new Set<OrderStatus>(COD_REVERTIBLE_STATUSES);

/** 无审计记录时的默认上一步状态 */
export const COD_REVERT_FALLBACK: Partial<Record<OrderStatus, OrderStatus>> = {
  awaiting_confirm: "awaiting_review",
  awaiting_shipment: "awaiting_confirm",
  cod_shipped: "awaiting_shipment",
  cod_completed: "cod_shipped",
  cod_refused: "cod_shipped",
};

export function canRevertCodOrder(
  paymentType: PaymentType,
  status: OrderStatus,
): boolean {
  return paymentType === "cod" && COD_REVERTIBLE_STATUS_SET.has(status);
}

/** COD 订单超级管理员可强制流转的目标状态 */
export const COD_FORCE_STATUSES = [
  "awaiting_review",
  "awaiting_confirm",
  "awaiting_shipment",
  "cod_shipped",
  "cod_completed",
  "cod_refused",
  "cancelled",
] as const satisfies readonly OrderStatus[];

const COD_FORCE_STATUS_SET = new Set<OrderStatus>(COD_FORCE_STATUSES);

export function isCodForceStatus(value: unknown): value is OrderStatus {
  return (
    typeof value === "string" &&
    COD_FORCE_STATUS_SET.has(value as OrderStatus)
  );
}

export function isPaymentType(value: unknown): value is PaymentType {
  return value === "cod" || value === "non_cod";
}

export function isReviewStatus(value: unknown): value is ReviewStatus {
  return (
    typeof value === "string" &&
    (REVIEW_STATUSES as readonly string[]).includes(value)
  );
}

export const USER_ROLES = ["super_admin", "supervisor", "employee"] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const USER_ROLE_LABELS: Record<UserRole, string> = {
  super_admin: "超级管理员",
  supervisor: "主管",
  employee: "员工",
};

export function isUserRole(value: unknown): value is UserRole {
  return (
    typeof value === "string" &&
    (USER_ROLES as readonly string[]).includes(value)
  );
}

/** 兼容旧库 role='admin'（等同超级管理员） */
export function normalizeUserRole(value: unknown): UserRole | null {
  if (value === "admin") return "super_admin";
  if (isUserRole(value)) return value;
  return null;
}

export function isSuperAdmin(role: string | null | undefined): boolean {
  return normalizeUserRole(role) === "super_admin";
}

export function isSupervisor(role: string | null | undefined): boolean {
  return normalizeUserRole(role) === "supervisor";
}

/** 可查看全部订单（超级管理员 / 主管） */
export function canViewAllOrders(role: string | null | undefined): boolean {
  const normalized = normalizeUserRole(role);
  return normalized === "super_admin" || normalized === "supervisor";
}

/** 可查看全部商品链接（超级管理员 / 主管） */
export function canViewAllProductLinks(
  role: string | null | undefined,
): boolean {
  return canViewAllOrders(role);
}

export interface Profile {
  id: string;
  email: string | null;
  role: UserRole;
  display_name: string | null;
  is_active: boolean;
  created_by: string | null;
  created_at: string;
  /** 员工可操作的地区（地址库 id）；超管不受此限制 */
  region_ids?: string[];
}

export interface CreateEmployeeInput {
  email: string;
  password: string;
  display_name?: string | null;
  role?: UserRole;
  /** 员工角色须至少分配一个地区 */
  region_ids?: string[];
}

export interface UpdateEmployeeInput {
  display_name?: string | null;
  role?: UserRole;
  is_active?: boolean;
  password?: string;
  region_ids?: string[];
}

export interface ActorRef {
  id: string;
  display_name: string | null;
}

/** 商品分类（一个商品对应一个分类）；提前声明供 Product 引用 */
export interface ProductCategoryRef {
  id: string;
  name: string;
  remark: string | null;
}

export interface Product {
  id: string;
  /** 商品标题(内部) */
  name: string;
  /** 商品详情（纯文字） */
  description: string | null;
  /** 商品描述条目（落地页卖点列表） */
  description_entries: string[];
  price: number;
  /** 关联币种 id */
  currency_id: string | null;
  /** 关联币种（查询时附带） */
  currency?: Pick<
    Currency,
    "id" | "code" | "name" | "name_zh" | "symbol" | "symbol_suffix"
  > | null;
  /** 关联域名 id */
  domain_id: string | null;
  /** 关联域名（查询时附带） */
  domain?: Pick<Domain, "id" | "host" | "name" | "remark"> | null;
  /** 商品封面 */
  cover_url: string | null;
  /** 商品轮播图 */
  gallery_urls: string[];
  /** 商品详情图片 */
  detail_image_urls: string[];
  status: ProductStatus;
  /** 链接后缀（落地页 URL） */
  link_suffix: string | null;
  /** 商品标题(外部) */
  title_external: string | null;
  /** Facebook像素id，多个用#分隔 */
  facebook_pixel_id: string | null;
  /** Facebook CAPI 访问口令（Conversions API access token，仅服务端） */
  facebook_access_token: string | null;
  /** Google转化ID */
  google_conversion_id: string | null;
  /** Google Label */
  google_label: string | null;
  /** Kwai像素id，多个用#分隔 */
  kwai_pixel_id: string | null;
  /** 附加HTML代码列表（落地页按顺序注入） */
  extra_html: string[];
  /** 规格值 / 后端SKU（导出拼成「sku * 数量」） */
  sku_code: string | null;
  /** 对应外语 / 前端显示SKU */
  sku_display: string | null;
  /** 是否开启套餐 */
  packages_enabled: boolean;
  /** 赠品区块总标题（可空；为空时店面用默认文案） */
  gifts_title?: string | null;
  /** 虚拟销量（落地页展示，后台手填） */
  sales_count: number;
  /** 默认重量（物流导出） */
  weight: number;
  /** 是否包邮；默认 false（不包邮） */
  free_shipping: boolean;
  /** 关联地区 id */
  region_id: string | null;
  /** 关联地区（查询时附带） */
  region?: { id: string; name: string; remark: string | null } | null;
  /** 关联分类 id（一个商品对应一个分类） */
  category_id: string | null;
  /** 关联分类（查询时附带） */
  category?: ProductCategoryRef | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
  /** 所属人 profile id 列表 */
  owner_ids?: string[];
  /** 所属人（查询时附带） */
  owners?: ActorRef[];
  creator?: ActorRef | null;
  updater?: ActorRef | null;
  /** 已配置的店面语言覆盖（不含默认主表） */
  locales?: ProductLocale[];
}

/** 可添加的覆盖语言：字段码 → 店面路径 = /{地区}_{字段}，如 en → /sa_en、/id_en */
export const PRODUCT_CONTENT_LOCALES = ["en", "fr"] as const;
export type ProductContentLocale = (typeof PRODUCT_CONTENT_LOCALES)[number];

export const PRODUCT_CONTENT_LOCALE_LABELS: Record<
  ProductContentLocale,
  string
> = {
  en: "英语",
  fr: "法语",
};

/** 地区名称 → 路径用 slug（ID→id，SA→sa） */
export function regionSlugFromName(regionName?: string | null): string {
  const key = (regionName ?? "").trim().toLowerCase();
  if (!key || key === "id" || key === "indonesia" || key === "印尼") {
    return "id";
  }
  if (
    key === "sa" ||
    key === "saudi" ||
    key === "saudi arabia" ||
    key === "沙特"
  ) {
    return "sa";
  }
  const slug = key.replace(/[^a-z0-9_-]/g, "");
  return slug || "id";
}

/** 地区名称 → 默认主字段落地前缀（/{slug}） */
export function defaultPathPrefixForRegion(
  regionName?: string | null,
): string {
  return `/${regionSlugFromName(regionName)}`;
}

/**
 * 店面路径前缀 = 地区 + 语言字段拼接：
 * - default → /{region}（如 /id、/sa）
 * - en → /{region}_en（如 /sa_en、/id_en）
 * - fr → /{region}_fr
 */
export function saPathPrefixForLocale(
  locale: string,
  regionName?: string | null,
): string {
  const region = regionSlugFromName(regionName);
  const code = (locale ?? "").trim().toLowerCase();
  if (!code || code === "default") {
    return `/${region}`;
  }
  return `/${region}_${code}`;
}

/** 覆盖语言字段码：2 位（可带 -xx），排除 default/id/ar */
export function isValidOverlayLocaleCode(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const code = value.trim().toLowerCase();
  if (!code || code === "default" || code === "id" || code === "ar") {
    return false;
  }
  return /^[a-z]{2}(-[a-z]{2})?$/.test(code);
}

export function isProductContentLocale(
  value: unknown,
): value is ProductContentLocale {
  return (
    typeof value === "string" &&
    (PRODUCT_CONTENT_LOCALES as readonly string[]).includes(value)
  );
}

/** 展示名：已知映射 > 传入 label > 字段码本身 */
export function localeDisplayLabel(
  code: string,
  customLabel?: string | null,
): string {
  const known =
    PRODUCT_CONTENT_LOCALE_LABELS[code as ProductContentLocale] ?? null;
  const custom = customLabel?.trim();
  return custom || known || code;
}

/** 商品多语言覆盖（对应 product_locales） */
export interface ProductLocale {
  product_id: string;
  locale: string;
  /** 后台展示名，如「英语」 */
  label?: string | null;
  title_external: string | null;
  facebook_pixel_id: string | null;
  google_conversion_id: string | null;
  google_label: string | null;
  kwai_pixel_id: string | null;
  description: string | null;
  description_entries: string[];
  cover_url: string | null;
  gallery_urls: string[];
  detail_image_urls: string[];
  created_at?: string;
  updated_at?: string;
}

export type UpsertProductLocaleInput = {
  locale: string;
  label?: string | null;
  title_external?: string | null;
  facebook_pixel_id?: string | null;
  facebook_access_token?: string | null;
  google_conversion_id?: string | null;
  google_label?: string | null;
  kwai_pixel_id?: string | null;
  description?: string | null;
  description_entries?: string[];
  cover_url?: string | null;
  gallery_urls?: string[];
  detail_image_urls?: string[];
};

/** 独立属性在某个语言下的名称/图片覆盖 */
export interface ProductPackageSkuLocale {
  /** 前端显示SKU名称（该语言） */
  sku_display?: string | null;
  /** 该语言的属性图片 */
  image_url?: string | null;
}

/** 套餐多语言覆盖（名称 + 图片，可含独立属性名称/图片） */
export interface ProductPackageLocale {
  package_id: string;
  locale: string;
  name: string;
  name_external: string;
  image_url?: string | null;
  /** 独立属性标题（该语言；留空回退默认语言） */
  sku_title?: string | null;
  /** 默认选中文案（该语言；留空回退默认语言） */
  badge_text?: string | null;
  /** sku_code → 该语言的属性名称/图片覆盖 */
  skus?: Record<string, ProductPackageSkuLocale> | null;
  created_at?: string;
  updated_at?: string;
}

/** 套餐独立属性（开启「独立选属性」后可用）：前端SKU名称 + 后端SKU + 图片 */
export interface ProductPackageSku {
  id: string;
  package_id: string;
  /** 前端显示SKU名称（同一套餐内唯一） */
  sku_display: string;
  /** 后端SKU / 中文属性（同一商品内可跨套餐重复，不同商品之间唯一） */
  sku_code: string;
  /** 该属性对应的图片 */
  image_url: string | null;
  sort_order: number;
  created_at?: string;
  updated_at?: string;
}

/** 保存套餐独立属性时的入参（随套餐整组保存） */
export interface UpsertProductPackageSkuInput {
  sku_display: string;
  sku_code: string;
  image_url?: string | null;
  sort_order?: number;
}

/** 单个套餐可配置的独立属性上限 */
export const MAX_PACKAGE_SKUS = 50;

/** 商品套餐（售价在套餐层，不在 SKU） */
export interface ProductPackage {
  id: string;
  product_id: string;
  /** 套餐名称 */
  name: string;
  /** 套餐名称(外文) */
  name_external: string;
  /** 套餐原价 */
  original_price: number;
  /** 套餐折扣价 */
  discount_price: number | null;
  /** 套餐摘要 */
  summary: string | null;
  /** 套餐图片 */
  image_url: string | null;
  /** 独立属性标题（落地页属性选择区标题，可空） */
  sku_title?: string | null;
  /** 是否前端可见 */
  is_visible: boolean;
  /** 是否默认选中（同一商品仅一个） */
  is_default?: boolean;
  /** 默认选中套餐角标文案；为空不显示 */
  badge_text?: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
  /** 多语言名称覆盖 */
  locales?: ProductPackageLocale[];
}

/** 套餐明细 */
export interface ProductPackageItem {
  id: string;
  package_id: string;
  /** 套餐内商品 */
  ref_product_id: string | null;
  /** 数量 */
  quantity: number;
  /** 是否每个商品独立选择属性 */
  independent_attrs: boolean;
  sort_order: number;
  created_at: string;
}

export interface ProductPackageItemWithProduct extends ProductPackageItem {
  ref_product?: Pick<Product, "id" | "name" | "cover_url"> | null;
}

export interface ProductPackageWithItems extends ProductPackage {
  items: ProductPackageItemWithProduct[];
  /** 套餐独立属性（开启「独立选属性」后使用） */
  skus?: ProductPackageSku[];
}

export interface UpsertProductPackageInput {
  name: string;
  name_external: string;
  original_price: number;
  discount_price?: number | null;
  summary?: string | null;
  image_url?: string | null;
  /** 独立属性标题（落地页属性选择区标题，可空） */
  sku_title?: string | null;
  is_visible?: boolean;
  /** 是否默认选中（同一商品仅一个） */
  is_default?: boolean;
  /** 默认选中套餐角标文案；为空不显示 */
  badge_text?: string | null;
  sort_order?: number;
  /** 套餐独立属性（随套餐整组保存） */
  skus?: UpsertProductPackageSkuInput[];
  /** 按 locale 覆盖名称/图片；key 如 en */
  locales?: Record<
    string,
    {
      name?: string;
      name_external?: string;
      image_url?: string | null;
      /** 独立属性标题（该语言；留空回退默认语言） */
      sku_title?: string | null;
      /** 默认选中文案（该语言；留空回退默认语言） */
      badge_text?: string | null;
      /** sku_code → 该语言的属性名称/图片覆盖 */
      skus?: Record<
        string,
        { sku_display?: string | null; image_url?: string | null }
      >;
    }
  >;
  items?: Array<{
    id?: string;
    ref_product_id: string;
    quantity: number;
    independent_attrs?: boolean;
    sort_order?: number;
  }>;
}

/** 赠品多语言名称覆盖（存于 Storage gifts/{productId}.json） */
export interface ProductGiftLocale {
  gift_id: string;
  locale: string;
  gift_name: string;
  created_at?: string;
  updated_at?: string;
}

/** 商品赠品行（赠品本身是另一个商品，可指定其套餐） */
export interface ProductGift {
  id: string;
  product_id: string;
  gift_product_id: string;
  /** 赠品选用的套餐（可空） */
  package_id: string | null;
  /** 赠品数量（每单商品件数） */
  quantity: number;
  /** 赠品自定义显示名称（可空，为空时用赠品商品标题(外部)） */
  gift_name?: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
  /** 多语言名称覆盖 */
  locales?: ProductGiftLocale[];
  /** 赠品商品概要 */
  gift_product?: {
    id: string;
    name: string;
    /** 商品标题(外部) */
    title_external: string | null;
    /** 各语言版本的商品标题(外部)，key 如 en；用于赠品名称的多语言默认值 */
    title_external_locales?: Record<string, string> | null;
    cover_url: string | null;
    sku_code: string | null;
    link_suffix: string | null;
    packages_enabled: boolean;
  } | null;
  /** 赠品套餐概要（按 package_id 关联） */
  package?: {
    id: string;
    name: string;
    name_external: string;
  } | null;
}

export interface UpsertProductGiftInput {
  gift_product_id: string;
  package_id?: string | null;
  quantity: number;
  /** 赠品自定义显示名称（可空，为空时用赠品商品标题(外部)） */
  gift_name?: string | null;
  /** 按 locale 覆盖赠品名称；key 如 en */
  locales?: Record<string, { gift_name?: string }>;
  sort_order?: number;
}

/** 保存商品赠品时一并提交的区块总标题 */
export interface UpsertProductGiftsBody {
  gifts: UpsertProductGiftInput[];
  /** 默认语言下的赠品总标题（可空） */
  gifts_title?: string | null;
  /** 多语言赠品总标题；key 如 en */
  gifts_title_locales?: Record<string, string>;
}

/** 订单独立属性快照（套餐内每个商品选择的后端SKU） */
export interface OrderSkuSnapshot {
  sku_code: string;
  /** 前端显示名称快照 */
  sku_display: string | null;
  /** 该属性总件数 */
  quantity: number;
}

/**
 * 赠品快照
 */
export interface OrderGiftSnapshot {
  sku_code: string | null;
  name: string | null;
  /** 赠品套餐名（展示用，可空） */
  package_name?: string | null;
  /** 赠品数量（每份赠品件数） */
  quantity: number;
  /** 套餐内件数（赠品所选套餐的明细件数之和；物流导出按「套餐内件数 × 赠品数量」计件） */
  package_count?: number | null;
}

export interface Order {
  id: string;
  order_no: string;
  customer_name: string;
  customer_phone: string | null;
  /** 收件地址信息（完整字符串） */
  shipping_address: string | null;
  shipping_province: string | null;
  shipping_city: string | null;
  shipping_district: string | null;
  shipping_detail: string | null;
  total_amount: number;
  status: OrderStatus;
  remark: string | null;
  /** 无效订单拒绝理由 */
  reject_reason: string | null;
  /** 归属成员（财务导出） */
  owner_member: string | null;
  /** 发货订单号（财务导出「订单号」/ 物流电商订单号） */
  shipping_order_no: string | null;
  payment_method: string | null;
  /** 支付类别 */
  payment_type: PaymentType;
  /** 审核状态（货到付款） */
  review_status: ReviewStatus;
  reviewed_by: string | null;
  reviewed_at: string | null;
  cod_amount: number | null;
  /** 是否已标记付款；标记后导出「代收货款」留空 */
  cod_paid: boolean;
  /** 标记付款时间；未标记为 null */
  cod_paid_at?: string | null;
  express_type: string | null;
  shipping_fee: number | null;
  /** 运费金额（与 shipping_fee 同步） */
  shipping_amount: number | null;
  other_fee: number | null;
  /** 下单时是否包邮快照；null=历史订单未记录 */
  free_shipping: boolean | null;
  /** 套餐内商品件数快照（下单时写入；用于物流/财务「中文属性*数量」） */
  package_count: number;
  weight: number | null;
  insurance_type: string | null;
  insurance_flag: string | null;
  item_value: number | null;
  /** 商品金额（不含运费；与 item_value 同步） */
  product_amount: number | null;
  /** 商品链接（落地页 URL） */
  product_link: string | null;
  item_category: string | null;
  item_type: string | null;
  consignor_flag: string | null;
  consignor_name: string | null;
  consignor_phone: string | null;
  /** 发货选用的寄件人 */
  shipper_id: string | null;
  /** 寄件人（发货快照，对齐物流导出） */
  shipper_name: string | null;
  shipper_phone: string | null;
  shipper_province: string | null;
  shipper_city: string | null;
  shipper_district: string | null;
  shipper_address: string | null;
  shipper_address_info: string | null;
  /** 购买商品（一单一品） */
  product_id: string | null;
  /** 下单时商品名称快照 */
  product_name: string;
  /** 购买套餐 */
  package_id: string | null;
  /** 下单时套餐名称快照 */
  package_name: string | null;
  /** 下单时套餐外文名快照 */
  package_name_external: string | null;
  /** 下单时售价快照（通常取套餐价） */
  unit_price: number;
  /** 购买数量（套餐份数） */
  quantity: number;
  /** 下单时中文属性码快照 */
  sku_code: string | null;
  /** 下单时套餐独立属性快照（每个商品选择的后端SKU） */
  sku_snapshot: OrderSkuSnapshot[] | null;
  /** 下单时赠品快照（每单商品件数；导出时再乘购买份数） */
  gift_snapshot: OrderGiftSnapshot[] | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
  creator?: ActorRef | null;
  updater?: ActorRef | null;
  reviewer?: ActorRef | null;
  /** 关联商品币种（查询时附带，用于金额展示） */
  currency?: Pick<
    Currency,
    "id" | "code" | "name" | "name_zh" | "symbol" | "symbol_suffix"
  > | null;
  /** 当前登录人是否可编辑该订单（主管查看他人订单时为 false） */
  can_edit?: boolean;
}

export type AuditEntityType = "order" | "product";

export interface AuditLog {
  id: string;
  entity_type: AuditEntityType;
  entity_id: string;
  action: string;
  actor_id: string | null;
  actor_name: string | null;
  actor_email: string | null;
  from_value: string | null;
  to_value: string | null;
  changes: Record<string, unknown> | null;
  remark: string | null;
  created_at: string;
}

/** 币种（ISO 4217） */
export interface Currency {
  id: string;
  /** ISO 4217 字母代码 */
  code: string;
  /** 英文名称 */
  name: string;
  /** 中文名称 */
  name_zh: string;
  /** 常用符号 */
  symbol: string;
  /** ISO 4217 数字代码 */
  numeric_code: number | null;
  /** 符号是否显示在金额之后 */
  symbol_suffix: boolean;
  is_default: boolean;
  enabled: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface UpsertCurrencyInput {
  code: string;
  name: string;
  name_zh: string;
  symbol: string;
  numeric_code?: number | null;
  symbol_suffix?: boolean;
  is_default?: boolean;
  enabled?: boolean;
  sort_order?: number;
}

/** 商品分类（一个商品对应一个分类） */
export interface ProductCategory extends ProductCategoryRef {
  created_at: string;
  updated_at: string;
  /** 已关联商品数（列表查询时附带） */
  product_count?: number;
  /** 已关联商品 id（详情 / 编辑时附带） */
  product_ids?: string[];
}

export interface UpsertProductCategoryInput {
  name: string;
  remark?: string | null;
  /** 勾选归属本分类的商品 id；未传则不改关联 */
  product_ids?: string[];
}

/** 落地页域名 */
export interface Domain {
  id: string;
  /** 主机名（不含协议），如 shop.example.com */
  host: string;
  /** 显示名称 */
  name: string;
  /** 备注 */
  remark: string | null;
  enabled: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface UpsertDomainInput {
  host: string;
  name?: string;
  remark?: string | null;
  enabled?: boolean;
  sort_order?: number;
}

/** 物流导出寄件人默认配置 */
export interface LogisticsShipper {
  id: string;
  name: string;
  phone: string | null;
  province: string | null;
  city: string | null;
  district: string | null;
  address: string | null;
  address_info: string | null;
  consignor_flag: string;
  consignor_name: string | null;
  consignor_phone: string | null;
  is_default: boolean;
  created_at: string;
  updated_at: string;
}

export interface UpsertLogisticsShipperInput {
  name: string;
  phone?: string | null;
  province?: string | null;
  city?: string | null;
  district?: string | null;
  address?: string | null;
  address_info?: string | null;
  consignor_flag?: string;
  consignor_name?: string | null;
  consignor_phone?: string | null;
  is_default?: boolean;
}

/** 命名地址库（地区名称） */
export interface AddressLibrary {
  id: string;
  name: string;
  /** 国际电话区号（不含 +），如印尼 62 */
  dial_code: string | null;
  /** 备注 */
  remark: string | null;
  /** 最大级数（导入或写入后维护） */
  max_level: number;
  /** 地域节点总数 */
  region_count: number;
  created_at: string;
  updated_at: string;
  /** 已配置的店面语言覆盖（不含默认主表；列表/详情可附带） */
  locales?: AddressLibraryLocaleMeta[];
}

/** 地址库语言覆盖元信息（不含全量 names） */
export interface AddressLibraryLocaleMeta {
  locale: string;
  label?: string | null;
}

/**
 * 地址库多语言覆盖（Storage：addresses/{libraryId}/{locale}.json）
 * names 的 key = 默认语言路径用 \\0 拼接；value = 该节点译名
 */
export interface AddressLibraryLocale {
  library_id: string;
  locale: string;
  /** 后台展示名，如「英语」 */
  label?: string | null;
  names: Record<string, string>;
  updated_at?: string;
}

export type UpsertAddressLibraryLocaleInput = {
  locale: string;
  label?: string | null;
  /** 传入则整表替换；省略则保留已有 names */
  names?: Record<string, string>;
};

/** 地址库中的一级地域节点（邻接表，level 从 1 起） */
export interface AddressRegion {
  id: string;
  library_id: string;
  parent_id: string | null;
  name: string;
  level: number;
  sort_order: number;
  /** 实际运费；通常仅叶子有值 */
  actual_shipping_fee: number | null;
  created_at: string;
  updated_at: string;
}

/** 一条完整地址路径（叶子对应 Excel 一行） */
export interface AddressRegionPath {
  /** 叶子节点 id */
  id: string;
  /** 从一级到当前级的名称列表（已按当前语言翻译） */
  path: string[];
  /** 默认语言路径（切换语言时对照） */
  default_path?: string[];
  level: number;
  /** 实际运费（导入「实际运费」列；缺省为 null） */
  actual_shipping_fee: number | null;
}

export interface CreateAddressLibraryInput {
  name: string;
  /** 国际电话区号（不含 +），如 62 */
  dial_code: string;
  remark?: string | null;
}

export interface UpdateAddressLibraryInput {
  name?: string;
  dial_code?: string | null;
  remark?: string | null;
}

/**
 * 导入地址库：按地区名称 upsert 库，并用 paths 全量覆盖地域树。
 * paths 每一项为 [一级, 二级, 三级, ...]，级数可大于 3。
 * path_fees 与 paths 等长；缺省或对应项为 null 表示该行无实际运费。
 */
export interface ImportAddressLibraryInput {
  name: string;
  paths: string[][];
  /** 与 paths 一一对应的实际运费；可省略 */
  path_fees?: Array<number | null>;
}

export interface ImportAddressLibraryResult {
  library: AddressLibrary;
  imported_paths: number;
  region_count: number;
  max_level: number;
}

/** 用默认路径 key 查译名；缺省回退默认名 */
export function translateAddressPath(
  defaultPath: string[],
  names: Record<string, string> | null | undefined,
): string[] {
  if (!names || Object.keys(names).length === 0) {
    return [...defaultPath];
  }
  return defaultPath.map((_, i) => {
    const key = defaultPath.slice(0, i + 1).join("\0");
    const translated = names[key]?.trim();
    return translated || defaultPath[i]!;
  });
}

/** 由「默认叶路径 + 译文叶路径」生成 names 映射 */
export function buildAddressLocaleNames(
  defaultLeaves: string[][],
  translatedLeaves: string[][],
):
  | { ok: true; names: Record<string, string> }
  | { ok: false; error: string } {
  if (defaultLeaves.length !== translatedLeaves.length) {
    return {
      ok: false,
      error: `译文行数（${translatedLeaves.length}）须与默认路径行数（${defaultLeaves.length}）一致`,
    };
  }
  const names: Record<string, string> = {};
  for (let i = 0; i < defaultLeaves.length; i++) {
    const d = defaultLeaves[i]!;
    const t = translatedLeaves[i]!;
    if (t.length !== d.length) {
      return {
        ok: false,
        error: `第 ${i + 1} 行级数不一致：默认 ${d.length} 级，译文 ${t.length} 级`,
      };
    }
    for (let j = 0; j < d.length; j++) {
      const key = d.slice(0, j + 1).join("\0");
      const val = t[j]!.trim();
      if (val) names[key] = val;
    }
  }
  return { ok: true, names };
}

export interface Paginated<T> {
  data: T[];
  total: number;
  page: number;
  pageSize: number;
}

/** COD 订单统计粒度：日 / 周 / 月（无年） */
export const COD_STATS_GRANULARITIES = ["day", "week", "month"] as const;
export type CodStatsGranularity = (typeof COD_STATS_GRANULARITIES)[number];

export function isCodStatsGranularity(
  value: unknown,
): value is CodStatsGranularity {
  return (
    typeof value === "string" &&
    (COD_STATS_GRANULARITIES as readonly string[]).includes(value)
  );
}

/** COD 订单统计：折线序列单点（按创建时间分桶） */
export interface CodStatsSeriesPoint {
  /** 分桶键：日 YYYY-MM-DD / 周周一 YYYY-MM-DD / 月 YYYY-MM */
  bucket: string;
  /** 展示标签 */
  label: string;
  /** 全部订单数（含无效、拒绝签收）；与 total_count 同值 */
  order_count: number;
  /** 无效订单数（cancelled），仅用于 tooltip 拆分 */
  invalid_count: number;
  /** 拒绝签收订单数（cod_refused），仅用于 tooltip 拆分 */
  refused_count: number;
  /** 兼容字段：有效销售额（不含无效、拒绝签收） */
  sales_amount: number;
  /** 确认订单金额：全部非无效订单金额（含拒收） */
  confirmed_amount: number;
  /** 已签收订单金额 */
  signed_amount: number;
}

/** COD 订单统计汇总（筛选区间合计） */
export interface CodStatsSummary {
  /** 全部订单数（含无效、拒绝签收） */
  total_count: number;
  /** 全部订单数（含 cancelled / cod_refused）；与 total_count 同值 */
  order_count: number;
  /** 兼容字段：有效销售额（不含无效、拒绝签收） */
  sales_amount: number;
  /** 确认订单金额：全部非无效订单金额（含拒收） */
  confirmed_amount: number;
  /** 已签收订单金额 */
  signed_amount: number;
  /** 无效订单数 */
  invalid_count: number;
  /** 拒绝签收订单数 */
  refused_count: number;
  /** 拒绝签收数额 */
  refused_amount: number;
  /**
   * 已发货和已签收订单数（cod_shipped / cod_completed）；
   * 签收率分母另加 refused_count。保留 confirmed_count 作为 API 字段名。
   */
  confirmed_count: number;
  /** 已签收订单数（cod_completed） */
  signed_count: number;
  /**
   * 确认率：(total_count - invalid_count) / total_count × 100；
   * 区间无订单时为 null
   */
  confirm_rate: number | null;
  /**
   * 签收率：signed_count / (confirmed_count + refused_count) × 100；
   * 区间无已发货、已签收及拒收订单时为 null
   */
  signed_rate: number | null;
}

/** 周期快照（今日/本周/本月 或 昨日/上周/上月） */
export interface CodStatsPeriodSnapshot {
  /** 分桶键：日 YYYY-MM-DD / 周周一 YYYY-MM-DD / 月 YYYY-MM */
  key: string;
  /** 展示标签 */
  label: string;
  total_count: number;
  order_count: number;
  sales_amount: number;
  confirmed_amount: number;
  signed_amount: number;
  invalid_count: number;
  refused_count: number;
  refused_amount: number;
  confirmed_count: number;
  signed_count: number;
  confirm_rate: number | null;
  signed_rate: number | null;
}

/**
 * 当前周期相对上一周期对比：
 * - day：今日 vs 昨日
 * - week：本周 vs 上周
 * - month：本月 vs 上月
 */
export interface CodStatsPeriodCompare {
  kind: CodStatsGranularity;
  /** 当前周期标题：今日 / 本周 / 本月 */
  current_title: string;
  /** 上一周期对照文案：昨日 / 上周 / 上月 */
  previous_title: string;
  current: CodStatsPeriodSnapshot;
  previous: CodStatsPeriodSnapshot;
  order_count_delta: number;
  /**
   * 订单数环比百分比；(当前−上一)/上一×100。
   * 上一为 0 且当前>0 时为 null（表示新增，无法算百分比）。
   */
  order_count_change_pct: number | null;
  sales_amount_delta: number;
  sales_amount_change_pct: number | null;
  confirmed_amount_delta: number;
  confirmed_amount_change_pct: number | null;
  signed_amount_delta: number;
  signed_amount_change_pct: number | null;
  invalid_count_delta: number;
  refused_amount_delta: number;
  refused_count_delta: number;
  /** 确认率差值（百分点） */
  confirm_rate_delta: number | null;
  /** 签收率差值（百分点） */
  signed_rate_delta: number | null;
}

/** COD 订单统计接口响应 */
export interface CodOrderStatsResponse {
  granularity: CodStatsGranularity;
  date_from: string;
  date_to: string;
  summary: CodStatsSummary;
  series: CodStatsSeriesPoint[];
  /** 当前周期 vs 上一周期（日/周/月均返回） */
  period_compare?: CodStatsPeriodCompare;
}

/** 银行 webhook 收款记录 */
export interface PaymentRecord {
  id: string;
  source: string;
  provider_transaction_id: string;
  event_id: string | null;
  event_name: string | null;
  account_id: string | null;
  reference: string | null;
  amount: number;
  currency: string;
  provider_status: string | null;
  provider_type: string | null;
  payer_name: string | null;
  payer_country_code: string | null;
  provider_created_at: string | null;
  settled_at: string | null;
  order_id: string | null;
  bound_order_no: string | null;
  bound_at: string | null;
  bound_by: string | null;
  /** 后台人工备注 */
  remark: string | null;
  received_at: string;
  created_at: string;
  updated_at: string;
}

/** 收款绑定弹窗里的待审核订单摘要 */
export interface PendingPaymentOrder {
  id: string;
  order_no: string;
  customer_name: string;
  customer_phone: string | null;
  total_amount: number;
  cod_amount: number | null;
  /** 代收金额优先，缺失时回退订单总额 */
  amount: number;
  /** 订单是否已标记付款 */
  cod_paid: boolean;
  /** 是否已绑定其他收款记录（此类订单不可再次绑定） */
  payment_bound: boolean;
  created_at: string;
  currency: Pick<
    Currency,
    "id" | "code" | "name" | "name_zh" | "symbol" | "symbol_suffix"
  > | null;
}

export interface CreateProductInput {
  name: string;
  description?: string | null;
  description_entries?: string[];
  price: number;
  currency_id?: string | null;
  cover_url?: string | null;
  gallery_urls?: string[];
  detail_image_urls?: string[];
  status?: ProductStatus;
  link_suffix?: string | null;
  title_external?: string | null;
  facebook_pixel_id?: string | null;
  facebook_access_token?: string | null;
  google_conversion_id?: string | null;
  google_label?: string | null;
  kwai_pixel_id?: string | null;
  extra_html?: string[];
  sku_code?: string | null;
  sku_display?: string | null;
  packages_enabled?: boolean;
  /** 虚拟销量 */
  sales_count?: number;
  weight?: number;
  /** 是否包邮；默认 false */
  free_shipping?: boolean;
  region_id?: string | null;
  domain_id?: string | null;
  category_id?: string | null;
  /** 所属人（profiles.id 列表）；仅超级管理员可指定，可多名 */
  owner_ids?: string[];
}

export interface UpdateProductInput {
  name?: string;
  description?: string | null;
  description_entries?: string[];
  price?: number;
  currency_id?: string | null;
  cover_url?: string | null;
  gallery_urls?: string[];
  detail_image_urls?: string[];
  status?: ProductStatus;
  link_suffix?: string | null;
  title_external?: string | null;
  facebook_pixel_id?: string | null;
  facebook_access_token?: string | null;
  google_conversion_id?: string | null;
  google_label?: string | null;
  kwai_pixel_id?: string | null;
  extra_html?: string[];
  sku_code?: string | null;
  sku_display?: string | null;
  packages_enabled?: boolean;
  /** 虚拟销量 */
  sales_count?: number;
  weight?: number;
  /** 是否包邮 */
  free_shipping?: boolean;
  region_id?: string | null;
  domain_id?: string | null;
  category_id?: string | null;
  /** 所属人（profiles.id 列表）；仅超级管理员可指定，可多名 */
  owner_ids?: string[];
}

/** 后台编辑订单（仅商品/套餐真正变更时服务端才按当前目录价同步快照） */
export interface UpdateOrderInput {
  customer_name?: string;
  customer_phone?: string | null;
  shipping_province?: string | null;
  shipping_city?: string | null;
  shipping_district?: string | null;
  shipping_detail?: string | null;
  /** 完整收件地址信息；未传时可由结构化地址自动拼接 */
  shipping_address?: string | null;
  quantity?: number;
  /** 更换商品：同步 product_name、sku_code 等 */
  product_id?: string;
  /** 更换套餐：同步套餐名/单价/件数；无套餐商品传 null */
  package_id?: string | null;
  owner_member?: string | null;
  shipping_order_no?: string | null;
  remark?: string | null;
  /** 商品金额（对应 item_value）；与运费分开编辑 */
  item_value?: number | null;
  /** 商品金额别名（与 item_value 同步；优先于 item_value） */
  product_amount?: number | null;
  /** 运费；包邮订单可传 0 */
  shipping_fee?: number | null;
  /** 运费别名（与 shipping_fee 同步；优先于 shipping_fee） */
  shipping_amount?: number | null;
  /** 商品链接（落地页 URL） */
  product_link?: string | null;
  /**
   * 订单总金额（商品金额 + 运费）。
   * 若同时传了商品金额/运费/数量/商品，服务端一律按 商品金额+运费 重算，忽略此处覆盖。
   * 仅单独传总金额时保留兼容回填（商品金额 = 总金额 - 运费）。
   */
  total_amount?: number;
  /**
   * 订单赠品快照。传空数组或 null 表示清空。
   * 数量为每购买 1 份的赠品件数。
   */
  gift_snapshot?: OrderGiftSnapshot[] | null;
}

/** Kwai SDK events.js: sdkid must match /^[0-9]{1,18}$/ or pixel context won't attach */
export const KWAI_PIXEL_ID_RE = /^[0-9]{1,18}$/;

/**
 * Parse and validate Kwai pixel IDs.
 * Separators: # / fullwidth # / , / fullwidth comma / ; / newline.
 * Strips spaces/dashes; can extract from kwaiq.load(...) or sdkid= snippets.
 */
export function parseKwaiPixelIds(raw?: string | null): string[] {
  if (!raw) return [];
  const chunks = raw
    .split(/[#\uFF03,\uFF0C;\n\r]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const chunk of chunks) {
    let id = "";
    const loadMatch = chunk.match(/kwaiq\.load\(\s*['"]?(\d{1,18})['"]?\s*\)/i);
    const sdkMatch = chunk.match(/sdkid=(\d{1,18})/i);
    if (loadMatch?.[1]) id = loadMatch[1];
    else if (sdkMatch?.[1]) id = sdkMatch[1];
    else {
      const digits = chunk.replace(/[\s-]/g, "");
      if (KWAI_PIXEL_ID_RE.test(digits)) id = digits;
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** Normalize for storage: join valid IDs with #; null if none. invalid = dropped chunks */
export function normalizeKwaiPixelIdInput(raw?: string | null): {
  value: string | null;
  invalid: string[];
} {
  if (raw == null) return { value: null, invalid: [] };
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, invalid: [] };
  const ids = parseKwaiPixelIds(trimmed);
  const chunks = trimmed
    .split(/[#\uFF03,\uFF0C;\n\r]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const invalid = chunks.filter((chunk) => {
    const loadMatch = chunk.match(/kwaiq\.load\(\s*['"]?(\d{1,18})['"]?\s*\)/i);
    const sdkMatch = chunk.match(/sdkid=(\d{1,18})/i);
    if (loadMatch?.[1] || sdkMatch?.[1]) return false;
    const digits = chunk.replace(/[\s-]/g, "");
    return !KWAI_PIXEL_ID_RE.test(digits);
  });
  return {
    value: ids.length > 0 ? ids.join("#") : null,
    invalid,
  };
}

/** WhatsApp 发送号码池（牛信云 NX 后台 62 开头号码） */
export interface WhatsappNumber {
  id: string;
  /** 纯数字国际格式，如 6281977900502 */
  phone: string;
  /** 备注名，如 NusaGlobal / 老号 */
  label: string | null;
  /** 地区（预留，本期不参与筛选） */
  region_id: string | null;
  /** 当前是否用于发送模板与建联；全局唯一 */
  is_active: boolean;
  /** 最近一次设为当前号码的时间 */
  activated_at: string | null;
  /** 当前计费月（YYYY-MM），用于 1000 条免费额度参考 */
  monthly_period: string | null;
  /** 本月人工填写的已发送条数 */
  monthly_used: number;
  note: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateWhatsappNumberInput {
  phone: string;
  label?: string | null;
  region_id?: string | null;
  monthly_used?: number;
  note?: string | null;
}

export interface UpdateWhatsappNumberInput {
  label?: string | null;
  monthly_used?: number;
  note?: string | null;
}

/** WhatsApp 发送记录（模板/建联） */
export interface WhatsappMessage {
  id: string;
  status: "success" | "failed";
  /** 发送号码（快照） */
  phone: string;
  recipient_phone: string | null;
  order_no: string | null;
  template: string | null;
  source: string | null;
  /** 计费月 YYYY-MM */
  period: string;
  /** 发送后该号码当月累计条数 */
  monthly_seq: number | null;
  /** 是否超出 1000 条免费额度 */
  billable: boolean;
  created_at: string;
}
