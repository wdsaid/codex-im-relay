import { existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { codexBin, configuration, groupSettings, socketPath, stateDir } from './config.mjs';
import { Codex } from './codex.mjs';
import { dingChannel, feishuChannel } from './platforms.mjs';
import { platformEnv } from './feishu-hub.mjs';
import { Relay } from './relay.mjs';
import { checkDesktopThread, THREAD_ID, wakeDispatcher } from './desktop.mjs';
import { bindDesktop, withHistoryReader } from './bind-desktop.mjs';
import { OrdinaryGroups } from './dingtalk-ordinary.mjs';
import { DingGroups } from './dingtalk-groups.mjs';
import { GroupRetirement,desktopArchiveClock,ownerDismissal } from './dingtalk-retirement.mjs';
import { sessionSettings,sessionMetrics } from './session-settings.mjs';
import { DesktopLifecycle } from './lifecycle.mjs';
import { ProgressCards } from './progress.mjs';
import { cardReply,commandCardReply } from './dingtalk-cards.mjs';
import { stageDingFiles } from './dingtalk-content.mjs';
import { Store } from './store.mjs';

const channels = { dingtalk: dingChannel, feishu: feishuChannel };
const file = join(stateDir, 'state.sqlite');
const command = process.argv[2] || 'serve';
process.umask(0o077);

function checkCodex() {
  const help = spawnSync(codexBin, ['app-server','--help'], { encoding:'utf8' });
  if (!help.stdout?.includes('unix://')) throw Error('需要支持 Unix socket 的 Codex app-server，请检查 codex --version 或 CODEX_BIN');
}

async function main() {
  if (command === 'install-mac-service') {
    const {installMacService} = await import('./macos-service.mjs');
    return installMacService(process.argv[3],process.argv[4]);
  }
  if (command === 'bind-desktop') return bindDesktop(process.argv[3],process.argv[4]);
  const env = platformEnv();
  if (command === 'discover') {
    const platform = process.argv[3];
    if (!Object.hasOwn(channels,platform)) throw Error('discover 后填写 dingtalk 或 feishu');
    if (platform === 'feishu' && env.hub) throw Error('共享 CC 应用时，请从 CC 主机的群登记表获取群 ID；discover 适用于独立应用');
    const channel = channels[platform](env);
    console.log('请私聊应用或在目标群 @机器人。仅在本地显示绑定 ID，Ctrl-C 退出。');
    await channel.start(event => {
      if (event) console.log(JSON.stringify({kind:event.kind,target:event.target,user:event.sender}));
    }, ids => console.log(JSON.stringify(ids)));
    return;
  }
  const routes = configuration(undefined,env);
  const settings = groupSettings();
  if (settings && !env.DINGTALK_CLIENT_ID) throw Error('钉钉会话群需要 DINGTALK_CLIENT_ID');
  checkCodex();
  if (command === 'group') {
    if (!settings) throw Error('请先在服务配置中设置 dingtalkGroups.owner');
    const [mode,selection]=process.argv.slice(3);
    const id=selection==='--current' ? process.env.CODEX_THREAD_ID : selection;
    if (!['auto','pair'].includes(mode) || !THREAD_ID.test(id || '')) throw Error('group auto|pair 后接 --current 或桌面聊天 UUID');
    if (!existsSync(file)) throw Error('请先启动传声筒服务');
    const store=new Store(file);
    try {
      const groups=new DingGroups(store,env,settings,routes);
      const row=await withHistoryReader(async rpc=>{
        const {thread}=await rpc.request('thread/read',{threadId:id});
        if (thread.id!==id || thread.source!=='vscode') throw Error('请选择桌面聊天');
        return store.transaction(()=>groups.enroll(thread,mode));
      });
      if(row.target) console.log('此聊天已绑定会话群：'+row.name);
      else if(mode==='auto') console.log('服务已登记自动建群请求：'+row.name);
      else console.log('在目标群 @此机器人发送「绑定 '+row.code+'」。配对码 15 分钟有效，绑定后的回复对群成员可见。');
    } finally { store.db.close(); }
    return;
  }
  if(command==='doctor') {
    if(!existsSync(file)) throw Error('服务尚未初始化');
    const db=new DatabaseSync(file,{readOnly:true});
    try {
      const {n:queued}=db.prepare("SELECT count(*) n FROM inbox WHERE status!='done'").get();
      const {n:unsent}=db.prepare('SELECT count(*) n FROM outbox WHERE body IS NOT NULL').get();
      const {n:stalled}=db.prepare('SELECT count(*) n FROM outbox WHERE body IS NOT NULL AND attempts>=8').get();
      const scope=settings && JSON.stringify([env.DINGTALK_CLIENT_ID,settings.owner]);
      const rooms=scope ? db.prepare("SELECT mode,count(*) n FROM ding_groups WHERE scope=? AND target IS NOT NULL GROUP BY mode").all(scope) : [];
      console.log('固定绑定 %d 个，动态群 %d 个，收件待处理 %d 条，回传待发 %d 段，重试耗尽 %d 段。',routes.length,rooms.reduce((n,r)=>n+r.n,0),queued,unsent,stalled);
      if(process.platform==='darwin'){
        const service=spawnSync('/bin/launchctl',['print','gui/'+process.getuid()+'/local.codex-im-relay'],{encoding:'utf8'});
        const running=service.status===0 && /state = running/.test(service.stdout);
        console.log('macOS 后台服务'+(running?'运行中':'未运行'));
        if(!running)process.exitCode=1;
      }
      if(settings?.ordinaryMessagesSince) {
        const found=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ding_ordinary_cursor'").get();
        const count=found?db.prepare('SELECT count(*) n FROM ding_ordinary_cursor WHERE scope=?').get(scope).n:0;
        console.log('普通输入框已启用，已保存 %d 个专用群的读取进度。',count);
      }
      if(settings?.dismissArchivedGroups) {
        const counts=db.prepare("SELECT state,count(*) AS n FROM ding_retirement WHERE scope=? GROUP BY state").all(scope);
        console.log('自动群归档解散已配置，宽限 120 秒；群主身份%s。',settings.ownerProfile?'已绑定':'待登录绑定');
        for(const {state,n} of counts) console.log('解散记录 %s：%d',state,n);
      }
      if(stalled)process.exitCode=1;
    } finally {db.close();}
    return;
  }
  const desktops = routes.filter(r=>r.desktopThreadId);
  if (desktops.length || settings) {
    const help = spawnSync(codexBin,['queue','--help'],{encoding:'utf8'});
    if (!help.stdout?.includes('--thread') || !help.stdout.includes('--message')) throw Error('桌面绑定需要支持 queue --thread 的 Codex 版本');
  }
  if (command === 'retry') {
    if (!existsSync(file)) throw Error('请先启动传声筒服务');
    const store = new Store(file);
    const requested=process.argv[3];
    const groups=settings && new DingGroups(store,env,settings,routes);
    const dynamic=groups ? groups.ready().filter(row=>row.thread===requested || row.name===requested || row.name+' · '+row.thread.slice(0,8)===requested).map(row=>groups.route(row)) : [];
    const matches=[...routes.filter(route=>route.name===requested),...dynamic];
    if(matches.length!==1) throw Error('请指定唯一会话名，自动群也可填写完整聊天 UUID');
    const [r]=matches;
    const result = store.db.prepare('UPDATE outbox SET attempts=0,due=0 WHERE k=? AND body IS NOT NULL AND attempts>=8').run(r.key);
    store.db.close();
    console.log('已重新排队 %d 个未成功回传的分段',result.changes);
    return;
  }
  if (command === 'terminal') {
    const r = routes.find(r => r.name === process.argv[3]);
    if (!r) throw Error('可用会话名：' + routes.map(r=>r.name).join('、'));
    if (r.desktopThreadId) throw Error('此目标已绑定桌面聊天，请在 Codex 桌面端打开原聊天');
    if (!existsSync(file) || !existsSync(socketPath)) throw Error('请先启动传声筒服务');
    const db = new DatabaseSync(file, {readOnly:true});
    const thread = db.prepare('SELECT id FROM threads WHERE k=?').get(r.key);
    db.close();
    if (!thread) throw Error('服务尚未绑定此会话');
    const args = ['--remote','unix://'+socketPath, 'resume', thread.id];
    const result = spawnSync(codexBin,args,{cwd:r.cwd,stdio:'inherit'});
    process.exitCode = result.status ?? 1;
    return;
  }
  if (!['check','serve'].includes(command)) throw Error('支持 serve、terminal、discover、retry、check');
  const adapters = new Map();
  for (const p of new Set([...routes.map(r=>r.platform), ...(settings ? ['dingtalk'] : [])])) {
    const groups = routes.filter(r=>r.platform === p && r.kind === 'group').map(r=>r.target);
    adapters.set(p,channels[p](env,undefined,groups));
  }
  if (command === 'check') {
    if (desktops.length) await withHistoryReader(async rpc=>{
      for (const r of desktops) await checkDesktopThread(rpc,r.desktopThreadId,r.cwd);
    });
    console.log('配置与本地 CLI 检查通过，共 %d 个会话。平台连接需启动服务验证。', routes.length);
    return;
  }
  mkdirSync(stateDir,{recursive:true,mode:0o700});
  const stat = statSync(stateDir);
  if ((stat.mode & 0o077) || stat.uid !== process.getuid()) throw Error('RELAY_STATE_DIR 需为当前用户所有且权限为 700 的独立目录');
  // Separate database: the lock is released by the OS even after SIGKILL.
  const lock = new DatabaseSync(join(stateDir,'instance.sqlite'));
  try { lock.exec('BEGIN EXCLUSIVE'); } catch { throw Error('该状态目录已有传声筒运行'); }
  const store = new Store(file), rpc = new Codex();
  const groups = settings && new DingGroups(store,env,settings,[...routes]);
  const relay = new Relay(routes,store,rpc);
  relay.groups=groups;
  const dingAdapter=adapters.get('dingtalk');
  if(dingAdapter) dingAdapter.sessionMetrics=r=>sessionMetrics(relay,r);
  const ordinary=settings?.ordinaryMessagesSince && new OrdinaryGroups(store,groups,stateDir);
  const lifecycle=new DesktopLifecycle(store);
  const progress=adapters.has('dingtalk') && new ProgressCards(store,adapters.get('dingtalk'),rpc);
  if(progress) {relay.progress=progress;relay.desktop.progress=progress;}
  relay.stageFiles=(r,msg,files)=>files[0]?.source==='owner' ? ordinary.stage(r,msg,files) : stageDingFiles(stateDir,r.key,msg,files,adapters.get('dingtalk').mediaUrl);
  let stopping = false;
  const stop = (code) => {
    if (stopping) return;
    stopping = true;
    for (const adapter of adapters.values()) adapter.close();
    rpc.close();
    lock.close();
    process.exit(code);
  };
  process.once('SIGINT',()=>stop(0));
  process.once('SIGTERM',()=>stop(0));
  rpc.onClose = () => { console.error('Codex 连接中断，服务退出，可由进程管理器重启'); stop(1); };
  try {
    await rpc.open(codexBin,socketPath,{experimentalApi:Boolean(groups)});
    for (const route of routes) {
      if (route.platform==='dingtalk') route.owner=settings?.owner;
      await relay.bind(route);
      lifecycle.restore(route);
    }
    await lifecycle.scan(routes,rpc);
    const runWorkers = r => {
      const work = async fn => {
        while (!stopping && !r.retired) if (!await fn()) await delay(250);
      };
      const jobs = [work(()=>!r.paused && relay.pump(r)),work(()=>!r.paused && store.deliver(r.key,(...args)=>adapters.get(r.platform).send(r,...args)))];
      if (r.platform==='dingtalk') jobs.push(work(()=>progress.deliver(r)));
      if (r.desktopThreadId) jobs.push((async()=>{
        let failures = 0;
        while (!stopping && !r.retired) {
          try { if(!r.paused && !r.muted) await relay.desktop.poll(r);
            await relay.desktop.wakeQueued(r); failures = 0; }
          catch {
            failures++;
            if (failures === 1) console.error('读取桌面聊天失败，将从上次回传位置重试：'+r.name);
          }
          await delay(Math.min(30000,2000*2**Math.min(4,failures)));
        }
      })());
      return Promise.all(jobs);
    };
    const activateGroups = async () => {
      for (const row of groups.ready()) {
        if (routes.some(r=>r.desktopThreadId===row.thread || (r.platform==='dingtalk' && r.kind==='group' && r.target===row.target))) continue;
        let route;
        try {
          route=groups.route(row);
          route.owner=settings.owner;
          // A project-enrolled chat was born after opt-in. Keep its first reply
          // even if DingTalk takes longer to create the room than Codex to finish.
          if (row.mode==='project') {
            store.db.prepare('INSERT OR IGNORE INTO desktop_cursor(k,last_turn) VALUES(?,NULL)').run(route.key);
          }
          await relay.bind(route);
          lifecycle.restore(route);
          await lifecycle.scan([route],rpc);
        }
        catch { console.error('会话群等待桌面聊天可用：'+row.thread); continue; }
        if(row.thread===settings.dispatcherThreadId) continue;
        if(!store.db.prepare("SELECT 1 FROM outbox WHERE k=? AND event='group-connected'").get(route.key)) {
          const welcome=(row.mode==='managed'?'已创建只读托管会话「':'已绑定桌面聊天「')+row.name+'」。'+
            (ordinary?.eligible(route)?'可在群输入框直接发送文字、语音、图片或文件。':'可在群内 @机器人发送消息。');
          let view;
          if(!route.paused && !route.muted) {
            try {
              const settingsCard=await sessionSettings(relay,route,'会话设置',settings.owner);
              view=settingsCard.view;
              if(view) view.card.params.question_desc=welcome+'\n'+settingsCard.text;
            } catch { /* Keep the group usable while the model catalog is offline. */ }
          }
          store.queue(route.key,'group-connected',welcome+' 群内发送「设置」可打开会话设置。',view);
        }
        if(!route.paused && !route.muted) groups.notifyLaunchReady(route);
        routes.push(route);
        runWorkers(route).catch(()=>stop(1));
      }
    };
    const workers=routes.map(runWorkers);
    workers.push((async()=>{
      while(!stopping) {
        await delay(15000);
        try { await lifecycle.scan(routes,rpc); }
        catch { console.error('无法核对聊天归档状态，将重试'); }
      }
    })());
    if (groups) {
      if(settings.dismissArchivedGroups) {
        const retirement=new GroupRetirement(groups);
        const prepare=ownerDismissal(join(stateDir,'bin','dws'),settings.ownerProfile,settings.owner);
        workers.push((async()=>{
          let missingClock=false;
          while(!stopping) {
            let clock;
            try {
              clock=desktopArchiveClock();
              await retirement.scan(clock,prepare,row=>{
                const i=routes.findIndex(r=>r.desktopThreadId===row.thread && r.target===row.target && r.platform==='dingtalk');
                if(i>=0) {routes[i].paused=true;routes[i].retired=true;routes.splice(i,1);}
              });
              missingClock=false;
            } catch {
              if(!missingClock) console.error('自动解散暂缓，无法核对归档时间或建群回执');
              missingClock=true;
            } finally {clock?.close();}
            await delay(2000);
          }
        })());
      }
      groups.configureProjects();
      await activateGroups();
      if(ordinary) workers.push(ordinary.watch(routes,(r,m)=>relay.record(r,m),()=>stopping));
      workers.push((async()=>{
        let nextScan=0,nextTitleSync=0;
        while(!stopping) {
          await groups.dispatchLaunch((id,body)=>relay.enqueue(codexBin,id,body),wakeDispatcher);
          if(Date.now()>=nextScan || groups.awaitingDesktop()) {
            nextScan=Date.now()+15000;
            try { await groups.discover(rpc); }
            catch { console.error('扫描已启用的桌面项目失败，将重试'); }
          }
          if(Date.now()>=nextTitleSync) {
            nextTitleSync=Date.now()+15000;
            await groups.syncTitles(routes,rpc,adapters.get('dingtalk'));
          }
          const ding = adapters.get('dingtalk');
          await groups.provision(ding.createGroup,ding);
          await activateGroups();
          await delay(1000);
        }
      })());
    }
    console.log('Codex 已绑定会话：' + routes.map(r=>r.name).join('、'));
    await Promise.all([...workers, ...Array.from(adapters, ([p,adapter]) =>
      adapter.start(msg=>{
        if (groups && p==='dingtalk' && msg?.kind==='group') {
          if (groups.pair(msg)) return;
          const bound=routes.find(r=>r.platform===p && r.kind==='group' && r.target===msg.target);
          if (ordinary && bound && !bound.paused && !bound.muted && ordinary.eligible(bound)) return;
          // A second message may arrive before the binding worker has started.
          if (!routes.some(r=>r.platform===p && r.target===msg.target && r.kind==='group')) {
            const row=groups.db.prepare('SELECT * FROM ding_groups WHERE scope=? AND target=?').get(groups.scope,msg.target);
            if (row && row.thread!==settings.dispatcherThreadId && msg.sender===settings.owner && !routes.some(r=>r.desktopThreadId===row.thread)) {
              const pendingRoute=groups.route(row);
              if(!ordinary || !ordinary.eligible(pendingRoute)) relay.record(pendingRoute,msg);
            }
            return;
          }
        }
        relay.receive(p,msg);
      },undefined,p==='dingtalk' ? (frame,deliveryId)=>{
        const answer=cardReply(frame,relay.approvals) || commandCardReply(frame,relay,deliveryId);
        if(answer) relay.record(answer.route,answer.msg);
      } : undefined))]);
  } catch (e) {
    console.error('服务启动或运行失败：', e.message);
    stop(1);
  }
}
main().catch(err => { console.error(err.message); process.exitCode = 1; });
