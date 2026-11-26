import { createHash } from 'node:crypto';
import { cardTrack, displayCard } from './dingtalk-cards.mjs';
import { progressText } from './commands.mjs';

export class ProgressCards {
  constructor(store,channel,rpc) {
    this.rpc=rpc;
    this.db=store.db;
    this.store=store;
    this.channel=channel;
    this.blockedUntil=0;
    this.db.exec(`CREATE TABLE IF NOT EXISTS ding_progress(
      k TEXT,turn TEXT,steps TEXT DEFAULT '[]',total INTEGER DEFAULT 0,phase TEXT,
      rev INTEGER DEFAULT 1,sent INTEGER DEFAULT 0,due INTEGER DEFAULT 0,PRIMARY KEY(k,turn));
      CREATE TABLE IF NOT EXISTS ding_queue_link(k TEXT,msg TEXT,digest TEXT,stamp INTEGER,turn TEXT,item TEXT,PRIMARY KEY(k,msg),UNIQUE(k,turn,item));
      CREATE TABLE IF NOT EXISTS ding_turn_user(k TEXT,turn TEXT,item TEXT,PRIMARY KEY(k,turn,item));
      CREATE TABLE IF NOT EXISTS ding_agent_progress(k TEXT,turn TEXT,agent TEXT,label TEXT,state TEXT,PRIMARY KEY(k,turn,agent));
      CREATE TABLE IF NOT EXISTS ding_agent_steps(k TEXT,turn TEXT,agent TEXT,steps TEXT,due INTEGER,PRIMARY KEY(k,turn,agent));
      CREATE TABLE IF NOT EXISTS ding_progress_item(k TEXT,turn TEXT,item TEXT,PRIMARY KEY(k,turn,item));`);
  }
  submitted(r,msg,body) {
    const digest=createHash('sha256').update(body).digest('hex');
    this.db.prepare('INSERT OR IGNORE INTO ding_queue_link(k,msg,digest,stamp) VALUES(?,?,?,?)').run(r.key,msg,digest,Date.now());
  }
  observeInput(r,turn,item) {
    const inserted=this.db.prepare('INSERT OR IGNORE INTO ding_turn_user VALUES(?,?,?)').run(r.key,turn,item.id);
    if(!inserted.changes) return;
    const body=item.content?.filter(part=>part.type==='text').map(part=>part.text).join('');
    if(!body) return;
    const digest=createHash('sha256').update(body).digest('hex');
    const match=this.db.prepare('SELECT msg FROM ding_queue_link WHERE k=? AND digest=? AND turn IS NULL AND stamp BETWEEN ? AND ? ORDER BY rowid LIMIT 1')
      .get(r.key,digest,Date.now()-7*86400000,(item.startedAtMs || Date.now())+1000);
    if(!match) return;
    this.db.prepare('UPDATE ding_queue_link SET turn=?,item=? WHERE k=? AND msg=?').run(turn,item.id,r.key,match.msg);
    const count=this.db.prepare('SELECT count(*) n FROM ding_turn_user WHERE k=? AND turn=?').get(r.key,turn).n;
    const status=count>1?'已并入正在处理的这一轮':'已进入本轮处理';
    this.store.queue(r.key,'accepted:'+match.msg,status,{updateTrack:cardTrack(r.key,'submit:'+match.msg),card:displayCard(status,false,'Codex · '+status)});
  }
  note(r,turn,item) {
    if(r.muted || r.platform!=='dingtalk' || !turn || !item?.id) return;
    if(item.type==='userMessage' && r.desktopThreadId) {this.observeInput(r,turn,item);return;}
    const [label]=progressText([item]);
    if(!label) return;
    if(item.type==='collabAgentToolCall') {
      const states={pendingInit:'启动中',running:'运行中',completed:'已交回',interrupted:'已中断',errored:'出错',shutdown:'已关闭',notFound:'无法定位'};
      for(const [id,agent] of Object.entries(item.agentsStates || {})) {
        const state=states[agent?.status];
        if(!state) continue;
        const change=this.db.prepare(`INSERT INTO ding_agent_progress VALUES(?,?,?,?,?) ON CONFLICT(k,turn,agent)
          DO UPDATE SET state=excluded.state WHERE state!=excluded.state`).run(r.key,turn,id,'子代理 '+id.slice(-6),state);
        if(change.changes) this.db.prepare('UPDATE ding_progress SET rev=rev+1 WHERE k=? AND turn=?').run(r.key,turn);
      }
    }
    const seen=this.db.prepare('INSERT OR IGNORE INTO ding_progress_item VALUES(?,?,?)').run(r.key,turn,item.id);
    if(!seen.changes) return;
    const previous=this.db.prepare('SELECT steps,phase FROM ding_progress WHERE k=? AND turn=?').get(r.key,turn);
    if(previous && previous.phase!=='处理中') return;
    if(item.type==='subAgentActivity' && item.agentThreadId) {
      const state={started:'运行中',interacted:'运行中',completed:'已交回',interrupted:'已中断'}[item.kind];
      if(state) this.db.prepare('INSERT OR REPLACE INTO ding_agent_progress VALUES(?,?,?,?,?)').run(r.key,turn,item.agentThreadId,item.agentPath || '子代理',state);
    }
    const steps=[...JSON.parse(previous?.steps || '[]'),label].slice(-12);
    this.db.prepare(`INSERT INTO ding_progress(k,turn,steps,total,phase) VALUES(?,?,?,1,'处理中')
      ON CONFLICT(k,turn) DO UPDATE SET steps=excluded.steps,total=total+1,rev=rev+1`).run(r.key,turn,JSON.stringify(steps));
  }
  finish(r,turn) {
    if(r.platform!=='dingtalk') return;
    const phase={completed:'完成',failed:'失败',interrupted:'中断'}[turn.status];
    if(phase) {
      for(const {msg} of this.db.prepare('SELECT msg FROM ding_queue_link WHERE k=? AND turn=?').all(r.key,turn.id)) {
        const status='本条消息所在轮次已'+phase;
        this.store.queue(r.key,'closed:'+msg,status,{updateTrack:cardTrack(r.key,'submit:'+msg),card:displayCard(status,true,'Codex · '+phase)});
      }
    }
    if(phase) this.db.prepare("UPDATE ding_progress SET phase=?,rev=rev+1,due=0 WHERE k=? AND turn=? AND phase='处理中'").run(phase,r.key,turn.id);
  }
  async childSteps(r) {
    if(!this.rpc) return;
    const agent=this.db.prepare(`SELECT a.*,s.steps FROM ding_agent_progress a JOIN ding_progress p USING(k,turn)
      LEFT JOIN ding_agent_steps s USING(k,turn,agent) WHERE a.k=? AND (p.phase='处理中' OR (p.phase='完成' AND a.state IN ('启动中','运行中') AND p.due>?)) AND coalesce(s.due,0)<?
      ORDER BY coalesce(s.due,0) LIMIT 1`).get(r.key,Date.now()-86400000,Date.now());
    if(!agent) return;
    let steps=agent.steps || '[]';
    try {
      const {data}=await this.rpc.request('thread/turns/list',{threadId:agent.agent,sortDirection:'desc',limit:1,itemsView:'notLoaded'});
      if(data[0]) {
        const items=await this.rpc.request('thread/items/list',{threadId:agent.agent,turnId:data[0].id,sortDirection:'desc',limit:15});
        steps=JSON.stringify(progressText(items.data.map(x=>x.item).reverse()).slice(-3));
        const state=data[0].completedAt && {completed:'已交回',interrupted:'已中断',failed:'出错'}[data[0].status];
        if(state && state!==agent.state) {
          this.db.prepare('UPDATE ding_agent_progress SET state=? WHERE k=? AND turn=? AND agent=?').run(state,r.key,agent.turn,agent.agent);
          this.db.prepare('UPDATE ding_progress SET rev=rev+1 WHERE k=? AND turn=?').run(r.key,agent.turn);
        }
      }
    } catch { /* Older Codex versions may only expose the agent lifecycle. */ }
    this.db.prepare('INSERT OR REPLACE INTO ding_agent_steps VALUES(?,?,?,?,?)').run(r.key,agent.turn,agent.agent,steps,Date.now()+10000);
    if(steps!==(agent.steps || '[]')) this.db.prepare('UPDATE ding_progress SET rev=rev+1 WHERE k=? AND turn=?').run(r.key,agent.turn);
  }
  async deliver(r) {
    if(r.paused || r.muted || Date.now()<this.blockedUntil) return false;
    await this.childSteps(r);
    const row=this.db.prepare('SELECT * FROM ding_progress WHERE k=? AND sent<rev AND due<=? ORDER BY rowid LIMIT 1').get(r.key,Date.now());
    if(!row) return false;
    const agents=this.db.prepare('SELECT label,state,s.steps FROM ding_agent_progress LEFT JOIN ding_agent_steps s USING(k,turn,agent) WHERE k=? AND turn=? ORDER BY ding_agent_progress.rowid LIMIT 20').all(r.key,row.turn);
    const waiting=agents.filter(a=>['启动中','运行中'].includes(a.state)).length;
    const phase=row.phase==='完成' && waiting?'主会话已回复 · 等待 '+waiting+' 个子代理':row.phase;
    const text=[r.name+' · '+phase+' · '+row.total+' 步',...JSON.parse(row.steps).map((s,i,a)=>(row.total-a.length+i+1)+'. '+s),...agents.flatMap(a=>[a.label+' · '+a.state,...JSON.parse(a.steps || '[]').map(step=>'　'+step)])].join('\n');
    try {
      await this.channel.sendCard(r,cardTrack(r.key,row.turn),displayCard(text,row.phase!=='处理中' && !waiting,'Codex · '+phase),row.sent>0);
    } catch(err) {
      // Text replies have a separate outbox, so a card permission error cannot delay final results.
      const wait=/AccessDenied/.test(err.message)?300000:30000;
      if(/AccessDenied/.test(err.message)) this.blockedUntil=Date.now()+wait;
      this.db.prepare('UPDATE ding_progress SET due=? WHERE k=? AND turn=?').run(Date.now()+wait,r.key,row.turn);
      return false;
    }
    this.db.prepare('UPDATE ding_progress SET sent=?,due=? WHERE k=? AND turn=?').run(row.rev,Date.now()+2000,r.key,row.turn);
    return true;
  }
}
