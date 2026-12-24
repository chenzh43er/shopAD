alter table public.whatsapp_messages
  add column if not exists status text not null default 'success'
    check (status in ('success','failed'));

create or replace function public.record_whatsapp_send(
  p_phone text, p_recipient text, p_order_no text, p_template text,
  p_source text, p_period text, p_status text
) returns void language plpgsql security invoker
set search_path = ''
as $$
declare
  v_id uuid;
  v_seq integer;
begin
  if p_status = 'success' then
    update public.whatsapp_numbers
      set monthly_used = case when monthly_period = p_period then monthly_used + 1 else 1 end,
          monthly_period = p_period, updated_at = now()
      where phone = p_phone
      returning id, monthly_used into v_id, v_seq;
    if v_id is null then raise exception 'Unknown WhatsApp sender'; end if;
  else
    select id into v_id from public.whatsapp_numbers where phone = p_phone;
  end if;

  insert into public.whatsapp_messages
    (number_id, phone, recipient_phone, order_no, template, source, period, status, monthly_seq, billable)
  values (v_id, p_phone, p_recipient, p_order_no, p_template, p_source, p_period,
          p_status, v_seq, coalesce(v_seq > 1000, false));
end;
$$;

revoke all on function public.record_whatsapp_send(text,text,text,text,text,text,text) from public, anon, authenticated;
grant execute on function public.record_whatsapp_send(text,text,text,text,text,text,text) to service_role;
notify pgrst, 'reload schema';
