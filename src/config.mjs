import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, isAbsolute } from 'node:path';

import { THREAD_ID } from './desktop.mjs';

export const stateDir = resolve(process.env.RELAY_STATE_DIR || join(homedir(), '.codex-im-relay'));
export const socketPath = join(stateDir, 'codex.sock');
const bundled = ['/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  '/Applications/Codex.app/Contents/Resources/codex'];
export const codexBin = process.env.CODEX_BIN || bundled.find(p=>process.platform === 'darwin' && existsSync(p)) || 'codex';

export function configuration(file = process.env.RELAY_CONFIG || 'config.json', env = process.env) {
  const { sessions, dingtalkGroups } = JSON.parse(readFileSync(file, 'utf8'));
  if (dingtalkGroups && Array.isArray(sessions) && !sessions.length) return [];
  return sessionRoutes(sessions, file, env);
}

export function sessionRoutes(sessions, file, env) {
  if (!Array.isArray(sessions) || !sessions.length) throw Error('至少配置一个 sessions 项');
  const names = new Set(), routes = new Set(), desktops = new Set();
  return sessions.map(s => {
    if (typeof s.name !== 'string' || !s.name.trim() || names.has(s.name)) throw Error('会话名为空或重复');
    names.add(s.name);
    if (!['dingtalk', 'feishu'].includes(s.platform) || !['group', 'dm'].includes(s.kind)) {
      throw Error('platform 选 dingtalk/feishu，kind 选 dm/group');
    }
    if (typeof s.target !== 'string' || !s.target.trim() || s.target.includes('替换')) throw Error('请填写真实的目标会话或员工 ID');
    if (s.kind === 'group' && (!Array.isArray(s.users) || !s.users.length || !s.users.every(x => typeof x === 'string' && x.trim()))) {
      throw Error('群绑定需要在 users 里列出允许操作的用户 ID');
    }
    const cwd = realpathSync(resolve(dirname(file), s.cwd));
    if (!statSync(cwd).isDirectory()) throw Error('cwd 需要指向工作目录');
    let desktopThreadId;
    if (s.desktopThreadId !== undefined) {
      if (typeof s.desktopThreadId !== 'string' || !THREAD_ID.test(s.desktopThreadId)) throw Error('desktopThreadId 需要完整聊天 UUID');
      desktopThreadId = s.desktopThreadId.toLowerCase();
      if (desktops.has(desktopThreadId)) throw Error('同一个桌面聊天只能绑定一个目标');
      desktops.add(desktopThreadId);
      if (s.sandbox !== undefined) throw Error('桌面聊天沿用桌面端权限，请在绑定配置中移除 sandbox 并在桌面端确认权限');
    }
    const sandbox = s.sandbox || 'read-only';
    if (!['read-only', 'workspace-write'].includes(sandbox)) throw Error('sandbox 只支持 read-only/workspace-write');
    const appId = s.platform === 'dingtalk' ? env.DINGTALK_CLIENT_ID : env.FEISHU_APP_ID;
    if (!appId) throw Error('请设置对应平台的应用 ID');
    if (s.platform === 'feishu' && s.kind === 'group' && !env.FEISHU_BOT_OPEN_ID) throw Error('飞书群需要 FEISHU_BOT_OPEN_ID');
    const route = JSON.stringify([s.platform, appId, s.kind, s.target]);
    if (routes.has(route)) throw Error('同一个聊天只能绑定一个会话');
    routes.add(route);
    // A changed destination or workspace must never inherit another chat's history/outbox.
    return { name: s.name, cwd, platform: s.platform, kind: s.kind, target: s.target,
      users: new Set(s.kind === 'dm' ? [s.target] : s.users), sandbox, appId,
      desktopThreadId, key: JSON.stringify(desktopThreadId ? [route,cwd,s.name,desktopThreadId] : [route,cwd,s.name]) };
  });
}

// Only explicitly selected projects participate. Existing chats in a newly selected
// project remain private unless the operator enrolls a particular UUID.
export function groupSettings(file = process.env.RELAY_CONFIG || 'config.json') {
  const { dingtalkGroups } = JSON.parse(readFileSync(file, 'utf8'));
  if (!dingtalkGroups) return null;
  const { owner, templateId, projects = [] } = dingtalkGroups;
  if (typeof owner !== 'string' || !owner.trim()) throw Error('钉钉会话群需要 owner 员工 ID');
  if (templateId !== undefined && (typeof templateId !== 'string' || !templateId.trim())) throw Error('请填写有效群模板 ID');
  if (!Array.isArray(projects) || projects.some(p=>typeof p !== 'string' || !isAbsolute(p) || !statSync(p).isDirectory())) {
    throw Error('自动建群项目须为已存在的绝对目录');
  }
  const {dismissArchivedGroups=false,ownerProfile,dispatcherThreadId,dispatcherCandidateThreadId}=dingtalkGroups;
  if(typeof dismissArchivedGroups!=='boolean') throw Error('dismissArchivedGroups 需要布尔值');
  if(ownerProfile!==undefined && (typeof ownerProfile!=='string' || ownerProfile.split(':').length!==2 || ownerProfile.split(':')[1]!==owner)) throw Error('ownerProfile 必须是群主的企业及员工登录身份');
  if(dispatcherThreadId!==undefined && !THREAD_ID.test(dispatcherThreadId)) throw Error('dispatcherThreadId 需要桌面接单聊天的 UUID');
  if(dispatcherCandidateThreadId!==undefined && !THREAD_ID.test(dispatcherCandidateThreadId)) throw Error('dispatcherCandidateThreadId 需要测试聊天 UUID');
  const ordinaryMessagesSince=dingtalkGroups.ordinaryMessagesSince;
  if (ordinaryMessagesSince!==undefined && (!ownerProfile || typeof ordinaryMessagesSince!=='string' || !Number.isFinite(Date.parse(ordinaryMessagesSince)))) throw Error('普通群收件需要群主登录身份和生效时间');
  return {owner,templateId,ordinaryMessagesSince,dispatcherThreadId,dispatcherCandidateThreadId,corpId:dingtalkGroups.corpId,dismissArchivedGroups,ownerProfile,projects:[...new Set(projects.map(p=>realpathSync(p)))]};
}
