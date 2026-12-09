const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const html=fs.readFileSync(path.join(__dirname,'..','order-entry-beta.html'),'utf8');
const section=(start,end)=>html.slice(html.indexOf(start),html.indexOf(end,html.indexOf(start)+start.length));
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done});return{promise,resolve}};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const session=id=>({data:{session:id?{user:{id}}:null}});

function fixture(){
  const nodes=new Map(),timers=new Map(),reads=[],followups=[];
  const node=id=>{if(!nodes.has(id))nodes.set(id,{textContent:'',innerHTML:'',className:''});return nodes.get(id)};
  let notify,locked=false,nextTimer=0;
  const state={visible:true,active:true,range:'2026-12',auth:()=>Promise.resolve(session('A')),receipts:()=>[],renders:0};
  const client={auth:{
    onAuthStateChange(fn){notify=fn},
    getSession(){assert.equal(locked,false);reads.push('session');return state.auth()}
  }};
  const followup=name=>()=>{assert.equal(locked,false);followups.push(name)};
  const ctx={
    currentUser:null,currentUserRole:'user',dbReady:false,supabaseClient:null,orderAuthRevision:0,orderSessionFlight:null,
    purchaseReferenceFlight:null,purchaseReferenceNeedsRetry:false,purchaseReceipts:[],authPasswordSetupMode:false,appBusy:false,
    SUPABASE_URL:'https://example.invalid',SUPABASE_ANON_KEY:'test',AbortController,
    window:{supabase:{createClient:()=>client}},
    document:{getElementById:node,querySelector:()=>state.active?{}:null,get visibilityState(){return state.visible?'visible':'hidden'}},
    setTimeout:(fn,ms)=>{timers.set(++nextTimer,{fn,ms});return nextTimer},clearTimeout:id=>timers.delete(id),
    setLoginState:message=>node('login-state').textContent=message,authErrorText:error=>error.message,updateAuthStatus(){},setDbStatus(){},
    loadCurrentUserRole:followup('role'),renderReportFilterCount:followup('report'),loadDbData:followup('preload'),authCallbackType:()=>false,
    purchaseRefResetPage(){},renderPurchaseReceipts(){state.renders++},
    purchaseRefDatabaseRange:()=>({ranges:[{from:state.range}],label:state.range}),
    purchaseRefReadReceipts:async(_client,range,signal)=>{reads.push('list');return state.receipts(range,signal)},
    salesRefReadChunks:async()=>[],applyPurchaseLineCostScope(){},sitePartnerDbError:error=>error.message,esc:String,
    alert(){assert.fail('Purchase reference opened a blocking browser alert')}
  };
  vm.createContext(ctx);
  vm.runInContext(section('function applyOrderEntryAuthUser(','async function signInSupabase('),ctx);
  vm.runInContext(section('function resetPurchaseReferenceSession(','function purchaseReceiptCardHtml('),ctx);
  ctx.initSupabase();
  const fire=(event,id)=>{locked=true;try{return notify(event,session(id).data.session)}finally{locked=false}};
  const flush=ms=>{for(const [id,timer] of [...timers])if(timer.ms===ms){timers.delete(id);timer.fn()}};
  return {ctx,state,reads,node,followups,fire,flush};
}

test('direct purchase link waits for restored session, not order/master preload',async()=>{
  const f=fixture(),restore=deferred();
  f.state.auth=()=>restore.promise;
  const load=f.ctx.loadPurchaseReceipts();
  const anotherSessionCaller=f.ctx.ensureCurrentUser();
  await f.ctx.loadPurchaseReceipts();
  assert.match(f.node('purchase-state').textContent,/ログイン状態を確認/);
  assert.deepEqual(f.reads,['session']);
  restore.resolve(session('A'));
  await Promise.all([load,anotherSessionCaller]);
  assert.deepEqual(f.reads,['session','list']);
  assert.equal(f.ctx.dbReady,false);
  assert.match(f.node('purchase-state').textContent,/0伝票/);
});

