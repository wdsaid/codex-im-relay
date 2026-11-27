import { applyDesktopSettings,recordedSettings } from './desktop-settings.mjs';
import { settingsForm,projectToken } from './dingtalk-cards.mjs';

export const settingsCommand=/^(?:会话设置|设置|模型|思考程度|思考强度|权限模式|权限|闪电模式|闪电|\/models)(?: |$)/;
const levels={none:'无',minimal:'最少',low:'低',medium:'中',high:'高',xhigh:'很高',max:'最高',ultra:'Ultra'};
const validToken=/^[a-zA-Z0-9._-]{1,100}$/;

const permissionNames=new Map([[':read-only','只读'],[':workspace','请求批准 · 工作区可写'],[':danger-full-access','完全访问']]);
const permissionLabel=id=>permissionNames.get(id) || id;
export function withinManagedSandbox(sandbox,id) {
  return id===':read-only' || (sandbox==='workspace-write' && id===':workspace');
}

async function permissionOptions(relay,route) {
  const options=[];
  const {requirements}=await relay.rpc.request('configRequirements/read',{});
  const permits=(list,value)=>list==null || list.includes(value);
  let cursor;
  do {
    const page=await relay.rpc.request('permissionProfile/list',{cwd:route.cwd,limit:100,cursor});
    for(const profile of page.data || []) {
      if(!profile.allowed || (!route.desktopThreadId && !withinManagedSandbox(route.sandbox,profile.id))) continue;
      const id=profile.id, builtin=permissionNames.has(id);
      const policy=id===':danger-full-access'?'never':'on-request';
      const patch={permissions:id};
      if(builtin) Object.assign(patch,{approvalPolicy:policy,approvalsReviewer:'user'});
      if(!builtin || (permits(requirements?.allowedApprovalPolicies,policy) && permits(requirements?.allowedApprovalsReviewers,'user'))) {
        const text=id===':danger-full-access'?'完全访问 · 可读写本机文件并联网':permissionLabel(id);
        options.push({patch,text,value:projectToken(id)});
      }
      if(id===':workspace' && route.desktopThreadId && permits(requirements?.allowedApprovalPolicies,'on-request')) {
        const allowed=requirements?.allowedApprovalsReviewers;
        const reviewer=['guardian_subagent','auto_review'].find(value=>permits(allowed,value));
        if(!reviewer) continue;
        const {config}=await relay.rpc.request('config/read',{cwd:route.cwd});
        let enabled=config?.features?.guardian_approval;
        if(enabled===undefined) {
          let next;
          do {
            const features=await relay.rpc.request('experimentalFeature/list',{limit:100,cursor:next});
            enabled=features.data?.find(f=>f.name==='guardian_approval')?.enabled;
            next=features.nextCursor;
          } while(enabled===undefined && next);
        }
        if(enabled===true) options.push({text:'帮我批准 · Codex 自动审核',value:projectToken('guardian-approvals'),
          patch:{permissions:id,approvalPolicy:'on-request',approvalsReviewer:reviewer}});
      }
    }
    cursor=page.nextCursor;
  } while(cursor);
  return options;
}

export async function sessionMetrics(relay,route) {
  let thread;
  try {
    ({thread}=await relay.rpc.request('thread/read',{threadId:route.id},2500));
    if(thread.id!==route.id) thread=undefined;
  } catch { /* Cards can still be delivered while history is unavailable. */ }
  const saved=route.desktopThreadId?null:relay.db.prepare(
    'SELECT (SELECT model FROM relay_model WHERE k=?) AS model,(SELECT effort FROM relay_settings WHERE k=?) AS effort'
  ).get(route.key,route.key);
  const model=saved?.model || thread?.model || '待上报';
  const effort=saved?.effort || thread?.reasoningEffort;
  let usage=relay.usage.get(route.id);
  if(!usage?.last && thread) usage=await recordedSettings(thread,true);
  const used=usage?.last?.totalTokens,limit=usage?.modelContextWindow;
  const number=n=>Number.isSafeInteger(n) && n>=0?n.toLocaleString('en-US'):'待上报';
  const percent=Number.isSafeInteger(used) && used>=0 && Number.isSafeInteger(limit) && limit>0
    ? '（'+(used*100/limit).toFixed(1)+'%）':'（占比待上报）';
  const effortLabel=levels[effort] || effort || '待上报';
  const compact=n=>Number.isSafeInteger(n) && n>=1000 ? Number((n/1000).toFixed(1))+'k' : number(n);
  const footer=model+' · 思考 '+effortLabel+' · 上下文 '+compact(used)+'/'+compact(limit)+percent;
  return {footer,settings:'模型 '+model+' · 思考程度 '+effortLabel,
    context:'上下文 '+number(used)+' / '+number(limit)+' tokens'+percent};
}

