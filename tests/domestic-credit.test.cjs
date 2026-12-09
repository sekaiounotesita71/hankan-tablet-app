const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const credits=require('../domestic-credit-model.js');
const docs=require('../domestic-documents.js');
const reports=require('../domestic-receivable-report.js');
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const input=[{sale_line_id:id(2),amount_jpy:1000},{sale_line_id:id(3),amount_jpy:200}];
const range=(month,to)=>({from:`2026-${month}-01`,to:`2026-${month}-${to}`});
const aug=range('08',31),sep=range('09',30),oct=range('10',31),nov=range('11',30);
const localSql=name=>fs.readFileSync(path.join(__dirname,'..',name+'-migration.sql'),'utf8').replace('create extension if not exists pgcrypto;','');
async function database(){
  const {PGlite}=require(process.env.PGLITE_PATH);
  const db=new PGlite();
  await db.exec(`create role anon;create role authenticated;create schema auth;
    create table auth.users(id uuid primary key);insert into auth.users values('${id(99)}');
    create function auth.uid() returns uuid language sql as $$select '${id(99)}'::uuid$$;
    create function is_internal_user() returns boolean language sql as $$select true$$;
    create function is_master_admin() returns boolean language sql as $$select coalesce(current_setting('test.admin',true),'true')='true'$$;
    create table product_master(product_id text primary key,product_name text,is_active boolean default true);`);
  for(const file of ['domestic-sales','domestic-billing-closing','domestic-closing-payment','domestic-credit'])await db.exec(localSql(file));
  await db.exec(`insert into domestic_customer_master(customer_code,customer_name) values('A','Customer A'),('B','Customer B');
    insert into domestic_sales(id,sale_no,sale_date,customer_code,customer_name_snapshot,product_subtotal_8_jpy,product_subtotal_10_jpy,total_net_jpy,tax_8_jpy,tax_10_jpy,tax_total_jpy,total_amount_jpy)
      values('${id(1)}','DOM-TEST','2026-08-10','A','Customer A',1000,2000,3000,80,200,280,3280);
    insert into domestic_sale_lines(id,sale_id,line_no,product_name_snapshot,quantity,unit,unit_price_jpy,tax_rate,net_amount_jpy)
      values('${id(2)}','${id(1)}',1,'Food',1,'PC',1000,8,1000),('${id(3)}','${id(1)}',2,'Other',1,'PC',2000,10,2000);
    insert into domestic_receivables(id,source_key,source_type,sale_id,customer_code,customer_name_snapshot,invoice_date,amount_jpy,balance_jpy)
      values('${id(4)}','sale:test','sale','${id(1)}','A','Customer A','2026-08-10',3280,3280);`);
  return db;
}
const rows=async(db,sql,args)=> (await db.query(sql,args)).rows;
const result=async(db,sql,args)=>(await rows(db,sql,args))[0].result;
const close=(db,r,carry,sales,payment,entries=[],charges=[],total=carry+sales-payment-entries.reduce((s,x)=>s+x.amount_jpy,0))=>
  result(db,'select to_jsonb(close_domestic_billing_period($1,$2,$3,$4,$5,$6,$7,$8,$9)) result',['A',r.from,r.to,r.to,carry,sales,payment,total,{charges,credits:entries}]);
const original=db=>close(db,aug,0,3280,0,[],[{id:id(4),sale_id:id(1),invoice_date:'2026-08-10',source_type:'sale',amount_jpy:3280}]);
const register=(db,lines=input,request=id(20))=>result(db,'select to_jsonb(register_domestic_credit($1,$2,$3,$4,$5,$6)) result',
  [request,id(1),'2026-08-20','return','Returned product',JSON.stringify(lines)]);
const shape=(note,amount)=>({credit_id:note.id,credit_no:note.credit_no,kind:note.kind,credit_date:note.credit_date,
  original_sale_no:note.original_sale_no,original_invoice_no:note.original_invoice_no,gross_jpy:note.gross_jpy,amount_jpy:amount});
const reopen=(db,closing)=>db.query('select reopen_domestic_billing_period($1,$2)',[closing.id,'test reopen']);
const legacyPay=(db,receivable,date,amount)=>db.query('select record_domestic_receivable_payment($1,$2,$3)',[receivable,date,amount]);
const addBalance=(db,n,date,amount,customer='A')=>db.query(`insert into domestic_receivables
  (id,source_key,source_type,customer_code,customer_name_snapshot,invoice_date,amount_jpy,balance_jpy)
  values($1::uuid,($1::uuid)::text,'opening',$2,$2,$3,$4,$4)`,[id(n),customer,date,amount]);