test('auth subscriber schedules all follow-ups after the Supabase notification lock',async()=>{
  const f=fixture();
  for(const event of ['INITIAL_SESSION','SIGNED_IN','TOKEN_REFRESHED']){
    const previous=f.followups.length;
    assert.equal(f.fire(event,'A'),undefined);
    assert.equal(f.followups.length,previous);
    f.flush(0);
    assert.deepEqual(f.followups.slice(previous),['role','report','preload']);
  }
  f.fire('PASSWORD_RECOVERY','A');
  await f.ctx.loadPurchaseReceipts();
  assert.equal(f.ctx.authPasswordSetupMode,true);
  assert.deepEqual(f.reads,[]);
});

test('mobile auth timeout preserves signed-in user and resumes the active purchase tab',async()=>{
  const f=fixture();
  f.fire('INITIAL_SESSION','A');f.flush(0);
  f.state.auth=()=>new Promise(()=>{});
  const pending=f.ctx.loadPurchaseReceipts();await tick();f.flush(12000);await pending;
  assert.equal(f.ctx.currentUser.id,'A');
  assert.equal(f.ctx.purchaseReferenceFlight,null);
  assert.match(f.node('purchase-receipt-list').innerHTML,/再読込/);
  f.state.auth=()=>Promise.resolve(session('A'));
  f.state.visible=false;f.ctx.resumePurchaseReference();assert.equal(f.ctx.purchaseReferenceFlight,null);
  f.state.visible=true;f.ctx.resumePurchaseReference();f.ctx.resumePurchaseReference();await tick();
  assert.deepEqual(f.reads,['session','session','list']);
  assert.match(f.node('purchase-state').textContent,/読み込みました/);
});

test('a hung data read times out, aborts, and can be retried without losing filters',async()=>{
  const f=fixture();let issued;
  f.state.receipts=(_range,signal)=>{issued=signal;return new Promise(()=>{})};
  const load=f.ctx.loadPurchaseReceipts();await tick();
  f.flush(60000);await load;
  assert.equal(issued.aborted,true);
  assert.match(f.node('purchase-receipt-list').innerHTML,/期間を絞るか、再読込/);
  f.state.receipts=()=>[{id:'new'}];
  await f.ctx.loadPurchaseReceipts();
  assert.equal(f.state.range,'2026-12');assert.equal(f.ctx.purchaseReceipts[0].id,'new');
});

test('a late response cannot overwrite a new date range or publish after sign-out',async()=>{
  const f=fixture(),old=deferred(),onLogout=deferred();
  f.state.receipts=range=>range.label==='2026-11'?old.promise:[{id:'new'}];
  f.state.range='2026-11';
  const first=f.ctx.loadPurchaseReceipts();await tick();
  f.state.range='2026-12';await f.ctx.loadPurchaseReceipts();
  old.resolve([{id:'old'}]);await first;
  assert.equal(f.ctx.purchaseReceipts[0].id,'new');
  f.state.receipts=()=>onLogout.promise;
  const finishing=f.ctx.loadPurchaseReceipts();await tick();
  f.fire('SIGNED_OUT',null);onLogout.resolve([{id:'private'}]);await finishing;
  assert.equal(f.ctx.purchaseReceipts.length,0);
  assert.equal(f.ctx.currentUser,null);
  assert.equal(f.state.renders,1);
});

test('real sign-out waits for explicit sign-in and then loads only the active view',async()=>{
  const f=fixture();f.state.auth=()=>Promise.resolve(session(null));
  await f.ctx.loadPurchaseReceipts();
  assert.match(f.node('purchase-state').textContent,/ログイン後/);
  assert.deepEqual(f.reads,['session']);
  f.state.auth=()=>Promise.resolve(session('A'));
  f.fire('SIGNED_IN','A');f.flush(0);await tick();
  assert.deepEqual(f.reads,['session','session','list']);
  assert.match(f.node('purchase-state').textContent,/読み込みました/);
});
