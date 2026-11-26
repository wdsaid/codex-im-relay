import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { DingGroups } from '../src/dingtalk-groups.mjs';
import { Store } from '../src/store.mjs';
import { dingChannel } from '../src/platforms.mjs';

function fixture(t) {
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  const cwd=realpathSync('.');
  const env={DINGTALK_CLIENT_ID:'test',DINGTALK_CLIENT_SECRET:'fixture'};
  const settings={owner:'owner',templateId:'group-template',projects:[cwd]};
  const group=()=>new DingGroups(store,env,settings,[]);
  const thread=()=>({id:randomUUID(),name:'同名聊天',preview:'测试首条消息',cwd,source:'vscode',createdAt:Math.floor(Date.now()/1000)+2});
  return {store,cwd,env,settings,group,thread};
}

test('两个同名桌面聊天独立配群，只有本人可配对，重放及重启不能改绑',t=>{
  const f=fixture(t), groups=f.group(), a=f.thread(), b=f.thread();
  const cmd=(code,sender,target)=>groups.pair({kind:'group',text:'绑定 '+code,sender,target});
  const x=groups.enroll(a,'pair'), y=groups.enroll(b,'pair');
  cmd(x.code,'other','G0');
  assert.equal(groups.ready().length,0);
  cmd(x.code,'owner','G1'); cmd(x.code,'owner','G2');
  cmd(y.code,'owner','G1'); cmd(y.code,'owner','G2');
  const restarted=f.group();
  assert.equal(restarted.row(a.id).target,'G1');
  assert.equal(restarted.enroll(b,'auto').target,'G2');
  assert.notEqual(groups.route(groups.row(a.id)).key,groups.route(groups.row(b.id)).key);
  assert.deepEqual([...groups.route(groups.row(a.id)).users],['owner']);
});

test('选择项目后只自动接入新桌面聊天，两个聊天各建一群且重复扫描重启复用',async t=>{
  const f=fixture(t),groups=f.group(),a=f.thread(),b=f.thread(),old={...f.thread(),createdAt:1};
  let calls=0;
  const rpc={request:async(method,params)=>{
    assert.equal(method,'thread/list'); assert.equal(params.cwd,f.cwd);
    return {data:[a,b,{...f.thread(),source:'exec'},old],nextCursor:null};
  }};
  const create=async(row,settings)=>{calls++; assert.equal(settings.owner,'owner'); return 'cid'+row.thread};
  groups.configureProjects();await groups.discover(rpc);
  await groups.provision(create);await groups.provision(create);
  const again=f.group();again.configureProjects();await again.discover(rpc);await again.provision(create);
  assert.equal(again.ready().length,2);assert.equal(calls,2);assert.equal(again.row(old.id),undefined);
});

test('创建请求超时重试使用同一业务 UUID，回包失败不会形成绑定',async t=>{
  const f=fixture(t),groups=f.group(),a=f.thread(), seen=[];
  groups.enroll(a,'auto');
  const oldFetch=globalThis.fetch;
  t.after(()=>{globalThis.fetch=oldFetch});
  globalThis.fetch=async(url,init)=>{
    assert.equal(url.origin,'https://oapi.dingtalk.com');
    const payload=JSON.parse(init.body);seen.push(payload.uuid);
    assert.equal(payload.owner_user_id,'owner'); assert.equal(payload.template_id,'group-template');
    assert.equal(payload.user_ids,undefined);
    if(seen.length===1) throw Error('simulated disconnect');
    return Response.json({errcode:0,result:{open_conversation_id:'only-group'}});
  };
  const ch=dingChannel(f.env,async()=>({accessToken:'fixture',expireIn:7200}));
  await groups.provision(ch.createGroup);
  assert.equal(groups.ready().length,0);
  f.store.db.prepare('UPDATE ding_groups SET due=0').run();
  await groups.provision(ch.createGroup);
  assert.deepEqual(seen,[a.id,a.id]);assert.equal(groups.row(a.id).target,'only-group');
});

test('普通群先保存真实群号再邀请机器人，重启重试不会新建第二个群',async t=>{
  const f=fixture(t), a=f.thread(); delete f.settings.templateId;
  const groups=f.group(); groups.enroll(a,'auto');
  let creates=0, installs=0;
  const channel={
    async createPrivateGroup(row,owner,beforeSubmit) {assert.equal(owner,'owner');beforeSubmit();creates++;return {room:'cid-1',chatid:'chat-1'};},
    async installGroupBot(id) {assert.equal(id,'cid-1');if(++installs===1) throw Error('temporary');}
  };
  await groups.provision(null,channel);assert.equal(groups.ready().length,0);
  f.store.db.exec('UPDATE ding_groups SET due=0');
  await f.group().provision(null,channel);
  assert.equal(groups.row(a.id).target,'cid-1'); assert.equal(creates,1);assert.equal(installs,2);
});

