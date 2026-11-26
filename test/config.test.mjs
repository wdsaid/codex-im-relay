import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configuration } from '../src/config.mjs';
import { platformEnv } from '../src/feishu-hub.mjs';
import { Store } from '../src/store.mjs';

test('禁止重复聊天和空的群白名单，改绑目录或目标时使用独立键',t=>{
  const dir=mkdtempSync(join(tmpdir(),'relay-config-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const env={DINGTALK_CLIENT_ID:'app'}, file=join(dir,'config.json');
  const base={name:'A',platform:'dingtalk',kind:'dm',target:'me',cwd:'.'};
  function load(...sessions) {writeFileSync(file,JSON.stringify({sessions}));return configuration(file,env);}
  const [r]=load(base);
  assert.equal(r.sandbox,'read-only');
  assert.throws(()=>load(base,{...base,name:'B'}),/一个会话/);
  assert.throws(()=>load({...base,kind:'group'}),/users/);
  assert.notEqual(load({...base,target:'other'})[0].key,r.key);
  assert.notEqual(load({...base,cwd:'..'})[0].key,r.key);
});
test('CC 共用模式从选定的主机配置读取身份；从机配置无法启动主机接入',t=>{
  const dir=mkdtempSync(join(tmpdir(),'relay-hub-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'cc.json'), env={FEISHU_CC_HUB_CONFIG:file};
  const conf={app_id:'app',app_secret:'fixture',cluster:{name:'cc',token:'fixture',role:'hub'}};
  writeFileSync(file,JSON.stringify(conf));const resolved=platformEnv(env);
  assert.equal(resolved.hub.name,'codex');assert.equal(resolved.FEISHU_APP_ID,'app');
  conf.cluster.role='follower';writeFileSync(file,JSON.stringify(conf));
  assert.throws(()=>platformEnv(env),/hub/);
});
test('达到重试上限的分段阻止同聊天乱序发送，其他聊天可继续',async()=>{
  const store=new Store(':memory:');
  store.queue('a','e','a'.repeat(5000));store.queue('b','e','b');
  const {rowid}=store.nextOutput('a');
  store.db.prepare('UPDATE outbox SET attempts=8 WHERE rowid=?').run(rowid);
  assert.equal(await store.deliver('a',async()=>assert.fail()),false);
  assert.equal(await store.deliver('b',async text=>assert.equal(text,'b')),true);
  store.db.close();
});
