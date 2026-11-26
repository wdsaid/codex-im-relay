import {DatabaseSync} from 'node:sqlite';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const exec=promisify(execFile);
const grace=120000;

export function desktopArchiveClock() {
  // Codex stores archive generations (Unix seconds) here. Do not infer archive
  // time from a closed window, an absent listing, or an old relay observation.
  const dir=process.env.CODEX_SQLITE_HOME || process.env.CODEX_HOME || join(homedir(),'.codex');
  const db=new DatabaseSync(join(dir,'state_5.sqlite'),{readOnly:true});
  const state=db.prepare('SELECT archived,archived_at,cwd,source FROM threads WHERE id=?');
  return {get:row=>{
    const thread=state.get(row.thread);
    if(thread?.cwd!==row.cwd || thread.source!=='vscode') return undefined;
    if(thread.archived===0) return null;
    return thread.archived===1 && Number.isSafeInteger(thread.archived_at) && thread.archived_at>0
      ? thread.archived_at*1000 : undefined;
  },close:()=>db.close()};
}

export class GroupRetirement {
  constructor(groups) {
    this.groups=groups;
    this.db=groups.db;
    this.db.exec('CREATE TABLE IF NOT EXISTS ding_retirement_policy(scope TEXT PRIMARY KEY, enabled INTEGER NOT NULL)');
    this.db.prepare('INSERT OR IGNORE INTO ding_retirement_policy VALUES(?,?)').run(groups.scope,Date.now());
  }

  async scan(clock,prepare,onRetired=()=>{},now=Date.now()) {
    const g=this.groups;
    const enabled=this.db.prepare('SELECT enabled FROM ding_retirement_policy WHERE scope=?').get(g.scope).enabled;
    // Match the actual creation receipt and current binding. Never use a display name.
    const rows=this.db.prepare(`SELECT g.*,d.state,d.due,d.archived FROM ding_groups g
      JOIN ding_room_creation c ON c.scope=g.scope AND c.thread=g.thread AND c.room=g.target
      LEFT JOIN ding_retirement d ON d.scope=g.scope AND d.thread=g.thread AND d.room=g.target
      WHERE g.scope=? AND g.mode IN ('auto','project') AND g.target IS NOT NULL`).all(g.scope);
    for(const row of rows) {
      if(row.thread===g.settings.dispatcherThreadId || g.staticRoutes.some(r=>r.desktopThreadId===row.thread || (r.platform==='dingtalk' && r.target===row.target)))continue;
      const generation=clock.get(row);
      const key=[g.scope,row.thread,row.target];
      if(row.state==='done') {
        onRetired(row);
        if(generation===null) g.store.transaction(()=>{
          this.db.prepare('DELETE FROM ding_room_creation WHERE scope=? AND thread=? AND room=?').run(...key);
          this.db.prepare("UPDATE ding_groups SET target=NULL,mode='auto',due=0,attempts=0 WHERE scope=? AND thread=? AND target=?").run(...key);
        });
        continue;
      }
      if(!Number.isSafeInteger(generation) || generation+1000<=enabled || now<generation+1000+grace)continue;
      if(row.state==='submitting' || row.state==='uncertain' || (row.due>now && row.archived===generation))continue;
      let dismiss;
      try { dismiss=await prepare(row); }
      catch {
        this.db.prepare("INSERT OR REPLACE INTO ding_retirement VALUES(?,?,?,?,'waiting',?)").run(...key,generation,now+60000);
        console.error('自动解散等待群主登录或钉钉服务可用');
        continue;
      }
      if(clock.get(row)!==generation || g.row(row.thread)?.target!==row.target)continue;
      this.db.prepare("INSERT OR REPLACE INTO ding_retirement VALUES(?,?,?,?,'submitting',0)").run(...key,generation);
      try {
        await dismiss();
        this.db.prepare("UPDATE ding_retirement SET state='done' WHERE scope=? AND thread=? AND room=?").run(...key);
        onRetired(row);
      } catch(error) {
        // A timeout may have happened after DingTalk committed. Never replay an ambiguous write.
        this.db.prepare('UPDATE ding_retirement SET state=?,due=? WHERE scope=? AND thread=? AND room=?')
          .run(error.rejected?'waiting':'uncertain',now+60000,...key);
        console.error(error.rejected ? '钉钉拒绝解散，等待管理员开通群主渠道的创建群聊权限（chat.group:create）'
          : '钉钉尚未确认解散回执，请核对自动群状态');
      }
    }
  }
}