export async function sessionSettings(relay,route,command,sender,msgId) {
  if(sender!==(route.kind==='dm'?route.target:route.owner)) return '仅会话所有者可以设置。';
  const [word,...parts]=command.trim().split(/\s+/);
  const models=[];
  let cursor;
  do {
    const page=await relay.rpc.request('model/list',{limit:100,cursor});
    models.push(...page.data.filter(m=>!m.hidden));
    cursor=page.nextCursor;
  } while(cursor);
  const {thread}=await relay.rpc.request('thread/read',{threadId:route.id});
  const saved=relay.db.prepare('SELECT * FROM relay_settings WHERE k=?').get(route.key);
  const legacy=route.desktopThreadId?null:relay.db.prepare('SELECT model FROM relay_model WHERE k=?').get(route.key)?.model;
  let model=legacy || thread.model,effort=thread.reasoningEffort;
  const native=await recordedSettings(thread);
  const nativeTier=native.tier;
  const profiles=await permissionOptions(relay,route).catch(()=>[]);
  const legacySandbox={'read-only':'只读','workspace-write':'工作区可写','danger-full-access':'完全访问'};
  let access=permissionLabel(native.permission) || legacySandbox[native.sandbox] ||
    (!route.desktopThreadId && (permissionLabel(saved?.permission) || legacySandbox[route.sandbox])) || '沿用桌面设置';
  let speed=nativeTier===undefined?(saved?.fast==null?'跟随 Codex':saved.fast?'上次设为开启':'上次设为关闭'):
    nativeTier==='priority'?'开启':nativeTier==null || nativeTier==='default'?'关闭':nativeTier;
  let tier=nativeTier===undefined?saved?.fast:Number(nativeTier==='priority');
  if(native.permission===':workspace' && ['auto_review','guardian_subagent'].includes(native.reviewer)) access='帮我批准 · Codex 自动审核';
  const words=parts.join(' ');
  const choices=word==='会话设置' && [3,4].includes(parts.length)?parts:
    !parts.length?[]:['模型','/models'].includes(word)?[words,'-','-']:
    ['思考程度','思考强度'].includes(word)?['-',words,'-']:['闪电','闪电模式'].includes(word)?['-','-',({'开':'on','关':'off'})[words] || words]:null;
  const options=models.filter(x=>validToken.test(x.model)).map(x=>({value:x.model,text:x.displayName || x.model}));
  const efforts=new Set(models.flatMap(x=>x.supportedReasoningEfforts.map(y=>y.reasoningEffort)));
  const card=body=>({text:body,view:settingsForm(body,options,Object.entries(levels).filter(([x])=>efforts.has(x)).map(([value,label])=>({value,text:label+' · '+value})),profiles.map(({value,text})=>({value,text})))});
  let note='';
  if(!choices) return '请打开「会话设置」卡片选择。';
  if(choices.length) {
    const [modelChoice,effortChoice,fastChoice,permissionChoice='-']=choices;
    const patch={};
    if(permissionChoice!=='-') {
      const track=typeof msgId==='string' && msgId.startsWith('settings:') && msgId.split(':')[1];
      if(!track || sender!==relay.groups?.settings.owner ||
          !relay.db.prepare("SELECT 1 FROM ding_card_actions WHERE track=? AND k=? AND action='settings'").get(track,route.key))
        return card('请在此会话的设置卡中选择权限并保存。');
      const profile=profiles.find(p=>p.value===permissionChoice);
      if(!profile) return card('该权限模式当前不可用，请重新选择。');
      Object.assign(patch,profile.patch);
    }
    const target=models.find(m=>m.model===(modelChoice==='-'?model:modelChoice));
    if((!target && choices.slice(0,3).some(x=>x!=='-')) || !['-','on','off'].includes(fastChoice)) return card('所选型号或模式已不可用，请重新选择。');
    const allowed=target?.supportedReasoningEfforts.map(x=>x.reasoningEffort) || [];
    if(modelChoice!=='-') patch.model=target.model;
    if(effortChoice!=='-') {
      if(!allowed.includes(effortChoice)) return card('该模型支持的思考程度为 '+allowed.map(x=>levels[x] || x).join('、')+'。请重新选择。');
      patch.effort=effortChoice;
    } else if(patch.model && effort && !allowed.includes(effort)) patch.effort=target.defaultReasoningEffort;
    if(fastChoice==='on') {
      if(!target.serviceTiers?.some(t=>t.id==='priority')) return card('这个模型未提供 ⚡ 快速模式，请选择其他模型。');
      patch.serviceTier='priority';
    } else if(fastChoice==='off' || (patch.model && tier===1 && !target.serviceTiers?.some(t=>t.id==='priority'))) patch.serviceTier=null;
    if(Object.keys(patch).length) {
      try {
        if(route.desktopThreadId) await (relay.applyDesktopSettings || applyDesktopSettings)(route.desktopThreadId,patch,thread);
        else await relay.rpc.request('thread/settings/update',{threadId:route.id,...patch});
      } catch(error) {
        if(error.code==='NO_OWNER') return card('桌面暂未加载这个会话。请在本群发一条对话后再次点保存。');
        return card('未取得 Codex 的设置确认。可以重试保存。');
      }
      if(patch.permissions) access=profiles.find(p=>p.value===permissionChoice).text;
      model=patch.model || model;effort=patch.effort || effort;
      if(Object.hasOwn(patch,'serviceTier')) {tier=Number(patch.serviceTier==='priority');speed=tier?'开启':'关闭';}
      relay.store.transaction(()=>{
        if(!route.desktopThreadId && patch.model) relay.db.prepare('INSERT OR REPLACE INTO relay_model VALUES(?,?)').run(route.key,model);
        relay.db.prepare('INSERT INTO relay_settings(k,fast,effort,permission) VALUES(?,?,?,?) ON CONFLICT(k) DO UPDATE SET fast=excluded.fast,effort=COALESCE(excluded.effort,effort),permission=COALESCE(excluded.permission,permission)')
          .run(route.key,tier??null,patch.effort??null,patch.permissions??null);
      });
      note='已保存，从下一轮起生效。\n';
    }
  }
  const body=note+'模型 '+(model || '跟随 Codex')+'　·　思考 '+(levels[effort] || effort || '跟随模型')+'\n⚡ 快速模式'+speed+'\n权限模式　'+access;
  return card(body);
}
