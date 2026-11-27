import { createConnection } from 'node:net';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { THREAD_ID } from './desktop.mjs';

// Ask the owner of the desktop conversation to change its next-turn settings.
// The relay is a client of the local desktop, never a second owner of the thread.
export async function applyDesktopSettings(id, patch, thread) {
  if(!THREAD_ID.test(id)) throw Error('会话编号无效');
  const path=join(process.env.CODEX_HOME || join(homedir(),'.codex'),'ipc','ipc.sock');
  const stat=await lstat(path);
  if(!stat.isSocket() || stat.uid!==process.getuid() || (stat.mode & 0o077)) throw Error('桌面连接不可用');
  const socket=createConnection(path);
  let buffered=Buffer.alloc(0),client='initializing-client',pending;
  const write=message=>{
    const body=Buffer.from(JSON.stringify(message)),header=Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    socket.write(Buffer.concat([header,body]));
  };
  const fail=()=>{if(pending) pending.reject(Error('桌面连接中断'));};
  socket.on('error',fail).on('close',fail);
  socket.on('data',bytes=>{
    buffered=Buffer.concat([buffered,bytes]);
    try {
      while(buffered.length>=4) {
        const len=buffered.readUInt32LE();
        if(!len || len>128*1024*1024) throw Error('桌面响应过大');
        if(buffered.length<4+len) break;
        const packet=JSON.parse(buffered.toString('utf8',4,len+4));
        buffered=buffered.subarray(4+len);
        if(packet.type==='client-discovery-request') write({type:'client-discovery-response',requestId:packet.requestId,response:{canHandle:false}});
        if(packet.type==='response' && pending?.id===packet.requestId) pending.resolve(packet);
      }
    } catch { socket.destroy();fail(); }
  });
  const request=async(method,params,version,target)=>{
    const id=randomUUID();
    let timer;
    try {
      const reply=await new Promise((resolve,reject)=>{
        pending={id,resolve,reject};
        timer=setTimeout(()=>reject(Error('桌面设置请求超时')),12000);
        write({type:'request',requestId:id,method,params,version,sourceClientId:client,targetClientId:target});
      });
      if(reply.resultType!=='success' || reply.method!==method || (target && reply.handledByClientId!==target)) {
        const error=Error('桌面未确认设置');
        if(method==='thread-owner-discovery' && reply.error==='no-client-found') error.code='NO_OWNER';
        throw error;
      }
      return reply;
    } finally { clearTimeout(timer);pending=undefined; }
  };
  try {
    client=(await request('initialize',{clientType:'codex-im-relay'},0)).result.clientId;
    const discover=async()=>(await request('thread-owner-discovery',{conversationId:id,hostId:'local'},1)).handledByClientId;
    let owner;
    try { owner=await discover(); }
    catch(error) {
      if(error.code!=='NO_OWNER' || process.platform!=='darwin') throw error;
      // Ask the app to open a cold chat in the background, without posting a user message.
      await promisify(execFile)('/usr/bin/open',['-g','codex://threads/'+id],{timeout:5000});
      await delay(1500);
      owner=await discover();
    }
    if(!owner) throw Error('桌面聊天尚未就绪');
    const result=await request('thread-follower-update-thread-settings',{conversationId:id,threadSettings:patch},2,owner);
    if(result.result?.applied!==true) throw Error('桌面未应用设置');
    const {result:read}=await request('thread-follower-read-model-settings',{conversationId:id},1,owner);
    if(!read?.settings || (patch.model && read.settings.model!==patch.model) ||
       (patch.effort && read.settings.reasoningEffort!==patch.effort)) throw Error('桌面设置读回不一致');
    if(patch.permissions) {
      for(let attempt=0;attempt<20;attempt++) {
        const actual=await recordedSettings(thread);
        const auto=reviewer=>['auto_review','guardian_subagent'].includes(reviewer)?'auto_review':reviewer;
        if(actual.permission===patch.permissions && (!patch.approvalPolicy || actual.policy===patch.approvalPolicy) &&
           (!patch.approvalsReviewer || auto(actual.reviewer)===auto(patch.approvalsReviewer))) return;
        await delay(150);
      }
      throw Error('桌面权限读回不一致');
    }
  } finally {socket.destroy();}
}

// Native settings and turn events expose the speed tier and permission profile.
// Look only at the recent tail of the rollout returned for this exact thread.
export async function recordedSettings(thread, usageOnly=false) {
  const result={};
  if(!thread.path || !THREAD_ID.test(thread.id)) return result;
  const {open}=await import('node:fs/promises');
  let f;
  try {
    f=await open(thread.path,'r');
    const {size}=await f.stat();
    let end=size,tail='';
    const floor=Math.max(0,size-2*1024*1024);
    while(end>floor) {
      const start=Math.max(floor,end-65536),buf=Buffer.alloc(end-start);
      const {bytesRead}=await f.read(buf,0,buf.length,start);
      // latin1 preserves byte boundaries across chunks; the event keys and tiers are ASCII.
      const lines=(buf.toString('latin1',0,bytesRead)+tail).split('\n');
      tail=start?lines.shift():'';end=start;
      for(let i=lines.length-1;i>=0;i--) {
        if(usageOnly) {
          if(!lines[i].includes('"token_count"')) continue;
          let event;try {event=JSON.parse(lines[i]);} catch {continue;}
          if(event.type!=='event_msg' || event.payload?.type!=='token_count') continue;
          const info=event.payload.info;
          if(!info?.last_token_usage) continue;
          return {last:{totalTokens:info.last_token_usage.total_tokens},modelContextWindow:info.model_context_window};
        }
        if(!lines[i].includes('"thread_settings_applied"') && !lines[i].includes('"turn_context"')) continue;
        let event;try {event=JSON.parse(lines[i]);} catch {continue;}
        const p=event.payload;
        const applied=event.type==='event_msg' && p?.type==='thread_settings_applied' && p.thread_id===thread.id;
        const settings=applied?p.thread_settings:event.type==='turn_context'?p:null;
        if(!settings) continue;
        if(result.tier===undefined && applied && Object.hasOwn(settings,'service_tier')) result.tier=settings.service_tier;
        if(result.permission===undefined && (settings.permission_profile || settings.active_permission_profile || settings.sandbox_policy)) {
          const id=settings.active_permission_profile?.id;
          result.permission=id?Buffer.from(id,'latin1').toString('utf8'):null;
          result.sandbox=settings.sandbox_policy?.type;
          result.policy=settings.approval_policy;
          result.reviewer=settings.approvals_reviewer;
        }
        if(result.tier!==undefined && result.permission!==undefined) return result;
      }
    }
  } catch { /* Older and remote chats can lack local history. */ }
  finally {await f?.close();}
  return result;
}
