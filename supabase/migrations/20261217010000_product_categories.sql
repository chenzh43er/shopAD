-- 商品分类：一个商品对应一个分类

create table if not exists public.product_categories (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  remark text,
  enabled boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint product_categories_name_unique unique (name)
);

create index if not exists product_categories_enabled_sort_idx
  on public.product_categories (enabled, sort_order, name);

drop trigger if exists product_categories_set_updated_at on public.product_categories;
create trigger product_categories_set_updated_at
  before update on public.product_categories
  for each row execute function public.set_updated_at();

comment on table public.product_categories is '商品分类';
comment on column public.product_categories.name is '分类名称';
comment on column public.product_categories.remark is '备注';

alter table public.products
  add column if not exists category_id uuid
    references public.product_categories (id) on delete set null;

create index if not exists products_category_id_idx
  on public.products (category_id);

comment on column public.products.category_id is '关联商品分类（一对一）';

alter table public.product_categories enable row level security;
