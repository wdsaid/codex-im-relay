import test from 'node:test';
import assert from 'node:assert/strict';
import { Store, chunks } from '../src/store.mjs';
import { Relay } from '../src/relay.mjs';
import { dingEvent, dingChannel, feishuEvent, feishuChannel } from '../src/platforms.mjs';

function setup() {
  const store = new Store(':memory:'), calls = [], decisions = [];
  const rpc = {
    async request(method,params) {
      calls.push({method,params});
      if(method==='project/list') return {data:[{id:'p',roots:[{path:'/tmp'}]}],nextCursor:null};
      return {thread:{id:params.threadId || 't1',status:{type:'idle'}}};
    },
    send(msg) { decisions.push(msg); }
  };
  const r = {key:'dd/me',kind:'dm',platform:'dingtalk',name:'测试',users:new Set(['me']),target:'me',cwd:'/tmp',sandbox:'read-only'};
  return {store, calls, decisions, rpc, r, relay:new Relay([r],store,rpc)};
}
const dm = {msgId:'msg1',senderStaffId:'me',conversationType:'1',msgtype:'text',text:{content:' 问题 '}};
const fsData = {sender:{sender_type:'user',sender_id:{open_id:'ou_me'}}, message:{
  message_id:'om1',chat_id:'oc_chat',chat_type:'group',message_type:'text',content:'{"text":"@_bot 看看 @_other"}',
  mentions:[{key:'@_bot',id:{open_id:'ou_bot'}},{key:'@_other',id:{open_id:'ou_other'}}]}};

test('钉钉按员工或群路由，拒绝外部企业和非定向消息', () => {
  assert.deepEqual(dingEvent(dm),{id:'msg1',sender:'me',kind:'dm',target:'me',text:'问题'});
  const group={...dm,conversationType:'2',conversationId:'cid',isInAtList:true};
  assert.equal(dingEvent(group).target,'cid');
  assert.equal(dingEvent({...group,isInAtList:false}),undefined);
  assert.equal(dingEvent({...group,chatbotCorpId:'aa',senderCorpId:'bb'}),undefined);
});

test('飞书群只接对本机器人的提及，保留对其他人的提及', () => {
  assert.equal(feishuEvent(fsData,'ou_bot').text,'看看 @_other');
  assert.equal(feishuEvent(fsData,'ou_unknown'),undefined);
  assert.equal(feishuEvent({...fsData,sender:{sender_type:'app'}},'ou_bot'),undefined);
  assert.equal(feishuEvent({...fsData,message:{...fsData.message,chat_type:'p2p'}}).target,'ou_me');
});

test('授权、会话隔离、重复回调和忙时排队', async () => {
  const {relay,r,store,calls}=setup();
  await relay.bind(r);
  const msg=dingEvent(dm);
  for (const variant of [{...msg,sender:'other'},{...msg,target:'other'}]) relay.receive('dingtalk',variant);
  relay.receive('feishu',msg);
  assert.equal(await relay.pump(r),false);
  relay.receive('dingtalk',msg);relay.receive('dingtalk',msg);
  relay.receive('dingtalk',{...msg,id:'second',text:'下一条'});
  await relay.pump(r);
  assert.equal(await relay.pump(r),false);
  relay.receive('dingtalk',{...msg,id:'status',text:'/status'});
  await relay.pump(r);
  assert.match(store.nextOutput(r.key).body,/正在执行/);
  relay.event({method:'turn/completed',params:{threadId:r.id,turn:{id:'turn1',status:'completed',items:[{type:'agentMessage',text:'回复'}]}}});
  await relay.pump(r);
  assert.deepEqual(calls.filter(x=>x.method==='turn/start').map(x=>x.params.input[0].text),['问题','下一条']);
});

