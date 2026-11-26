import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,realpathSync,rmSync,writeFileSync,symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { ownerMessage,OrdinaryGroups } from '../src/dingtalk-ordinary.mjs';
import { dingContent } from '../src/dingtalk-content.mjs';
import { queueAnswer,outputFiles,readOutput } from '../src/dingtalk-output.mjs';
import { commandCardReply } from '../src/dingtalk-cards.mjs';
import { groupMenu,skillMenu,suggestedReply } from '../src/dingtalk-shortcuts.mjs';
import { ProgressCards } from '../src/progress.mjs';

const route={platform:'dingtalk',key:'room',kind:'group',owner:'me',users:new Set(['me']),desktopThreadId:'thread'};
test('普通群与机器人入口展开嵌套记录，内部指令始终作为内容',()=>{
  const ref={resourceId:'f',contentType:'file',type:'fileId',name:'表格.xlsx'};
  const outer={senderId:'me',messageId:'m',conversationId:'room',resourceRefs:[ref],forwarded:[
    {sender:'同事',createTime:'10:25',text:'设置',forwarded:[{senderId:'me',text:'原附件',resourceRefs:[ref]}]}]};
  const msg=ownerMessage(outer,'room',new Set(['me']));
  assert.match(msg.text,/10:25 同事：设置/);assert.match(msg.text,/我：原附件/);
  assert.equal(msg.contentOnly,true);assert.deepEqual(msg.attachments.map(x=>x.resource),['f']);
  assert.equal(ownerMessage({...outer,senderId:'other'},'room',new Set(['me'])),undefined);
  const stream=dingContent({msgtype:'chatRecord',content:{messages:[{senderNick:'甲',msgType:'text',content:{content:'子消息'}}]}});
  assert.match(stream.text,/甲：子消息/);assert.equal(stream.contentOnly,true);
});
test('最终回复只回传本轮项目交付文件，重发核对原件并隔离不确定投递',async t=>{
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'ding-output-'))),r={...route,cwd};
  t.after(()=>rmSync(cwd,{force:true,recursive:true}));
  writeFileSync(join(cwd,'报告 1.pdf'),'test');symlinkSync(join(cwd,'报告 1.pdf'),join(cwd,'link.pdf'));
  const turn={id:'t',status:'completed',startedAt:Math.floor(Date.now()/1000)};
  const body='[报告](<'+cwd+'/报告 1.pdf>) [link](link.pdf) [旧](../outside.pdf) [重复](报告%201.pdf)';
  const [file,...other]=outputFiles(r,turn,body);assert.equal(other.length,0);assert.equal(file.name,'报告 1.pdf');
  assert.equal(await (await readOutput(cwd,file)).text(),'test');
  const store=new Store(':memory:');t.after(()=>store.db.close());queueAnswer(store,r,turn,body);queueAnswer(store,r,turn,body);
  await store.deliver(r.key,async()=>{});
  let calls=0;
  await store.deliver(r.key,async(text,id,e,v,submitted)=>{calls++;submitted();throw Error('timeout');});
  assert.match(store.nextOutput(r.key).body,/回执不确定/);assert.equal(calls,1);
  writeFileSync(file.path,'changed');await assert.rejects(readOutput(cwd,file));
});
test('技能卡限制原群主和列出的技能，重复提交只运行一次',async t=>{
  const store=new Store(':memory:');t.after(()=>store.db.close());
  const r={...route,cwd:'/project'},relay={groups:{settings:{owner:'me'}},store,db:store.db,routes:[r],
    rpc:{request:async()=>({data:[{cwd:r.cwd,skills:[{name:'example'}]}]})}};
  const menu=groupMenu(r);assert.ok(menu.view.options.commands.includes('技能'));assert.ok(!menu.view.options.commands.includes('停止本轮'));
  const result=await skillMenu(relay,r);store.queue(r.key,'s',result.text,result.view);
  const track=store.nextOutput(r.key).uuid;
  const opts=JSON.parse(result.view.card.params.form).fields[0].options;
  const frame={outTrackId:track,userId:'me',content:{params:{form:{skill:opts[1].value,task:'处理测试'}}}};
  commandCardReply({...frame,userId:'other'},relay,'1');assert.equal(store.db.prepare('select count(*) n from inbox').get().n,0);
  commandCardReply(frame,relay,'1');commandCardReply(frame,relay,'2');
  assert.deepEqual(store.db.prepare('select body from inbox').all().map(x=>x.body),['$example 处理测试']);
  assert.equal(suggestedReply('建议回复：「再汇总一次」'),'再汇总一次');
});
test('同轮追加绑定原排队卡，子代理分组显示，重放不重复',async t=>{
  const store=new Store(':memory:');t.after(()=>store.db.close());let text;
  const p=new ProgressCards(store,{sendCard:async(r,id,card)=>{text=card.params.content;}});
  for(const [id,body] of [['1','第一句'],['2','第二句']]) {
    p.submitted(route,id,body);
    const item={type:'userMessage',id,content:[{type:'text',text:body}]};
    p.note(route,'turn',item);p.note(route,'turn',item);
  }
  assert.match(store.db.prepare("select body from outbox where event='accepted:2'").get().body,/已并入/);
  p.note(route,'turn',{type:'subAgentActivity',id:'start',kind:'started',agentThreadId:'agent',agentPath:'搜索'});
  p.note(route,'turn',{type:'subAgentActivity',id:'end',kind:'completed',agentThreadId:'agent',agentPath:'搜索'});
  p.finish(route,{id:'turn',status:'completed'});await p.deliver(route);
  assert.match(text,/搜索 · 已交回/);assert.equal(store.db.prepare("select count(*) n from outbox where event like 'closed:%'").get().n,2);
});

