import { chmodSync, mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { codexBin } from './config.mjs';

const label = 'local.codex-im-relay';
const cli = fileURLToPath(new URL('./cli.mjs',import.meta.url));
function xml(value) {
  return String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
}
export function agentPlist(args, config, log, binary, path) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${args.map(a=>'<string>'+xml(a)+'</string>').join('')}</array>
<key>EnvironmentVariables</key><dict>
<key>RELAY_CONFIG</key><string>${xml(config)}</string>
<key>CODEX_BIN</key><string>${xml(binary)}</string>
<key>PATH</key><string>${xml(path)}</string>
</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>15</integer>
<key>StandardOutPath</key><string>${xml(log)}</string>
<key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;
}

export async function installMacService(configPath, envPath) {
  if (process.platform !== 'darwin') throw Error('用户登录服务适用于 macOS');
  if (!configPath || !envPath) throw Error('请指定配置 JSON 和存放机器人凭据的环境文件路径');
  const config = realpathSync(configPath), envFile = realpathSync(envPath);
  const node = process.execPath, args = ['--env-file='+envFile,cli];
  const path = process.env.PATH || '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin';
  const baseEnv = { HOME:homedir(), PATH:path, RELAY_CONFIG:config, CODEX_BIN:codexBin };
  // Validate using the launch environment, independent of the installer's shell credentials.
  execFileSync(node,[...args,'check'],{env:baseEnv,stdio:'inherit'});
  const domain = 'gui/'+process.getuid(), service = domain+'/'+label;
  const dir = join(homedir(),'Library','LaunchAgents');
  const logdir = join(homedir(),'Library','Logs','CodexIMRelay');
  mkdirSync(dir,{recursive:true});
  mkdirSync(logdir,{recursive:true,mode:0o700});
  const file = join(dir,label+'.plist'), tmp = file+'.'+randomUUID();
  const log = join(logdir,'relay.log');
  writeFileSync(log,'',{flag:'a',mode:0o600});chmodSync(log,0o600);
  writeFileSync(tmp,agentPlist([node,...args,'serve'],config,log,codexBin,path),{flag:'wx',mode:0o600});
  execFileSync('/usr/bin/plutil',['-lint',tmp],{stdio:'pipe'});
  renameSync(tmp,file);
  const replacing = spawnSync('/bin/launchctl',['print',service],{stdio:'ignore'}).status === 0;
  if (replacing) {
    execFileSync('/bin/launchctl',['bootout',service]);
  }
  // bootout may return while the old job is still unregistering. launchd
  // reports EIO (5) during this window even when the plist is valid.
  for (let attempt=0; ; attempt++) {
    const loaded=spawnSync('/bin/launchctl',['bootstrap',domain,file],{encoding:'utf8'});
    if (loaded.status===0) break;
    if (!replacing || loaded.status!==5 || attempt===8) throw Error(loaded.stderr || 'launchd 登记失败');
    await delay(250*(attempt+1));
  }
  console.log('已向 launchd 登记传声筒，登录后自动启动。运行日志：'+log);
}