test('终端输出进入绑定聊天，同一轮结束重放只发送一次', async () => {
  const {relay,r,store}=setup();await relay.bind(r);
  relay.event({method:'item/completed',params:{threadId:'foreign',turnId:'t',item:{type:'agentMessage',text:'其他会话'}}});
  relay.event({method:'item/completed',params:{threadId:r.id,turnId:'t',item:{type:'agentMessage',phase:'commentary',text:'过程'}}});
  assert.equal(store.nextOutput(r.key),undefined);
  relay.event({method:'item/completed',params:{threadId:r.id,turnId:'t',item:{type:'agentMessage',phase:'final_answer',text:'终端结果'}}});
  const done={method:'turn/completed',params:{threadId:r.id,turn:{id:'t',status:'completed',items:[]}}};
  relay.event(done);
  const sent=[];await store.deliver(r.key,async body=>sent.push(body));
  relay.event(done);assert.equal(await store.deliver(r.key,async body=>sent.push(body)),false);
  assert.deepEqual(sent,['终端结果']);
});

test('审批编号一次有效，仅绑定私聊可处理；终端完成后旧编号失效', async () => {
  const {relay,r,store,decisions}=setup();await relay.bind(r);
  const approval=id=>relay.event({method:'item/commandExecution/requestApproval',id,params:{threadId:r.id,turnId:'t',command:'pwd'}});
  approval(91);
  const code=store.nextOutput(r.key).body.match(/同意 ([a-f0-9]+)/)[1];
  assert.match(relay.command({...r},'同意 '+code),/失效/);
  assert.match(relay.command(r,'拒绝 '+code),/已提交/);
  assert.deepEqual(decisions,[{id:91,result:{decision:'decline'}}]);
  assert.match(relay.command(r,'同意 '+code),/失效/);
  approval(92);
  relay.event({method:'serverRequest/resolved',params:{threadId:r.id,requestId:92}});
  assert.equal(relay.approvals.size,0);
});

test('分段按 UTF-8 字节数且可无损拼回；发送失败复用同一分段 UUID', async () => {
  const store=new Store(':memory:'), text='机票😀abc'.repeat(1200);
  assert.equal(chunks(text).join(''),text);
  assert.ok(chunks(text).every(s=>Buffer.byteLength(s)<=3500));
  store.queue('a','event',text);
  const first=store.nextOutput('a');
  await store.deliver('a',async()=>{throw Error('timeout')});
  assert.equal(store.nextOutput('a').uuid,first.uuid);
  assert.equal(store.nextOutput('a').attempts,1);
  assert.equal(store.nextOutput('b'),undefined);
});

test('重启续绑原线程，正在提交的指令报告待核对', async () => {
  const {relay,r,store,rpc,calls}=setup();await relay.bind(r);
  relay.receive('dingtalk',dingEvent(dm));store.status(r.key,'msg1','sending');
  const next=new Relay([r],store,rpc);await next.bind(r);
  assert.equal(calls.at(-1).method,'thread/resume');
  assert.match(store.nextOutput(r.key).body,/核对/);
  assert.equal(await next.pump(r),false);
});

test('钉钉出站使用应用机器人单聊和群聊接口，并检查用户级失败',async()=>{
  const requests=[];let fail=false;
  const channel=dingChannel({DINGTALK_CLIENT_ID:'id',DINGTALK_CLIENT_SECRET:'secret'},async(path,body,token)=>{
    requests.push({path,body,token});
    if(path.endsWith('accessToken'))return {accessToken:'token',expireIn:7200};
    return fail?{processQueryKey:'p',invalidStaffIdList:['user']}:{processQueryKey:'p'};
  });
  await channel.send({kind:'dm',target:'user'},'钉钉');await channel.send({kind:'group',target:'cid'},'群');
  assert.equal(requests[1].path,'/v1.0/robot/oToMessages/batchSend');
  assert.deepEqual(requests[1].body.userIds,['user']);
  assert.equal(requests[1].body.msgParam,'{"content":"钉钉"}');
  assert.equal(requests[2].body.openConversationId,'cid');
  fail=true;await assert.rejects(channel.send({kind:'dm',target:'user'},'失败'));
});

test('飞书回传对准会话且携带幂等 UUID',async()=>{
  let args;const api={im:{v1:{message:{async create(opts){args=opts;return {code:0,data:{message_id:'om2'}}}}}}};
  const channel=feishuChannel({FEISHU_APP_ID:'id',FEISHU_APP_SECRET:'secret'},api);
  await channel.send({kind:'group',target:'oc_chat'},'飞书','uuid');
  assert.deepEqual(args,{params:{receive_id_type:'chat_id'},data:{receive_id:'oc_chat',uuid:'uuid',msg_type:'text',content:'{"text":"飞书"}'}});
});

