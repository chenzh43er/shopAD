-- 收款记录备注：后台可添加 / 修改，列表展示，导出一并带出

alter table public.payment_records
  add column if not exists remark text;

comment on column public.payment_records.remark is
  '后台人工备注；可空，最长 500 字符由 API 校验';

notify pgrst, 'reload schema';