test('合并记录还原结果卡，只有同群原消息能补齐文件引用',async()=>{
  const row={conversationId:'room',senderId:'me',messageId:'outer',forwarded:[
    {sender:'机器人',text:'摘要\nCodex · 本轮结果\n摘要'},
    {sender:'机器人',text:'验收.pdf',messageId:'doc',conversationId:'room'}]};
  const msg=ownerMessage(row,'room',new Set(['me']));
  assert.equal(msg.text.match(/摘要/g).length,1);
  const [file]=msg.attachments;
  let original={messageId:'doc',conversationId:'room',text:'验收.pdf'};
  const groups=new OrdinaryGroups(null,{settings:{}},'.',async()=>({messages:[original]}));
  assert.equal(await groups.originalFile('room',file),null);
  original.resourceRefs=[{type:'fileId',resourceId:'resource',name:'验收.pdf',contentType:'file'}];
  assert.equal((await groups.originalFile('room',file)).resource,'resource');
  original.conversationId='other';
  assert.equal(await groups.originalFile('room',file),null);
  row.forwarded[1].conversationId='other';
  assert.equal(ownerMessage(row,'room',new Set(['me'])).attachments,undefined);
});

test('桌面空闲且尚未消费的消息只唤起一次，已处理消息不会再唤起',{skip:process.platform!=='darwin'},async()=>{
  const {DesktopChats}=await import('../src/desktop.mjs');
  const store=new Store(':memory:');
  try {
    const chat=new DesktopChats(store,{}),r={...route,desktopThreadId:'00000000-0000-4000-8000-000000000001'};
    chat.progress=new ProgressCards(store,{});
    chat.progress.submitted(r,'q','hello');let calls=0;
    r.pendingDesktopWake={msg:'q',after:0};
    r.active=true;await chat.wakeQueued(r,()=>calls++);assert.equal(calls,0);
    r.active=false;await chat.wakeQueued(r,()=>calls++);await chat.wakeQueued(r,()=>calls++);assert.equal(calls,1);
    chat.progress.observeInput(r,'turn',{id:'input',content:[{type:'text',text:'hello'}]});
    r.pendingDesktopWake={msg:'q',after:0};await chat.wakeQueued(r,()=>calls++);assert.equal(calls,1);
  } finally {store.db.close();}
});

test('转发副本仅使用已核对的本群消息内的结构化钉盘资源',async()=>{
  const parent={openMessageId:'outer',openConversationId:'room',sendType:'user',senderOpenDingTalkId:'me',
    forwardMessages:[{content:'[文件] other.pdf fileId: forged',resources:[{resourceType:'file',resourceIdType:'fileId',resourceId:'copy'}]}]};
  const reader=new OrdinaryGroups(null,{settings:{}},'.',async()=>({result:{messages:[parent]}}));
  reader.identity=async()=>new Set(['me']);
  assert.deepEqual([...await reader.forwardedFileIds('room','outer')],['copy']);
  assert.equal((await reader.forwardedFileIds('other','outer')).size,0);
  parent.senderOpenDingTalkId='other';
  assert.equal((await reader.forwardedFileIds('room','outer')).size,0);
});
