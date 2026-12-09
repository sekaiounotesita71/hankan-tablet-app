(function(root,factory){
  if(typeof module==="object"&&module.exports)module.exports=factory();
  else root.DomesticCredits=factory();
})(typeof globalThis==="object"?globalThis:this,function(){
  function plan(notes,offsets,range,capacity){
    const used=new Map();
    let prior=0,available=Math.max(0,capacity),pending=0;
    for(const row of offsets){
      if(row.reversed_at||row.applied_date>=range.from)continue;
      const amount=Number(row.amount_jpy);
      prior+=amount;
      used.set(row.credit_id,(used.get(row.credit_id)||0)+amount);
    }
    const entries=[];
    const eligible=notes.filter(row=>!row.voided_at&&row.eligible_from<=range.to)
      .sort((a,b)=>a.credit_date.localeCompare(b.credit_date)||a.id.localeCompare(b.id));
    for(const row of eligible){
      const remaining=Number(row.gross_jpy)-(used.get(row.id)||0);
      const amount=Math.min(available,remaining);
      if(amount>0){
        entries.push({credit_id:row.id,credit_no:row.credit_no,kind:row.kind,credit_date:row.credit_date,
          original_sale_no:row.original_sale_no,original_invoice_no:row.original_invoice_no,
          gross_jpy:Number(row.gross_jpy),amount_jpy:amount});
        available-=amount;
      }
      pending+=remaining-amount;
    }
    return{prior,entries,pending,applied:Math.max(0,capacity)-available};
  }
  return{plan};
});
