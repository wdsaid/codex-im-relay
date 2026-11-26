// Only the authoritative archived list changes a desktop binding's lifecycle.
// Closing a window, sleeping, a timeout, or a missing project cannot retire a group.
export class DesktopLifecycle {
  constructor(store) {
    this.store=store;
    this.db=store.db;
    this.db.exec('CREATE TABLE IF NOT EXISTS ding_archive(k TEXT PRIMARY KEY,at INTEGER NOT NULL)');
  }
  restore(r) {
    r.paused=Boolean(this.db.prepare('SELECT 1 FROM ding_archive WHERE k=?').get(r.key));
  }
  async scan(routes,rpc) {
    const selected=routes.filter(r=>r.desktopThreadId && r.platform==='dingtalk');
    if(!selected.length)return;
    const dirs=[...new Set(selected.map(r=>r.cwd))];
    async function list(archived) {
      const ids=new Set();
      let cursor=null;
      do {
        const page=await rpc.request('thread/list',{cwd:dirs,sourceKinds:['vscode'],archived,cursor,limit:100,useStateDbOnly:true});
        for(const t of page.data) ids.add(t.id);
        cursor=page.nextCursor;
      } while(cursor);
      return ids;
    }
    const archived=await list(true);
    const restored=selected.some(r=>r.paused && !archived.has(r.id)) ? await list(false) : new Set();
    for(const r of selected) {
      if(archived.has(r.id) && !r.paused) {
        this.store.transaction(()=>{
          this.db.prepare('INSERT OR IGNORE INTO ding_archive VALUES(?,?)').run(r.key,Date.now());
          this.db.prepare("UPDATE inbox SET status='done',body=NULL,media=NULL WHERE k=? AND status='queued'").run(r.key);
        });
        r.paused=true;
      } else if(r.paused && restored.has(r.id)) {
        const {data}=await rpc.request('thread/turns/list',{threadId:r.id,sortDirection:'desc',limit:1,itemsView:'notLoaded'});
        this.store.transaction(()=>{
          this.db.prepare('INSERT OR REPLACE INTO desktop_cursor VALUES(?,?)').run(r.key,data[0]?.id || null);
          // Output queued before archival must not reappear on a later unarchive.
          this.db.prepare('UPDATE outbox SET cancelled=1,body=NULL WHERE k=? AND body IS NOT NULL').run(r.key);
          this.db.prepare('DELETE FROM ding_archive WHERE k=?').run(r.key);
          this.store.resumeOrdinary(r);
        });
        r.paused=false;
      }
    }
  }
}
