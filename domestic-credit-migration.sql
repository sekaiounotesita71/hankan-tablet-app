-- Apply after domestic-billing-closing-migration.sql and domestic-closing-payment-migration.sql.
begin;

create sequence if not exists public.domestic_credit_no_seq;
create table if not exists public.domestic_credit_notes (
  id uuid primary key,
  credit_no text not null unique,
  sale_id uuid not null references public.domestic_sales(id) on delete restrict,
  original_closing_id uuid not null references public.domestic_billing_closings(id) on delete restrict,
  original_invoice_no text not null,
  original_sale_no text not null,
  customer_code text not null references public.domestic_customer_master(customer_code) on delete restrict,
  credit_date date not null,
  eligible_from date not null,
  kind text not null check(kind in ('return','discount')),
  reason text not null,
  lines jsonb not null,
  base_8_jpy bigint not null,
  base_10_jpy bigint not null,
  tax_8_jpy bigint not null,
  tax_10_jpy bigint not null,
  gross_jpy bigint not null check(gross_jpy>0),
  created_at timestamptz not null default now(),
  created_by uuid,
  voided_at timestamptz,
  voided_by uuid
);
create index if not exists idx_domestic_credit_customer on public.domestic_credit_notes(customer_code,eligible_from);
create index if not exists idx_domestic_credit_sale on public.domestic_credit_notes(sale_id);
create table if not exists public.domestic_credit_offsets (
  id uuid primary key default gen_random_uuid(),
  credit_id uuid not null references public.domestic_credit_notes(id) on delete restrict,
  closing_id uuid not null references public.domestic_billing_closings(id) on delete restrict,
  receivable_id uuid not null references public.domestic_receivables(id) on delete restrict,
  applied_date date not null,
  amount_jpy bigint not null check(amount_jpy>0),
  reversed_at timestamptz
);
create index if not exists idx_domestic_credit_offset_note on public.domestic_credit_offsets(credit_id);
create index if not exists idx_domestic_credit_offset_receivable on public.domestic_credit_offsets(receivable_id);
create index if not exists idx_domestic_credit_offset_closing on public.domestic_credit_offsets(closing_id);
alter table public.domestic_credit_notes enable row level security;
alter table public.domestic_credit_offsets enable row level security;
drop policy if exists domestic_credit_notes_read on public.domestic_credit_notes;
create policy domestic_credit_notes_read on public.domestic_credit_notes for select to authenticated using(public.is_internal_user());
drop policy if exists domestic_credit_offsets_read on public.domestic_credit_offsets;
create policy domestic_credit_offsets_read on public.domestic_credit_offsets for select to authenticated using(public.is_internal_user());
revoke all on public.domestic_credit_notes,public.domestic_credit_offsets from public,anon,authenticated;
grant select on public.domestic_credit_notes,public.domestic_credit_offsets to authenticated;

create or replace function public.register_domestic_credit(
  p_id uuid,p_sale_id uuid,p_credit_date date,p_kind text,p_reason text,p_lines jsonb
) returns public.domestic_credit_notes
language plpgsql security definer set search_path=public,pg_temp as $$
declare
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
  select * into sale from public.domestic_sales where id=p_sale_id and status='confirmed';
  if not found then raise exception '対象の国内売上がありません。'; end if;
  perform pg_advisory_xact_lock(hashtextextended('domestic-credit:'||sale.customer_code,0));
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
  if not found then raise exception '赤伝は請求締め済みの国内売上から登録してください。'; end if;
  if p_id is null or p_credit_date is null or p_credit_date<sale.sale_date
    or p_credit_date>(now() at time zone 'Asia/Tokyo')::date then raise exception '返品・値引き日を確認してください。'; end if;
  if p_kind is null or p_kind not in ('return','discount') or nullif(btrim(p_reason),'') is null or length(p_reason)>500 then
    raise exception '区分と理由（500文字以内）を指定してください。';
  end if;
  if jsonb_typeof(p_lines) is distinct from 'array' or jsonb_array_length(p_lines) not between 1 and 1000 then
    raise exception '赤伝の対象明細がありません。';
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
  select greatest(p_credit_date,max(period_to)+1) into allowed_from from public.domestic_billing_closings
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

create or replace function public.void_domestic_credit(p_id uuid)
returns void language plpgsql security definer set search_path=public,pg_temp as $$
declare code text;
begin
  if auth.uid() is null or not public.is_master_admin() then raise exception '赤伝を取り消せるのは管理者のみです。'; end if;
  select customer_code into strict code from public.domestic_credit_notes where id=p_id;
  perform pg_advisory_xact_lock(hashtextextended('domestic-credit:'||code,0));
  if exists(select 1 from public.domestic_credit_offsets where credit_id=p_id and reversed_at is null) then
    raise exception '控除済みの赤伝です。控除した請求の締めを解除してから取り消してください。';
  end if;
  update public.domestic_credit_notes set voided_at=now(),voided_by=auth.uid() where id=p_id and voided_at is null;
