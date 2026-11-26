import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, lstat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const sleep = ms => new Promise(resolve => setTimeout(resolve,ms));
const voiceName = /\.(amr|silk|opus|ogg|m4a|aac|wav|mp3|aiff)$/i;

export function ownerMessage(row, room, ownerIds) {
  if (row.conversationId !== room || !ownerIds.has(row.senderId) || !row.messageId) return;
  if (/robot|system|bot/i.test(row.senderType || '') || row.messageAiSendFlag===true) return;
  const text = typeof row.text === 'string' ? row.text.trim() : '';
  // The API flattens quoted and forwarded resources into the same list.
  const nested = new Set();
  function exclude(child) {
    if (!child || typeof child !== 'object') return;
    for (const ref of child.resourceRefs || []) nested.add(ref.resourceId);
    exclude(child.quotedMessage);
    for (const item of child.forwarded || []) exclude(item);
  }
  exclude(row.quotedMessage);
  for (const item of row.forwarded || []) exclude(item);
  const refs=(row.resourceRefs || []).filter(ref=>ref.resourceId && !nested.has(ref.resourceId) &&
    ['mediaId','fileId'].includes(ref.type) && (!ref.download?.arguments?.['message-id'] ||
      (ref.download.arguments['message-id']===row.messageId && ref.download.arguments['open-conversation-id']===room)));
  // DWS may return both the preview mentioned in the text and the typed original.
  const typed=refs.filter(ref=>ref.contentType);
  const selected=typed.length ? typed : refs.filter(ref=>ref.type==='mediaId' && !row.quotedMessage && !row.forwarded?.length);
  const attachments=selected.map(ref=>{
    const voice=/audio|voice|语音/i.test([ref.contentType,row.messageType,text.slice(0,8)].join(' ')) || voiceName.test(ref.name || '');
    const image=/image|picture|图片/i.test([ref.contentType,row.messageType,text.slice(0,8)].join(' '));
    return {source:'owner',type:ref.type,resource:ref.resourceId,voice,image,name:ref.name || (voice?'语音.amr':image?'图片':'附件')};
  });
  if (row.forwarded?.length) {
    const entries=[], seen=new Set(attachments.map(a=>a.resource));
    let omitted=false;
    function expand(items,depth) {
      for(const child of items) {
        if(depth>8 || entries.length>=200) {omitted=true;break;}
        const speaker=ownerIds.has(child.senderId)?'我':child.sender || '未知发送者';
        let body=child.text || child.messageType || '消息';
        const cardParts=body.split(/\nCodex · 本轮结果\n/);
        if(cardParts.length===2 && cardParts[0].trim()===cardParts[1].trim()) body=cardParts[0].trim();
        entries.push([child.createTime,speaker].filter(Boolean).join(' ')+'：'+body);
        const childId=child.conversationId===room && typeof child.messageId==='string'?child.messageId:undefined;
        if(!child.resourceRefs?.length && typeof child.text==='string' && /^[^/\\\r\n]{1,200}\.(?:pdf|xlsx?|docx?|pptx?|txt|csv|zip|png|jpe?g)$/i.test(child.text)) {
          if(childId) attachments.push({source:'owner',forwarded:true,lookup:true,childId,name:child.text});
          else entries.push('  仅收到文件名。需要读取内容时，请在本群直接发送原附件。');
        }
        for(const ref of child.resourceRefs || []) {
          if(!['fileId','mediaId'].includes(ref.type) || !ref.resourceId || seen.has(ref.resourceId)) continue;
          // Only materialize resources attested to the outer forwarded record in this group.
          if(!ref.contentType && !ref.name && ref.type!=='fileId') continue;
          seen.add(ref.resourceId);
          const image=ref.contentType==='image', name=ref.name || (image?'图片':'附件');

          attachments.push({source:'owner',type:ref.type,resource:ref.resourceId,forwarded:true,childId,image,name});
          entries.push('  附件：'+name);
        }
        if(Array.isArray(child.forwarded)) expand(child.forwarded,depth+1);
      }
    }
    expand(row.forwarded,0);
    return {id:'ordinary:'+row.messageId,contentOnly:true,text:['合并转发的聊天记录',...entries,
      ...(omitted?['后续内容超过展开上限。']:[])].join('\n').slice(0,45000),...(attachments.length?{attachments}:{} )};
  }
  if (!text && !attachments.length) return;
  const id='ordinary:'+row.messageId;
  if (!attachments.length) return {id,text,contentOnly:Boolean(row.quotedMessage || row.forwarded?.length)};
  const marker = /^\[(图片消息|图片|文件|语音消息|语音)\]/.test(text) && !text.includes('\n');
  const body = marker ? '' : text;
  return {id,text:body || (attachments.some(a=>a.image)?'请查看我发的图片。':attachments.some(a=>a.voice)?'请按我的语音内容处理。':'请查看我发的文件。'),attachments,contentOnly:true};
}

