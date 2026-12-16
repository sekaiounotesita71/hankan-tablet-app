const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");
const docs = require("../domestic-documents.js");

const root = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(root, "domestic-sales.html"), "utf8");
const sql = fs.readFileSync(path.join(root, "domestic-billing-closing-migration.sql"), "utf8");

const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
  .map((match) => match[1])
  .filter((script) => script.trim());
scripts.forEach((script, index) => new vm.Script(script, { filename: `domestic-inline-${index}.js` }));

assert.match(html, /onclick="printDomesticDeliveryNote\('\$\{row\.id\}'\)">納品書/);
assert.match(html, /id="close-billing-button"/);
assert.match(html, /締め確定・請求書/);
assert.match(html, /function printDomesticInvoice\(/);
assert.match(html, /function renderDomesticClosingHistory\(/);
assert.match(html, /月2回締め（15日・末日）/);
assert.match(html, /domesticMonthDay\(month,days\[cycleIndex\+1\]\)/);

assert.match(sql, /create table if not exists public\.domestic_billing_closings/);
assert.match(sql, /create or replace function public\.close_domestic_billing_period/);
assert.match(sql, /create or replace function public\.reopen_domestic_billing_period/);
assert.match(sql, /extract\(day from p_sale_date\)::integer <= 15/);
assert.match(sql, /return \(sale_month \+ interval '1 month'\)::date \+ 14/);
assert.match(sql, /extract\(day from p_sale_date\)::integer <= 10/);
assert.match(sql, /daterange\(closing\.period_from,closing\.period_to,'\[\]'\)/);
assert.match(sql, /Domestic 15-day first-cycle due date check failed/);

test("delivery notes and invoice attachments share carton order without changing their columns or totals", async () => {
  const lines = [
    {id:"a",line_no:1,product_name_snapshot:"BOX-TEN",quantity:1.13,unit_price_jpy:3050,net_amount_jpy:3447,source_sales_record_id:"source-a"},
    {id:"b",line_no:2,product_name_snapshot:"BOX-TWO-FIRST",quantity:1,unit_price_jpy:100,net_amount_jpy:100,delivery_carton_no:"JNX/No,Y2",source_sales_record_id:"source-b"},
    {id:"c",line_no:3,product_name_snapshot:"NO-CASE",quantity:1,unit_price_jpy:300,net_amount_jpy:300},
    {id:"d",line_no:4,product_name_snapshot:"BOX-TWO-SECOND",quantity:1,unit_price_jpy:100,net_amount_jpy:100,source_sales_record_id:"source-d"}
  ].map(line=>Object.freeze({...line,tax_rate:8,unit:"Kg"}));
  const sale=Object.freeze({
    id:"sale-1",sale_no:"D1",sale_date:"2026-11-24",status:"confirmed",customer_code:"168",customer_name_snapshot:"テスト得意先",
    source_session_id:"session-1",source_importer_code:"10",lines:Object.freeze(lines),
    product_subtotal_8_jpy:3947,product_subtotal_10_jpy:0,shipping_amount_jpy:600,
    tax_8_jpy:315,tax_10_jpy:60,total_net_jpy:4547,tax_total_jpy:375,total_amount_jpy:4922
  });
  const start=html.indexOf("function domesticDeliveryNeedsSourceCase("),end=html.indexOf("function renderCustomerList(",start);
  assert.ok(start>=0&&end>start);
  const closing={
    status:"closed",invoice_no:"INV1",period_from:"2026-11-01",period_to:"2026-11-30",
    customer_code:sale.customer_code,customer_name_snapshot:sale.customer_name_snapshot,
    carryover_amount_jpy:0,sales_amount_jpy:sale.total_amount_jpy,payment_amount_jpy:0,billing_amount_jpy:sale.total_amount_jpy,
    snapshot:{document_version:1,document_sales:[sale],document_issuer:docs.issuer,document_customer:{},
      charges:[{sale_id:sale.id,invoice_date:sale.sale_date,amount_jpy:sale.total_amount_jpy}]}
  };
  const actions=[];
  const query={select(fields){actions.push(fields);return this},in(field,ids){actions.push([field,...ids]);return this},
    eq(field,id){actions.push([field,id]);return this},order(field){actions.push(field);return this}};
  let result;
  const context={
    DomesticDocuments:docs,customers:[],URL,location:{href:"https://example.test/domestic-sales"},
    openDomesticPrintWindow:()=>({close(){assert.fail("print should succeed")}}),domesticSaleForDocument:async()=>sale,
    supabaseClient:{from(table){
      if(table==="domestic_billing_closings")return {select(){return this},eq(){return this},async single(){return {data:closing}}};
      assert.equal(table,"sales_records");return query;
    }},fetchPaged:async build=>{
      assert.equal(build(),query);
      return [{id:"source-a",box_no:"１０"},{id:"source-d",box_no:"2"}];
    },writeDomesticPrintDocument:(_window,_title,body)=>{result=body},showToast:message=>assert.fail(message)
  };
  vm.runInNewContext(html.slice(start,end),context);
  await context.printDomesticDeliveryNote(sale.id);
  assert.deepEqual(JSON.parse(JSON.stringify(actions)),["id,box_no",["id","source-a","source-d"],["session_id","session-1"],["importer_code","10"],"id"]);
  const printedOrder=body=>[...body.matchAll(/\b(BOX-(?:TWO-FIRST|TWO-SECOND|TEN)|NO-CASE)\b/g)].map(m=>m[0]);
  assert.deepEqual(printedOrder(result),["BOX-TWO-FIRST","BOX-TWO-SECOND","BOX-TEN","NO-CASE"]);
  assert.deepEqual(printedOrder(docs.delivery(sale)),["BOX-TEN","BOX-TWO-FIRST","NO-CASE","BOX-TWO-SECOND"]);
  assert.match(result,/<th>備考<\/th>/);
  assert.doesNotMatch(result,/NET重量/);
  const bodyRows=[...result.match(/<tbody>(.*?)<\/tbody>/s)[1].matchAll(/<tr>(.*?)<\/tr>/gs)].map(row=>row[1]);
  assert.deepEqual(bodyRows.map(row=>row.match(/<td>([^<>]*)<\/td>$/)?.[1]),["JNX/No,Y2","2","１０","",""]);
  assert.deepEqual(bodyRows.map(row=>[...row.matchAll(/<td[ >]/g)].length),[9,9,9,9,9]);
  assert.doesNotMatch(docs.delivery(sale),/<th>備考<\/th>/);
  assert.doesNotMatch(docs.delivery(sale,{},{invoiceNo:"INV1",caseNumbers:new Map([["a","10"]])}),/<th>備考<\/th>/);
  assert.match(docs.delivery(sale,{},{caseNumbers:new Map([["a","<box>&01"]])}),/&lt;box&gt;&amp;01/);
  assert.match(result,/<td class="num">3,447<\/td>/);
  assert.match(result,/税込合計<\/th><td>4,922円/);
  const deliveryOrder=printedOrder(result);
  actions.length=0;
  await context.printDomesticInvoice("closing-1");
  assert.deepEqual(printedOrder(result),deliveryOrder);
  assert.match(result,/納品明細書/);
  assert.doesNotMatch(result,/<th>備考<\/th>/);
  assert.match(result,/税込合計<\/th><td>4,922円/);
  assert.deepEqual(JSON.parse(JSON.stringify(actions)),["id,box_no",["id","source-a","source-d"],["session_id","session-1"],["importer_code","10"],"id"]);

  closing.snapshot.document_sales=await context.domesticDocumentSalesWithCaseNumbers([sale]);
  assert.equal(closing.snapshot.document_sales[0].lines[0].document_case_number,"１０");
  assert.equal(closing.snapshot.document_sales[0].lines[3].document_case_number,"2");
  actions.length=0;
  await context.printDomesticInvoice("closing-1");
  assert.deepEqual(printedOrder(result),deliveryOrder);
  assert.equal(actions.length,0,"reprints must use the frozen case values");
  assert.equal(sale.lines[0].document_case_number,undefined);
  assert.deepEqual(lines.map(line=>line.line_no),[1,2,3,4]);
  actions.length=0;
  const manual=await context.domesticDeliveryCaseNumbers({lines:[{id:"manual"}]});
  assert.equal(manual.get("manual"),"");
  assert.equal(actions.length,0);
});

console.log("Domestic billing and document tests passed");
