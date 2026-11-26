// Opt-in integration. Uses a real Codex login and two model turns. No IM connection.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../src/store.mjs';
import { Codex } from '../src/codex.mjs';
import { Relay } from '../src/relay.mjs';
import { dingEvent } from '../src/platforms.mjs';

const dir = mkdtempSync(join(tmpdir(),'im-relay-'));
const socket = join(dir,'codex.sock'), bin = process.env.CODEX_BIN || 'codex';
const store = new Store(join(dir,'state.sqlite'));
const route = { key:'dingtalk:smoke', platform:'dingtalk', kind:'dm', target:'self', users:new Set(['self']),
  name:'本地冒烟测试', cwd:dir, sandbox:'read-only' };
const relayClient = new Codex(), terminalClient = new Codex();
async function receiveOutput() {
  const limit = Date.now() + 180000;
  while (Date.now()<limit) {
    let result;
    if (await store.deliver(route.key,async text=>{result=text})) return result;
    await delay(100);
  }
  throw Error('等待真实 Codex 回复超时');
}
try {
  await relayClient.open(bin,socket);
  const relay = new Relay([route],store,relayClient);
  await relay.bind(route);
  const word = 'CODE'+randomBytes(4).toString('hex');
  relay.receive('dingtalk',dingEvent({msgId:'test1',senderStaffId:'self',conversationType:'1',msgtype:'text',
    text:{content:'Remember '+word+' for my next message. Reply with just OK. Do not use tools.'}}));
  await relay.pump(route);
  assert.equal((await receiveOutput()).trim(),'OK');
  console.log('钉钉样例 → 授权路由 → 真实 Codex → 本地回传 OK');
  await terminalClient.open(bin,socket);
  const resumed = await terminalClient.request('thread/resume',{threadId:route.id});
  assert.equal(resumed.thread.id,route.id);
  await terminalClient.request('turn/start',{threadId:route.id,input:[{type:'text',text:'Which code did I ask you to remember? Reply with the code only, without tools.',text_elements:[]}]});
  assert.equal((await receiveOutput()).trim(),word);
  console.log('第二客户端续聊 → 同线程记忆 → 原聊天本地回传 OK');
  terminalClient.close();
  relayClient.close();
  const restarted = new Codex();
  try {
    await restarted.open(bin,join(dir,'restart.sock'));
    const restored = {...route};
    await new Relay([restored],store,restarted).bind(restored);
    assert.equal(restored.id,route.id);
    const {data} = await restarted.request('thread/turns/list',{threadId:restored.id,limit:2,itemsView:'full'});
    assert.equal(data.length,2);
    assert.ok(data.some(turn=>turn.items.some(item=>item.type==='agentMessage' && item.text.includes(word))));
    console.log('重启 Codex 服务后恢复同一线程与两轮历史 OK');
  } finally { restarted.close(); }
} finally {
  terminalClient.close();
  relayClient.close();
  store.db.close();
}