end $$;
revoke all on function public.void_domestic_credit(uuid) from public,anon,authenticated;
grant execute on function public.void_domestic_credit(uuid) to authenticated;

create or replace function public.apply_domestic_closing_credit()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
declare
  note record;
  item record;
  used numeric;
  prior numeric;
  base_amount numeric;
  pay_amount numeric;
  carry_amount numeric;
  open_amount numeric;
  capacity numeric;
  applied numeric:=0;
  allocation numeric;
  take numeric;
  expected jsonb:='[]';
begin
  perform pg_advisory_xact_lock(hashtextextended('domestic-credit:'||new.customer_code,0));
  if tg_op='UPDATE' and old.status='closed' then
    if new.status='closed' then
      if exists(select 1 from public.domestic_credit_notes where original_closing_id=old.id and voided_at is null)
        or exists(select 1 from public.domestic_credit_offsets where closing_id=old.id and reversed_at is null) then
        if row(old.customer_code,old.invoice_no,old.period_from,old.period_to,old.snapshot,old.billing_amount_jpy,old.carryover_amount_jpy,old.sales_amount_jpy,old.payment_amount_jpy)
          is distinct from row(new.customer_code,new.invoice_no,new.period_from,new.period_to,new.snapshot,new.billing_amount_jpy,new.carryover_amount_jpy,new.sales_amount_jpy,new.payment_amount_jpy) then
          raise exception '赤伝に関連する確定済みの請求締めは上書きできません。';
        end if;
      end if;
      return new;
    end if;
    if exists(select 1 from public.domestic_credit_notes where original_closing_id=new.id and voided_at is null) then
      raise exception '元の請求に有効な赤伝があるため、締めを解除できません。';
    end if;
    if exists(select 1 from public.domestic_credit_offsets o join public.domestic_receivables r on r.id=o.receivable_id
      where o.reversed_at is null and o.applied_date>new.period_to and r.customer_code=new.customer_code
        and r.invoice_date between new.period_from and new.period_to) then
      raise exception '後続の請求で赤伝控除済みです。後続の締めから先に解除してください。';
    end if;
    if not exists(select 1 from public.domestic_credit_offsets where closing_id=new.id and reversed_at is null) then return new; end if;
    if exists(select 1 from public.domestic_billing_closings where customer_code=new.customer_code and status='closed' and period_to>new.period_to) then
      raise exception '後続の請求締めから先に解除してください。';
    end if;
    perform 1 from public.domestic_receivables r where r.id in(
      select o.receivable_id from public.domestic_credit_offsets o where o.closing_id=new.id and o.reversed_at is null)
      order by r.invoice_date,r.created_at,r.id for update;
    if exists(select 1 from public.domestic_receivable_payments p join public.domestic_credit_offsets o on o.receivable_id=p.receivable_id
      where o.closing_id=new.id and o.reversed_at is null and (p.payment_date>new.period_to or p.created_at>old.closed_at)) then
      raise exception '控除後の入金があるため、先に入金の処理を確認してください。';
    end if;
    for item in select receivable_id,sum(amount_jpy) as amount from public.domestic_credit_offsets
      where closing_id=new.id and reversed_at is null group by receivable_id loop
      update public.domestic_receivables set balance_jpy=balance_jpy+item.amount,
        status=case when paid_amount_jpy>0 or amount_jpy>balance_jpy+item.amount then 'partial' else 'unpaid' end,
        updated_by=auth.uid() where id=item.receivable_id;
    end loop;
    update public.domestic_credit_offsets set reversed_at=now() where closing_id=new.id and reversed_at is null;
    return new;
  end if;
  if new.status<>'closed' then return new; end if;
  if not exists(select 1 from public.domestic_credit_notes where customer_code=new.customer_code and eligible_from<=new.period_to and voided_at is null)
      and coalesce(new.snapshot->'credits','[]')='[]'::jsonb then return new; end if;
  if exists(select 1 from public.domestic_billing_closings c where c.customer_code=new.customer_code and c.id<>new.id
    and c.status='closed' and c.period_to>=new.period_from) then
    raise exception '赤伝を含む請求は古い期間から締めてください。';
  end if;
  perform 1 from public.domestic_receivables where customer_code=new.customer_code and status<>'cancelled'
    and invoice_date<=new.period_to order by invoice_date,created_at,id for update;
  select coalesce(sum(o.amount_jpy),0) into prior from public.domestic_credit_offsets o
    join public.domestic_credit_notes c on c.id=o.credit_id
    where c.customer_code=new.customer_code and o.reversed_at is null and o.applied_date<new.period_from;
  select coalesce(sum(amount_jpy) filter(where invoice_date<new.period_from),0),
    round(coalesce(sum(amount_jpy) filter(where invoice_date>=new.period_from),0)),
    coalesce(sum(floor(balance_jpy)),0) into carry_amount,base_amount,open_amount
    from public.domestic_receivables where customer_code=new.customer_code and status<>'cancelled' and invoice_date<=new.period_to;
  select floor(carry_amount-prior-coalesce(sum(p.amount_jpy) filter(where p.payment_date<new.period_from),0)+0.5),
    round(coalesce(sum(p.amount_jpy) filter(where p.payment_date>=new.period_from),0)) into carry_amount,pay_amount
    from public.domestic_receivable_payments p join public.domestic_receivables r on r.id=p.receivable_id
    where r.customer_code=new.customer_code and r.status<>'cancelled' and p.payment_date<=new.period_to;
  capacity:=greatest(0,least(carry_amount+base_amount-pay_amount,open_amount));
  for note in select * from public.domestic_credit_notes where customer_code=new.customer_code
    and voided_at is null and eligible_from<=new.period_to order by credit_date,id loop
    exit when capacity<=0;
    select coalesce(sum(amount_jpy),0) into used from public.domestic_credit_offsets where credit_id=note.id and reversed_at is null;
    allocation:=least(capacity,note.gross_jpy-used);
    continue when allocation<=0;
    expected:=expected||jsonb_build_array(jsonb_build_object('credit_id',note.id,'credit_no',note.credit_no,
      'kind',note.kind,'credit_date',note.credit_date,'original_sale_no',note.original_sale_no,
      'original_invoice_no',note.original_invoice_no,'gross_jpy',note.gross_jpy,'amount_jpy',allocation));
    applied:=applied+allocation;
    capacity:=capacity-allocation;
    for item in select id,balance_jpy from public.domestic_receivables where customer_code=new.customer_code
      and status<>'cancelled' and invoice_date<=new.period_to and balance_jpy>=1
      order by invoice_date,created_at,id loop
      exit when allocation<=0;
      take:=least(allocation,floor(item.balance_jpy));
      insert into public.domestic_credit_offsets(credit_id,closing_id,receivable_id,applied_date,amount_jpy)
        values(note.id,new.id,item.id,new.period_to,take);
      update public.domestic_receivables set balance_jpy=balance_jpy-take,
        status=case when balance_jpy=take then 'paid' else 'partial' end,updated_by=auth.uid() where id=item.id;
      allocation:=allocation-take;
    end loop;
    if allocation<>0 then raise exception '赤伝の控除先が不足しています。再読込してください。'; end if;
  end loop;
  if new.carryover_amount_jpy<>carry_amount or new.sales_amount_jpy<>base_amount or new.payment_amount_jpy<>pay_amount
    or new.billing_amount_jpy<>carry_amount+base_amount-pay_amount-applied
    or coalesce(new.snapshot->'credits','[]')<>expected then
    raise exception '売掛または赤伝が更新されました。再読込して締め内容をご確認ください。';
  end if;
  return new;
