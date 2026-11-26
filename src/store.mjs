import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export function chunks(text, maxBytes = 3500) {
  const result = [];
  let part = '', size = 0;
  for (const char of text) {
    const n = Buffer.byteLength(char);
    if (size + n > maxBytes) { result.push(part); part = ''; size = 0; }
    part += char; size += n;
  }
  if (part) result.push(part);
  return result;
}

// Keep each Markdown group link on a single card when a directory spans cards.
function directoryParts(text) {
  const pages=[];
  let page='';
  for(const entry of text.split('\n\n')) {
    if(page && Buffer.byteLength(page+'\n\n'+entry)>3500) {pages.push(page);page='';}
    page=page?page+'\n\n'+entry:entry;
  }
  if(page) pages.push(page);
  return pages.flatMap(page=>chunks(page));
}

export class Store {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA busy_timeout=3000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS ding_ordinary_cursor(scope TEXT,room TEXT,watermark INTEGER,floor INTEGER,PRIMARY KEY(scope,room));
      CREATE TABLE IF NOT EXISTS ding_card_options(track TEXT PRIMARY KEY,options TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ding_skill_use(k TEXT,skill TEXT,stamp INTEGER);
      CREATE TABLE IF NOT EXISTS ding_file_submit(uuid TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS ding_card_actions(track TEXT PRIMARY KEY,k TEXT NOT NULL,action TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS relay_settings(k TEXT PRIMARY KEY,fast INTEGER,effort TEXT);
      CREATE TABLE IF NOT EXISTS relay_model(k TEXT PRIMARY KEY,model TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS threads(k TEXT PRIMARY KEY, id TEXT NOT NULL, used INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS desktop_cursor(k TEXT PRIMARY KEY, last_turn TEXT);
      CREATE TABLE IF NOT EXISTS inbox(k TEXT, msg TEXT, sender TEXT, body TEXT, control INTEGER, status TEXT DEFAULT 'queued', PRIMARY KEY(k,msg));
      CREATE TABLE IF NOT EXISTS turns(k TEXT, id TEXT, answer TEXT, PRIMARY KEY(k,id));
      CREATE TABLE IF NOT EXISTS outbox(k TEXT, event TEXT, part INTEGER, uuid TEXT, body TEXT,
        attempts INTEGER DEFAULT 0, due INTEGER DEFAULT 0, PRIMARY KEY(k,event,part));
      CREATE INDEX IF NOT EXISTS queued_input ON inbox(k,status);
      CREATE INDEX IF NOT EXISTS unsent_output ON outbox(k) WHERE body IS NOT NULL;
    `);
    if (!this.db.prepare('PRAGMA table_info(relay_settings)').all().some(col=>col.name==='permission')) {
      this.db.exec('ALTER TABLE relay_settings ADD COLUMN permission TEXT');
    }
    if (!this.db.prepare('PRAGMA table_info(outbox)').all().some(col=>col.name==='cancelled')) {
      this.db.exec('ALTER TABLE outbox ADD COLUMN cancelled INTEGER DEFAULT 0');
    }
    if (!this.db.prepare('PRAGMA table_info(outbox)').all().some(col=>col.name==='presentation')) {
      this.db.exec('ALTER TABLE outbox ADD COLUMN presentation TEXT');
    }
    if (!this.db.prepare('PRAGMA table_info(inbox)').all().some(col=>col.name==='media')) {
      this.db.exec('ALTER TABLE inbox ADD COLUMN media TEXT');
    }
  }
  transaction(action) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = action(); this.db.exec('COMMIT'); return result; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  resumeOrdinary(route) {
    if(route.platform!=='dingtalk' || route.kind!=='group' || !route.owner) return;
    const now=Date.now();
    this.db.prepare('UPDATE ding_ordinary_cursor SET watermark=?,floor=? WHERE scope=? AND room=?')
      .run(now,now,JSON.stringify([route.appId,route.owner]),route.target);
    route.ordinaryResumeAt=now;
  }
  record(key, id, sender, body, control, media=null) {
    return this.db.prepare('INSERT OR IGNORE INTO inbox(k,msg,sender,body,control,media) VALUES(?,?,?,?,?,?)').run(key,id,sender,body,Number(control),media ? JSON.stringify(media) : null).changes;
  }
  status(key, id, status) {
    this.db.prepare("UPDATE inbox SET media=CASE WHEN ?='done' THEN NULL ELSE media END,status=?,body=CASE WHEN ?='done' THEN NULL ELSE body END WHERE k=? AND msg=?").run(status,status,status,key,id);
  }
  queue(key, event, text, presentation) {
    const stmt=this.db.prepare('INSERT OR IGNORE INTO outbox(k,event,part,uuid,body,presentation) VALUES(?,?,?,?,?,?)');
    // A native form has one actionable instance. Its textual fallback can still be split.
    const parts=presentation?.directory?directoryParts(text):chunks(text);
    parts.forEach((part,i)=>{
      const view=i===0?presentation:presentation?.label?{label:presentation.label}:undefined;
      const uuid=view?.track || randomUUID();
      const inserted=stmt.run(key,event,i,uuid,part,view?JSON.stringify(view):null);
      if(inserted.changes && view?.options) this.db.prepare('INSERT INTO ding_card_options VALUES(?,?)').run(uuid,JSON.stringify(view.options));
      if(inserted.changes && view?.action)
        this.db.prepare('INSERT INTO ding_card_actions VALUES(?,?,?)').run(uuid,key,view.action);
    });
  }
  nextOutput(key) {
    return this.db.prepare('SELECT rowid,* FROM outbox WHERE k=? AND body IS NOT NULL ORDER BY rowid LIMIT 1').get(key);
  }
  async deliver(key, send) {
    const row = this.nextOutput(key);
    if (!row || row.attempts >= 8 || row.due > Date.now()) return false;
    const view=JSON.parse(row.presentation);
    const submitted=()=>this.db.prepare('SELECT 1 FROM ding_file_submit WHERE uuid=?').get(row.uuid);
    try {
      if(view?.file && submitted()) throw Error('未取得发送回执');
      await send(row.body,row.uuid,row.event,view,()=>this.db.prepare('INSERT INTO ding_file_submit VALUES(?)').run(row.uuid));
    } catch(error) {
      if(view?.file && (submitted() || error.fileRejected || row.attempts>=2)) {
        console.error('附件回传未完成：%s',/^(钉钉 API [\w.-]+|上传失败（[\w.-]+）|原文件已移动或变更|未取得发送回执|钉钉未接受附件)$/.test(error.message)?error.message:'传输未确认');
        const reason=submitted() && !error.fileRejected && error.retryable!==false?'发送回执不确定，请核对群内附件':'回传失败';
        this.db.prepare('UPDATE outbox SET body=?,presentation=NULL,attempts=0,due=0 WHERE rowid=?')
          .run('附件「'+view.file.name+'」'+reason+'。',row.rowid);
        return true;
      }
      const attempts = row.attempts + 1;
      this.db.prepare('UPDATE outbox SET attempts=?,due=? WHERE rowid=?')
        .run(attempts, Date.now() + Math.min(60000, 1000 * 2 ** attempts), row.rowid);
      console.error('消息回传失败，outbox 行号 %d，第 %d 次', row.rowid, attempts);
      return false;
    }
    this.db.prepare('UPDATE outbox SET body=NULL,presentation=NULL WHERE rowid=?').run(row.rowid);
    return true;
  }
}
