-- 银行收款记录 + 绑定待审核 COD 订单
-- 银行 webhook 只落收款记录；绑定后把订单 cod_paid 置为 true，
-- 现有财务/物流导出会把「代收货款」留空。

create table if not exists public.payment_records (
  id uuid primary key default gen_random_uuid(),
  source text not null default 'bank_webhook',
  provider_transaction_id text not null,
  event_id text,
  event_name text,
  account_id text,
  reference text,
  amount numeric(14, 2) not null check (amount > 0),
  currency text not null,
  provider_status text,
  provider_type text,
  payer_name text,
  payer_country_code text,
  provider_created_at timestamptz,
  settled_at timestamptz,
  order_id uuid references public.orders (id) on delete set null,
  bound_order_no text,
  bound_at timestamptz,
  bound_by uuid references public.profiles (id) on delete set null,
  raw_payload jsonb not null default '{}'::jsonb,
  received_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.payment_records is
  '银行 webhook 收款记录；一笔收款最多绑定一笔待审核 COD 订单';
comment on column public.payment_records.provider_transaction_id is
  '银行侧交易号；用于 webhook 幂等去重';
comment on column public.payment_records.reference is
  '银行入账 reference，通常与订单号无关，由后台人工绑定订单';
comment on column public.payment_records.order_id is
  '绑定的 COD 订单；未绑定为 null';
comment on column public.payment_records.bound_order_no is
  '绑定时订单号快照，订单删除后仍可追溯';

create unique index if not exists payment_records_source_txn_uidx
  on public.payment_records (source, provider_transaction_id);

create unique index if not exists payment_records_order_uidx
  on public.payment_records (order_id)
  where order_id is not null;

create index if not exists payment_records_received_at_idx
  on public.payment_records (received_at desc);

create index if not exists payment_records_unbound_idx
  on public.payment_records (received_at desc)
  where order_id is null;

drop trigger if exists payment_records_set_updated_at on public.payment_records;
create trigger payment_records_set_updated_at
  before update on public.payment_records
  for each row execute function public.set_updated_at();

alter table public.payment_records enable row level security;

/**
 * 原子绑定：收款记录未绑定 + 订单为 COD 待审核，且订单未被其他收款占用。
 * 返回 jsonb，由 Worker 转成 HTTP 状态。
 */
create or replace function public.bind_payment_to_order(
  p_payment_id uuid,
  p_order_id uuid,
  p_actor_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_payment public.payment_records%rowtype;
  v_order public.orders%rowtype;
begin
  select * into v_payment
  from public.payment_records
  where id = p_payment_id
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', '收款记录不存在');
  end if;

  if v_payment.order_id is not null then
    return jsonb_build_object(
      'ok', false,
      'error', '该收款记录已绑定订单',
      'order_id', v_payment.order_id
    );
  end if;

  select * into v_order
  from public.orders
  where id = p_order_id
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', '订单不存在');
  end if;

  if v_order.payment_type <> 'cod' then
    return jsonb_build_object('ok', false, 'error', '仅支持绑定货到付款订单');
  end if;

  if v_order.status <> 'awaiting_review' or v_order.review_status <> 'pending' then
    return jsonb_build_object('ok', false, 'error', '仅支持绑定待审核订单');
  end if;

  if exists (
    select 1 from public.payment_records
    where order_id = p_order_id
  ) then
    return jsonb_build_object('ok', false, 'error', '该订单已绑定其他收款记录');
  end if;

  update public.orders
  set
    cod_paid = true,
    cod_paid_at = coalesce(cod_paid_at, now()),
    cod_paid_by = coalesce(cod_paid_by, p_actor_id),
    updated_by = p_actor_id
  where id = p_order_id;

  update public.payment_records
  set
    order_id = p_order_id,
    bound_order_no = v_order.order_no,
    bound_at = now(),
    bound_by = p_actor_id,
    updated_at = now()
  where id = p_payment_id;

  return jsonb_build_object(
    'ok', true,
    'payment_id', p_payment_id,
    'order_id', p_order_id,
    'order_no', v_order.order_no,
    'amount', v_payment.amount,
    'currency', v_payment.currency
  );
exception when others then
  return jsonb_build_object('ok', false, 'error', sqlerrm);
end;
$$;

revoke all on function public.bind_payment_to_order(uuid, uuid, uuid) from public;
grant execute on function public.bind_payment_to_order(uuid, uuid, uuid) to service_role;

notify pgrst, 'reload schema';