const dbOptions={skip:!process.env.PGLITE_PATH};

test('red notes require billed sales, retain the original, accept retries and disallow unprivileged or excessive credits',dbOptions,async()=>{
  const db=await database();try{
    await assert.rejects(()=>register(db),/締め済み/);
    const bill=await original(db);
    const before=await rows(db,'select * from domestic_sales');
    const note=await register(db);
    assert.equal(note.original_invoice_no,bill.invoice_no);assert.equal(note.eligible_from,'2026-09-01');
    assert.deepEqual([note.tax_8_jpy,note.tax_10_jpy,note.gross_jpy],[80,20,1300]);
    assert.equal((await register(db)).id,note.id);
    await assert.rejects(()=>register(db,[input[1]],note.id),/登録済み/);
    await assert.rejects(()=>register(db,[input[0]],id(21)),/可能額/);
    await assert.rejects(()=>reopen(db,bill),/元の請求/);
    await db.exec("select set_config('test.admin','false',false)");
    await assert.rejects(()=>db.query('select void_domestic_credit($1)',[note.id]),/管理者/);
    await assert.rejects(()=>register(db,[input[1]],id(21)),/管理者/);
    await db.exec("select set_config('test.admin','true',false)");
    await db.query('select void_domestic_credit($1)',[note.id]);
    assert.ok((await rows(db,'select voided_at from domestic_credit_notes'))[0].voided_at);
    assert.deepEqual(await rows(db,'select * from domestic_sales'),before);
    assert.deepEqual((await rows(db,'select snapshot from domestic_billing_closings'))[0].snapshot,bill.snapshot);
  }finally{await db.close()}
});

test('closing rejects stale data, carries excess, reverses once and does not alter real cash',dbOptions,async()=>{
  const db=await database();try{
    await original(db);
    const note=await register(db);
    await legacyPay(db,id(4),'2026-09-01',3280);
    await addBalance(db,5,'2026-09-03',500);
    await addBalance(db,6,'2026-09-03',9999,'B');
    await assert.rejects(()=>close(db,sep,3280,500,3280),/再読込/);
    assert.equal((await rows(db,'select * from domestic_credit_offsets')).length,0);
    const first=await close(db,sep,3280,500,3280,[shape(note,500)]);
    assert.equal(first.billing_amount_jpy,0);
    await assert.rejects(()=>db.query('select void_domestic_credit($1)',[note.id]),/控除済み/);
    await reopen(db,first);
    assert.deepEqual((await rows(db,'select balance_jpy,paid_amount_jpy from domestic_receivables where id=$1',[id(5)]))[0],{balance_jpy:'500.00',paid_amount_jpy:'0.00'});
    await close(db,sep,3280,500,3280,[shape(note,500)]);
    await addBalance(db,7,'2026-10-10',1000);
    const second=await close(db,oct,0,1000,0,[shape(note,800)]);
    assert.equal(second.billing_amount_jpy,200);
    await assert.rejects(()=>db.query("update domestic_receivables set status='cancelled' where id=$1",[id(7)]),/赤伝控除済みの売掛/);
    await assert.rejects(()=>reopen(db,first),/後続/);
    await legacyPay(db,id(7),'2026-11-02',100);
    const updated=(await rows(db,'select balance_jpy,paid_amount_jpy from domestic_receivables where id=$1',[id(7)]))[0];
    assert.deepEqual(updated,{balance_jpy:'100.00',paid_amount_jpy:'100.00'});
    await assert.rejects(()=>reopen(db,second),/入金/);
    assert.equal((await close(db,nov,200,0,100)).billing_amount_jpy,100);
    assert.equal(Number((await rows(db,'select balance_jpy from domestic_receivables where id=$1',[id(6)]))[0].balance_jpy),9999);
    assert.deepEqual((await rows(db,'select amount_jpy,reversed_at is null as active from domestic_credit_offsets order by applied_date,active')).map(x=>[Number(x.amount_jpy),x.active]),[[500,false],[500,true],[800,true]]);
  }finally{await db.close()}
});