test('普通群丢失建群回执时暂停，支持本人通过原群配对恢复',async t=>{
  const f=fixture(t),a=f.thread();delete f.settings.templateId;
  const groups=f.group();groups.enroll(a,'auto');let attempts=0;
  const channel={async createPrivateGroup(row,owner,beforeSubmit){beforeSubmit();attempts++;throw Error('disconnect')}};
  await groups.provision(null,channel);f.store.db.exec('UPDATE ding_groups SET due=0');
  await f.group().provision(null,channel);assert.equal(attempts,1);
  const pair=groups.enroll(a,'pair');
  groups.pair({kind:'group',sender:'owner',target:'confirmed-group',text:'绑定 '+pair.code});
  assert.equal(groups.row(a.id).target,'confirmed-group');
});

test('普通群只指定本人，向同一群安装本应用机器人，并核对业务回执',async t=>{
  const f=fixture(t), row=f.thread(), calls=[];
  const ch=dingChannel(f.env,async()=>({accessToken:'fixture'}));
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original});
  globalThis.fetch=async(url,init)=>{
    calls.push(String(url).split('?')[0]);
    if(calls.length===1) {
      const body=JSON.parse(init.body);
      assert.equal(body.owner,'owner');assert.deepEqual(body.useridlist,['owner']);
      return Response.json({errcode:0,openConversationId:'test-room',chatid:'chat-1'});
    }
    assert.equal(init.body.get('chatbot_id'),'test');
    assert.equal(init.body.get('open_conversation_id'),'test-room');
    return Response.json({dingtalk_corp_chatbot_addchatbotinstance_response:{result:{success:calls.length===3}}});
  };
  let submitted=false;
  const target=await ch.createPrivateGroup(row,'owner',()=>{submitted=true});
  assert.equal(submitted,true);
  await assert.rejects(ch.installGroupBot(target.room),/未确认/);
  await ch.installGroupBot(target.room);
  assert.deepEqual(calls,['https://oapi.dingtalk.com/chat/create','https://eco.taobao.com/router/rest','https://eco.taobao.com/router/rest']);
});

test('归档两分钟只解散有建群回执的桌面专用群，恢复归档重新计时，恢复后可建新群',async t=>{
  const {GroupRetirement}=await import('../src/dingtalk-retirement.mjs');
  const f=fixture(t),g=f.group(),job=new GroupRetirement(g);
  const auto=f.thread(),paired=f.thread(),missing=f.thread();
  g.enroll(auto,'project');g.enroll(missing,'auto');
  g.pair({kind:'group',text:'绑定 '+g.enroll(paired,'pair').code,sender:'owner',target:'existing'});
  for(const thread of [auto,missing]) await g.provision(async row=>'cid'+row.thread,{});
  g.db.prepare('DELETE FROM ding_room_creation WHERE thread=?').run(missing.id);
  const since=Date.now()+10000;
  let archive=since;
  const clock={get:()=>archive},calls=[],prepare=async row=>async()=>{calls.push(row.target);};
  await job.scan(clock,prepare,undefined,since+119999);assert.deepEqual(calls,[]);
  archive=null;await job.scan(clock,prepare,undefined,since+150000);
  archive=since+140000;await job.scan(clock,prepare,undefined,since+200000);assert.deepEqual(calls,[]);
  await job.scan(clock,async()=>{archive=null;return ()=>{throw Error('已经取消归档');};},undefined,since+300000);
  archive=since+310000;
  await job.scan(clock,prepare,undefined,archive+122000);
  await new GroupRetirement(g).scan(clock,prepare,undefined,archive+123000);
  assert.deepEqual(calls,['cid'+auto.id]);assert.equal(g.ready().length,2);
  archive=null;await job.scan(clock,prepare);assert.equal(g.row(auto.id).target,null);
  await g.provision(async row=>'cid'+row.thread,{});
  assert.notEqual(g.row(auto.id).target,calls[0]);assert.ok(g.row(auto.id).target);
});

test('解散回执丢失时不重放写操作',async t=>{
  const {GroupRetirement}=await import('../src/dingtalk-retirement.mjs');
  const f=fixture(t),g=f.group(),a=f.thread();g.enroll(a,'auto');
  await g.provision(async()=>'own-room',{});
  const when=Date.now()+1000,clock={get:()=>when};let n=0;
  const run=()=>new GroupRetirement(g).scan(clock,async()=>async()=>{n++;throw Error('timeout');},undefined,when+130000);
  await run();await run();assert.equal(n,1);
});

test('解散回执须明确确认，预检、业务拒绝和空回包均不算成功',async()=>{
  const {dismissalAccepted}=await import('../src/dingtalk-retirement.mjs');
  for(const r of [{ok:true,data:{success:false}},{success:true,dry_run:true},{executed:false},{errcode:403},{},null])
    assert.equal(dismissalAccepted(r),false);
  for(const r of [{success:true},{data:{success:true}},{result:true}])assert.equal(dismissalAccepted(r),true);
});

