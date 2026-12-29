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
async function database({preclosing=true}={}){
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
  if(preclosing)await db.exec(localSql('domestic-credit-preclosing'));
  return db;
}
const rows=async(db,sql,args)=> (await db.query(sql,args)).rows;
const result=async(db,sql,args)=>(await rows(db,sql,args))[0].result;
const close=(db,r,carry,sales,payment,entries=[],charges=[],total=carry+sales-payment-entries.reduce((s,x)=>s+x.amount_jpy,0))=>
  result(db,'select to_jsonb(close_domestic_billing_period($1,$2,$3,$4,$5,$6,$7,$8,$9)) result',['A',r.from,r.to,r.to,carry,sales,payment,total,{charges,credits:entries}]);
const charge={id:id(4),sale_id:id(1),invoice_date:'2026-08-10',source_type:'sale',amount_jpy:3280};
const original=(db,entries=[])=>close(db,aug,0,3280,0,entries,[charge]);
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

test('post-closing red notes keep the original invoice and next-cycle behavior',dbOptions,async()=>{
  const db=await database();try{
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

test('pre-closing credit is issued without rewriting the sale, applied once at closing and reversed on reopen',dbOptions,async()=>{
  const db=await database();try{
    const sales=await rows(db,'select * from domestic_sales'),lines=await rows(db,'select * from domestic_sale_lines order by id'),
      receivables=await rows(db,'select * from domestic_receivables');
    const note=await register(db);
    assert.deepEqual([note.original_closing_id,note.original_invoice_no,note.eligible_from,note.gross_jpy],[null,null,'2026-08-20',1300]);
    assert.equal((await register(db)).id,note.id);
    assert.deepEqual(await rows(db,'select * from domestic_sales'),sales);
    assert.deepEqual(await rows(db,'select * from domestic_sale_lines order by id'),lines);
    assert.deepEqual(await rows(db,'select * from domestic_receivables'),receivables);
    assert.equal((await rows(db,'select * from domestic_credit_offsets')).length,0);
    await assert.rejects(()=>db.query("update domestic_sales set status='cancelled' where id=$1",[id(1)]),/有効な赤伝/);
    await assert.rejects(()=>db.query('delete from domestic_sale_lines where id=$1',[id(2)]),/有効な赤伝/);
    await assert.rejects(()=>db.query('update domestic_sale_lines set quantity=2 where id=$1',[id(3)]),/有効な赤伝/);
    await assert.rejects(()=>register(db,[input[0]],id(21)),/可能額/);
    await assert.rejects(()=>original(db),/再読込/);
    assert.equal((await rows(db,'select * from domestic_credit_offsets')).length,0);
    const preview=credits.plan([note],[],aug,3280);
    assert.deepEqual(preview.entries,[shape(note,1300)]);
    const bill=await original(db,preview.entries);
    assert.equal(bill.billing_amount_jpy,1980);
    assert.deepEqual(bill.snapshot.credits,[shape(note,1300)]);
    assert.deepEqual((await rows(db,'select amount_jpy,balance_jpy,paid_amount_jpy from domestic_receivables'))[0],
      {amount_jpy:'3280.00',balance_jpy:'1980.00',paid_amount_jpy:'0.00'});
    assert.deepEqual(await rows(db,'select * from domestic_sales'),sales);
    assert.deepEqual(await rows(db,'select * from domestic_sale_lines order by id'),lines);
    assert.equal((await register(db)).original_invoice_no,null);
    await assert.rejects(()=>db.query('select void_domestic_credit($1)',[note.id]),/控除済み/);
    await reopen(db,bill);
    assert.equal(Number((await rows(db,'select balance_jpy from domestic_receivables'))[0].balance_jpy),3280);
    assert.equal((await rows(db,'select reversed_at from domestic_credit_offsets where credit_id=$1',[note.id])).filter(r=>!r.reversed_at).length,0);
    await db.query('select void_domestic_credit($1)',[note.id]);
    await db.query('update domestic_sale_lines set product_name_snapshot=$1 where id=$2',['Corrected',id(2)]);
    assert.equal((await original(db)).billing_amount_jpy,3280);
  }finally{await db.close()}
});

test('applying the migration twice preserves existing credit records and settlements',dbOptions,async()=>{
  const db=await database({preclosing:false});try{
    await original(db);
    const note=await register(db);
    await close(db,sep,3280,0,0,[shape(note,1300)]);
    const tables=['domestic_credit_notes','domestic_credit_offsets','domestic_billing_closings','domestic_receivables'];
    const snapshot=()=>Promise.all(tables.map(table=>rows(db,`select * from ${table} order by id`)));
    const before=await snapshot();
    for(let i=0;i<2;i++)await db.exec(localSql('domestic-credit-preclosing'));
    assert.deepEqual(await snapshot(),before);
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

test('credit entry opens before or after closing and retries without posting sales or payments',async()=>{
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
  assert.equal(toast,'');assert.ok(get('domestic-credit-dialog').open);assert.match(get('credit-source').textContent,/DOM-TEST.*請求締め前/);
  billed=true;await ctx.openDomesticCredit(sale.id);
  assert.ok(get('domestic-credit-dialog').open);assert.match(get('credit-source').textContent,/DOM-TEST.*D-TEST/);
  get('credit-reason').value='Returned product';
  await ctx.saveDomesticCredit();assert.equal(get('credit-message').textContent,'network failed');assert.equal(cleared,false);
  await ctx.saveDomesticCredit();assert.deepEqual(requests[0],requests[1]);
  assert.equal(requests[1].name,'register_domestic_credit');
  assert.deepEqual(Object.keys(requests[1].args).sort(),['p_credit_date','p_id','p_kind','p_lines','p_reason','p_sale_id']);
  assert.match(get('credit-history-rows').innerHTML,/R-TEST.*108円.*控除待ち/);
  assert.match(get('credit-history-rows').innerHTML,/赤伝PDF/);
  assert.equal(cleared,true);
});

test('standalone credit document prints the saved amount, reference dates, rates and issuer before or after closing',()=>{
  const sale={id:id(1),sale_no:'DOM-TEST',sale_date:'2026-08-10',customer_code:'A',customer_name_snapshot:'Customer <A>',status:'confirmed'};
  const note={id:id(20),credit_no:'R-TEST',sale_id:sale.id,original_sale_no:sale.sale_no,original_closing_id:null,original_invoice_no:null,
    customer_code:'A',credit_date:'2026-08-20',kind:'return',reason:'<script>test</script>',base_8_jpy:1000,base_10_jpy:200,
    tax_8_jpy:80,tax_10_jpy:20,gross_jpy:1300,lines:[
      {line_no:2,product_name:'Item 10',tax_rate:10,amount_jpy:200},
      {line_no:1,product_name:'Item 8',tax_rate:8,amount_jpy:1000}
    ]};
  const body=docs.creditNote(note,sale);
  assert.match(body,/適格返還請求書.*2026-08-20.*2026-08-10.*DOM-TEST.*登録番号.*1,300 円/s);
  assert.match(body,/Item 8.*※.*Item 10/s);
  assert.match(body,/8％（軽減税率）.*80円.*10％.*20円/);
  assert.match(body,/Customer &lt;A&gt;.*&lt;script&gt;test/s);
  assert.doesNotMatch(body,/<script>|元の請求書番号|振込先/);
  assert.match(docs.creditNote({...note,original_closing_id:id(5),original_invoice_no:'D-ORIGINAL'},sale),/元の請求書番号.*D-ORIGINAL/);
  assert.throws(()=>docs.creditNote({...note,voided_at:'2026-08-21'},sale),/印刷できる赤伝/);
  assert.throws(()=>docs.creditNote({...note,gross_jpy:1301},sale),/合計金額/);
  assert.throws(()=>docs.creditNote({...note,tax_8_jpy:81},sale),/税率別金額/);
  const invoice={status:'closed',invoice_no:'D-CURRENT',customer_code:'A',customer_name_snapshot:'Customer A',period_from:aug.from,period_to:aug.to,
    carryover_amount_jpy:1500,sales_amount_jpy:0,payment_amount_jpy:0,billing_amount_jpy:200,snapshot:{charges:[],credits:[shape(note,1300)]}};
  assert.match(docs.invoice(invoice,[]),/赤伝控除明細.*R-TEST.*DOM-TEST.*今回ご請求額<\/th><td>200円/s);
  assert.throws(()=>docs.invoice({...invoice,billing_amount_jpy:1500},[]),/一致しません/);
});

test('the PDF action reads the current note for this sale and never prints a voided one',async()=>{
  const html=fs.readFileSync(path.join(__dirname,'..','domestic-sales.html'),'utf8');
  const source=html.slice(html.indexOf('async function printDomesticCredit('),html.indexOf('function openDomesticSaleCorrection('));
  const expectations=[],sale={id:id(1)};
  let closed=0,body='',message='',voided=false;
  const ctx={appBusy:false,isAdmin:()=>true,domesticCreditTarget:{sale},setBusy:value=>ctx.appBusy=value,
    openDomesticPrintWindow:()=>({close(){closed++}}),domesticCreditMessage:value=>message=value,
    friendlyError:error=>error.message,URL,location:{href:'https://example.test/domestic-sales'},
    writeDomesticPrintDocument:(_,name,content)=>{assert.equal(name,'赤伝 R-TEST');body=content},
    DomesticDocuments:{creditNote(note,original){
      assert.equal(original,sale);
      if(note.voided_at)throw new Error('印刷できる赤伝が見つかりません。');
      return 'credit document';
    }},
    supabaseClient:{from(table){
      assert.equal(table,'domestic_credit_notes');
      return{select(){return this},eq(field,value){expectations.push([field,value]);return this},
        async single(){return{data:{credit_no:'R-TEST',voided_at:voided?'2026-08-21':null}}}};
    }}};
  vm.createContext(ctx);vm.runInContext(source,ctx);
  await ctx.printDomesticCredit(id(20));
  assert.deepEqual(expectations,[['id',id(20)],['sale_id',id(1)]]);
  assert.equal(body,'credit document');assert.equal(closed,0);
  voided=true;body='';
  await ctx.printDomesticCredit(id(20));
  assert.equal(body,'');assert.equal(closed,1);assert.match(message,/印刷できる赤伝/);
  assert.equal(ctx.appBusy,false);
});
