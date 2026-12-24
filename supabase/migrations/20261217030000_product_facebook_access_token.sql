-- Facebook CAPI 访问口令（Conversions API access token）
-- 仅服务端下单回传使用；落地页公开接口不得返回此字段
alter table public.products
  add column if not exists facebook_access_token text;

comment on column public.products.facebook_access_token is
  'Facebook Conversions API 访问口令；与 facebook_pixel_id 配套，仅服务端使用';
