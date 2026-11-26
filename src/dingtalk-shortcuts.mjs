import { createHash } from 'node:crypto';
import { actionForm } from './dingtalk-cards.mjs';

const field=(name,label,options)=>({name,label,type:'SELECT',required:true,options});
const value=(v)=>typeof v?.value==='string'?v.value:v;
const hash=text=>createHash('sha256').update(text).digest('hex').slice(0,24);
export function groupMenu(route) {
  const commands=['进度','状态','上下文','技能','会话设置',...(!route.desktopThreadId?['压缩上下文','停止本轮']:[])];
  const text='选择本会话要执行的操作。';
  return {text,view:actionForm('quick','会话操作',text,'打开',[field('command','操作',commands.map(text=>({text,value:text})))],{commands})};
}
export async function skillMenu(relay,r,query='') {
  const {data}=await relay.rpc.request('skills/list',{cwds:[r.cwd]});
  const all=data.find(x=>x.cwd===r.cwd)?.skills || [];
  const recent=relay.db.prepare('SELECT skill,count(*) n FROM ding_skill_use WHERE k=? AND stamp>? GROUP BY skill').all(r.key,Date.now()-30*86400000);
  const counts=new Map(recent.map(row=>[row.skill,row.n]));
  const names=[...new Set(all.filter(x=>x.enabled!==false && x.name?.includes(query)).map(x=>x.name))];
  names.sort((a,b)=>(counts.get(b)||0)-(counts.get(a)||0) || a.localeCompare(b));
  const choices=names.slice(0,28);
  const text='找到 '+names.length+' 个技能。'+(names.length>28?'显示前 28 个，可填关键词筛选。':'选择技能后可填写具体任务。');
  const options=[{value:'search',text:'按关键词查找技能'},...choices.map(name=>({value:hash(name),text:name+(counts.has(name)?' · '+counts.get(name)+' 次':'')}))];
  return {text,view:actionForm('skills','运行技能',text,'执行',[field('skill','技能',options),
    {name:'task',type:'TEXT',label:'任务说明或搜索关键词',required:false}],{choices})};
}
export function suggestedReply(answer) {
  const match=answer.trimEnd().match(/(?:^|\n)(?:\*\*)?(?:建议回复|建议你回|你可以回复)(?:\*\*)?[：:]\s*[「“]([^」”\n]{1,220})[」”][。.!！]?\s*$/u);
  return match?.[1];
}
export function quickReply(entry,route,user,form,track,deliveryId,store) {
  const options=store.db.prepare('SELECT options FROM ding_card_options WHERE track=?').get(track);
  if(!options) return;
  const data=JSON.parse(options.options);
  const message=(text,id,contentOnly=false)=>({route,msg:{sender:user,id,text,contentOnly}});
  if(entry.action==='quick') {
    const cmd=value(form.command);
    if(data.commands?.includes(cmd)) return message(cmd,'quick:'+track+':'+(deliveryId || cmd));
  } else if(entry.action==='skills') {
    const key=value(form.skill), task=value(form.task) || '';
    if(typeof task!=='string' || task.length>2000) return;
    if(key==='search') return message('技能 '+task.trim().replace(/\s+/g,' ').slice(0,100),'search:'+track+':'+hash(task));
    const skill=data.choices?.find(name=>hash(name)===key);
    if(!skill) return;
    const id='skill:'+track;
    store.transaction(()=>{
      if(store.record(route.key,id,user,'$'+skill+(task.trim()?' '+task.trim():''),false)) {
        store.db.prepare('INSERT INTO ding_skill_use VALUES(?,?,?)').run(route.key,skill,Date.now());
        store.queue(route.key,'skill-receipt:'+track,'已提交技能 '+skill,{updateTrack:track,card:{params:{
          card_status:'submitted',selected_text:skill,form_btn_text:'已提交'
        }}});
      }
    });
  } else if(entry.action==='suggestion' && data.reply) {
    if(value(form.choice)!=='send') return;
    return message(data.reply,'suggestion:'+track,true);
  }
}
