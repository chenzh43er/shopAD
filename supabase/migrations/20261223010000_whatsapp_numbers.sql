-- WhatsApp 号码池：牛信云（NX）后台 62 开头号码，后台手动维护。
-- 同一时刻只允许一个 is_active = true（模板发送与客户建联都用它）。

create table if not exists public.whatsapp_numbers (
  id uuid primary key default gen_random_uuid(),
  phone text not null unique,
  label text,
  region_id uuid,
  is_active boolean not null default false,
  activated_at timestamptz,
  monthly_period text,
  monthly_used integer not null default 0,
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.whatsapp_numbers is 'WhatsApp 发送号码池（NX 62 开头号码）';
comment on column public.whatsapp_numbers.label is '备注名';
comment on column public.whatsapp_numbers.region_id is '地区（预留，本期不参与筛选）';
comment on column public.whatsapp_numbers.is_active is '当前用于发送模板与客户建联；全局唯一';
comment on column public.whatsapp_numbers.activated_at is '最近一次设为当前号码的时间';
comment on column public.whatsapp_numbers.monthly_period is '计费月 YYYY-MM';
comment on column public.whatsapp_numbers.monthly_used is '本月已发送条数：模板发送成功后由前台回传 +1（跨月归零），可人工校正，用于 1000 条免费额度参考';

-- 全局只允许一条 active
create unique index if not exists whatsapp_numbers_single_active_idx
  on public.whatsapp_numbers ((is_active))
  where is_active;

create index if not exists whatsapp_numbers_created_at_idx
  on public.whatsapp_numbers (created_at);

alter table public.whatsapp_numbers enable row level security;

revoke all on public.whatsapp_numbers from anon, authenticated;
grant all on public.whatsapp_numbers to service_role;

-- 初始三个号；老号 6281977900502 设为当前，上线后不主动切换
insert into public.whatsapp_numbers
  (phone, label, is_active, activated_at, monthly_period, monthly_used)
values
  ('6283182559645', 'NusaG', false, null, to_char(now(), 'YYYY-MM'), 0),
  ('6281959153623', 'YOU', false, null, to_char(now(), 'YYYY-MM'), 0),
  ('6281977900502', 'NusaGlobal（老号）', true, now(), to_char(now(), 'YYYY-MM'), 0)
on conflict (phone) do nothing;
