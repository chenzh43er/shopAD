-- 新增角色：supervisor（主管）
-- 权限：与 employee 相同（只管理自己所属商品/订单），额外可查看全部订单与商品链接。

alter table public.profiles drop constraint if exists profiles_role_check;

alter table public.profiles
  add constraint profiles_role_check
  check (role in ('super_admin', 'supervisor', 'employee'));

comment on column public.profiles.role is
  'super_admin=全量管理+员工; supervisor=员工权限+查看全部订单/商品链接; employee=仅自己的商品与订单';

-- 新账号按 Auth 元数据写入角色；supervisor 与 super_admin 一样需要显式指定。
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  meta_role text;
  next_role text;
begin
  meta_role := coalesce(new.raw_user_meta_data->>'role', '');
  if meta_role in ('super_admin', 'supervisor') then
    next_role := meta_role;
  else
    next_role := 'employee';
  end if;

  insert into public.profiles (id, role, display_name, is_active)
  values (
    new.id,
    next_role,
    coalesce(new.raw_user_meta_data->>'display_name', split_part(new.email, '@', 1)),
    true
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

notify pgrst, 'reload schema';