test('credit is separated from cash in the statement and omitted before its application date',()=>{
  const note={id:id(20),credit_no:'R-TEST',customer_code:'A',credit_date:'2026-08-20',eligible_from:'2026-09-01',
    original_invoice_no:'D-TEST',original_sale_no:'DOM-TEST',kind:'return',gross_jpy:1300};
  const offset={id:id(30),receivable_id:id(4),credit_id:note.id,amount_jpy:800,applied_date:'2026-09-30'};
  assert.deepEqual(credits.plan([note],[offset],oct,300),{prior:800,entries:[shape(note,300)],pending:200,applied:300});
  const closing={status:'closed',invoice_no:'D-NEXT',customer_code:'A',customer_name_snapshot:'Customer A',period_from:sep.from,period_to:sep.to,
    carryover_amount_jpy:1000,sales_amount_jpy:0,payment_amount_jpy:0,billing_amount_jpy:200,snapshot:{charges:[],credits:[shape(note,800)]}};
  assert.match(docs.invoice(closing,[]),/赤伝控除明細.*R-TEST.*D-TEST.*DOM-TEST.*−800円/s);
  assert.throws(()=>docs.invoice({...closing,billing_amount_jpy:1000},[]),/一致しません/);
  const options={scope:'all',receivables:[{id:id(4),customer_code:'A',invoice_date:'2026-07-10',source_type:'opening',amount_jpy:1000}],
    credits:[note],creditOffsets:[offset]};
  const before=reports.build({...options,range:aug});
  const after=reports.build({...options,range:sep});
  assert.equal(before.totals.balance,1000);
  assert.deepEqual([after.totals.balance,after.totals.adjustment,after.totals.cash,after.totals.count],[200,-800,0,0]);
  assert.equal(after.items[0].events[0].description,'赤伝控除');
});

test('sales-reference credit entry uses the billed original and retries without posting sales or payments',async()=>{
  const html=fs.readFileSync(path.join(__dirname,'..','domestic-sales.html'),'utf8');
  const from=html.indexOf('function domesticCreditMessage(');
  const code=html.slice(from,html.indexOf('async function voidDomesticCredit(',from));
  assert.ok(from>0);
  const elements=new Map(),get=id=>{
    if(!elements.has(id))elements.set(id,{value:'',textContent:'',innerHTML:'',showModal(){this.open=true}});
    return elements.get(id);
  };
  const sale={id:id(1),sale_no:'DOM-TEST',sale_date:aug.from,customer_code:'A',customer_name_snapshot:'Customer A',status:'confirmed',
    lines:[{id:id(2),net_amount_jpy:1000,tax_rate:8,product_name_snapshot:'Food'}]};
  const inputNode={value:'100',dataset:{id:id(2),rate:'8'},validity:{valid:true}};
  const requests=[];
  let billed=false,toast='',cleared=false;
  const ctx={appBusy:false,domesticCreditTarget:null,isAdmin:()=>true,domesticSaleForDocument:async()=>sale,
    setBusy:value=>ctx.appBusy=value,showToast:message=>toast=message,friendlyError:error=>error.message,
    esc:String,money:String,today:()=>sep.to,value:id=>get(id).value,newId:()=>id(20),
    invalidateDomesticReceivables:()=>cleared=true,
    document:{getElementById:get,querySelectorAll:()=>[inputNode]},
    ReferenceSites:{readLinked:async()=>[]},
    supabaseClient:{from(table){return{table,select(){return this},eq(){return this},lte(){return this},gte(){return this},order(){return this}}},
      async rpc(name,args){requests.push({name,args});return requests.length===1?{error:Error('network failed')}:
        {data:{id:id(20),credit_no:'R-TEST',credit_date:sep.to,eligible_from:sep.to,kind:'return',reason:args.p_reason,gross_jpy:108,lines:args.p_lines}}}},
    fetchPaged:async query=>query().table==='domestic_billing_closings'&&billed?[{invoice_no:'D-TEST',snapshot:{charges:[{sale_id:sale.id}]}}]:[]};
  vm.createContext(ctx);vm.runInContext(code,ctx);
  await ctx.openDomesticCredit(sale.id);
  assert.match(toast,/締め済み/);assert.ok(!get('domestic-credit-dialog').open);
  billed=true;await ctx.openDomesticCredit(sale.id);
  assert.ok(get('domestic-credit-dialog').open);assert.match(get('credit-source').textContent,/DOM-TEST.*D-TEST/);
  get('credit-reason').value='Returned product';
  await ctx.saveDomesticCredit();assert.equal(get('credit-message').textContent,'network failed');assert.equal(cleared,false);
  await ctx.saveDomesticCredit();assert.deepEqual(requests[0],requests[1]);
  assert.equal(requests[1].name,'register_domestic_credit');
  assert.deepEqual(Object.keys(requests[1].args).sort(),['p_credit_date','p_id','p_kind','p_lines','p_reason','p_sale_id']);
  assert.match(get('credit-history-rows').innerHTML,/R-TEST.*108円.*控除待ち/);
  assert.equal(cleared,true);
});
