import { readOutput,uploadDingFile } from './dingtalk-output.mjs';
import { DWClient, TOPIC_CARD, TOPIC_ROBOT } from 'dingtalk-stream';
import * as Lark from '@larksuiteoapi/node-sdk';
import { deliverBody,displayCard,withSessionMetrics } from './dingtalk-cards.mjs';
import { groupTitle } from './dingtalk-groups.mjs';
import { dingContent } from './dingtalk-content.mjs';
import { FeishuHub } from './feishu-hub.mjs';

export function dingEvent(data) {
  const m = typeof data === 'string' ? JSON.parse(data) : data;
  if (!m || !['1','2'].includes(m.conversationType) || !m.senderStaffId || !m.msgId) return;
  const group = m.conversationType === '2';
  if (m.senderCorpId && m.chatbotCorpId && m.senderCorpId !== m.chatbotCorpId) return;
  // TOPIC_ROBOT delivers directed bot messages. Older Stream payloads omit isInAtList.
  if (group && m.isInAtList === false) return;
  return { id: m.msgId, sender: m.senderStaffId, kind: group ? 'group' : 'dm',
    target: group ? m.conversationId : m.senderStaffId, ...dingContent(m) };
}

export function feishuEvent(data, botOpenId) {
  const { sender, message: m } = data;
  if (sender?.sender_type !== 'user' || !sender.sender_id?.open_id || !m?.message_id || !['p2p','group'].includes(m.chat_type)) return;
  const group = m.chat_type === 'group';
  const me = (m.mentions || []).filter(mention => botOpenId && mention.id?.open_id === botOpenId);
  if (group && !me.length) return;
  let text = null;
  if (m.message_type === 'text') {
    text = JSON.parse(m.content).text;
    for (const mention of me) if (mention.key) text = text.replaceAll(mention.key, '');
    text = text.trim();
  }
  return { id: m.message_id, sender: sender.sender_id.open_id, kind: group ? 'group' : 'dm',
    target: group ? m.chat_id : sender.sender_id.open_id, text };
}

async function dingPost(path, body, token, method='POST') {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['x-acs-dingtalk-access-token'] = token;
  const r = await fetch('https://api.dingtalk.com' + path, {
    method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15000)
  });
  const data = await r.json();
  if (!r.ok || data.code || data.errcode) {
    const code=data.code || data.errcode || r.status;
    const error=Error('钉钉 API '+code);
    error.retryable=r.status>=500 || [408,409,429].includes(r.status) || /[Tt]hrottl|[Tt]imeout|[Aa]lready[Ee]xist/.test(String(code));
    throw error;
  }
  return data;
}

