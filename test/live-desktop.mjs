// Runs two independent app-servers. Only the desktop owner loads the thread.
// The relay uses the shipped queue command and read-only history APIs.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { codexBin } from '../src/config.mjs';
import { Codex } from '../src/codex.mjs';
import { Store } from '../src/store.mjs';
import { Relay } from '../src/relay.mjs';
import { dingEvent } from '../src/platforms.mjs';

const cwd = realpathSync(mkdtempSync(join(tmpdir(),'desktop-im-')));
const owner = new Codex(), reader = new Codex(), store = new Store(join(cwd,'relay.sqlite'));
const route = {name:'测试', key:'fixture', cwd, platform:'dingtalk', kind:'dm', target:'self', users:new Set(['self'])};
try {
  await owner.open(codexBin,join(cwd,'owner.sock'));
  await reader.open(codexBin,join(cwd,'read.sock'));
  const {thread} = await owner.request('thread/start',{cwd,sandbox:'read-only',approvalPolicy:'never'});
  await owner.request('thread/name/set',{threadId:thread.id,name:'Desktop relay integration fixture'});
  route.desktopThreadId = thread.id;
  const relay = new Relay([route],store,reader);
  await relay.bind(route);
  const word = 'TEST'+randomUUID().slice(0,8);
  async function receive(expected) {
    const deadline = Date.now()+180000;
    while (Date.now() < deadline) {
      await relay.desktop.poll(route);
      let body;
      if (await store.deliver(route.key,async t=>{body=t})) {
        assert.equal(body.trim(),expected);
        return;
      }
      await sleep(250);
    }
    throw Error('等待回传超时');
  }
  await owner.request('turn/start',{threadId:thread.id,input:[{type:'text',
    text:'Remember '+word+' for the next message. Reply OK only, without tools.',text_elements:[]}]});
  await receive('OK');
  console.log('桌面所属进程 → 独立读取进程 → 本地收件 OK');
  relay.receive('dingtalk',dingEvent({msgId:'m1',conversationType:'1',senderStaffId:'self',msgtype:'text',
    text:{content:'What was the code I gave you? Reply only with the code. No tools.'}}));
  await relay.pump(route);
  let receipt;
  await store.deliver(route.key,async t=>{receipt=t});
  assert.match(receipt,/已加入/);
  await receive(word);
  const restarted = new Relay([route],store,reader);
  await restarted.bind(route);
  await restarted.desktop.poll(route);
  assert.equal(store.nextOutput(route.key),undefined);
  console.log('钉钉样例 → 桌面队列 → 同聊天回忆校验词 → 本地收件 OK，重绑无重复');
} finally { reader.close();owner.close();store.db.close(); }
