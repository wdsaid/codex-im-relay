import { groupMenu,skillMenu } from './dingtalk-shortcuts.mjs';
import { sessionSettings,settingsCommand } from './session-settings.mjs';
import { bindingAction } from './pause.mjs';
const help = new Set(['/','/help','操作','帮助']);
const status = new Set(['/status','状态']);
const sessions = new Set(['/sessions','会话','列表','会话详情']);
const usage = new Set(['/usage','用量','额度']);
const controls=/^(?:模型|技能|上下文|压缩上下文|停止本轮|\/models|\/skills|\/context|\/compact|\/stop)(?: |$)/;
const progress = new Set(['/progress','进度']);
export const answerPattern = /^选择 ([0-9a-f]{12}) (.+)$/s;
export const decisionPattern = /^(同意|拒绝) ([0-9a-f]{12})$/;
export function isControl(text) {
  return !text || settingsCommand.test(text) || /^启用自动新建(?: |$)/.test(text) || bindingAction.test(text) || controls.test(text) || /^(?:新建|\/new)(?: |$)/.test(text) || [help,status,sessions,usage,progress].some(set=>set.has(text)) ||
    decisionPattern.test(text) || answerPattern.test(text);
}
export function progressText(items) {
  const labels = {commandExecution:'执行命令',fileChange:'修改文件',webSearch:'检索资料',
    mcpToolCall:'调用工具',dynamicToolCall:'调用工具',collabAgentToolCall:'协作代理',
    contextCompaction:'压缩上下文',imageView:'查看图片',plan:'更新计划'};
  return items.map(item=>{
    if(item.type==='subAgentActivity') {
      const action={started:'已启动',interacted:'已交互',interrupted:'已中断',completed:'已交回'}[item.kind];
      return '子代理 '+(item.agentPath || '')+' '+(action || '');
    }
    if(item.type==='mcpToolCall' && item.tool) return '调用工具 '+item.tool;
    return labels[item.type];
  }).filter(Boolean).slice(-12);
}
export async function readCommand(relay, r, text, sender, msg) {
  if(/^启用自动新建(?: |$)/.test(text)) {
    if(r.kind!=='dm' || r.platform!=='dingtalk' || sender!==relay.groups?.settings.owner || r.target!==sender) return '仅限已绑定的本人私聊启用。';
    return relay.groups.enableDispatcher(text.split(' ')[1],relay.routes);
  }
  if(r.platform==='dingtalk' && r.kind==='group' && help.has(text)) return groupMenu(r);
  if(r.platform==='dingtalk' && settingsCommand.test(text))
    return sessionSettings(relay,r,settingsCommand.test(text)?text:'会话设置',sender,msg);
  if(bindingAction.test(text)) return relay.pause.act(r,text,sender,relay.rpc);
  if(/^(?:新建|\/new)(?: |$)/.test(text)) {
    if(r.kind!=='dm' || r.platform!=='dingtalk' || sender!==relay.groups?.settings.owner || !msg) return '请绑定的群主私聊钉钉机器人发送「新建」。';
    return relay.groups.launch(msg,text,r.key);
  }
  if (controls.test(text)) {
    const [command,...words]=text.split(/\s+/), value=words.join(' ');
    if (['技能','/skills'].includes(command)) {
      if(r.platform==='dingtalk') return skillMenu(relay,r,value);
      const {data}=await relay.rpc.request('skills/list',{cwds:[r.cwd]});
      const skills=[...new Set((data.find(x=>x.cwd===r.cwd)?.skills || []).filter(s=>s.enabled!==false).map(s=>s.name))].sort();
      const matches=skills.filter(s=>s.includes(value));
      return ['可用技能 · '+matches.length+' 个',...matches.slice(0,40),...(matches.length>40?['发送「技能 关键词」缩小范围。']:[])].join('\n');
    }
    if (['上下文','/context'].includes(command)) {
      const {thread}=await relay.rpc.request('thread/read',{threadId:r.id});
      const usage=relay.usage?.get(r.id);
      return [r.name,thread.model?'模型 '+thread.model:null,thread.reasoningEffort?'推理强度 '+thread.reasoningEffort:null,
        usage?.last ? '最近一轮输入 '+usage.last.inputTokens+' tokens；上下文窗口 '+(usage.modelContextWindow ?? '未知') : '当前连接尚无上下文计数。'].filter(Boolean).join('\n');
    }
    if(['模型','/models'].includes(command)) {
      const {data}=await relay.rpc.request('model/list',{limit:100});
      const models=data.filter(x=>!x.hidden).map(x=>x.model);
      if(!value) return '可用模型\n'+models.join('\n');
      if(r.desktopThreadId) return '桌面聊天请在原聊天的模型选择器中切换。';
      if(sender!==(r.kind==='dm'?r.target:r.owner) || !models.includes(value)) return '需要会话所有者指定列表中的模型。';
      relay.db.prepare('INSERT OR REPLACE INTO relay_model VALUES(?,?)').run(r.key,value);
      return '下一轮开始使用 '+value+'。';
    }
    if(r.desktopThreadId) return '此操作由原桌面聊天处理。';
    if(sender!==(r.kind==='dm'?r.target:r.owner)) return '此操作需要会话所有者处理。';
    if (['压缩上下文','/compact'].includes(command)) {
      if(r.active) return '请在当前任务完成后压缩上下文。';
      await relay.rpc.request('thread/compact/start',{threadId:r.id});
      return '已提交上下文压缩。';
    }
    const turn=relay.db.prepare('SELECT id FROM turns WHERE k=? ORDER BY rowid DESC LIMIT 1').get(r.key);
    if(!r.active || !turn) return '当前没有可停止的运行中任务。';
    await relay.rpc.request('turn/interrupt',{threadId:r.id,turnId:turn.id});
    return '已请求停止当前这一轮。';
  }
  if (help.has(text)) return '发送文字、图片或附件继续当前会话。\n状态：当前绑定和队列\n进度：最近一轮的处理步骤\n私聊「会话」查看绑定，「用量」查看额度，「新建」创建带专用群的托管会话。\n发送「模型」「上下文」「技能」查询。托管会话支持「模型 模型名」「压缩上下文」「停止本轮」。';
  if (sessions.has(text) && r.kind==='dm') {
    const visible=relay.routes.filter(x=>x.platform===r.platform && x.appId===r.appId && x.users.has(r.target));
    if(r.platform==='dingtalk' && text!=='会话详情') {
      const entries=visible.map(x=>{
        const url=relay.groups?.conversationLink?.(x);
        const name=x.name.replace(/\s+/g,' ').replace(/([\\[\]()*_`<>!])/g,'\\$1');
        const state=x.paused?'已归档':x.muted?'转发已暂停':x.active?'处理中':'就绪';
        const entry=url?'['+name+']('+url+')':name;
        const kind=x.kind==='dm'?'当前私聊':url?'打开群聊':'群聊 · 暂无直达链接';
        return entry+' · '+kind+' · '+state;
      });
      const pending=(relay.groups?.pendingLaunches?.(r.key) || []).map(job=>{
        const state=job.chat?'正在建群':job.submitted?'正在创建会话':'已排队';
        return job.name.replace(/([\\[\]()*_`<>!])/g,'\\$1')+' · '+state;
      });
      return [...(pending.length?['待完成的新建请求',...pending]:[]),'已绑定的会话',...entries,'发送「会话详情」可查看项目目录。'].join('\n\n');
    }
    return ['已绑定的会话',...visible.map(x=>x.name+' · '+(x.kind==='group'?'群聊':'私聊')+' · '+(x.paused?'已归档':x.muted?'转发已暂停':x.active?'处理中':'就绪'))].join('\n');
  }
  if (status.has(text) || sessions.has(text)) {
    const n=relay.db.prepare("SELECT count(*) n FROM inbox WHERE k=? AND status='queued' AND control=0").get(r.key).n;
    return r.name+' · '+(r.desktopThreadId?'桌面聊天':'托管会话')+' · '+(r.paused?'已归档':r.muted?'转发已暂停':r.active?'正在执行':'就绪')+' · 排队 '+n+' 条';
  }
  if (progress.has(text)) {
    const {data}=await relay.rpc.request('thread/turns/list',{threadId:r.id,limit:1,sortDirection:'desc',itemsView:'notLoaded'});
    if (!data.length) return '当前会话还没有处理记录。';
    const latest=data[0];
    if(r.desktopThreadId && !relay.store.db.prepare('SELECT 1 FROM outbox WHERE k=? AND event=?').get(r.key,'turn:'+latest.id) &&
      relay.desktop.cursor.get(r.key)?.last_turn===latest.id) return '等待绑定后的首轮任务。';
    const page=await relay.rpc.request('thread/items/list',{threadId:r.id,turnId:latest.id,limit:40,sortDirection:'desc'});
    const steps=progressText(page.data.map(x=>x.item).reverse());
    const state=latest.completedAt==null?'执行中':({completed:'已完成',interrupted:'已中断',failed:'失败'}[latest.status] || latest.status);
    return [r.name+' · '+state,...steps.map((s,i)=>(i+1)+'. '+s)].join('\n');
  }
  if (usage.has(text)) {
    if (r.kind!=='dm') return '请私聊机器人发送「用量」查看账号额度。';
    const [limits,activity]=await Promise.allSettled([
      relay.rpc.request('account/rateLimits/read',{excludeResetCreditDetails:true}),
      relay.rpc.request('account/usage/read',{})
    ]);
    const snapshot=limits.value?.rateLimits;
    const rows=[snapshot?.primary,snapshot?.secondary].filter(Boolean);
    const lines=['Codex 账号额度',...rows.map(w=>{
      const minutes=w.windowDurationMins;
      const period=minutes===10080?'每周':minutes && minutes%60===0?minutes/60+' 小时':minutes?minutes+' 分钟':'当前窗口';
      return period+'已用 '+w.usedPercent+'%'+(w.resetsAt?'，'+new Date(w.resetsAt*1000).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})+' 重置（北京时间）':'');
    })];
    if(!rows.length) lines.push('当前没有可用的额度窗口。');
    const daily=activity.value?.dailyUsageBuckets?.slice().sort((a,b)=>b.startDate.localeCompare(a.startDate))[0];
    if(daily) lines.push('最近有统计的日期 '+daily.startDate+' · '+Number(daily.tokens).toLocaleString('zh-CN')+' tokens');
    return lines.join('\n');
  }
}