test('钉钉官方 Stream SDK 的 CALLBACK 先落库再 ACK，重投只执行一次',async t=>{
  const {DWClient,TOPIC_ROBOT}=await import('dingtalk-stream');
  const {relay,store,r,calls}=setup();await relay.bind(r);
  let stream,acks=0;
  t.mock.method(DWClient.prototype,'connect',async function(){this.connected=true;stream=this;});
  t.mock.method(DWClient.prototype,'send',(id)=>{
    assert.equal(id,'delivery-id');
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM inbox').get().n,1);
    acks++;
  });
  const channel=dingChannel({DINGTALK_CLIENT_ID:'fixture',DINGTALK_CLIENT_SECRET:'fixture'});
  await channel.start(msg=>relay.receive('dingtalk',msg));
  const frame=JSON.stringify({type:'CALLBACK',headers:{topic:TOPIC_ROBOT,messageId:'delivery-id'},data:JSON.stringify(dm)});
  stream.onDownStream(frame);stream.onDownStream(frame);
  await relay.pump(r);
  assert.equal(acks,2);
  assert.equal(calls.filter(c=>c.method==='turn/start').length,1);
});

test('飞书官方分发器解包 v2 长连接事件并路由到登记群',async t=>{
  const {WSClient}=await import('@larksuiteoapi/node-sdk');
  let dispatcher;
  t.mock.method(WSClient.prototype,'start',async opts=>{dispatcher=opts.eventDispatcher;});
  const {relay,r,calls}=setup();
  Object.assign(r,{platform:'feishu',target:'oc_chat',kind:'group',users:new Set(['ou_me'])});
  await relay.bind(r);
  const channel=feishuChannel({FEISHU_APP_ID:'fixture',FEISHU_APP_SECRET:'fixture',FEISHU_BOT_OPEN_ID:'ou_bot'});
  await channel.start(msg=>relay.receive('feishu',msg));
  await dispatcher.invoke({schema:'2.0',header:{event_type:'im.message.receive_v1'},event:fsData},{needCheck:false});
  await relay.pump(r);
  assert.equal(calls.at(-1).params.input[0].text,'看看 @_other');
});

test('服务重启时报告历史中遗留的未完成轮次',async()=>{
  const {relay,r,store,rpc}=setup();await relay.bind(r);
  relay.event({method:'turn/started',params:{threadId:r.id,turn:{id:'lost'}}});
  rpc.request=async method=>method==='thread/turns/list' ?
    {data:[{id:'lost',status:'inProgress'}],nextCursor:null} : {thread:{id:r.id,status:{type:'idle'}}};
  await new Relay([r],store,rpc).bind(r);
  assert.equal(store.nextOutput(r.key).body,'本轮已中断。');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM turns').get().n,0);
});

test('手机新建托管会话会启动首轮并复用同一聊天',async()=>{
  const {r,relay,store,calls}=setup();
  Object.assign(r,{kind:'group',managedTitle:'手机会话',owner:'me'});
  await relay.bind(r);await relay.pump(r);await relay.bind(r);
  const start=calls.find(c=>c.method==='thread/start');
  assert.equal(start.params.threadSource,'user');assert.equal(start.params.projectId,'p');
  assert.equal(calls.filter(c=>c.method==='turn/start').length,1);
  assert.equal(store.db.prepare("SELECT count(*) n FROM inbox WHERE msg LIKE 'group-start:%'").get().n,1);
});

test('托管项目未找到或目录匹配到多个项目时不会建无归属会话',async()=>{
  for(const ids of [[],['p1','p2']]) {
    const {r,relay,rpc,calls}=setup();
    r.managedTitle='同名项目';
    const original=rpc.request.bind(rpc);
    rpc.request=(method,params)=>method==='project/list'
      ? {data:ids.map(id=>({id,roots:[{path:r.cwd}]})),nextCursor:null}
      : original(method,params);
    await assert.rejects(relay.bind(r),/无法唯一匹配/);
    assert.equal(calls.some(c=>c.method==='thread/start'),false);
  }
});