export function dingChannel(env, post = dingPost) {
  const clientId = env.DINGTALK_CLIENT_ID, clientSecret = env.DINGTALK_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw Error('请设置 DINGTALK_CLIENT_ID 和 DINGTALK_CLIENT_SECRET');
  const stream = new DWClient({ clientId, clientSecret, subscriptions: [], debug: false });
  let token, renewAt = 0;
  async function accessToken() {
    if (Date.now() >= renewAt) {
      const auth = await post('/v1.0/oauth2/accessToken', { appKey: clientId, appSecret: clientSecret });
      if (!auth.accessToken) throw Error('钉钉获取应用令牌失败');
      token = auth.accessToken;
      renewAt = Date.now() + Math.max(0, (auth.expireIn || 7200) - 120) * 1000;
    }
    return token;
  }
  return {
    async sendCard(route,id,card,update=false) {
      if(this.sessionMetrics && route.id) card=withSessionMetrics(card,await this.sessionMetrics(route));
      const data=update ? {outTrackId:id,cardData:{cardParamMap:card.params},cardUpdateOptions:{updateCardDataByKey:true}} :
        deliverBody(route,env.DINGTALK_ROBOT_CODE || clientId,id,card);
      const result=await post('/v1.0/card/instances'+(update?'':'/createAndDeliver'),data,await accessToken(),update?'PUT':'POST');
      if(result.success===false || result.result?.success===false || result.result?.deliverResults?.some(i=>i.success===false))
        throw Error('钉钉未受理卡片');
    },
    async mediaUrl(downloadCode) {
      const result=await post('/v1.0/robot/messageFiles/download',{downloadCode,robotCode:env.DINGTALK_ROBOT_CODE || clientId},await accessToken());
      if (!result.downloadUrl) throw Error('钉钉未返回附件下载地址');
      return result.downloadUrl;
    },
    async createGroup(row, {owner,templateId}) {
      const url = new URL('https://oapi.dingtalk.com/topapi/im/chat/scenegroup/create');
      url.searchParams.set('access_token',await accessToken());
      const res = await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({owner_user_id:owner,template_id:templateId,uuid:row.thread,
          title:groupTitle(row.cwd,row.name),searchable:0}), signal:AbortSignal.timeout(15000)});
      const data = await res.json();
      if (!res.ok || data.errcode !== 0 || !data.result?.open_conversation_id) {
        const reason = /qyapi_chat_manage/.test(data.errmsg) ? '缺少 qyapi_chat_manage 权限' : '请核对场景群模板及建群结果';
        throw Error(reason+'（'+(data.errcode ?? res.status)+'）');
      }
      return data.result.open_conversation_id;
    },
    async createPrivateGroup(row, owner, beforeSubmit) {
      const url = new URL('https://oapi.dingtalk.com/chat/create');
      url.searchParams.set('access_token',await accessToken());
      const name = groupTitle(row.cwd,row.name);
      beforeSubmit();
      const res = await fetch(url,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({name,owner,useridlist:[owner],searchable:0}),signal:AbortSignal.timeout(15000)});
      const data = await res.json();
      if (res.ok && data.errcode === 0 && data.openConversationId) return {room:data.openConversationId,chatid:data.chatid};
      const error = Error('钉钉普通群建群失败（'+(data.errcode ?? res.status)+'）');
      // Only retry after an explicit rejection. A lost success response is ambiguous.
      error.rejected = res.ok && Number.isInteger(data.errcode) && data.errcode > 0;
      throw error;
    },
    async renameGroup(room,title,chatid) {
      const url=new URL(chatid?'https://oapi.dingtalk.com/chat/update':'https://oapi.dingtalk.com/topapi/im/chat/scenegroup/update');
      url.searchParams.set('access_token',await accessToken());
      const res=await fetch(url,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},
        body:JSON.stringify(chatid?{chatid,name:title}:{open_conversation_id:room,title}),signal:AbortSignal.timeout(15000)});
      const data=await res.json();
      if(!res.ok || data.errcode!==0) {
        const error=Error('钉钉群名更新失败（'+(data.errcode ?? res.status)+'）');
        error.legacyRoom=!chatid && data.errcode===400020;
        throw error;
      }
    },
    async installGroupBot(target) {
      const token = await accessToken();
      const timestamp = new Date(Date.now()+8*3600000).toISOString().slice(0,19).replace('T',' ');
      const res = await fetch('https://eco.taobao.com/router/rest',{method:'POST',redirect:'error',
        headers:{'Content-Type':'application/x-www-form-urlencoded'},signal:AbortSignal.timeout(15000),
        body:new URLSearchParams({method:'dingtalk.corp.chatbot.addchatbotinstance',format:'json',v:'2.0',
          session:token,timestamp,chatbot_id:env.DINGTALK_ROBOT_CODE || clientId,open_conversation_id:target})});
      const data = await res.json();
      const result = data.dingtalk_corp_chatbot_addchatbotinstance_response?.result;
      if (!res.ok || result?.success !== true) {
        throw Error('机器人入群调用未确认（'+(result?.ding_open_errcode ?? data.error_response?.code ?? res.status)+'）');
      }
    },
    async start(receive, identify, onCard) {
      if(onCard) stream.registerCallbackListener(TOPIC_CARD,frame=>{
        try {
          onCard(frame.data,frame.headers.messageId);
          stream.socketCallBackResponse(frame.headers.messageId,{});
        } catch { console.error('钉钉卡片回调失败，等待重投'); }
      });
      stream.registerCallbackListener(TOPIC_ROBOT, frame => {
        try {
          receive(dingEvent(frame.data));
          stream.socketCallBackResponse(frame.headers.messageId, { status: 'OK' });
        } catch { console.error('钉钉事件接收失败，等待平台重投'); }
      });
      await stream.connect();
      if (!stream.connected) console.error('钉钉 Stream 尚未连接，SDK 将重试');
    },
    close: () => stream.disconnect(),
    async send(route, text, id, event, view, beforeFileSend) {
      if(view?.file) {
        let blob;
        try {blob=await readOutput(route.cwd,view.file);}
        catch {throw Object.assign(Error('原文件已移动或变更'),{fileRejected:true});}
        const token=await accessToken();
        const media=await uploadDingFile(view.file,blob,token);
        const group=route.kind==='group';
        const address=group?{openConversationId:route.target}:{userIds:[route.target]};
        beforeFileSend?.();
        const result=await post('/v1.0/robot/'+(group?'groupMessages/send':'oToMessages/batchSend'),
          {robotCode:env.DINGTALK_ROBOT_CODE || clientId,...address,...media},token);
        if(!result.processQueryKey || result.invalidStaffIdList?.length || result.flowControlledStaffIdList?.length)
          throw Object.assign(Error('钉钉未接受附件'),{fileRejected:true});
        return;
      }
      if(id) {
        const type=event?.split(':')[0];
        const label=view?.label || ({'group-connected':'会话已连接',submit:'提交回执',request:'等待确认',media:'附件提示',
          failed:'提交失败',uncertain:'待核对',reply:'操作回执',turn:'本轮结果'}[type] || '传声筒通知');
        const card=view?.card || displayCard(text,true,label.startsWith('Codex · ')?label:'Codex · '+label);
        try {await this.sendCard(route,view?.updateTrack || id,card,Boolean(view?.updateTrack));return;}
        catch(error) {
          // A timeout can arrive after delivery. Retry the same card ID, never send a second message on timeout.
          if(error.retryable || !/^钉钉 (?:API |未受理卡片)/.test(error.message)) throw error;
          console.error('钉钉拒绝卡片，使用文字回传：'+error.message);
        }
      }
      await accessToken();
      const group = route.kind === 'group';
      const address = group ? { openConversationId: route.target } : { userIds: [route.target] };
      try {
        const result = await post('/v1.0/robot/' + (group ? 'groupMessages/send' : 'oToMessages/batchSend'), {
          robotCode: env.DINGTALK_ROBOT_CODE || clientId, ...address,
          msgKey: 'sampleText', msgParam: JSON.stringify({ content: text })
        }, token);
        if (!result.processQueryKey || result.invalidStaffIdList?.length || result.flowControlledStaffIdList?.length) {
          throw Error('钉钉未接受目标消息');
        }
      } catch (err) { renewAt = 0; throw err; }
    }
  };
}

