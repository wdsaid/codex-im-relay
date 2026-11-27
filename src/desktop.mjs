import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { queueAnswer } from './dingtalk-output.mjs';
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { promisify } from 'node:util';

import { codexEnv } from './codex.mjs';

const exec = promisify(execFile);
export const THREAD_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export async function enqueueDesktop(bin, threadId, body) {
  // Never resume here: the desktop owns the live thread, its tools and its approvals.
  // The single argv entry preserves newlines and treats leading hyphens as message text.
  await exec(bin, ['queue','--thread',threadId,'--message='+body], {env:codexEnv(), timeout:20000, maxBuffer:1024*1024});
}

// Wake the desktop owner only while the original dispatch is still in its queue.
// Opening the chat never creates a second message, even after a service restart.
export async function wakeDispatcher(thread, requests, options={}) {
  if(process.platform!=='darwin' || !THREAD_ID.test(thread) || !requests.length) return;
  const dir=process.env.CODEX_SQLITE_HOME || process.env.CODEX_HOME || join(homedir(),'.codex');
  const db=new DatabaseSync(options.queueFile || join(dir,'queue_1.sqlite'),{readOnly:true});
  let pending;
  try {
    pending=db.prepare('SELECT payload_json FROM queued_items WHERE thread_id=?').all(thread)
      .some(row=>requests.some(id=>row.payload_json.includes(id)));
  } finally {db.close();}
  if(pending) {
    const open=options.open || (id=>exec('/usr/bin/open',['-g','codex://threads/'+id],{timeout:5000}));
    await open(thread);
  }
}

export async function checkDesktopThread(rpc, threadId, cwd) {
  if (!THREAD_ID.test(threadId)) throw Error('桌面绑定需要完整的本地聊天 UUID');
  const {thread} = await rpc.request('thread/read',{threadId});
  if (thread.id !== threadId || realpathSync(thread.cwd) !== cwd) throw Error('桌面聊天的工作目录与绑定的 cwd 不一致');
  return thread;
}

// The reader never calls thread/resume. A separate app-server can read committed turns
// from local history even when the desktop owns the running thread.
export class DesktopChats {
  constructor(store, rpc) {
    this.store = store;
    this.rpc = rpc;
    this.cursor = store.db.prepare('SELECT last_turn FROM desktop_cursor WHERE k=?');
    this.save = store.db.prepare('INSERT OR REPLACE INTO desktop_cursor(k,last_turn) VALUES(?,?)');
  }
  async wakeQueued(r,openChat=id=>exec('/usr/bin/open',['-g','codex://threads/'+id],{timeout:5000})) {
    const pending=r.pendingDesktopWake;
    if(!pending || !this.progress || process.platform!=='darwin' || !THREAD_ID.test(r.desktopThreadId)) return;
    if(r.paused || r.muted || r.retired) {delete r.pendingDesktopWake;return;}
    if(r.active || Date.now()<pending.after) return;
    delete r.pendingDesktopWake;
    const entry=this.store.db.prepare('SELECT turn FROM ding_queue_link WHERE k=? AND msg=?').get(r.key,pending.msg);
    if(entry && !entry.turn) await openChat(r.desktopThreadId);
  }
  async page(r, cursor, limit) {
    return this.rpc.request('thread/turns/list',{threadId:r.desktopThreadId, cursor,
      sortDirection:'desc', limit, itemsView:'notLoaded'});
  }
  async bind(r) {
    await checkDesktopThread(this.rpc,r.desktopThreadId,r.cwd);
    if (!this.cursor.get(r.key)) {
      const {data} = await this.page(r,null,1);
      // Skip even an already-running pre-binding turn: its output may contain earlier work.
      this.save.run(r.key,data[0]?.id ?? null);
    }
    r.id = r.desktopThreadId;
  }
  async output(threadId, turn, onItems) {
    if (turn.status === 'failed') return '桌面 Codex 本轮执行失败，请在原聊天查看详情。';
    if (turn.status === 'interrupted') return '桌面 Codex 本轮已中断。';
    let cursor = null, answer, found=false, moderated=false;
    const items=[];
    do {
      const page = await this.rpc.request('thread/items/list',{
        threadId,turnId:turn.id,sortDirection:'desc',limit:25,cursor
      });
      if(onItems) for(const {item} of page.data) {
        // Keep only progress metadata between pages. Tool output and generated image bytes can be large.
        const {type,id,kind,agentThreadId,agentPath,agentsStates,tool,startedAtMs,savedPath,failure}=item;
        items.push({type,id,kind,agentThreadId,agentPath,agentsStates,tool,startedAtMs,savedPath,failure,
          ...(type==='userMessage'?{content:item.content?.filter(x=>x.type==='text')}:{})});
      }
      for (const {item} of page.data) {
        if (found || item.type !== 'agentMessage' || (item.phase && item.phase !== 'final_answer')) continue;
        found=true;
        moderated=Boolean(item.moderation?.moderated);
        answer=moderated?null:item.text;
        if(!onItems) return answer;
      }
      cursor = page.nextCursor;
    } while (cursor);
    if(onItems) onItems(items.reverse().filter(item=>!moderated || item.type!=='imageGeneration'));
    return answer;
  }
  async poll(r) {
    const {last_turn:anchor} = this.cursor.get(r.key);
    let cursor = null, newest, found = false;
    const fresh = [];
    do {
      const page = await this.page(r,cursor,24);
      if (!cursor) {
        newest = page.data[0];
        r.active = Boolean(newest && (newest.status === 'inProgress' || newest.completedAt == null));
      }
      for (const turn of page.data) {
        if (turn.id === anchor) { found=true; break; }
        fresh.push(turn);
      }
      cursor = page.nextCursor;
    } while (!found && cursor);
    if (anchor && !found) {
      // A rollback can remove the previous anchor. Re-baseline instead of exporting old history.
      this.save.run(r.key,newest?.id ?? null);
      return;
    }
    for (const turn of fresh.reverse()) {
      // An independent reader sees a live desktop turn as 'interrupted' with
      // completedAt=null until its owner persists completion. Never advance on that snapshot.
      if (turn.status === 'inProgress' || (turn.completedAt == null && turn.id === newest?.id)) {
        if(this.progress && r.platform==='dingtalk') {
          const page=await this.rpc.request('thread/items/list',{threadId:r.desktopThreadId,turnId:turn.id,sortDirection:'desc',limit:40});
          this.store.transaction(()=>{for(const {item} of page.data.reverse())this.progress.note(r,turn.id,item);});
        }
        break;
      }
      const answer = await this.output(r.desktopThreadId,turn,this.progress && r.platform==='dingtalk'?items=>{
        turn.items=items.filter(x=>x.type==='imageGeneration');
        this.store.transaction(()=>{for(const item of items) this.progress.note(r,turn.id,item);});
      }:null);
      this.store.transaction(()=>{
        this.progress?.finish(r,turn);
        if ((answer || turn.items?.some(i=>i.savedPath)) && !r.muted && !r.paused) queueAnswer(this.store,r,turn,answer || '图片已生成。');
        this.save.run(r.key,turn.id);
      });
    }
  }
}