test('钉钉明确拒绝解散权限后可重试，其他命令和断线仍保留现场',async()=>{
  const {dismissalPolicyDenied}=await import('../src/dingtalk-retirement.mjs');
  const rejection={success:false,code:'PAT_ORG_POLICY_DENIED',
    data:{reasonCode:'COMMAND_INACTIVE',scope:'chat.group:create',toolName:'dismiss_group'}};
  assert.equal(dismissalPolicyDenied('native diagnostic\n'+JSON.stringify(rejection)+'\n'),true);
  assert.equal(dismissalPolicyDenied(JSON.stringify({...rejection,data:{...rejection.data,toolName:'create_group'}})),false);
  assert.equal(dismissalPolicyDenied('connection reset'),false);
});

test('群主成功解散后 DWS 的 result 只包含重试提示',async()=>{
  const {dismissalAccepted}=await import('../src/dingtalk-retirement.mjs');
  const receipt={arguments:[],errorCode:null,errorMsg:null,result:{friendlyHint:'',retryable:false},success:true};
  assert.equal(dismissalAccepted(receipt),true);
  for(const change of [{success:false},{errorCode:'DENIED'},{errorMsg:'操作失败'},
    {result:{...receipt.result,success:false}},{result:{retryable:true,friendlyHint:'请重试'}}]) {
    assert.equal(dismissalAccepted({...receipt,...change}),false);
  }
});

test('群名跟随桌面改名，重启保留同步回执，手动配对和固定绑定不改名',async t=>{
  const f=fixture(t),g=f.group(),a=f.thread(),manual=f.thread();g.settings.templateId=undefined;
  g.enroll(a,'auto');g.pair({kind:'group',sender:'owner',target:'manual-room',text:'绑定 '+g.enroll(manual,'pair').code});
  await g.provision(null,{createPrivateGroup:async(row,owner,before)=>{before();return {room:'new-room',chatid:'chat-id'};},installGroupBot:async()=>{}});
  const routes=g.ready().map(row=>({...g.route(row),id:row.thread})),route=routes.find(r=>r.id===a.id),key=route.key;
  const calls=[],rpc={request:async()=>({thread:{...a,name:'新的会话名'}})},channel={renameGroup:async(...args)=>calls.push(args)};
  await g.syncTitles(routes,rpc,channel);await f.group().syncTitles(routes,rpc,channel);
  assert.equal(calls.length,1);assert.deepEqual(calls[0],['new-room',route.name,'chat-id']);
  assert.match(route.name,/ · 新的会话名$/);assert.equal(g.route(g.row(a.id)).key,key);
});

test('群跳转使用本企业和已登记的 chatid，发现桌面聊天时跳过托管线程',async t=>{
  const f=fixture(t),g=f.group(),a=f.thread();
  g.settings.corpId='corp+A';
  g.db.prepare('INSERT INTO ding_room_address VALUES(?,?,?)').run(g.scope,'cid-known','chat-test');
  const route={appId:f.env.DINGTALK_CLIENT_ID,kind:'group',platform:'dingtalk',target:'cid-known'};
  const url=new URL(g.conversationLink(route));
  assert.equal(url.origin,'https://applink.dingtalk.com');assert.equal(url.pathname,'/page/conversation');
  assert.equal(url.searchParams.get('corpId'),'corp+A');assert.equal(url.searchParams.get('chatId'),'chat-test');
  assert.equal(g.conversationLink({...route,target:'other'}),undefined);
  assert.equal(g.conversationLink({...route,appId:'other'}),undefined);
  g.db.prepare('INSERT INTO threads(k,id) VALUES(?,?)').run('managed',a.id);
  g.configureProjects();await g.discover({request:async()=>({data:[a],nextCursor:null})});
  assert.equal(g.row(a.id),undefined);
});

test('后台接单聊天与原测试群隔离，原有绑定记录保留',async t=>{
  const f=fixture(t),g=f.group(),desk=f.thread();
  g.enroll(desk,'auto');
  await g.provision(async()=> 'old-test-room');
  f.settings.dispatcherThreadId=desk.id;
  assert.deepEqual(g.ready(),[]);
  assert.equal(g.row(desk.id).target,'old-test-room');
  assert.throws(()=>g.enroll(desk,'pair'),/后台接单/);
});

test('只接受群主本人私聊的接单授权，重启复用同一次授权',async t=>{
  const {readCommand}=await import('../src/commands.mjs');
  const f=fixture(t),groups=f.group(),desk=f.thread();
  groups.enroll(desk,'project');
  f.settings.dispatcherCandidateThreadId=desk.id;
  const oldRoute={desktopThreadId:desk.id},routes=[oldRoute],relay={groups,routes};
  const command='启用自动新建 '+desk.id.slice(0,8);
  const dm={kind:'dm',platform:'dingtalk',target:'owner'};
  assert.match(groups.setupNotice(),/停止该测试群的转发/);
  await readCommand(relay,{...dm,kind:'group'},command,'owner');
  await readCommand(relay,dm,command,'other');
  await readCommand(relay,dm,'启用自动新建 wrong','owner');
  assert.equal(f.settings.dispatcherThreadId,undefined);
  assert.match(await readCommand(relay,dm,command,'owner'),/已启用/);
  assert.equal(oldRoute.retired,true);
  assert.equal(routes.length,0);
  delete f.settings.dispatcherThreadId;
  assert.equal(f.group().settings.dispatcherThreadId,desk.id);
});