export function feishuChannel(env, client, groups = []) {
  const options = { appId: env.FEISHU_APP_ID, appSecret: env.FEISHU_APP_SECRET, loggerLevel: Lark.LoggerLevel.error };
  if (!options.appId || !options.appSecret) throw Error('请设置 FEISHU_APP_ID 和 FEISHU_APP_SECRET');
  client ||= new Lark.Client(options);
  const hub = env.hub && new FeishuHub(env.hub,groups);
  const ws = hub ? null : new Lark.WSClient(options);
  return {
    start(receive, identify) {
      if (hub) return hub.start(data=>receive(feishuEvent(data,env.FEISHU_BOT_OPEN_ID)));
      const dispatcher = new Lark.EventDispatcher({}).register({
        'im.message.receive_v1': data => {
          if (identify && data.sender?.sender_type === 'user') {
            const m = data.message;
            identify({kind:m.chat_type === 'p2p' ? 'dm':'group', target:m.chat_type === 'p2p' ? data.sender.sender_id.open_id:m.chat_id,
              user:data.sender.sender_id.open_id, mentionedOpenIds:(m.mentions || []).map(x=>x.id?.open_id).filter(Boolean)});
          } else receive(feishuEvent(data, env.FEISHU_BOT_OPEN_ID));
        }
      });
      return ws.start({ eventDispatcher: dispatcher });
    },
    close: () => hub ? hub.close() : ws.close({ force: true }),
    async send(route, text, uuid) {
      const result = await client.im.v1.message.create({
        params: { receive_id_type: route.kind === 'group' ? 'chat_id' : 'open_id' },
        data: { receive_id: route.target, msg_type: 'text', content: JSON.stringify({ text }), uuid }
      });
      if (result.code !== 0 || !result.data?.message_id) throw Error('飞书未接受消息，错误码 ' + result.code);
    }
  };
}