export class OrdinaryGroups {
  constructor(store, groups, root, run) {
    this.store=store;
    this.groups=groups;
    this.root=root;
    this.since=Date.parse(groups.settings.ordinaryMessagesSince);
    this.profile=groups.settings.ownerProfile;
    this.owner=groups.settings.owner;
    this.due=new Map();
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(DINGTALK_|FEISHU_)/.test(k)));
    this.run=run || (async(args, cwd=root, byteLimit)=>{
      const dws=join(root,'bin','dws');
      let bin=dws, argv=[...args,'--profile',this.profile,'--format','json'];
      if(byteLimit!==undefined) {
        // DWS streams privately to a temporary file. Limit disk writes even before a size receipt exists.
        bin='/usr/bin/python3';
        argv=['-c','import os,resource,sys; n=int(sys.argv[1]); resource.setrlimit(resource.RLIMIT_FSIZE,(n,n)); os.execv(sys.argv[2],sys.argv[2:])',
          String(byteLimit),dws,...argv];
      }
      const {stdout}=await exec(bin,argv,{cwd,env,maxBuffer:8*1024*1024,timeout:90000});
      return JSON.parse(stdout);
    });
  }

  eligible(route) {
    if(route?.platform!=='dingtalk' || route.kind!=='group' || route.retired) return false;
    const row=this.store.db.prepare(`SELECT g.thread FROM ding_groups g JOIN ding_room_creation c
      ON c.scope=g.scope AND c.thread=g.thread AND c.room=g.target
      WHERE g.scope=? AND g.target=? AND g.mode IN ('auto','project','managed')`).get(this.groups.scope,route.target);
    return Boolean(row && row.thread!==this.groups.settings.dispatcherThreadId &&
      row.thread===(route.groupBindingId || route.desktopThreadId || route.id));
  }

  async identity() {
    if(this.identityUntil>Date.now()) return this.ownerIds;
    const auth=await this.run(['auth','status']);
    if(!auth.authenticated || !auth.token_valid || auth.user_id!==this.owner ||
       auth.corp_id+':'+auth.user_id!==this.profile) throw Error('群主身份不符');
    const self=await this.run(['contact','user','get-self']);
    const records=typeof self.result==='string'?JSON.parse(self.result):self.result;
    const user=records?.map(r=>r.orgEmployeeModel).find(r=>r?.corpId===auth.corp_id && r.userId===this.owner);
    if(!user?.openDingTalkId) throw Error('无法核对群主消息身份');
    this.ownerIds=new Set([this.owner,user.openDingTalkId]);
    this.identityUntil=Date.now()+300000;
    return this.ownerIds;
  }

  save(room,watermark,floor) {
    this.store.db.prepare('INSERT OR REPLACE INTO ding_ordinary_cursor VALUES(?,?,?,?)').run(this.groups.scope,room,watermark,floor);
  }

  async poll(route,record,now=Date.now()) {
    if(!this.eligible(route)) return;
    const room=route.target;
    if(route.paused || route.muted) { this.save(room,now,now); return; }
    const cursor=this.store.db.prepare('SELECT * FROM ding_ordinary_cursor WHERE scope=? AND room=?').get(this.groups.scope,room);
    const floor=Math.max(this.since,cursor?.floor || 0,route.ordinaryResumeAt || 0);
    const span=this.windows?.get(room) || 3600000;
    const start=Math.max(floor,(cursor?.watermark || floor)-Math.min(30000,Math.floor(span/4)));
    const end=Math.min(now,start+span);
    if(end<=start) return;
    const ids=await this.identity();
    const page=await this.run(['chat','+chat-messages','--open-conversation-id',room,'--start',new Date(start).toISOString(),
      '--end',new Date(end).toISOString(),'--order','asc','--page-all','--page-limit','20','--max-items','1000']);
    if(route.muted || route.paused || (route.ordinaryResumeAt || 0)>floor || !this.eligible(route)) return;
    if(!Array.isArray(page.messages)) throw Error('群消息响应缺少列表');
    const complete=page.complete===true && !page.partial && !page.hasMore && !page.truncated && !page.decryptFailedCount;
    this.store.transaction(()=>{
      for(const row of page.messages) {
        const msg=ownerMessage(row,room,ids);
        if(msg) record(route,{...msg,sender:this.owner,target:room,kind:'group'});
      }
      if(complete) this.save(room,end,floor);
    });
    if(!complete) {
      if(page.truncated || page.hasMore) {
        this.windows ??= new Map();
        this.windows.set(room,Math.max(1000,Math.floor((end-start)/2)));
      }
      throw Error('群消息扫描未完成');
    }
    this.windows?.delete(room);
  }

  async watch(routes,record,stopped) {
    while(!stopped()) {
      const queue=routes.filter(r=>this.eligible(r) && (this.due.get(r.target)||0)<=Date.now());
      const next=async()=>{
        while(queue.length && !stopped()) {
          const r=queue.shift();
          try {await this.poll(r,record); this.due.set(r.target,Date.now()+3500);}
          catch {console.error('普通群消息读取待重试：'+r.name); this.due.set(r.target,Date.now()+30000);}
        }
      };
      await Promise.all([next(),next()]);
      await sleep(600);
    }
  }

  async originalFile(room,file) {
    const page=await this.run(['chat','+messages-mget','--msg-ids',file.childId,'--no-reactions','--no-threads']);
    const original=page.messages?.find(m=>m.conversationId===room && m.messageId===file.childId);
    const candidates=(original?.resourceRefs || []).filter(ref=>['fileId','mediaId'].includes(ref.type) && ref.resourceId &&
      ((ref.name===file.name && ref.contentType!=='image') || (ref.contentType==='image' && /\.(png|jpe?g)$/i.test(file.name) && (!ref.name || ref.name===file.name))));
    if(candidates.length!==1) return null;
    const [ref]=candidates;
    return {...file,lookup:false,type:ref.type,resource:ref.resourceId,image:ref.contentType==='image'};
  }

  async forwardedFileIds(room,messageId) {
    const page=await this.run(['chat','message','list-by-ids','--msg-ids',messageId]);
    const ownerIds=await this.identity();
    const parent=page.result?.messages?.find(m=>m.openMessageId===messageId && m.openConversationId===room &&
      m.sendType==='user' && ownerIds.has(m.senderOpenDingTalkId));
    const ids=new Set();
    function visit(children,depth) {
      if(!Array.isArray(children) || depth>8) return;
      for(const child of children) {
        for(const resource of child.resources || [])
          if(resource.resourceType==='file' && resource.resourceIdType==='fileId' && typeof resource.resourceId==='string')
            ids.add(resource.resourceId);
        visit(child.forwardMessages,depth+1);
      }
    }
    visit(parent?.forwardMessages,0);
    return ids;
  }

  async stage(route,msg,files) {
    if(!this.eligible(route) || route.paused || route.muted || !msg.startsWith('ordinary:')) throw Error('专用群已停用');
    if(files.length>8 && !files.some(f=>f.forwarded)) throw Error('单条消息最多接收 8 个附件');
    await this.identity();
    const digest=createHash('sha256').update(JSON.stringify([route.key,msg])).digest('hex');
    const dir=join(this.root,'inbox',digest);
    await mkdir(dir,{recursive:true,mode:0o700});
    const paths=[];
    let remaining=20*1024*1024, verifiedForward;
    for(const [i,item] of files.slice(0,8).entries()) {
      const f=item.lookup?await this.originalFile(route.target,item).catch(()=>null):item;
      if(!f) {
        paths.push('仅收到文件名「'+item.name+'」，未取得可验证的原件。需要读取内容时，请在本群直接发送原附件。');
        continue;
      }
      const name=Array.from(basename(f.name).replace(/[^\p{L}\p{N}._ -]/gu,'_')).slice(-72).join('') || '附件';
      const path=join(dir,i+'-'+name+(extname(name)?'':f.image?'.png':'.bin'));
      let info=await lstat(path).catch(e=>{if(e.code!=='ENOENT') throw e;});
      try {
        if(!info) {
          const tmp=await mkdtemp(join(dir,'.download-'));
          try {
            const outer=msg.slice('ordinary:'.length);
            let id=item.lookup?item.childId:outer;
            const download=messageId=>this.run(['chat','+messages-resource-download','--type',f.type,'--resource-id',f.resource,
              ...(messageId?['--message-id',messageId,'--open-conversation-id',route.target]:[]),'--output','attachment.bin'],tmp,remaining);
            let res;
            if(f.forwarded && f.type==='fileId' && !item.lookup) {
              // A merged file can be a new Drive copy while its child message ID still denotes the original.
              // Only use a standalone download for typed platform resources embedded in this exact owner message.
              verifiedForward ??= this.forwardedFileIds(route.target,outer);
              if((await verifiedForward).has(f.resource)) id=null;
            }
            try {res=await download(id);}
            catch(error) {
              if(!id || !f.forwarded || !f.childId || f.childId===id) throw error;
              id=f.childId;
              res=await download(id);
            }
            if((id && (res.messageVerified!==true || res.messageId!==id)) || res.resourceId!==f.resource ||
               res.localPath!=='attachment.bin') throw Error('附件回执不匹配');
            info=await lstat(join(tmp,'attachment.bin'));
            if(!info.isFile() || info.size!==res.sizeBytes || info.size>remaining) throw Error('单条消息附件总量超过 20 MiB');
            await rename(join(tmp,'attachment.bin'),path);
          } finally {await rm(tmp,{recursive:true,force:true});}
        }
        if(!info.isFile() || info.size>remaining) throw Error('单条消息附件总量超过 20 MiB');
        remaining-=info.size;
        paths.push(path);
        if(f.voice) {
          const {stdout}=await exec(join(this.root,'voice-env311','bin','python'),
            [fileURLToPath(new URL('./transcribe.py',import.meta.url)),path,join(this.root,'voice-models','ggml-small-q5_1.bin')],
            {timeout:180000,maxBuffer:2*1024*1024});
          const transcript=JSON.parse(stdout).text;
          if(!transcript) throw Error('语音未识别');
          paths.push('语音转写：'+transcript);
        }
      } catch(error) {
        if(!f.forwarded) throw error;
        paths.push('转发附件未能读取：'+name);
      }
    }
    if(files.length>8) paths.push('超过八个的附件未下载。');
    return paths;
  }
}
