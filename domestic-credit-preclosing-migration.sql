-- Apply after domestic-credit-migration.sql. Existing credits and balances are unchanged.
begin;
set local lock_timeout='5s';
set local statement_timeout='25s';

alter table public.domestic_credit_notes
  alter column original_closing_id drop not null,
  alter column original_invoice_no drop not null;

do $$
begin
  if not exists(select 1 from pg_constraint
    where conrelid='public.domestic_credit_notes'::regclass and conname='domestic_credit_original_invoice_pair') then
    alter table public.domestic_credit_notes add constraint domestic_credit_original_invoice_pair
      check ((original_closing_id is null)=(original_invoice_no is null)) not valid;
  end if;
end $$;
alter table public.domestic_credit_notes validate constraint domestic_credit_original_invoice_pair;

create or replace function public.register_domestic_credit(
  p_id uuid,p_sale_id uuid,p_credit_date date,p_kind text,p_reason text,p_lines jsonb
) returns public.domestic_credit_notes
language plpgsql security definer set search_path=public,pg_temp as $$
declare
  code text;
  sale public.domestic_sales%rowtype;
  original public.domestic_billing_closings%rowtype;
  note public.domestic_credit_notes%rowtype;
  item record;
  sale_line public.domestic_sale_lines%rowtype;
  used numeric;
  rows jsonb:='[]';
  base8 bigint:=0;
  base10 bigint:=0;
  tax8 bigint;
  tax10 bigint;
  allowed_from date;
begin
  if auth.uid() is null or not public.is_master_admin() then raise exception '赤伝を登録できるのは管理者のみです。'; end if;
  select customer_code into code from public.domestic_sales where id=p_sale_id and status='confirmed';
  if not found then raise exception '対象の国内売上がありません。'; end if;
  perform pg_advisory_xact_lock(hashtextextended('domestic-credit:'||code,0));
  select * into sale from public.domestic_sales where id=p_sale_id and customer_code=code and status='confirmed' for update;
  if not found then raise exception '元の売上が更新されました。再読込してください。'; end if;
  if p_id is null or p_credit_date is null or p_credit_date<sale.sale_date
    or p_credit_date>(now() at time zone 'Asia/Tokyo')::date then raise exception '返品・値引き日を確認してください。'; end if;
  if p_kind is null or p_kind not in ('return','discount') or nullif(btrim(p_reason),'') is null or length(p_reason)>500 then
    raise exception '区分と理由（500文字以内）を指定してください。';
  end if;
  if jsonb_typeof(p_lines) is distinct from 'array' or jsonb_array_length(p_lines) not between 1 and 1000 then
    raise exception '赤伝の対象明細がありません。';
  end if;
  select * into note from public.domestic_credit_notes where id=p_id;
  if found then
    if note.sale_id=p_sale_id and note.credit_date=p_credit_date and note.kind=p_kind and note.reason=btrim(p_reason)
      and (select jsonb_object_agg(x->>'sale_line_id',x->'amount_jpy') from jsonb_array_elements(note.lines) x)
        =(select jsonb_object_agg(x->>'sale_line_id',x->'amount_jpy') from jsonb_array_elements(p_lines) x)
      and jsonb_array_length(p_lines)=jsonb_array_length(note.lines) then return note;
    end if;
    raise exception '登録済みの操作です。赤伝履歴を再読込してください。';
  end if;
  select c.* into original from public.domestic_billing_closings c
  where c.customer_code=sale.customer_code and c.status='closed'
    and sale.sale_date between c.period_from and c.period_to
    and exists(select 1 from jsonb_array_elements(coalesce(c.snapshot->'charges','[]')) charge where charge->>'sale_id'=sale.id::text);
  if not found and exists(select 1 from public.domestic_billing_closings c
    where c.customer_code=sale.customer_code and c.status='closed' and sale.sale_date between c.period_from and c.period_to) then
    raise exception '元の売上が締め済み期間の請求明細に見つかりません。締め内容を確認してください。';
  end if;
  for item in select * from jsonb_to_recordset(p_lines) as x(sale_line_id uuid,amount_jpy numeric) order by sale_line_id loop
    select * into sale_line from public.domestic_sale_lines where id=item.sale_line_id and sale_id=sale.id;
    if not found or item.amount_jpy is null or item.amount_jpy::text in ('NaN','Infinity','-Infinity')
      or item.amount_jpy<=0 or trunc(item.amount_jpy)<>item.amount_jpy
      or exists(select 1 from jsonb_array_elements(rows) x where x->>'sale_line_id'=item.sale_line_id::text) then
      raise exception '明細と税抜金額を確認してください。';
    end if;
    select coalesce(sum((x->>'amount_jpy')::numeric),0) into used
    from public.domestic_credit_notes n cross join lateral jsonb_array_elements(n.lines) x
    where n.sale_id=sale.id and n.voided_at is null and x->>'sale_line_id'=sale_line.id::text;
    if used+item.amount_jpy>sale_line.net_amount_jpy then
      raise exception '明細 No.% の税抜額が残りの返品・値引き可能額を超えています。',sale_line.line_no;
    end if;
    rows:=rows||jsonb_build_array(jsonb_build_object('sale_line_id',sale_line.id,'line_no',sale_line.line_no,
      'product_name',sale_line.product_name_snapshot,'tax_rate',sale_line.tax_rate,'amount_jpy',item.amount_jpy::bigint));
    if sale_line.tax_rate=8 then base8:=base8+item.amount_jpy::bigint; else base10:=base10+item.amount_jpy::bigint; end if;
  end loop;
  tax8:=floor(base8::numeric*8/100);
  tax10:=floor(base10::numeric*10/100);
  -- Always leave already closed periods alone, including when a return is backdated.
  select greatest(p_credit_date,coalesce(max(period_to)+1,p_credit_date)) into allowed_from from public.domestic_billing_closings
    where customer_code=sale.customer_code and status='closed';
  insert into public.domestic_credit_notes(id,credit_no,sale_id,original_closing_id,original_invoice_no,
    original_sale_no,customer_code,credit_date,eligible_from,kind,reason,lines,base_8_jpy,base_10_jpy,tax_8_jpy,tax_10_jpy,gross_jpy,created_by)
  values(p_id,'R-'||to_char(p_credit_date,'YYYYMMDD')||'-'||nextval('public.domestic_credit_no_seq'),
    sale.id,original.id,original.invoice_no,sale.sale_no,sale.customer_code,p_credit_date,allowed_from,
    p_kind,btrim(p_reason),rows,base8,base10,tax8,tax10,base8+base10+tax8+tax10,auth.uid()) returning * into note;
  return note;
