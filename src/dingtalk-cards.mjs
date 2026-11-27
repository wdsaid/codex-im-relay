import { quickReply } from './dingtalk-shortcuts.mjs';
import { basename } from 'node:path';
import { createHash } from 'node:crypto';

const displayTemplate=process.env.DINGTALK_DISPLAY_TEMPLATE_ID || '675cde2f-f526-40cb-b828-f5b2b57b8b77.schema';
const questionTemplate=process.env.DINGTALK_FORM_TEMPLATE_ID || 'c2a6355b-9724-4f7e-9653-d33fcb3311bb.schema';

export function cardTrack(key,event) {
  return 'codex_'+createHash('sha256').update(JSON.stringify([key,event])).digest('hex').slice(0,40);
}

export function displayCard(text, finished, label) {
  return {template:displayTemplate,params:{content:text,copy_content:text,
    blockList:JSON.stringify([{type:0,markdown:text}]),statusLine:label || (finished?'Codex · 处理结束':'Codex · 处理中'),
    flowStatus:finished?'3':'2',hasAction:'false'}};
}
// Work on a copy so a retry or in-place update never appends a second footer.
export function withSessionMetrics(card,metrics) {
  const field=typeof card.params.question_desc==='string'?'sessionFooter':'statusLine';
  return {...card,params:{...card.params,[field]:metrics.footer}};
}

export function actionForm(action,title,text,submit,fields,options) {
  return {action,options,card:{template:questionTemplate,params:{question_id:action,question_title:title,
    question_desc:text,card_status:'pending',form_btn_text:submit,selected_text:'',selected_values:'[]',
    form:JSON.stringify({fields})}}};
}
export function questionCard(code, explanation, questions) {
  const fields=(questions || [{question:'本次命令执行决定',options:[{label:'同意'},{label:'拒绝'}]}]).map((q,i)=>({
    name:'answer_'+i,label:q.question,type:'CHECKBOX_GROUP',required:true,
    options:q.options.map((o,j)=>({value:String(j+1),text:o.label}))
  }));
  return {template:questionTemplate,params:{question_id:code,question_title:questions?'Codex 需要你的选择':'Codex 请求本次执行权限',
    question_desc:explanation,card_status:'pending',form_btn_text:'提交',selected_text:'',selected_values:'[]',
    form:JSON.stringify({fields})}};
}
export function settingsForm(body,models,efforts,permissions=[]) {
  const field=(name,label,options)=>({name,label,type:'SELECT',required:false,options:[{value:'-',text:'保持当前设置'},...options]});
  const fields=[field('model','模型',models),field('effort','思考程度',efforts),
    field('fast','⚡ 快速模式',[{value:'on',text:'开启 · 优先处理，增加用量'},{value:'off',text:'关闭 · 标准速度'}])];
  if(permissions.length) fields.push(field('permission','权限模式',permissions));
  return {action:'settings',card:{template:questionTemplate,params:{question_id:'settings',question_title:'会话设置',
    question_desc:body,card_status:'pending',form_btn_text:'保存设置',selected_text:'',selected_values:'[]',form:JSON.stringify({fields})}}};
}
export const projectToken=cwd=>createHash('sha256').update(cwd).digest('hex');
const menu=['新建','会话','状态','进度','用量','会话设置','上下文','技能'];
export function commandPresentation(route,text,groups,body,routes=[]) {
  if(route.platform!=='dingtalk') return;
  const owner=route.kind==='dm' && route.target===groups?.settings.owner;
  const projects=owner && ['新建','/new'].includes(text) ? groups.launchProjects() : [];
  const isNew=owner && ['新建','/new'].includes(text) && projects.length>0 && projects.length<=30;
  const isMenu=owner && ['操作','帮助','/','/help'].includes(text);
  const sessions=owner && text==='会话详情'
    ? routes.filter(r=>r.platform===route.platform && r.appId===route.appId && r.users.has(route.target)) : [];
  if(route.kind==='dm' && ['会话','列表','/sessions'].includes(text)) return {label:'Codex · 会话',directory:true};
  const directory=sessions.length>0 && sessions.length<=30 && body.length<=1800;
  if(isNew || isMenu || directory) {
    let fields,action,title,description=body,submit='打开';
    if(isNew) {
      action='launch';title='新建 Codex 会话';submit='创建会话';
      description='选好项目并填写会话名。机器人会创建 Codex 会话和专用群，把群入口发回本私聊。';
      const options=projects.map(cwd=>{
        const sameName=projects.some(other=>other!==cwd && basename(other)===basename(cwd));
        return {text:sameName?cwd:basename(cwd),value:projectToken(cwd)};
      });
      fields=[{name:'project',type:'SELECT',label:'项目',required:true,options},
        {name:'title',type:'TEXT',label:'会话名',placeholder:'输入 1 到 60 个字符',required:true}];
    } else if(directory) {
      action='sessions';title='已绑定的会话';submit='查看详情';
      fields=[{name:'session',type:'SELECT',label:'查看会话详情',required:true,
        options:sessions.map(r=>({text:r.name,value:projectToken(r.key)}))}];
    } else {
      action='menu';title='传声筒操作';
      fields=[{name:'command',type:'SELECT',label:'操作',required:true,options:menu.map(text=>({text,value:text}))}];
    }
    return {action,card:{template:questionTemplate,params:{
      question_id:action,question_title:title,question_desc:description,form_btn_text:submit,
      card_status:'pending',selected_text:'',selected_values:'[]',form:JSON.stringify({fields})
    }}};
  }
  const labels={'/sessions':'会话','列表':'会话','/new':'新建','/usage':'用量','/status':'状态','/progress':'进度'};
  const word=text.split(/\s/)[0];
  return {label:'Codex · '+(labels[word] || (menu.includes(word)?word:'操作回执'))};
}

