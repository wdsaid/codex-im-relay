// Optional local follower for the cc-feishu hub's newline-delimited JSON protocol.
import { createConnection } from 'node:net';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

export function platformEnv(env = process.env) {
  if (!env.FEISHU_CC_HUB_CONFIG) return env;
  const cfg = JSON.parse(readFileSync(env.FEISHU_CC_HUB_CONFIG,'utf8'));
  const cluster = cfg.cluster, name = env.FEISHU_CC_NAME || 'codex';
  const port = Number(cluster?.port ?? 17890);
  if (cluster?.role !== 'hub' || !cluster.token || !cfg.app_id || !cfg.app_secret
    || !Number.isInteger(port) || port < 1 || port > 65535) throw Error('CC 配置缺少有效的 hub、端口或应用凭据');
  if (!/^[a-z][a-z0-9_-]{0,15}$/i.test(name) || name.toLowerCase() === cluster.name?.toLowerCase()) throw Error('请为 Codex 配置独立的 FEISHU_CC_NAME');
  return { ...env, FEISHU_APP_ID:cfg.app_id, FEISHU_APP_SECRET:cfg.app_secret, hub:{port,name,token:cluster.token} };
}

export class FeishuHub {
  constructor(config, groups) { this.config = config; this.groups = groups; }
  async start(receive) {
    let backoff = 1000;
    while (!this.closed) {
      const {port,name,token} = this.config;
      const socket = createConnection({host:'127.0.0.1',port});
      this.socket = socket;
      const send = data => socket.write(JSON.stringify(data)+'\n');
      socket.setEncoding('utf8');
      socket.setTimeout(65000,()=>socket.destroy());
      socket.on('connect',()=>send({t:'hello',name,token,ver:'codex-relay/0.1',groups:this.groups}));
      let buffer = '', ready = false, fatal;
      socket.on('error',()=>{});
      socket.on('data', part => {
        buffer += part;
        let eol;
        while ((eol=buffer.indexOf('\n')) !== -1) {
          const line=buffer.slice(0,eol); buffer=buffer.slice(eol+1);
          if (line.length > 8*1024*1024) { socket.destroy(); return; }
          try {
            const msg=JSON.parse(line);
            if (msg.t === 'deny') {
              fatal = Error('CC 主机拒绝接入，请核对从机名和口令'); socket.destroy(); return;
            }
            if (msg.t === 'welcome') { ready=true; backoff=1000; console.log('已接入 CC 飞书主机'); }
            if (msg.t === 'ping') send({t:'pong'});
            if (ready && msg.t === 'event' && msg.kind === 'msg') receive(msg.data);
            if (ready && msg.t === 'event' && msg.kind === 'card') send({t:'result',id:msg.id,res:{toast:{type:'info',content:'请使用文本回复'}}});
          } catch { console.error('CC 飞书主机事件处理失败'); }
        }
        if (buffer.length > 8*1024*1024) socket.destroy();
      });
      const heartbeat = setInterval(()=>{ if (ready) send({t:'ping'}); },20000);
      await new Promise(resolve=>socket.once('close',resolve));
      clearInterval(heartbeat);
      if (fatal) throw fatal;
      if (!this.closed) {
        console.error('CC 飞书主机连接已断开，等待重连');
        await delay(backoff);
        backoff = Math.min(30000,backoff*2);
      }
    }
  }
  close() { this.closed=true; this.socket?.destroy(); }
}
