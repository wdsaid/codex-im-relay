import { queueAnswer } from './dingtalk-output.mjs';
import { withinManagedSandbox } from './session-settings.mjs';
import { randomUUID } from 'node:crypto';
import { DesktopChats, enqueueDesktop } from './desktop.mjs';
import { codexBin } from './config.mjs';

import { BindingPause,bindingAction } from './pause.mjs';
import { cardTrack,questionCard,commandPresentation,displayCard } from './dingtalk-cards.mjs';
import { readCommand, isControl, decisionPattern, answerPattern } from './commands.mjs';

function finalText(item) {
  return item?.type === 'agentMessage' && !item.moderation?.moderated &&
    (!item.phase || item.phase === 'final_answer') && item.text;
}

export class Relay {
  constructor(routes, store, rpc, enqueue = enqueueDesktop) {
    this.desktop = new DesktopChats(store,rpc);
    this.enqueue = enqueue;
    this.pause=new BindingPause(store);
    this.routes = routes;
    this.store = store;
    this.db = store.db;
    this.rpc = rpc;
    this.byId = new Map();
    this.usage = new Map();
    this.approvals = new Map();
    rpc.onMessage = msg => this.event(msg);
  }
  async bind(route) {
    this.pause.load(route);
    if (route.desktopThreadId) {
      await this.desktop.bind(route);
      this.recoverInbox(route);
      return;
    }
    const previous = this.db.prepare('SELECT * FROM threads WHERE k=?').get(route.key);
    const params = { cwd: route.cwd, sandbox: route.sandbox, approvalPolicy: 'on-request' };
    let thread;
    if (previous && this.routes.some(r=>r.desktopThreadId === previous.id)) throw Error('桌面绑定和托管绑定指向了同一聊天，请保留一个目标');
    if (previous) {
      this.byId.set(previous.id, route);
      try {
        const permission=this.db.prepare('SELECT permission FROM relay_settings WHERE k=?').get(route.key)?.permission;
        const resume={threadId:previous.id,...params,excludeTurns:true};
        if(permission && withinManagedSandbox(route.sandbox,permission)) {
          delete resume.sandbox;
          resume.permissions=permission;
        }
        ({ thread } = await this.rpc.request('thread/resume',resume));
      } catch (err) {
        // Codex may discard a never-used thread before it has a rollout.
        if (previous.used || !/no rollout found/i.test(err.message)) throw err;
        this.byId.delete(previous.id);
      }
    }
    if (!thread) {
      if(route.managedTitle) {
        params.threadSource='user';
        const matches=[];
        let cursor=null;
        do {
          const page=await this.rpc.request('project/list',{limit:100,cursor});
          matches.push(...page.data.filter(project=>project.roots.some(root=>root.path===route.cwd)));
          cursor=page.nextCursor;
        } while(cursor);
        if(matches.length!==1) throw Error('无法唯一匹配所选项目，未启动托管会话');
        params.projectId=matches[0].id;
      }
      ({ thread } = await this.rpc.request('thread/start',params));
      await this.rpc.request('thread/name/set', { threadId: thread.id, name: route.managedTitle || '传声筒 · ' + route.name });
      this.store.transaction(()=>{
        this.db.prepare('INSERT OR REPLACE INTO threads(k,id) VALUES(?,?)').run(route.key,thread.id);
        // A named, empty thread is hidden from desktop history until its first turn.
        if(route.managedTitle && !this.db.prepare("SELECT 1 FROM inbox WHERE k=? AND control=0 AND status='queued'").get(route.key)) {
          this.store.record(route.key,'group-start:'+thread.id,route.owner,
            '钉钉会话连接检查。请只回复「已就绪」。无需使用工具。',false);
        }
      });
    }
    route.id = thread.id;
    route.active = thread.status?.type === 'active';
    this.byId.set(thread.id, route);
    this.recoverInbox(route);
    const unfinished = new Set(this.db.prepare('SELECT id FROM turns WHERE k=?').all(route.key).map(row => row.id));
    if (unfinished.size) {
      let cursor = null;
      do {
        const page = await this.rpc.request('thread/turns/list', {
          threadId: thread.id, limit: 10, itemsView: 'full', cursor
        });
        for (const turn of page.data) {
          if (!unfinished.delete(turn.id)) continue;
          if (turn.status !== 'inProgress') this.finish(route,turn);
          else if (!route.active) this.finish(route,{...turn,status:'interrupted'});
        }
        cursor = page.nextCursor;
      } while (unfinished.size && cursor);
      for (const id of unfinished) this.finish(route, { id, status: 'interrupted' });
    }
  }
  recoverInbox(route) {
    // A crash between submitting to Codex and receiving its receipt is ambiguous.
    this.store.transaction(() => {
      const pending = this.db.prepare("SELECT msg FROM inbox WHERE k=? AND status='sending'").all(route.key);
      for (const {msg} of pending) {
        this.store.queue(route.key, 'uncertain:'+msg, '重启时一条指令正在提交，请在原会话核对后再决定是否重发。');
        this.store.status(route.key, msg, 'done');
      }
    });
  }
  receive(platform, msg) {
    if (!msg?.id || !msg.target || !msg.sender) return;
    const r = this.routes.find(r => r.platform === platform && r.kind === msg.kind && r.target === msg.target);
    if (r) this.record(r,msg);
  }
  record(r,msg) {
    if (!r.users.has(msg.sender)) return;
    if (r.paused || (r.muted && (!bindingAction.test(msg.text) || msg.contentOnly || msg.attachments?.length))) return;
    const control=!msg.attachments?.length && !msg.contentOnly && isControl(msg.text);
    const added=this.store.record(r.key,msg.id,msg.sender,msg.text || '',control,msg.attachments);
    if(added && !control && this.progress && r.active && r.platform==='dingtalk')
      this.store.queue(r.key,'waiting:'+msg.id,'已收到，正在处理前一条任务。',{track:cardTrack(r.key,'submit:'+msg.id),label:'Codex · 已排队'});
  }
  event({ method, params: p, id }) {
    const r = this.byId.get(p?.threadId);
    if (!r) return;
    if (method==='thread/tokenUsage/updated') {
      this.usage.set(r.id,p.tokenUsage);
    } else if (method === 'turn/started') {
      r.active = true;
      this.db.prepare('UPDATE threads SET used=1 WHERE k=?').run(r.key);
      this.db.prepare('INSERT OR IGNORE INTO turns(k,id) VALUES(?,?)').run(r.key,p.turn.id);
    } else if (method === 'thread/status/changed') {
      r.active = p.status.type === 'active';
    } else if (method === 'item/started') {
      this.store.transaction(()=>this.progress?.note(r,p.turnId,p.item));
    } else if(method==='item/completed' && p.item?.type==='collabAgentToolCall') {
      this.store.transaction(()=>this.progress?.note(r,p.turnId,p.item));
    } else if (method === 'item/completed' && finalText(p.item)) {
      this.db.prepare('INSERT OR REPLACE INTO turns(k,id,answer) VALUES(?,?,?)').run(r.key,p.turnId,p.item.text);
    } else if (method === 'turn/completed') {
      this.finish(r,p.turn);
      r.active = false;
    } else if (method === 'serverRequest/resolved') {
      for (const [code, a] of this.approvals) if (a.route === r && a.id === p.requestId) this.approvals.delete(code);
    } else if (id !== undefined && !r.muted) {
      const key = 'request:'+randomUUID();
      const canInteract=r.kind==='dm' || (r.platform==='dingtalk' && r.owner && r.users.has(r.owner));
      if (method==='item/tool/requestUserInput' && canInteract && p.questions?.length &&
          p.questions.every(q=>!q.isSecret && q.options?.length)) {
        const code=randomUUID().replaceAll('-','').slice(0,12);
        this.approvals.set(code,{route:r,id,turn:p.turnId,questions:p.questions});
        const lines=p.questions.map(q=>q.question+'\n'+q.options.map((o,i)=>(i+1)+'. '+o.label+(o.description?' — '+o.description:'')).join('\n'));
        const view=this.interactionCard(r,code,key,lines.join('\n'),p.questions);
        this.store.queue(r.key,key,[...lines,'按题目顺序回复「选择 '+code+' '+p.questions.map(()=>1).join(' ')+'」，数字为每题的选项序号。'].join('\n'),view);
      } else if (method === 'item/commandExecution/requestApproval' && canInteract && p.command && (!p.kind || p.kind === 'command')) {
        const code = randomUUID().replaceAll('-','').slice(0,12);
        this.approvals.set(code, { route: r, id, turn: p.turnId });
        const view=this.interactionCard(r,code,key,[p.command,p.cwd || r.cwd,p.reason].filter(Boolean).join('\n'));
        this.store.transaction(() => this.store.queue(r.key,key,
          ['Codex 请求执行以下命令', p.command, '目录 '+(p.cwd || r.cwd), p.reason, '同意 '+code+' 或 拒绝 '+code].filter(Boolean).join('\n'),view));
      } else {
        this.store.queue(r.key,key,'Codex 正在等待终端交互。请打开绑定的终端处理。');
      }
    }
  }
  interactionCard(route,code,event,body,questions) {
    if(route.platform!=='dingtalk') return;
    const pending=this.approvals.get(code);
    pending.track=cardTrack(route.key,event);
    return {track:pending.track,card:questionCard(code,body,questions)};
  }
  finish(r, turn) {
    const last = turn.items?.filter(finalText).at(-1)?.text ||
      this.db.prepare('SELECT answer FROM turns WHERE k=? AND id=?').get(r.key,turn.id)?.answer;
    const result = turn.status === 'completed' ? last || '本轮已完成，没有文本回复。' :
      turn.status === 'interrupted' ? '本轮已中断。' : 'Codex 本轮执行失败，详情请查看绑定的终端。';
    this.store.transaction(() => {
      this.progress?.finish(r,turn);
      if(!r.muted && !r.paused) {
        if(turn.items?.some(i=>i.type==='agentMessage' && i.moderation?.moderated)) this.store.queue(r.key,'turn:'+turn.id,'本轮已结束。');
        else queueAnswer(this.store,r,turn,result);
      }
      this.db.prepare('DELETE FROM turns WHERE k=? AND id=?').run(r.key,turn.id);
    });
    for (const [code,a] of this.approvals) if (a.route === r && a.turn === turn.id) this.approvals.delete(code);
  }
  command(r, text, sender, msg) {
    if (!text) return '这条消息没有可交给 Codex 的内容。请发送文字、图片或文件。';
    const decision=text.match(decisionPattern), answer=text.match(answerPattern);
    if (!decision && !answer) return readCommand(this,r,text,sender,msg);
    if (r.kind==='group' && sender!==r.owner) return '此操作需要绑定的群主处理。';
    const code=decision?.[2] || answer[1], pending=this.approvals.get(code);
    if (pending?.route!==r || Boolean(pending.questions)!==Boolean(answer)) return '编号已失效或不属于当前会话。';
    let result;
    if(answer) {
      const values=answer[2].trim().split(/\s+/);
      if(values.length!==pending.questions.length || pending.questions.some((q,i)=>!/^\d+$/.test(values[i]) || !q.options[Number(values[i])-1]))
        return '请按每道题的顺序各填写一个有效选项序号。';
      result={answers:Object.fromEntries(pending.questions.map((q,i)=>[q.id,{answers:[q.options[Number(values[i])-1].label]}]))};
    } else result={decision:decision[1]==='同意'?'accept':'decline'};
    this.rpc.send({id:pending.id,result});
    this.approvals.delete(code);
    return answer?'已提交本次选择。':'已提交本次审批决定。';
  }
  async pump(r) {
    // Process control messages during a running turn, including mobile approvals.
    const row = this.db.prepare("SELECT * FROM inbox WHERE k=? AND status='queued' AND (control=1 OR ?=0) ORDER BY rowid LIMIT 1")
      .get(r.key,Number(Boolean(r.active && !r.desktopThreadId)));
    if (!row) return false;
    if (!r.users.has(row.sender) || (r.muted && (!row.control || !bindingAction.test(row.body)))) {
      this.store.status(r.key,row.msg,'done');
      return true;
    }
    if (row.control) {
      if (/^(?:压缩上下文|停止本轮|\/compact|\/stop)$/.test(row.body)) this.store.status(r.key,row.msg,'sending');
      let result;
      try { result=await this.command(r,row.body,row.sender,row.msg); }
      catch { result='未取得 Codex 的操作回执，可在原会话核对或重查状态。'; }
      this.store.transaction(() => {
        const view=result?.view || commandPresentation(r,row.body,this.groups,result,this.routes);
        result=result?.text ?? result;
        // A form update does not create a new DM. Deliver the actionable receipt first.
        const settingsTrack=row.msg.startsWith('settings:') && row.msg.split(':')[1];
        const edit=settingsTrack && view?.action==='settings' && this.db.prepare("SELECT 1 FROM ding_card_actions WHERE k=? AND track=? AND action='settings'").get(r.key,settingsTrack);
        this.store.queue(r.key,'reply:'+row.msg,result,edit?{updateTrack:settingsTrack,card:view.card}:view);
        if(row.msg.startsWith('launch:') && this.db.prepare("SELECT 1 FROM ding_card_actions WHERE k=? AND track=? AND action='launch'").get(r.key,row.msg.slice(7))) {
          this.store.queue(r.key,'form:'+row.msg,result,{updateTrack:row.msg.slice(7),
            card:{params:{card_status:'submitted',form_btn_text:'已提交',question_desc:result}}});
        }
        this.store.status(r.key,row.msg,'done');
      });
    } else {
      if (row.media) {
        try {
          const paths=await this.stageFiles(r,row.msg,JSON.parse(row.media));
          row.body=[row.body,'钉钉附件（本机文件）',...paths].filter(Boolean).join('\n');
        } catch (error) {
          const reason=/^(钉钉 API [\w.-]+|附件下载 HTTP \d{3}|单条消息.{1,28}|附件地址无效|钉钉未返回附件下载地址)$/.test(error.message)
            ? error.message : String(error.cause?.code || error.code || error.name).replace(/[^\w.-]/g,'').slice(0,64);
          console.error('钉钉附件处理未完成：'+reason);
          this.store.transaction(()=>{
            const voice=JSON.parse(row.media).some(file=>file.voice);
            this.store.queue(r.key,'media:'+row.msg,voice?'这条语音未能完成下载或转写。可以重发语音，或在群里补发文字。':'附件未能交给 Codex。请核对文件权限和大小后重发（每条最多 8 个，共 20 MiB）。');
            this.store.status(r.key,row.msg,'done');
          });
          return true;
        }
      }
      if(r.muted || r.paused) { this.store.status(r.key,row.msg,'done'); return true; }
      this.store.status(r.key,row.msg,'sending');
      if (r.desktopThreadId) {
        const track=cardTrack(r.key,'submit:'+row.msg);
        const tracked=this.progress && r.platform==='dingtalk';
        if(tracked) {
          this.store.queue(r.key,'waiting:'+row.msg,'已收到，正在提交到桌面会话。',{track,label:'Codex · 准备提交'});
          this.progress.submitted(r,row.msg,row.body);
        }
        let accepted=true;
        let receipt = '已加入桌面聊天队列，处理结果会发回这里。';
        try { await this.enqueue(codexBin,r.desktopThreadId,row.body); }
        catch { accepted=false; receipt = '未取得桌面队列回执，请在原聊天核对后再决定是否重发。'; }
        this.store.transaction(()=>{
          if(accepted && tracked) r.pendingDesktopWake={msg:row.msg,after:r.pendingDesktopWake?.after || Date.now()+15000};
          const label=accepted?'Codex · 已排队':'Codex · 待核对';
          const observed=tracked && this.db.prepare('SELECT turn FROM ding_queue_link WHERE k=? AND msg=?').get(r.key,row.msg)?.turn;
          if(!observed) this.store.queue(r.key,'submit:'+row.msg,receipt,tracked?{updateTrack:track,card:displayCard(receipt,false,label)}:{track,label});
          this.store.status(r.key,row.msg,'done');
        });
        return true;
      }
      r.active = true;
      try {
        const selection=this.db.prepare('SELECT model FROM relay_model WHERE k=?').get(r.key);
        const saved=this.db.prepare('SELECT fast,effort FROM relay_settings WHERE k=?').get(r.key);
        const receipt=await this.rpc.request('turn/start', { threadId: r.id, ...(selection ? {model:selection.model} : {}),...(saved?.effort?{effort:saved.effort}:{}),...(saved?.fast!=null?{serviceTier:saved.fast?'priority':null}:{}),input: [{ type:'text', text:row.body, text_elements:[] }] });
        if(receipt?.turn?.id && this.progress && r.platform==='dingtalk' &&
          this.db.prepare('SELECT 1 FROM outbox WHERE k=? AND event=?').get(r.key,'waiting:'+row.msg)) {
          this.progress.submitted(r,row.msg,row.body);
          this.progress.observeInput(r,receipt.turn.id,{id:'managed:'+row.msg,content:[{type:'text',text:row.body}]});
        }
      } catch {
        // A timed-out RPC could still have started a turn; do not replay it.
        const {thread} = await this.rpc.request('thread/read', {threadId:r.id});
        r.active = thread.status.type === 'active';
        this.store.queue(r.key,'failed:'+row.msg,'未取得 Codex 的提交回执，请在终端核对这条消息。');
      }
      this.store.status(r.key,row.msg,'done');
    }
    return true;
  }
}
