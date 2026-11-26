import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Relay } from '../src/relay.mjs';
import { commandCardReply } from '../src/dingtalk-cards.mjs';

function fixture(desktop) {
  const store=new Store(':memory:');
  const r={sandbox:'workspace-write',id:'thread',key:'key',platform:'dingtalk',kind:'group',target:'room',owner:'owner',users:new Set(['owner']),...(desktop?{desktopThreadId:'thread'}:{})};
  const calls=[],patches=[];
  const catalog=[{model:'test',displayName:'Test',defaultReasoningEffort:'low',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'high'}],serviceTiers:[{id:'priority'}]}];
  const rpc={request:async(m,p)=>{
    calls.push([m,p]);
    if(m==='config/read')return {config:{features:{guardian_approval:true}}};
    if(m==='configRequirements/read')return {requirements:null};
    if(m==='permissionProfile/list') return {data:[':workspace',':read-only',':danger-full-access',':blocked'].map(id=>({id,allowed:id!==':blocked'}))};
    if(m==='model/list')return {data:catalog};
    if(m==='thread/read')return {thread:{model:'test',reasoningEffort:'low'}};
    return {};
  }};
  const relay=new Relay([r],store,rpc);
  relay.groups={settings:{owner:'owner'}};
  relay.applyDesktopSettings=async(id,patch)=>{assert.equal(id,'thread');patches.push(patch);};
  return {store,r,relay,calls,patches};
}

test('桌面群主用同一张卡切换三项、关闭闪电，重复投递只生效一次',async()=>{
  const {store,r,relay,patches}=fixture(true);
  relay.record(r,{id:'open',sender:'owner',text:'设置'});
  await relay.pump(r);
  const first=store.nextOutput(r.key), view=JSON.parse(first.presentation);
  assert.equal(view.action,'settings');
  assert.deepEqual(JSON.parse(view.card.params.form).fields.map(x=>x.name),['model','effort','fast','permission']);
  const frame={outTrackId:first.uuid,userId:'owner',content:{cardPrivateData:{params:{form:{model:'test',effort:{value:'high'},fast:'on'}}}}};
  assert.equal(commandCardReply({...frame,userId:'guest'},relay,'1'),undefined);
  const submit=(id)=>{const {msg}=commandCardReply(frame,relay,id);relay.record(r,msg);};
  submit('1');submit('1');await relay.pump(r);await relay.pump(r);
  assert.deepEqual(patches,[{model:'test',effort:'high',serviceTier:'priority'}]);
  const updated=store.db.prepare("SELECT presentation FROM outbox WHERE event LIKE 'reply:settings:%'").get();
  assert.equal(JSON.parse(updated.presentation).updateTrack,first.uuid);
  frame.content.cardPrivateData.params.form={fast:'off'};
  submit('2');await relay.pump(r);assert.deepEqual(patches.at(-1),{serviceTier:null});
  store.db.close();
});

test('托管聊天的卡片设置生效于 turn/start，拒绝不兼容的思考程度',async()=>{
  const {store,r,relay,calls}=fixture(false);
  await relay.command(r,'会话设置 test high on','owner','a');
  const invalid=await relay.command(r,'会话设置 test ultra -','owner','b');
  assert.match(invalid.text,/该模型支持/);assert.equal(invalid.view.action,'settings');
  relay.record(r,{id:'msg',sender:'owner',text:'hello'});await relay.pump(r);
  assert.deepEqual(calls.filter(([m])=>m==='thread/settings/update').map(([,v])=>v),
    [{threadId:'thread',model:'test',effort:'high',serviceTier:'priority'}]);
  const turn=calls.find(([m])=>m==='turn/start')[1];
  assert.deepEqual([turn.model,turn.effort,turn.serviceTier],['test','high','priority']);store.db.close();
});

test('权限由群主在本会话卡片选择，重新核对可选模式，同时兼容旧卡',async()=>{
  const {store,r,relay,patches}=fixture(true);
  relay.record(r,{id:'open',sender:'owner',text:'权限'});await relay.pump(r);
  const first=store.nextOutput(r.key), opts=JSON.parse(JSON.parse(first.presentation).card.params.form).fields.at(-1).options;
  const full=opts.find(o=>o.text.startsWith('完全访问')).value;
  assert.equal(opts.length,5);
  const frame={outTrackId:first.uuid,userId:'owner',content:{params:{form:{permission:full}}}};
  const reply=commandCardReply(frame,relay,'test');
  assert.equal(commandCardReply({...frame,userId:'guest'},relay,'guest'),undefined);
  await relay.command(r,reply.msg.text,'owner','ordinary:typed');
  assert.equal(patches.length,0);
  relay.record(r,reply.msg);await relay.pump(r);
  assert.deepEqual(patches,[{permissions:':danger-full-access',approvalPolicy:'never',approvalsReviewer:'user'}]);
  frame.content.params.form={fast:'off'};
  const old=commandCardReply(frame,relay,'old');relay.record(r,old.msg);await relay.pump(r);
  assert.deepEqual(patches.at(-1),{serviceTier:null});store.db.close();
});

test('托管权限遵守绑定沙箱上限，失效选项不会覆盖其他设置',async()=>{
  const {store,r,relay,calls}=fixture(false);
  relay.record(r,{id:'show',sender:'owner',text:'设置'});await relay.pump(r);
  const first=store.nextOutput(r.key),opts=JSON.parse(JSON.parse(first.presentation).card.params.form).fields.at(-1).options;
  assert.deepEqual(opts.map(o=>o.text),['保持当前设置','请求批准 · 工作区可写','只读']);
  r.sandbox='read-only';
  const frame={outTrackId:first.uuid,userId:'owner',content:{params:{form:{fast:'on',permission:opts[1].value}}}};
  let reply=commandCardReply(frame,relay,'x');relay.record(r,reply.msg);await relay.pump(r);
  assert.equal(calls.filter(([m])=>m==='thread/settings/update').length,0);
  frame.content.params.form={permission:opts[2].value};
  reply=commandCardReply(frame,relay,'y');relay.record(r,reply.msg);await relay.pump(r);
  assert.deepEqual(calls.filter(([m])=>m==='thread/settings/update').at(-1)[1],{threadId:'thread',permissions:':read-only',approvalPolicy:'on-request',approvalsReviewer:'user'});
  assert.equal(store.db.prepare('SELECT permission FROM relay_settings WHERE k=?').get(r.key).permission,':read-only');store.db.close();
});
