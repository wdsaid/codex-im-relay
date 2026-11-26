// Real Codex queues and history, with local DingTalk group callbacks and receipts.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Codex } from '../src/codex.mjs';
import { codexBin } from '../src/config.mjs';
import { DingGroups } from '../src/dingtalk-groups.mjs';
import { dingEvent } from '../src/platforms.mjs';
import { Relay } from '../src/relay.mjs';
import { Store } from '../src/store.mjs';

const cwd=realpathSync(mkdtempSync(join(tmpdir(),'im-group-')));
const owner=new Codex(), reader=new Codex(), store=new Store(join(cwd,'state.sqlite'));
const routes=[], groups=new DingGroups(store,{DINGTALK_CLIENT_ID:'local-test'},{owner:'me',projects:[]},[]);
const relay=new Relay(routes,store,reader);

async function nextMessage(route) {
  const end=Date.now()+150000;
  while(Date.now()<end) {
    await relay.desktop.poll(route);
    let body;
    if(await store.deliver(route.key,async text=>{body=text})) return body.trim();
    await delay(400);
  }
  throw Error('等待 '+route.target+' 回复超时');
}
try {
  await owner.open(codexBin,join(cwd,'owner.sock'));
  await reader.open(codexBin,join(cwd,'read.sock'));
  const words=[];
  for(const target of ['group-A','group-B']) {
    const {thread}=await owner.request('thread/start',{cwd,sandbox:'read-only',approvalPolicy:'never'});
    await owner.request('thread/name/set',{threadId:thread.id,name:'同名群聊验收'});
    const {code}=groups.enroll({...thread,name:'同名测试'},'pair');
    groups.pair({kind:'group',sender:'me',target,text:'绑定 '+code});
    const route=groups.route(groups.row(thread.id));
    await relay.bind(route); routes.push(route);
    const word='RELAY'+randomUUID().slice(0,8); words.push(word);
    await owner.request('turn/start',{threadId:thread.id,input:[{type:'text',text:'Remember '+word+'. Reply only OK. No tools.',text_elements:[]}]});
  }
  assert.deepEqual(await Promise.all(routes.map(nextMessage)),['OK','OK']);
  for(const route of routes) {
    const event=dingEvent({conversationType:'2',conversationId:route.target,senderStaffId:'me',msgId:'event-'+route.target,
      isInAtList:true,msgtype:'text',text:{content:'Reply only with the word I asked you to remember. No tools.'}});
    relay.receive('dingtalk',event); relay.receive('dingtalk',event);
    await relay.pump(route);
    assert.match(await nextMessage(route),/已加入/);
  }
  assert.deepEqual(await Promise.all(routes.map(nextMessage)),words);
  for(const route of routes) {
    await relay.bind(route); await relay.desktop.poll(route);
    assert.equal(store.nextOutput(route.key),undefined);
  }
  console.log('两个同名群绑定各自的真实 Codex 线程，记忆校验词各自返回，重绑无重发。钉钉收发使用本地样例。');
} finally {owner.close();reader.close();store.db.close();}
