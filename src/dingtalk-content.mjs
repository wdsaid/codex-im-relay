import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const defaults = {picture:'图片.jpg', file:'附件', audio:'语音.amr', video:'视频.mp4'};
const maxBytes = 20 * 1024 * 1024;
function object(value) {
  if (typeof value === 'string') {
    try { return JSON.parse(value) || {}; } catch { return {}; }
  }
  return value || {};
}

export function dingContent(m,depth=0) {
  const type = m.msgtype, content = object(m.content ?? m[type]);
  const strings = [], attachments = [];
  const add = item => {
    if (typeof item?.text === 'string') strings.push(item.text);
    const code = item?.downloadCode || item?.pictureDownloadCode;
    if (typeof code === 'string' && code) attachments.push({code, name:String(item.fileName || defaults[item.type || type] || '附件')});
  };
  const forwarded=content.forwardMessages || content.forwarded || content.chatRecord?.messages || (['chatRecord','chatrecord','forward'].includes(type) && content.messages);
  if (Array.isArray(forwarded) && depth<6) {
    strings.push('合并转发的聊天记录');
    for (const part of forwarded.slice(0,100)) {
      const item=dingContent({...part,msgtype:part.msgtype || part.msgType || 'text'},depth+1);
      const body=item.text || (typeof part.content==='string'?part.content:part.text?.content);
      strings.push([part.createTime,part.senderNick || part.senderName || part.sender || '未知发送者'].filter(Boolean).join(' ')+'：'+(body || '附件'));
      for(const attachment of item.attachments || []) {
        strings.push('  附件：'+attachment.name);
        attachments.push(attachment);
      }
    }
    if(forwarded.length>100) strings.push('后续内容超过展开上限。');
  } else if (type === 'text'  || type === 'markdown' || type==='reply') strings.push(m.text?.content || content.text || content.content);
  else if (type === 'richText') {
    for (const item of content.richText || content.richTextList || []) add(item);
  } else if (Object.hasOwn(defaults,type)) {
    add(content);
    if (type === 'audio') strings.push(content.recognition);
  } else if (type === 'actionCard' || type === 'link' || type === 'interactiveCard') {
    strings.push(content.title, content.text, content.messageUrl || content.biz_custom_action_url);
  }
  const quoted=m.text?.repliedMsg || content.repliedMsg;
  if(depth<3 && quoted) {
    const original=dingContent({msgtype:quoted.msgType || 'text',content:quoted.content},depth+1);
    if(original.text) strings.push('\n引用消息\n'+original.text);
    if(original.attachments) attachments.push(...original.attachments);
  }
  const text = strings.filter(s=>typeof s==='string' && s).join(type==='richText'?'':'\n').trim() || null;
  return {text,...(attachments.length?{attachments}:{}),...(text && (type!=='text'||quoted)?{contentOnly:true}:{})};
}

// The platform supplies the download URL after a server-side code exchange.
// Credentials are only used for that exchange and never forwarded to storage.
export async function stageDingFiles(root, key, msg, files, resolveUrl, download = fetch) {
  if (files.length > 8) throw Error('单条消息最多接收 8 个附件');
  const digest = createHash('sha256').update(JSON.stringify([key,msg])).digest('hex');
  const dir=join(root,'inbox',digest);
  await mkdir(dir,{recursive:true,mode:0o700});
  const paths=[];
  let remaining=maxBytes;
  for (const [i,file] of files.entries()) {
    const name=Array.from(basename(file.name).replace(/[^\p{L}\p{N}._ -]/gu,'_')).slice(-48).join('') || '附件';
    const path=join(dir,i+'-'+name), tmp=path+'.'+randomUUID();
    let size=await stat(path).then(s=>s.size,e=>{if(e.code!=='ENOENT')throw e;return null;});
    if (size===null) {
      const url=new URL(await resolveUrl(file.code));
      if (url.protocol==='http:') url.protocol='https:';
      if (url.protocol!=='https:') throw Error('附件地址无效');
      const res=await download(url,{signal:AbortSignal.timeout(60000)});
      if (!res.ok || !res.body) throw Error('附件下载 HTTP '+res.status);
      size=0;
      try {
        await pipeline(Readable.fromWeb(res.body),new Transform({
          transform(chunk,enc,cb) { size+=chunk.length; cb(size>remaining ? Error('单条消息附件总量超过 20 MiB') : null,chunk); }
        }),createWriteStream(tmp,{flags:'wx',mode:0o600}));
        await rename(tmp,path);
      } finally { await rm(tmp,{force:true}); }
    }
    remaining-=size;
    if(remaining<0) throw Error('单条消息附件总量超过 20 MiB');
    paths.push(path);
  }
  return paths;
}
