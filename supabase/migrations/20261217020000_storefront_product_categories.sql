-- product-1 storefront：可读商品分类（展示备用）

grant select on table public.product_categories to storefront;

drop policy if exists storefront_select_product_categories on public.product_categories;
create policy storefront_select_product_categories
  on public.product_categories
  for select
  to storefront
  using (true);

comment on policy storefront_select_product_categories on public.product_categories is
  'product-1/2 落地页可读分类名称';
