import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { projectToken } from './dingtalk-cards.mjs';
import { basename, join } from 'node:path';
import { sessionRoutes } from './config.mjs';
import { inSidebarProject, launchId, launchPrompt, sidebarProject, sidebarState } from './sidebar-project.mjs';
import { THREAD_ID } from './desktop.mjs';

export function groupTitle(cwd,name) {
  const compact=s=>Array.from(s.trim().replace(/\s+/gu,' '));
  const project=compact(basename(cwd) || cwd), chat=compact(name);
  const prefix=project.slice(0,Math.min(47-Math.min(chat.length,20),project.length)).join('');
  return prefix+' · '+chat.slice(0,47-Array.from(prefix).length).join('');
}

// Each app/owner pair has its own registrations, even if credentials are switched.
export class DingGroups {
  constructor(store, env, settings, staticRoutes, readSidebar=sidebarState) {
    this.store = store;
    this.db = store.db;
    this.env = env;
    this.settings = settings;
    this.readSidebar=readSidebar;
    this.scope = JSON.stringify([env.DINGTALK_CLIENT_ID, settings.owner]);
    if(staticRoutes.some(route=>route.desktopThreadId && [settings.dispatcherThreadId,settings.dispatcherCandidateThreadId].includes(route.desktopThreadId))) {
      throw Error('后台接单聊天不能同时作为固定收发绑定');
    }
    this.staticRoutes = staticRoutes;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ding_retirement(scope TEXT,thread TEXT,room TEXT,archived INTEGER NOT NULL,
        state TEXT NOT NULL,due INTEGER DEFAULT 0,PRIMARY KEY(scope,thread,room));
      CREATE TABLE IF NOT EXISTS ding_room_address(scope TEXT,room TEXT,chatid TEXT,PRIMARY KEY(scope,room));
      CREATE TABLE IF NOT EXISTS ding_room_titles(scope TEXT,room TEXT,title TEXT,due INTEGER DEFAULT 0,PRIMARY KEY(scope,room));
      CREATE TABLE IF NOT EXISTS ding_launch(scope TEXT,msg TEXT,thread TEXT NOT NULL,PRIMARY KEY(scope,msg));
      CREATE TABLE IF NOT EXISTS ding_dispatch_consent(scope TEXT PRIMARY KEY,thread TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ding_sidebar_launch(scope TEXT,msg TEXT,request TEXT UNIQUE,cwd TEXT,name TEXT,project TEXT,
        dm TEXT,chat TEXT,submitted INTEGER,PRIMARY KEY(scope,msg),UNIQUE(scope,chat));
      CREATE TABLE IF NOT EXISTS ding_projects(scope TEXT, cwd TEXT, since INTEGER, PRIMARY KEY(scope,cwd));
      CREATE TABLE IF NOT EXISTS ding_room_creation(scope TEXT, thread TEXT, room TEXT,
        PRIMARY KEY(scope, thread), UNIQUE(scope, room));
      CREATE TABLE IF NOT EXISTS ding_groups(scope TEXT, thread TEXT, cwd TEXT NOT NULL, name TEXT NOT NULL,
        target TEXT, mode TEXT NOT NULL, code TEXT, expires INTEGER, due INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0,
        PRIMARY KEY(scope,thread), UNIQUE(scope,target), UNIQUE(scope,code));
    `);
    const consent=this.db.prepare('SELECT thread FROM ding_dispatch_consent WHERE scope=?').get(this.scope);
    if(!settings.dispatcherThreadId && consent && consent.thread===settings.dispatcherCandidateThreadId) settings.dispatcherThreadId=consent.thread;
  }

  row(thread) {
    return this.db.prepare('SELECT * FROM ding_groups WHERE scope=? AND thread=?').get(this.scope,thread);
  }

  enroll(thread, mode) {
    if(thread.id===this.settings.dispatcherThreadId) throw Error('后台接单聊天不能绑定钉钉群');
    if (!THREAD_ID.test(thread.id)) throw Error('需要有效的桌面聊天 UUID');
    if (this.staticRoutes.some(r=>r.desktopThreadId===thread.id || r.id===thread.id)) throw Error('此聊天已有固定绑定');
    let row = this.row(thread.id);
    if (row?.target || (row && mode === 'project')) return row;
    if (row?.mode === 'project' && mode === 'auto') return row;
    if (row && row.mode !== mode) {
      const uncertain=this.db.prepare('SELECT 1 FROM ding_room_creation WHERE scope=? AND thread=? AND room IS NULL').get(this.scope,thread.id);
      if (!(uncertain && mode==='pair')) throw Error('此聊天已有待完成的建群或配对请求');
      this.db.prepare("UPDATE ding_groups SET mode='pair' WHERE scope=? AND thread=?").run(this.scope,thread.id);
      row=this.row(thread.id);
    }
    if (!row) {
      this.db.prepare('INSERT INTO ding_groups(scope,thread,cwd,name,mode) VALUES(?,?,?,?,?)')
        .run(this.scope,thread.id,realpathSync(thread.cwd),thread.name?.trim() || thread.id.slice(0,8),mode);
    }
    if (mode==='pair' && !(row?.expires > Date.now())) {
      this.db.prepare('UPDATE ding_groups SET code=?, expires=? WHERE scope=? AND thread=?')
        .run(randomBytes(8).toString('hex'),Date.now()+15*60_000,this.scope,thread.id);
    }
    return this.row(thread.id);
  }

  launchProjects() {
    try {
      const state=this.readSidebar();
      return this.settings.projects.filter(cwd=>sidebarProject(state,cwd));
    } catch {return [];}
  }

  launch(msg,text,dm) {
    const projects=this.settings.projects;
    if(text==='新建' || text==='/new') {
      const available=this.launchProjects();
      return available.length ? ['可新建桌面会话的项目',...available.map(cwd=>(projects.indexOf(cwd)+1)+'. '+cwd),
        '发送「新建 项目编号 会话名」。群消息沿用桌面聊天的权限和审批，核对项目后创建专用群。'].join('\n') :
        '当前没有可用的 Codex 桌面项目。请在桌面添加已配置的项目目录后重试。';
    }
    const match=/^(?:新建|\/new) ([1-9]\d*|@[a-f0-9]{64}) (.{1,60})$/u.exec(text);
    const selected=match?.[1];
    const cwd=selected?.startsWith('@') ? projects.find(p=>projectToken(p)===selected.slice(1)) : projects[Number(selected)-1];
    const name=match?.[2]?.trim();
    if(!cwd || !name) return '发送「新建」可查看项目编号，会话名最长 60 个字符。';
    if(this.db.prepare('SELECT 1 FROM ding_launch WHERE scope=? AND msg=?').get(this.scope,msg)) return '该请求已在旧版传声筒登记。';
    let project;
    try {project=sidebarProject(this.readSidebar(),cwd);} catch {return '暂时无法读取 Codex 桌面项目，请稍后重新发送「新建」。';}
    if(!project) return '桌面端无法按目录唯一找到项目 '+cwd+'。请先在 Codex 添加或核对该项目，再发送「新建」。';
    const request=randomUUID();
    this.db.prepare('INSERT OR IGNORE INTO ding_sidebar_launch(scope,msg,request,cwd,name,project,dm,submitted) VALUES(?,?,?,?,?,?,?,?)')
      .run(this.scope,msg,request,cwd,name,project,dm || null,null);
    const saved=this.db.prepare('SELECT * FROM ding_sidebar_launch WHERE scope=? AND msg=?').get(this.scope,msg);
    if(saved.chat) return '已在「'+basename(saved.cwd)+'」创建「'+saved.name+'」。';
    if(!this.settings.dispatcherThreadId) return '「'+saved.name+'」已排队，后台接单服务待启用。启用后会继续处理，并在这里发回群入口。'+this.setupNotice();
    return '已收到「'+saved.name+'」。机器人会在「'+basename(saved.cwd)+'」创建会话，完成后把群入口发到这里。';
  }

  setupNotice() {
    const id=this.settings.dispatcherCandidateThreadId;
    const row=id && this.row(id);
    if(!row || this.settings.dispatcherThreadId) return '';
    return '可复用测试聊天「'+row.name+'」接单。启用后会停止该测试群的转发并保留群记录。每次新建会多用一轮 Codex。确认启用请在本私聊回复「启用自动新建 '+id.slice(0,8)+'」。';
  }

  enableDispatcher(code,routes) {
    const id=this.settings.dispatcherCandidateThreadId;
    if(!id || code!==id.slice(0,8) || !this.row(id)) return '启用编号无效，请重新查看机器人私聊的启用说明。';
    if(this.settings.dispatcherThreadId) return '后台自动新建已启用。';
    this.db.prepare('INSERT OR REPLACE INTO ding_dispatch_consent VALUES(?,?)').run(this.scope,id);
    this.settings.dispatcherThreadId=id;
    const index=routes.findIndex(r=>r.desktopThreadId===id);
    if(index>=0) {
      routes[index].paused=true;
      routes[index].muted=true;
      routes[index].retired=true;
      routes.splice(index,1);
    }
    return '已启用自动新建。以后只需在钉钉私聊发送「新建」，选项目并提交，群入口会发到这里。';
  }

  pendingLaunches(dm) {
    return this.db.prepare(`SELECT s.name,s.submitted,s.chat FROM ding_sidebar_launch s
      LEFT JOIN ding_groups g ON g.scope=s.scope AND g.thread=s.chat
      WHERE s.scope=? AND s.dm=? AND (s.chat IS NULL OR g.target IS NULL)
      ORDER BY s.rowid DESC`).all(this.scope,dm);
  }

  awaitingDesktop() {
    return Boolean(this.db.prepare('SELECT 1 FROM ding_sidebar_launch WHERE scope=? AND chat IS NULL AND submitted>? LIMIT 1')
      .get(this.scope,Date.now()-120000));
  }

  async dispatchLaunch(enqueue, wake) {
    if(!this.settings.dispatcherThreadId) return;
    if(wake && Date.now()>=(this.nextDispatcherCheck || 0)) {
      const pending=this.db.prepare(`SELECT request FROM ding_sidebar_launch
        WHERE scope=? AND chat IS NULL AND submitted>0 AND submitted<=?`).all(this.scope,Date.now()-5000);
      this.nextDispatcherCheck=Date.now()+(pending.length?30000:5000);
      if(pending.length) {
        try {await wake(this.settings.dispatcherThreadId,pending.map(job=>job.request));}
        catch { console.error('接单桌面暂未唤醒，将核对原队列并重试'); }
      }
    }
    const delayed=this.db.prepare(`SELECT s.* FROM ding_sidebar_launch s WHERE scope=? AND chat IS NULL AND dm IS NOT NULL
      AND submitted>0 AND submitted<=? AND NOT EXISTS(SELECT 1 FROM outbox WHERE k=s.dm AND event='sidebar-wait:'||s.request) LIMIT 1`).get(this.scope,Date.now()-120000);
    if(delayed) this.store.queue(delayed.dm,'sidebar-wait:'+delayed.request,
      '「'+delayed.name+'」正在等待后台建会话。完成后会在这里发回群入口，可发送「会话」查看进度。');
    const job=this.db.prepare(`SELECT s.* FROM ding_sidebar_launch s JOIN ding_projects p ON p.scope=s.scope AND p.cwd=s.cwd
      WHERE s.scope=? AND coalesce(submitted,0)=0 AND chat IS NULL ORDER BY s.rowid LIMIT 1`).get(this.scope);
    if(!job) return;
    // Record before enqueue: a timeout after the queue write cannot safely be replayed.
    this.db.prepare('UPDATE ding_sidebar_launch SET submitted=? WHERE request=?').run(Date.now(),job.request);
    try {
      // Supply the complete call so the dispatcher can validate and create in one tool round trip.
      const target=JSON.stringify({projectId:job.project,cwd:job.cwd,titleCodePoints:Array.from(job.name,c=>c.codePointAt(0)),prompt:launchPrompt(job.request)});
      await enqueue(this.settings.dispatcherThreadId,[
        '用户在钉钉要求新建本地 Codex 会话。直接用一次 functions.exec 执行以下代码，完成后返回。无需等待新聊天回复。',
        'const job='+target+';',
        'const list=await tools.mcp__codex_app__list_projects({});',
        'const match=JSON.parse(list.content[0].text).projects.some(p=>p.hostId==="local" && p.projectId===job.projectId && p.path===job.cwd);',
        'if(!match) throw Error("所选项目不可用");',
        'const result=await tools.mcp__codex_app__create_thread({target:{type:"project",projectId:job.projectId,environment:{type:"local"}},title:String.fromCodePoint(...job.titleCodePoints),prompt:job.prompt});',
        'text(result.content);'
      ].join('\n'));
    } catch {
      if(job.dm) this.store.queue(job.dm,'dispatch:'+job.request,'后台暂未返回接单回执。如果创建成功，群入口会发到这里。');
    }
  }

  async acceptLaunch(t,request,rpc) {
    const job=this.db.prepare('SELECT * FROM ding_sidebar_launch WHERE scope=? AND request=?').get(this.scope,request);
    if(!job || job.chat || job.cwd!==t.cwd || !inSidebarProject(this.readSidebar(),t.cwd,t.id,job.project)) return;
    if(t.name!==job.name) await rpc.request('thread/name/set',{threadId:t.id,name:job.name});
    const {thread}=await rpc.request('thread/read',{threadId:t.id});
    if(thread.name!==job.name || thread.cwd!==job.cwd || !inSidebarProject(this.readSidebar(),t.cwd,t.id,job.project)) return;
    this.store.transaction(()=>{
      this.enroll({...t,name:job.name},'project');
      this.db.prepare('UPDATE ding_sidebar_launch SET chat=? WHERE scope=? AND request=?').run(t.id,this.scope,request);
      if(job.dm) this.store.queue(job.dm,'sidebar:'+request,'已在 Codex 项目「'+basename(job.cwd)+'」创建「'+job.name+'」，正在准备专用群。');
    });
  }

  pair(msg) {
    const match = msg?.text?.match(/^绑定 ([0-9a-f]{16})$/);
    if (msg?.kind!=='group' || msg.contentOnly || msg.attachments?.length || !match) return false;
    if (msg.sender!==this.settings.owner || !msg.target) return true;
    if (this.staticRoutes.some(r=>r.platform==='dingtalk' && r.kind==='group' && r.target===msg.target)) return true;
    this.db.prepare(`UPDATE OR IGNORE ding_groups SET target=?,code=NULL,expires=NULL
      WHERE scope=? AND mode='pair' AND code=? AND expires>? AND target IS NULL`)
      .run(msg.target,this.scope,match[1],Date.now());
    return true;
  }

  route(row) {
    // Same normalization as a manually configured route. Include the UUID in the
    // display name so independent chats with the same title remain distinguishable.
    const name = row.name+' · '+row.thread.slice(0,8);
    const route=sessionRoutes([{platform:'dingtalk',kind:'group',target:row.target,users:[this.settings.owner],
      ...(row.mode==='managed'?{sandbox:'read-only'}:{desktopThreadId:row.thread}),name,cwd:row.cwd}],join(row.cwd,'config.json'),this.env)[0];
    route.groupBindingId=row.thread;
    if(row.mode==='managed') route.managedTitle=row.name;
    return route;
  }

  conversationLink(route) {
    if(route.platform!=='dingtalk' || route.kind!=='group' || route.appId!==this.env.DINGTALK_CLIENT_ID) return;
    const corpId=this.settings.corpId || this.settings.ownerProfile?.split(':')[0];
    const chatId=this.db.prepare('SELECT chatid FROM ding_room_address WHERE scope=? AND room=?').get(this.scope,route.target)?.chatid;
    if(!corpId || !chatId) return;
    const url=new URL('https://applink.dingtalk.com/page/conversation');
    url.searchParams.set('corpId',corpId);
    url.searchParams.set('chatId',chatId);
    return url.href;
  }

  notifyLaunchReady(route) {
    const job=this.db.prepare('SELECT dm,request,name FROM ding_sidebar_launch WHERE scope=? AND chat=?')
      .get(this.scope,route.desktopThreadId || null);
    if(!job?.dm) return;
    const url=this.conversationLink(route);
    const body='「'+groupTitle(route.cwd,job.name)+'」已就绪。'+
      (url?'[进入钉钉群]('+url+')':'打开钉钉中的同名群')+(this.settings.ordinaryMessagesSince?'。可在群输入框直接发送文字、语音、图片或文件。':'。可在群内 @机器人发送消息。')+'\n[在 Mac 的 Codex 打开此会话](codex://threads/'+route.desktopThreadId+')';
    this.store.queue(job.dm,'room-ready:'+job.request+':'+route.target,body,{label:'Codex · 专用群已就绪'});
  }

  ready() {
    return this.db.prepare(`SELECT * FROM ding_groups g WHERE scope=? AND thread<>? AND target IS NOT NULL AND NOT EXISTS
      (SELECT 1 FROM ding_retirement d WHERE d.scope=g.scope AND d.thread=g.thread AND d.room=g.target AND d.state='done')`).all(this.scope,this.settings.dispatcherThreadId || '');
  }

  async provision(create, channel) {
    const pending = this.db.prepare(`SELECT * FROM ding_groups WHERE scope=? AND thread<>? AND mode IN ('auto','project','managed')
      AND target IS NULL AND due<=?
      AND NOT EXISTS (SELECT 1 FROM ding_room_creation c WHERE c.scope=ding_groups.scope
        AND c.thread=ding_groups.thread AND c.room IS NULL)
      ORDER BY due, rowid LIMIT 1`).get(this.scope,this.settings.dispatcherThreadId || '',Date.now());
    if (!pending) return;
    if (this.staticRoutes.some(r=>r.desktopThreadId===pending.thread || r.id===pending.thread)) {
      this.db.prepare('UPDATE ding_groups SET due=? WHERE scope=? AND thread=?').run(Date.now()+900000,this.scope,pending.thread);
      return;
    }
    try {
      const saved=this.db.prepare('SELECT room FROM ding_room_creation WHERE scope=? AND thread=?').get(this.scope,pending.thread);
      let target;
      if (this.settings.templateId && !saved) {
        const generation=this.db.prepare("SELECT room FROM ding_retirement WHERE scope=? AND thread=? AND state='done' ORDER BY rowid DESC LIMIT 1").get(this.scope,pending.thread);
        // Scene-group API keys are idempotent; a restored conversation needs a fresh generation.
        const uuid=generation ? createHash('sha256').update(pending.thread+generation.room).digest('hex').slice(0,32) : pending.thread;
        target=await create({...pending,thread:uuid},this.settings);
      } else {
        target=saved?.room;
        if (!target) {
          const receipt=await channel.createPrivateGroup(pending,this.settings.owner,()=>{
            this.db.prepare('INSERT INTO ding_room_creation(scope,thread) VALUES(?,?)').run(this.scope,pending.thread);
          });
          target=receipt.room;
          this.store.transaction(()=>{
            this.db.prepare('UPDATE ding_room_creation SET room=? WHERE scope=? AND thread=?').run(target,this.scope,pending.thread);
            this.db.prepare('INSERT INTO ding_room_address VALUES(?,?,?)').run(this.scope,target,receipt.chatid || null);
            this.db.prepare('INSERT OR REPLACE INTO ding_room_titles VALUES(?,?,?,0)').run(this.scope,target,groupTitle(pending.cwd,pending.name));
          });
        }
        await channel.installGroupBot(target);
      }
      if (!target || this.staticRoutes.some(r=>r.platform==='dingtalk' && r.kind==='group' && r.target===target)) {
        throw Error('建群结果为空或与已绑定群冲突');
      }
      this.store.transaction(()=>{
        this.db.prepare('INSERT OR IGNORE INTO ding_room_creation(scope,thread,room) VALUES(?,?,?)').run(this.scope,pending.thread,target);
        this.db.prepare('UPDATE ding_groups SET target=? WHERE scope=? AND thread=?').run(target,this.scope,pending.thread);
      });
    } catch (err) {
      if (err.rejected) this.db.prepare('DELETE FROM ding_room_creation WHERE scope=? AND thread=? AND room IS NULL').run(this.scope,pending.thread);
      this.db.prepare('UPDATE ding_groups SET due=?,attempts=attempts+1 WHERE scope=? AND thread=?')
        .run(Date.now()+Math.min(900000,15000*2**Math.min(6,pending.attempts)),this.scope,pending.thread);
      console.error('钉钉会话群创建未完成：'+err.message);
    }
  }

  async syncTitles(routes,rpc,channel) {
    const rows=this.db.prepare(`SELECT g.*,t.title,a.chatid FROM ding_groups g
      JOIN ding_room_creation c ON c.scope=g.scope AND c.thread=g.thread AND c.room=g.target
      LEFT JOIN ding_room_address a ON a.scope=g.scope AND a.room=g.target
      LEFT JOIN ding_room_titles t ON t.scope=g.scope AND t.room=g.target
      WHERE g.scope=? AND g.mode IN ('auto','project','managed') AND coalesce(t.due,0)<=?`).all(this.scope,Date.now());
    for(const row of rows) {
      const route=routes.find(r=>r.platform==='dingtalk' && r.kind==='group' && r.target===row.target);
      if(!route?.id || route.paused || route.retired || this.staticRoutes.includes(route)) continue;
      try {
        const {thread}=await rpc.request('thread/read',{threadId:route.id,includeTurns:false});
        if(thread.id!==route.id || thread.cwd!==row.cwd || route.paused || route.retired) continue;
        const legacy='传声筒 · '+row.name+' · '+row.thread.slice(0,8);
        const name=thread.name?.trim();
        const title=groupTitle(row.cwd,name && !(row.mode==='managed' && name===legacy)?name:row.name);
        if(title!==row.title) {
          await channel.renameGroup(row.target,title,row.chatid);
          this.db.prepare('INSERT OR REPLACE INTO ding_room_titles VALUES(?,?,?,0)').run(this.scope,row.target,title);
        }
        route.name=title;
      } catch(error) {
        this.db.prepare(`INSERT INTO ding_room_titles(scope,room,due) VALUES(?,?,?)
          ON CONFLICT(scope,room) DO UPDATE SET due=excluded.due`).run(this.scope,row.target,Date.now()+(error.legacyRoom?86400000:60000));
        console.error('钉钉群名同步待重试：'+row.thread+' '+error.message);
      }
    }
  }

  // Persist the activation time before the first scan, including across restarts.
  configureProjects() {
    this.store.transaction(()=>{
      const rows=this.db.prepare('SELECT cwd FROM ding_projects WHERE scope=?').all(this.scope);
      for(const {cwd} of rows) if(!this.settings.projects.includes(cwd)) {
        this.db.prepare('DELETE FROM ding_projects WHERE scope=? AND cwd=?').run(this.scope,cwd);
      }
      for(const cwd of this.settings.projects) {
        this.db.prepare('INSERT OR IGNORE INTO ding_projects VALUES(?,?,?)').run(this.scope,cwd,Math.floor(Date.now()/1000)+1);
      }
    });
  }

  async discover(rpc) {
    for(const project of this.db.prepare('SELECT cwd,since FROM ding_projects WHERE scope=?').all(this.scope)) {
      let cursor=null;
      do {
        const page=await rpc.request('thread/list',{cwd:project.cwd,sourceKinds:['vscode'],sortKey:'created_at',
          useStateDbOnly:true,limit:50,cursor});
        for(const t of page.data) {
          if(t.createdAt<project.since) break;
          if(t.id===this.settings.dispatcherThreadId || !t.preview?.trim() || this.db.prepare('SELECT 1 FROM threads WHERE id=?').get(t.id)) continue;
          const request=launchId(t.preview);
          if(request) {await this.acceptLaunch(t,request,rpc);continue;}
          if(/^钉钉登记 [0-9a-f-]{36}$/.test(t.name || '')) continue;
          if(t.source==='vscode' && t.cwd===project.cwd && !this.staticRoutes.some(r=>r.desktopThreadId===t.id || r.id===t.id)) this.enroll(t,'project');
        }
        cursor=page.data.at(-1)?.createdAt>=project.since ? page.nextCursor : null;
      } while(cursor);
    }
  }
}