export function ownerDismissal(bin,profile,owner) {
  return async row=>{
    if(!profile || profile.split(':').at(-1)!==owner) throw Error('缺少已绑定的群主身份');
    const opts={timeout:30000,maxBuffer:1024*1024,env:{...process.env}};
    for(const key of Object.keys(opts.env)) if(/^(DINGTALK_|FEISHU_)/.test(key))delete opts.env[key];
    const args=['chat','+chat-dismiss','--group',row.target,'--profile',profile,'--format','json'];
    // The user identity is pinned; changing the default dws profile cannot redirect this operation.
    // Let DWS renew the selected account when its short-lived access token expires.
    const auth=JSON.parse((await exec(bin,['auth','status','--profile',profile,'--format','json'],opts)).stdout);
    if(auth.authenticated!==true || auth.token_valid!==true || auth.user_id!==owner ||
       profile!==auth.corp_id+':'+auth.user_id) throw Error('群主登录身份未通过核验');
    const preview=JSON.parse((await exec(bin,[...args,'--dry-run'],opts)).stdout);
    if(preview.executed!==false || preview.dry_run!==true || preview.tool!=='dismiss_group' ||
       preview.arguments?.openConversationId!==row.target) throw Error('解散预检目标不匹配');
    return async()=>{
      let stdout;
      try {
        ({stdout}=await exec(bin,[...args,'--yes'],opts));
      } catch(error) {
        if(dismissalPolicyDenied(error.stderr)) error.rejected=true;
        throw error;
      }
      const receipt=JSON.parse(stdout);
      if(!dismissalAccepted(receipt))throw Error('解散回执未确认');
    };
  };
}

// The native CLI can write macOS diagnostics before its structured rejection.
// Only a verified pre-execution policy denial for this command is safe to retry.
export function dismissalPolicyDenied(stderr) {
  const line=String(stderr || '').trimEnd().split('\n').at(-1);
  let result;
  try { result=JSON.parse(line); } catch { return false; }
  return result?.success===false && result.code==='PAT_ORG_POLICY_DENIED' &&
    result.data?.reasonCode==='COMMAND_INACTIVE' && result.data.toolName==='dismiss_group' &&
    result.data.scope==='chat.group:create';
}

export function dismissalAccepted(receipt) {
  if(receipt==null || receipt===false || receipt.error || receipt.isError===true || receipt.dry_run || receipt.executed===false ||
     receipt.success===false || receipt.ok===false || receipt.errorCode!=null || receipt.errorMsg ||
     (receipt.errcode!=null && Number(receipt.errcode)!==0)) return false;
  if(receipt.data!=null && (typeof receipt.data==='object' || typeof receipt.data==='boolean')) return dismissalAccepted(receipt.data);
  // DWS returns the business acknowledgement at the top level and retry advice in result.
  const result=receipt.result;
  if(receipt.success===true && result?.retryable===false && result.friendlyHint==='' &&
     Object.keys(result).every(key=>key==='retryable' || key==='friendlyHint')) return true;
  if(receipt.result!=null && (typeof receipt.result==='object' || typeof receipt.result==='boolean')) return dismissalAccepted(receipt.result);
  return receipt===true || receipt.success===true || receipt.ok===true || receipt.errcode===0;
}
