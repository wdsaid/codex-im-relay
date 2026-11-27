import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createConnection } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';

function connect(path) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://localhost/', {
      createConnection: () => createConnection({ path }), handshakeTimeout: 3000
    });
    ws.once('error', reject);
    ws.once('open', () => resolve(ws));
  });
}

export function codexEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(FEISHU_|DINGTALK_)/.test(key)) delete env[key];
  return env;
}

export class Codex {
  pending = new Map();
  seq = 0;
  async open(bin, path, {experimentalApi=false}={}) {
    if (Buffer.byteLength(path) > 100) throw Error('请把 RELAY_STATE_DIR 设为较短的普通绝对路径');
    // Reattach to an orphaned server after a relay crash.
    if (existsSync(path)) {
      try { this.ws = await connect(path); } catch (err) {
        if (!['ENOENT','ECONNREFUSED'].includes(err.code)) throw err;
      }
    }
    if (!this.ws) {
      this.child = spawn(bin, ['app-server', '--listen', 'unix://' + path], { env: codexEnv(), stdio: 'ignore' });
      let failure;
      this.child.on('error', err => { failure = err; });
      for (let attempt = 0; attempt < 150; attempt++) {
        if (failure || this.child.exitCode !== null) throw Error('Codex app-server 启动失败，请检查 CODEX_BIN 和 CLI 版本');
        try { this.ws = await connect(path); break; } catch { await sleep(100); }
      }
      if (!this.ws) throw Error('Codex Unix socket 启动超时');
    }
    this.ws.on('message', data => {
      const message = JSON.parse(data);
      if (message.method) this.onMessage?.(message);
      else {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(Error(message.error.message));
        else pending.resolve(message.result);
      }
    });
    this.ws.on('error', () => {});
    this.ws.once('close', () => {
      for (const p of this.pending.values()) p.reject(Error('Codex 已断开'));
      this.pending.clear();
      this.onClose?.();
    });
    await this.request('initialize', { clientInfo: { name: 'codex_im_relay', version: '0.1.0' }, capabilities: {experimentalApi} });
    this.send({ method: 'initialized', params: {} });
  }
  send(message) { this.ws.send(JSON.stringify(message)); }
  request(method, params, timeout=60000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(Error(method + ' 超时')); }, timeout);
      this.pending.set(id, {
        resolve: x => { clearTimeout(timer); resolve(x); },
        reject: e => { clearTimeout(timer); reject(e); }
      });
      try { this.send({ id, method, params }); } catch (e) {
        this.pending.delete(id); clearTimeout(timer); reject(e);
      }
    });
  }
  close() {
    this.onClose = undefined;
    this.ws?.close();
    this.child?.kill();
  }
}
