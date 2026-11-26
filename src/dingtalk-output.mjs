import { actionForm } from './dingtalk-cards.mjs';
import { suggestedReply } from './dingtalk-shortcuts.mjs';
import { createHash } from 'node:crypto';
import { constants, realpathSync, statSync, openSync, closeSync, readSync, fstatSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, relative, resolve, sep } from 'node:path';

const formats=/^\.(?:pdf|docx?|xlsx?|pptx?|csv|tsv|txt|md|json|html|zip|png|jpe?g|gif|webp|svg|mp3|mp4|wav)$/i;
const maxSize=20*1024*1024;
const signature=s=>[s.dev,s.ino,s.size,s.mtimeMs].join('/');
function digestFile(path,stat) {
  const fd=openSync(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if(signature(fstatSync(fd))!==signature(stat)) throw Error('文件已变化');
    const hash=createHash('sha256'), buffer=Buffer.alloc(65536);
    let offset=0;
    while(offset<stat.size) {
      const n=readSync(fd,buffer,0,Math.min(buffer.length,stat.size-offset),offset);
      if(!n) throw Error('文件读取不完整');
      hash.update(buffer.subarray(0,n));
      offset+=n;
    }
    return hash.digest('hex');
  } finally {closeSync(fd);}
}
function inside(root,path) {
  const rel=relative(root,path);
  return rel && rel.split(sep).every(p=>p && !p.startsWith('.') && p!=='node_modules');
}
const imageRoot=()=>resolve(process.env.CODEX_HOME || resolve(homedir(),'.codex'),'generated_images');
export function outputFiles(route,turn,answer) {
  if(route.platform!=='dingtalk' || !turn.startedAt || turn.status!=='completed') return [];
  const files=new Map();
  const visible=answer.replace(/^```[^\n]*\n[\s\S]*?^```[^\n]*$/gm,'').replace(/`[^`\n]*`/g,'');
  const links=[];
  for(const m of visible.matchAll(/!?\[[^\]\n]*\]\((?:<([^>\n]+)>|([^()\n]+(?:\([^()\n]*\)[^()\n]*)*))\)/g)) {
    try {links.push({target:decodeURIComponent(m[1] || m[2])});} catch {continue;}
  }
  for(const item of turn.items || []) {
    if(item.type==='imageGeneration' && item.savedPath && !item.failure) links.push({target:item.savedPath,generated:true});
  }
  for(const {target,generated} of links) {
    try {
      if(/^[a-z][a-z0-9+.-]*:|^\/\//i.test(target)) continue;
      const root=realpathSync(generated?imageRoot():route.cwd);
      const path=resolve(root,target);
      if(!inside(root,path) || !formats.test(extname(path)) || realpathSync(path)!==path) continue;
      const s=statSync(path);
      if(!s.isFile() || s.nlink!==1 || s.mtimeMs<turn.startedAt*1000 || (turn.completedAt && s.mtimeMs>turn.completedAt*1000+1000)) continue;
      if(files.has(path) || files.size>=9) continue;
      files.set(path,{path,generated:Boolean(generated),signature:signature(s),digest:s.size<=maxSize?digestFile(path,s):null,name:basename(path),size:s.size});
    } catch {continue;}
  }
  return [...files.values()];
}
export async function readOutput(cwd,file) {
  const root=realpathSync(file.generated?imageRoot():cwd);
  if(!inside(root,file.path) || realpathSync(file.path)!==file.path || !formats.test(extname(file.path))) throw Error('文件位置已变化');
  const fd=await open(file.path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s=await fd.stat();
    if(!s.isFile() || s.nlink!==1 || signature(s)!==file.signature || s.size>maxSize) throw Error('文件已变化或超过 20 MiB');
    const buffer=Buffer.alloc(s.size);
    let offset=0;
    while(offset<s.size) {
      const {bytesRead}=await fd.read(buffer,offset,s.size-offset,offset);
      if(!bytesRead) throw Error('文件读取不完整');
      offset+=bytesRead;
    }
    if(signature(await fd.stat())!==file.signature || createHash('sha256').update(buffer).digest('hex')!==file.digest) throw Error('文件读取时已变化');
    return new Blob([buffer]);
  } finally {await fd.close();}
}
export function queueAnswer(store,r,turn,answer) {
  store.queue(r.key,'turn:'+turn.id,answer);
  const reply=r.platform==='dingtalk' && suggestedReply(answer);
  if(reply) store.queue(r.key,'suggestion:'+turn.id,'建议回复：'+reply,
    actionForm('suggestion','建议回复',reply,'发送',[{name:'choice',label:'回复',type:'SELECT',required:true,
      options:[{text:reply,value:'send'}]}],{reply}));
  const files=outputFiles(r,turn,answer);
  for(const [i,file] of files.slice(0,8).entries()) {
    const event='artifact:'+turn.id+':'+i;
    if(file.size>maxSize) store.queue(r.key,event,'附件「'+file.name+'」超过 20 MiB。');
    else store.queue(r.key,event,file.name,{file});
  }
  if(files.length>8) store.queue(r.key,'artifact-limit:'+turn.id,'本轮前 8 个附件已安排回传。');
}
export async function uploadDingFile(file,blob,token) {
  const ext=extname(file.name).slice(1).toLowerCase(), image=['png','jpg','jpeg','gif'].includes(ext);
  const url=new URL('https://oapi.dingtalk.com/media/upload');
  url.searchParams.set('access_token',token);
  url.searchParams.set('type',image?'image':'file');
  const form=new FormData();
  form.append('media',blob,file.name);
  const res=await fetch(url,{method:'POST',body:form,redirect:'error',signal:AbortSignal.timeout(60000)});
  const data=await res.json();
  if(!res.ok || data.errcode || !data.media_id) throw Error('上传失败（'+(data.errcode ?? res.status)+'）');
  return image?{msgKey:'sampleImageMsg',msgParam:JSON.stringify({photoURL:data.media_id})}:
    {msgKey:'sampleFile',msgParam:JSON.stringify({mediaId:data.media_id,fileName:file.name,fileType:ext})};
}
