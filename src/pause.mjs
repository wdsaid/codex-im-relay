import {randomBytes} from 'node:crypto';

export const bindingAction=/^(暂停转发|恢复转发|确认暂停 [a-f0-9]{8})$/;

export class BindingPause {
  constructor(store) {
    this.db=store.db;
    this.store=store;
    this.db.exec('CREATE TABLE IF NOT EXISTS relay_pause(k TEXT PRIMARY KEY,paused INTEGER DEFAULT 0,code TEXT,expires INTEGER)');
  }
  load(r) { r.muted=Boolean(this.db.prepare('SELECT paused FROM relay_pause WHERE k=?').get(r.key)?.paused); }
  async act(r,text,sender,rpc) {
    if (sender!==(r.kind==='dm'?r.target:r.owner)) return '此操作仅限绑定的所有者。';
    if (text==='暂停转发') {
      if(r.muted) return '本聊天已暂停。发送「恢复转发」可以继续。';
      const code=randomBytes(4).toString('hex');
      this.db.prepare('INSERT INTO relay_pause(k,code,expires) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET code=excluded.code,expires=excluded.expires')
        .run(r.key,code,Date.now()+300000);
      return '将暂停本聊天的输入和结果转发，原会话和群记录保留。5 分钟内发送「确认暂停 '+code+'」。';
    }
    if (text==='恢复转发') {
      if(!r.muted) return '本聊天已启用。';
      let latest;
      if(r.desktopThreadId) {
        const {data}=await rpc.request('thread/turns/list',{threadId:r.id,limit:1,sortDirection:'desc',itemsView:'notLoaded'});
        latest=data[0]?.id ?? null;
      }
      this.store.transaction(()=>{
        if(r.desktopThreadId)this.db.prepare('INSERT OR REPLACE INTO desktop_cursor VALUES(?,?)').run(r.key,latest);
        this.db.prepare('DELETE FROM relay_pause WHERE k=?').run(r.key);
        this.store.resumeOrdinary(r);
      });
      r.muted=false;
      return '已恢复。后续消息会进入原会话，回复发回本聊天。';
    }
    const changed=this.db.prepare('UPDATE relay_pause SET paused=1,code=NULL,expires=NULL WHERE k=? AND code=? AND expires>?')
      .run(r.key,text.slice('确认暂停 '.length),Date.now()).changes;
    if(!changed)return '暂停确认码已失效。';
    r.muted=true;
    this.db.prepare("UPDATE inbox SET body=NULL,media=NULL,status='done' WHERE k=? AND control=0 AND status='queued'").run(r.key);
    this.db.prepare("UPDATE outbox SET cancelled=1,body=NULL WHERE k=? AND body IS NOT NULL AND event NOT LIKE 'reply:%'").run(r.key);
    return '已暂停本聊天转发。发送「恢复转发」可继续。';
  }
}