function unpack(data) {
  const event=object(data),content=object(event.content || event.value);
  const detail=object(content.cardPrivateData || event.cardPrivateData);
  const params=object(detail.params || content.params);
  return {track:event.outTrackId || content.outTrackId,user:event.userId,form:object(params.form),
    cancelled:params.user_cancel===true || params.user_cancel==='true'};
}

// Resolve a submitted action against its persisted delivery and active owner DM.
export function commandCardReply(frame,relay,deliveryId) {
  const {track,user,form,cancelled}=unpack(frame);
  if(cancelled || typeof track!=='string' || typeof user!=='string' || user!==relay.groups?.settings.owner) return;
  const entry=relay.db.prepare('SELECT k,action FROM ding_card_actions WHERE track=?').get(track);
  if(['quick','skills','suggestion'].includes(entry?.action)) {
    const route=relay.routes.find(r=>r.key===entry.k && r.platform==='dingtalk' && r.users.has(user) &&
      (r.kind==='dm'?r.target:r.owner)===user && !r.paused && !r.muted && !r.retired);
    if(route) return quickReply(entry,route,user,form,track,deliveryId,relay.store);
    return;
  }
  if(entry?.action==='settings') {
    const route=relay.routes.find(r=>r.key===entry.k && r.platform==='dingtalk' && r.users.has(user) &&
      (r.kind==='dm'?r.target:r.owner)===user && !r.paused && !r.muted && !r.retired);
    if(!route) return;
    const values=['model','effort','fast','permission'].map(k=>form[k]?.value ?? form[k] ?? '-').map(v=>v===''?'-':v);
    if(values.every(v=>typeof v==='string' && /^[a-zA-Z0-9._-]{1,100}$/.test(v)))
      return {route,msg:{id:'settings:'+track+':'+(deliveryId || 'submit'),sender:user,text:'会话设置 '+values.join(' ')}};
    return;
  }
  if(entry?.action==='compose') {
    const group=relay.routes.find(r=>r.key===entry.k && r.platform==='dingtalk' && r.kind==='group');
    const text=form.message?.value ?? form.message;
    if(!group || group.owner!==user || !group.users.has(user) || group.paused || group.muted || group.retired ||
       typeof text!=='string' || !text.trim() || Buffer.byteLength(text)>16000) return;
    relay.store.transaction(()=>{
      if(!relay.store.record(group.key,'compose:'+track,user,text.trim(),false)) return;
      relay.store.queue(group.key,'compose-sent:'+track,'消息已接收。',{updateTrack:track,card:{params:{
        card_status:'submitted',form_btn_text:'已发送',question_desc:'消息已接收。'
      }}});
    });
    return;
  }
  const route=entry && relay.routes.find(r=>r.key===entry.k && r.platform==='dingtalk' && r.kind==='dm' && r.target===user);
  if(!route || !route.users.has(user) || route.paused || route.muted) return;
  if(entry.action==='menu') {
    const command=form.command?.value ?? form.command;
    if(menu.includes(command) || command==='模型') return {route,msg:{sender:user,id:'menu:'+track+':'+command,text:command}};
  }
  if(entry.action==='sessions') {
    const value=form.session?.value ?? form.session;
    const selected=relay.routes.find(r=>r.platform===route.platform && r.appId===route.appId &&
      r.users.has(user) && projectToken(r.key)===value);
    if(selected) {
      const details=[selected.name,selected.kind==='group'?'钉钉群聊':'机器人私聊',
        selected.desktopThreadId?'桌面聊天':'托管会话','项目目录 '+selected.cwd,
        selected.paused?'已归档':selected.muted?'转发已暂停':selected.active?'处理中':'就绪'];
      relay.store.queue(route.key,'detail:'+track+':'+value,details.join('\n'),{label:'Codex · 会话详情'});
    }
  }
  if(entry.action==='launch') {
    const project=form.project?.value ?? form.project, title=form.title?.value ?? form.title;
    const valid=typeof project==='string' && /^[0-9a-f]{64}$/.test(project) &&
      typeof title==='string' && title.trim() && !/[\r\n]/.test(title) && [...title.trim()].length<=60;
    if(valid) return {route,msg:{sender:user,id:'launch:'+track,text:'新建 @'+project+' '+title.trim()}};
    relay.store.queue(route.key,'invalid:'+track,'请在新建卡片选择一个项目，并填写 1 到 60 个字符的单行会话名。');
  }
}

