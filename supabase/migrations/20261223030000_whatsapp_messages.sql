-- WhatsApp 发送记录：每条模板/建联消息一条，用于后台查看「发给谁、用哪个号、当月第几条、是否计费」。
-- 与 whatsapp_numbers.monthly_used 对账，也是自动切换号码的审计依据。

create table if not exists public.whatsapp_messages (
  id uuid primary key default gen_random_uuid(),
  number_id uuid references public.whatsapp_numbers(id) on delete set null,
  phone text not null,
  recipient_phone text,
  order_no text,
  template text,
  source text,
  period text not null,
  monthly_seq integer,
  billable boolean not null default false,
  created_at timestamptz not null default now()
);

comment on table public.whatsapp_messages is 'WhatsApp 发送记录（模板/建联）';
comment on column public.whatsapp_messages.phone is '发送号码（快照，号码删除后仍保留）';
comment on column public.whatsapp_messages.recipient_phone is '收件客户号码';
comment on column public.whatsapp_messages.order_no is '关联订单号';
comment on column public.whatsapp_messages.template is '模板标识，如 order_confirm';
comment on column public.whatsapp_messages.source is '调用来源，如 order_submit / manual';
comment on column public.whatsapp_messages.period is '计费月 YYYY-MM';
comment on column public.whatsapp_messages.monthly_seq is '发送后该号码当月累计条数（1000 内免费）';
comment on column public.whatsapp_messages.billable is '是否超出 1000 条免费额度（true = 约 0.2 CNY/条）';

create index if not exists whatsapp_messages_created_at_idx
  on public.whatsapp_messages (created_at desc);

create index if not exists whatsapp_messages_phone_period_idx
  on public.whatsapp_messages (phone, period);

create index if not exists whatsapp_messages_order_no_idx
  on public.whatsapp_messages (order_no);

alter table public.whatsapp_messages enable row level security;

revoke all on public.whatsapp_messages from anon, authenticated;
grant all on public.whatsapp_messages to service_role;
