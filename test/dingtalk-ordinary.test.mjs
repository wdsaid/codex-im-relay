import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { OrdinaryGroups,ownerMessage } from '../src/dingtalk-ordinary.mjs';

const ids=new Set(['owner','open-owner']);
const row={conversationId:'room',senderId:'open-owner',messageId:'m',text:'测试'};
const route={platform:'dingtalk',kind:'group',key:'k',target:'room',desktopThreadId:'chat'};

test('owner identity, group and original resource select the ordinary message',()=>{
  assert.equal(ownerMessage({...row,sender:'owner',senderId:'other'},'room',ids),undefined);
  assert.equal(ownerMessage(row,'another',ids),undefined);
  const ref={resourceId:'a',type:'mediaId',contentType:'image',download:{arguments:{'message-id':'m','open-conversation-id':'room'}}};
  const picture=ownerMessage({...row,resourceRefs:[{...ref,contentType:null,resourceId:'preview'},ref]},'room',ids);
  assert.equal(picture.attachments.length,1);
  assert.equal(picture.attachments[0].resource,'a');
  assert.equal(ownerMessage({...row,quotedMessage:{resourceRefs:[ref]},resourceRefs:[ref]},'room',ids).attachments,undefined);
  assert.equal(ownerMessage({...row,resourceRefs:[{...ref,contentType:'audio'}]},'room',ids).attachments[0].voice,true);
});

test('scan persists owner messages once, retries partial results and excludes paired rooms',async()=>{
  const store=new Store(':memory:');
  store.db.exec("CREATE TABLE ding_groups(scope,thread,target,mode); CREATE TABLE ding_room_creation(scope,thread,room); INSERT INTO ding_groups VALUES('s','chat','room','project')");
  let complete=false;
  const run=async args=>{
    if(args[0]==='auth')return {authenticated:true,token_valid:true,corp_id:'corp',user_id:'owner'};
    if(args[0]==='contact')return {result:[{orgEmployeeModel:{corpId:'corp',userId:'owner',openDingTalkId:'open-owner'}}]};
    return {messages:[row,{...row,senderId:'other',messageId:'other'}],complete,partial:!complete};
  };
  const poller=new OrdinaryGroups(store,{scope:'s',settings:{ordinaryMessagesSince:'2026-10-01T00:00:00Z',owner:'owner',ownerProfile:'corp:owner'}},'.',run);
  const record=(r,m)=>store.record(r.key,m.id,m.sender,m.text,false);
  assert.equal(poller.eligible(route),false);
  store.db.exec("INSERT INTO ding_room_creation VALUES('s','chat','room')");
  await assert.rejects(poller.poll(route,record));
  assert.equal(store.db.prepare('SELECT count(*) n FROM ding_ordinary_cursor').get().n,0);
  complete=true;
  await poller.poll(route,record);
  assert.equal(store.db.prepare('SELECT count(*) n FROM inbox').get().n,1);
  assert.equal(store.db.prepare('SELECT sender FROM inbox').get().sender,'owner');
  assert.equal(store.db.prepare('SELECT count(*) n FROM ding_ordinary_cursor').get().n,1);
  store.db.close();
});
