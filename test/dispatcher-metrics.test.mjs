import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,writeFileSync,rmSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {wakeDispatcher} from '../src/desktop.mjs';
import {DingGroups} from '../src/dingtalk-groups.mjs';
import {Store} from '../src/store.mjs';
import {sessionMetrics} from '../src/session-settings.mjs';
import {displayCard,settingsForm,withSessionMetrics} from '../src/dingtalk-cards.mjs';

const id='00000000-0000-4000-8000-000000000073';
function directory(t) {
  const dir=mkdtempSync(join(tmpdir(),'relay-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return realpathSync(dir);
}
test('接单聊天冷启动后恢复同一排队请求，消费后不再次唤醒或提交', {skip:process.platform!=='darwin'}, async t=>{
  const cwd=directory(t),queueFile=join(cwd,'queue.sqlite'),q=new DatabaseSync(queueFile);
  const store=new Store(':memory:');
  t.after(()=>{q.close();store.db.close();});
  const open=()=>new DingGroups(store,{DINGTALK_CLIENT_ID:'fixture'},{owner:'owner',projects:[cwd],dispatcherThreadId:id},[],
    ()=>({'local-projects':{p:{id:'p',rootPaths:[cwd]}}}));
  const g=open();g.configureProjects();g.launch('one','新建 1 示例','dm');
  q.exec('CREATE TABLE queued_items(thread_id TEXT,payload_json TEXT)');
  let enqueued=0;
  await g.dispatchLaunch(async(thread,body)=>{q.prepare('INSERT INTO queued_items VALUES(?,?)').run(thread,JSON.stringify(body));enqueued++;});
  store.db.prepare('UPDATE ding_sidebar_launch SET submitted=?').run(Date.now()-60000);
  const wakes=[];
  const wake=(thread,requests)=>wakeDispatcher(thread,requests,{queueFile,open:async id=>wakes.push(id)});
  await open().dispatchLaunch(()=>assert.fail('重复提交'),wake);
  q.prepare("UPDATE queued_items SET thread_id='other'").run();
  await open().dispatchLaunch(()=>assert.fail('重复提交'),wake);
  assert.deepEqual(wakes,[id]);assert.equal(enqueued,1);
});

test('桌面卡片重启后从最近一次实际用量恢复，表单交互及复制正文保持可用', async t=>{
  const path=join(directory(t),'rollout.jsonl');
  const token=total=>JSON.stringify({type:'event_msg',payload:{type:'token_count',info:{
    total_token_usage:{total_tokens:4000000},last_token_usage:{total_tokens:total},model_context_window:200000}}});
  writeFileSync(path,[token(11000),token(50000),''].join('\n'));
  const relay={rpc:{request:async()=>({thread:{id,path,model:'demo',reasoningEffort:'high'}})},usage:new Map()};
  const r={id,desktopThreadId:id},metrics=await sessionMetrics(relay,r);
  assert.match(metrics.settings,/模型 demo · 思考程度 高/);assert.match(metrics.context,/50,000 \/ 200,000 tokens（25.0%）/);
  const display=displayCard('已收到',false),result=withSessionMetrics(display,metrics);
  assert.equal(result.params.copy_content,'已收到');assert.equal(result.params.blockList,display.params.blockList);
  assert.equal(result.params.content,display.params.content);assert.match(result.params.statusLine,/demo · 思考 高 · 上下文 50k\/200k（25.0%）/);
  assert.deepEqual(withSessionMetrics(result,metrics),result);
  assert.equal(display.params.content,'已收到');
  const form=settingsForm('当前设置',[],[]).card;
  assert.equal(withSessionMetrics(form,metrics).params.form,form.params.form);
  assert.equal(withSessionMetrics(form,metrics).params.question_desc,form.params.question_desc);
  assert.equal(withSessionMetrics(form,metrics).params.sessionFooter,result.params.statusLine);
  relay.usage.set(id,{last:{totalTokens:0},modelContextWindow:null});
  assert.match((await sessionMetrics(relay,r)).context,/上下文 0 \/ 待上报 tokens（占比待上报）/);
});
