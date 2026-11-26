import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import { Relay } from '../src/relay.mjs';
import { configuration } from '../src/config.mjs';
import { agentPlist } from '../src/macos-service.mjs';

const id = '00112233-4455-6677-8899-aabbccddeeff';
function fixture(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(),'desktop-test-')));
  const store = new Store(':memory:');
  t.after(()=>{store.db.close();rmSync(cwd,{recursive:true,force:true});});
  const route = {key:'dm',name:'desktop',desktopThreadId:id,cwd,kind:'dm',platform:'dingtalk',target:'u',users:new Set(['u'])};
  const calls = [], turns=[], queued=[];
  const rpc = {async request(method,p){
    calls.push(method);
    if (method==='thread/read') return {thread:{id,cwd}};
    if (method==='thread/turns/list') {
      const i=Number(p.cursor || 0), page=[...turns].reverse().slice(i,i+p.limit);
      return {data:page,nextCursor:i+page.length<turns.length ? String(i+page.length):null};
    }
    if (method==='thread/items/list') return {data:[{item:{type:'agentMessage',phase:'final_answer',text:'answer '+p.turnId}}]};
    throw Error('Unexpected write RPC: '+method);
  }};
  const enqueue=async (...args)=>queued.push(args);
  const relay=new Relay([route],store,rpc,enqueue);
  const complete=i=>({id:String(i),status:'completed',completedAt:100});
  const drain=async()=>{const results=[];while(await store.deliver(route.key,async text=>results.push(text))){} return results;};
  return {route,store,rpc,relay,calls,turns,queued,enqueue,complete,drain,cwd};
}

test('绑定排除旧历史和绑定前在途轮次；独立读取进程的临时中断没有完成时间',async t=>{
  const {relay,route,turns,complete,drain}=fixture(t);
  turns.push(complete(1),{id:'2',status:'inProgress',completedAt:null});
  await relay.bind(route);
  turns[1]=complete(2);
  turns.push({id:'3',status:'interrupted',completedAt:null});
  await relay.desktop.poll(route);
  assert.equal(route.active,true);assert.deepEqual(await drain(),[]);
  turns[2]=complete(3);
  await relay.desktop.poll(route);assert.deepEqual(await drain(),['answer 3']);
  await relay.desktop.poll(route);assert.deepEqual(await drain(),[]);
});

test('断线跨多页按时间补回；同一绑定重启不会重推，历史回滚不会导出旧消息',async t=>{
  const {relay,route,store,turns,complete,drain,rpc,enqueue}=fixture(t);
  turns.push(complete(0));await relay.bind(route);
  turns.push(...Array.from({length:55},(_,i)=>complete(i+1)));
  const resumed=new Relay([route],store,rpc,enqueue);await resumed.bind(route);
  await resumed.desktop.poll(route);
  assert.deepEqual(await drain(),Array.from({length:55},(_,i)=>'answer '+(i+1)));
  turns.splice(5);await resumed.desktop.poll(route);
  assert.deepEqual(await drain(),[]);
});

test('手机以文字进入绑定聊天原生队列，重复和未授权输入不提交；无需 resume',async t=>{
  const {relay,route,queued,calls,drain}=fixture(t);
  await relay.bind(route);
  const msg={kind:'dm',target:'u',sender:'u',id:'message',text:'--resume\n$HOME'};
  relay.receive('dingtalk',{...msg,sender:'xxx'});relay.receive('feishu',msg);
  assert.equal(await relay.pump(route),false);
  relay.receive('dingtalk',msg);relay.receive('dingtalk',msg);
  await relay.pump(route);assert.equal(await relay.pump(route),false);
  assert.deepEqual(queued.map(x=>x.slice(1)),[[id,msg.text]]);
  assert.deepEqual(calls,['thread/read','thread/turns/list']);
  assert.match((await drain())[0],/已加入桌面聊天队列/);
});

test('桌面拒绝跨目录绑定，同线程多个目标和无效 UUID，托管路由键保持兼容',async t=>{
  const {relay,route,cwd}=fixture(t);
  await assert.rejects(()=>relay.bind({...route,cwd:'/'}),/工作目录/);
  const file=join(cwd,'config.json'), base={name:'a',kind:'dm',platform:'dingtalk',target:'u',cwd:'.'};
  function load(...sessions){writeFileSync(file,JSON.stringify({sessions}));return configuration(file,{DINGTALK_CLIENT_ID:'test'});}
  const managed=load(base)[0];
  assert.equal(managed.key,JSON.stringify([JSON.stringify(['dingtalk','test','dm','u']),cwd,'a']));
  assert.notEqual(load({...base,desktopThreadId:id})[0].key,managed.key);
  assert.throws(()=>load({...base,desktopThreadId:''}),/UUID/);
  assert.throws(()=>load({...base,desktopThreadId:id,sandbox:'workspace-write'}),/桌面端权限/);
  assert.throws(()=>load({...base,desktopThreadId:id},{...base,name:'b',target:'group2',desktopThreadId:id}),/只能绑定/);
});

test('macOS 服务使用绝对路径，含空格和 XML 字符的配置路径可加载', {skip:process.platform!=='darwin'},t=>{
  const {cwd}=fixture(t);
  const file=join(cwd,'test.plist');
  writeFileSync(file,agentPlist(['/usr/bin/node','--env-file=/a & b/relay.env','cli.mjs','serve'],
    '/a & b/config.json','/log','/codex','/bin'));
  execFileSync('/usr/bin/plutil',['-lint',file]);
  const plist=JSON.parse(execFileSync('/usr/bin/plutil',['-convert','json','-o','-',file],{encoding:'utf8'}));
  assert.equal(plist.EnvironmentVariables.RELAY_CONFIG,'/a & b/config.json');
  assert.equal(plist.RunAtLoad,true);assert.ok(plist.ProgramArguments.includes('--env-file=/a & b/relay.env'));
});
