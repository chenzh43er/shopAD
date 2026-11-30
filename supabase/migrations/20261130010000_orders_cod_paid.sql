-- 标记付款：只影响导出「代收货款」的输出，不修改订单原金额与流转状态。
alter table public.orders
  add column if not exists cod_paid boolean not null default false,
  add column if not exists cod_paid_at timestamptz,
  add column if not exists cod_paid_by uuid references public.profiles(id) on delete set null;

comment on column public.orders.cod_paid is
  '是否已标记付款；标记后导出「代收货款」按 0 输出，订单原 cod_amount 保持不变';
comment on column public.orders.cod_paid_at is '标记付款时间';
comment on column public.orders.cod_paid_by is '标记付款操作人';

create index if not exists orders_cod_paid_idx
  on public.orders (cod_paid)
  where cod_paid = true;