end $$;
revoke all on function public.apply_domestic_closing_credit() from public,anon,authenticated;
drop trigger if exists trg_domestic_closing_credit on public.domestic_billing_closings;
create trigger trg_domestic_closing_credit after insert or update on public.domestic_billing_closings
  for each row execute function public.apply_domestic_closing_credit();

-- Older payment clients calculate from the original face amount instead of the current balance.
create or replace function public.keep_domestic_credit_on_payment()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
declare deducted numeric;
begin
  select coalesce(sum(amount_jpy),0) into deducted from public.domestic_credit_offsets where receivable_id=old.id and reversed_at is null;
  if deducted=0 then return new; end if;
  if new.status='cancelled' or row(new.amount_jpy,new.invoice_date,new.customer_code,new.sale_id)
    is distinct from row(old.amount_jpy,old.invoice_date,old.customer_code,old.sale_id) then
    raise exception '赤伝控除済みの売掛です。控除した請求の締めを先に解除してください。';
  end if;
  if new.paid_amount_jpy is distinct from old.paid_amount_jpy then
    new.balance_jpy:=greatest(0,new.amount_jpy-new.paid_amount_jpy-deducted);
    new.status:=case when new.balance_jpy=0 then 'paid' else 'partial' end;
  end if;
  return new;
end $$;
revoke all on function public.keep_domestic_credit_on_payment() from public,anon,authenticated;
drop trigger if exists trg_domestic_credit_payment_balance on public.domestic_receivables;
create trigger trg_domestic_credit_payment_balance before update of paid_amount_jpy,status,amount_jpy,invoice_date,customer_code,sale_id on public.domestic_receivables
  for each row execute function public.keep_domestic_credit_on_payment();

commit;
