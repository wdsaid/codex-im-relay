import {readFileSync,realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

// Read the Desktop registry as a receipt. Only Desktop writes sidebar membership.
export function sidebarState() {
  const home=process.env.CODEX_HOME || join(homedir(),'.codex');
  return JSON.parse(readFileSync(join(home,'.codex-global-state.json'),'utf8'));
}
export function sidebarProject(state,cwd) {
  const matches=Object.values(state['local-projects'] || {}).filter(p=>
    p.rootPaths?.some(path=>{try{return realpathSync(path)===cwd;}catch{return false;}}));
  return matches.length===1 ? matches[0].id : null;
}
export function inSidebarProject(state,cwd,threadId,projectId) {
  const membership=state['thread-project-assignments']?.[threadId];
  const host=state['thread-project-membership-host-ids']?.[threadId];
  return Boolean(projectId && sidebarProject(state,cwd)===projectId && (!host || host==='local') &&
    membership?.projectKind==='local' && membership.projectId===projectId);
}

export const launchPrompt=id=>'钉钉建会话登记号 '+id+'。请只回复「已就绪」，无需使用工具。';
export function launchId(preview) {
  const id=/^钉钉建会话登记号 ([0-9a-f-]{36})。/.exec(preview || '')?.[1];
  return id && preview.trim()===launchPrompt(id) ? id : null;
}