end $$;
revoke all on function public.register_domestic_credit(uuid,uuid,date,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.register_domestic_credit(uuid,uuid,date,text,text,jsonb) to authenticated;

-- A pre-closing credit holds the source sale and line identities for billing and reprints.
create or replace function public.protect_domestic_preclosing_credit_sale()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
declare sale_ids uuid[];
begin
  if tg_table_name='domestic_sales' then
    if tg_op='UPDATE' and new is not distinct from old then return new; end if;
    sale_ids:=array[old.id];
  else
    if tg_op='INSERT' then sale_ids:=array[new.sale_id];
    elsif tg_op='DELETE' then sale_ids:=array[old.sale_id];
    else sale_ids:=array[old.sale_id,new.sale_id]; end if;
    perform 1 from public.domestic_sales where id=any(sale_ids) order by id for update;
  end if;
  if exists(select 1 from public.domestic_credit_notes where sale_id=any(sale_ids)
      and original_closing_id is null and voided_at is null) then
    raise exception '元の売上に有効な赤伝があります。訂正・取消の前に赤伝履歴を確認してください。';
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;
revoke all on function public.protect_domestic_preclosing_credit_sale() from public,anon,authenticated;
drop trigger if exists trg_domestic_preclosing_credit_sale on public.domestic_sales;
create trigger trg_domestic_preclosing_credit_sale before delete or
  update of status,sale_no,sale_date,customer_code,customer_name_snapshot,product_subtotal_8_jpy,product_subtotal_10_jpy,
    shipping_amount_jpy,total_net_jpy,tax_8_jpy,tax_10_jpy,tax_total_jpy,total_amount_jpy
  on public.domestic_sales for each row execute function public.protect_domestic_preclosing_credit_sale();
drop trigger if exists trg_domestic_preclosing_credit_line on public.domestic_sale_lines;
create trigger trg_domestic_preclosing_credit_line before insert or update or delete on public.domestic_sale_lines
  for each row execute function public.protect_domestic_preclosing_credit_sale();

commit;
