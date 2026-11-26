import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { Codex } from './codex.mjs';
import { codexBin } from './config.mjs';
import { checkDesktopThread, THREAD_ID } from './desktop.mjs';

export async function withHistoryReader(action) {
  const dir = mkdtempSync(join(tmpdir(),'im-bind-')), rpc = new Codex();
  try {
    await rpc.open(codexBin,join(dir,'s'));
    return await action(rpc);
  } finally {
    rpc.close();
    rmSync(dir,{recursive:true,force:true});
  }
}

export async function bindDesktop(name, selection) {
  const file = realpathSync(process.env.RELAY_CONFIG || 'config.json');
  const original = readFileSync(file,'utf8'), doc = JSON.parse(original);
  const targets = doc.sessions.filter(s=>s.name === name);
  if (targets.length !== 1) throw Error('请指定一个已配置的唯一会话名');
  const target = targets[0], cwd = realpathSync(resolve(dirname(file),target.cwd));
  if (target.sandbox !== undefined) throw Error('桌面聊天沿用它自己的权限。请先在桌面端核对权限，并从此条配置移除 sandbox。');
  return withHistoryReader(async rpc=>{
    let id = selection === '--current' ? process.env.CODEX_THREAD_ID : selection;
    if (selection === '--current' && !id) throw Error('--current 需要在目标桌面聊天中运行，也可以指定 UUID');
    if (!selection) {
      if (!process.stdin.isTTY) throw Error('请提供聊天 UUID 或 --current');
      const {data} = await rpc.request('thread/list',{cwd,limit:40,sortKey:'updated_at',useStateDbOnly:true});
      if (!data.length) throw Error('此目录没有可选聊天，请先在桌面打开项目并开始对话');
      data.forEach((t,i)=>console.log('%d. %s  %s',i+1,t.name || '(未命名)',t.id));
      const input = createInterface({input:process.stdin,output:process.stdout});
      try {
        const n = Number(await input.question('选择要绑定的聊天序号：'));
        id = data[n-1]?.id;
      } finally { input.close(); }
    }
    if (!id || !THREAD_ID.test(id)) throw Error('请选择有效的聊天或提供完整 UUID');
    id = id.toLowerCase();
    if (doc.sessions.some(s=>s !== target && s.desktopThreadId?.toLowerCase() === id)) throw Error('该桌面聊天已经绑定其他目标');
    const thread = await checkDesktopThread(rpc,id,cwd);
    if (readFileSync(file,'utf8') !== original) throw Error('配置已被修改，请重新执行绑定');
    target.desktopThreadId = id;
    const tmp = file+'.'+randomUUID()+'.tmp';
    try {
      writeFileSync(tmp,JSON.stringify(doc,null,2)+'\n',{flag:'wx',mode:0o600});
      renameSync(tmp,file);
    } finally { rmSync(tmp,{force:true}); }
    console.log('已保存绑定：%s → %s（%s）。服务下次启动时生效。',name,thread.name || '桌面聊天',id);
  });
}