function object(value) {
  if(typeof value==='string'){try{return JSON.parse(value)||{};}catch{return {};}}
  return value || {};
}
export function cardReply(data, pending) {
  const {track,user,form,cancelled}=unpack(data);
  if (!track || !user || cancelled) return;
  const entry=[...pending].find(([,p])=>p.track===track);
  if(!entry) return;
  const [code,p]=entry, r=p.route;
  if(user!==(r.kind==='dm'?r.target:r.owner) || !r.users.has(user) || r.paused) return;
  const count=p.questions?.length || 1, answers=[];
  for(let i=0;i<count;i++) {
    const field=form['answer_'+i], value=String(field?.value ?? field ?? '');
    if(!/^[1-9]\d*$/.test(value) || Number(value)>(p.questions?.[i]?.options.length ?? 2)) return;
    answers.push(value);
  }
  return {route:r,msg:{id:'click:'+track,sender:user,
    text:p.questions?'选择 '+code+' '+answers.join(' '):(answers[0]==='1'?'同意 ':'拒绝 ')+code}};
}
export function deliverBody(r,robotCode,outTrackId,card) {
  const group=r.kind==='group';
  return {outTrackId,cardTemplateId:card.template,cardData:{cardParamMap:card.params},userIdType:1,callbackType:'STREAM',
    openSpaceId:'dtv1.card//'+(group?'IM_GROUP.':'IM_ROBOT.')+r.target,
    ...(group?{imGroupOpenSpaceModel:{supportForward:false},imGroupOpenDeliverModel:{robotCode}}:
      {imRobotOpenSpaceModel:{supportForward:false},imRobotOpenDeliverModel:{robotCode,spaceType:'IM_ROBOT'}})};
}
