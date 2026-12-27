import {execFileSync} from 'node:child_process';
import {readFileSync,readdirSync} from 'node:fs';
import '../config/env.js';
import {supabase} from '../db/supabase.js';
import {isKnowledgeTopic} from '../config/knowledge-topics.js';
import {parseFactsFile} from '../evals/instruction-eval.js';
import {migrationVersions} from '../services/release-history.js';
import {CORE_CONFIG_KEY} from '../config/instructions.js';

const tenant='ef795be3-717a-4582-9100-9a02fb7fb4d7';
const directory='evals/instructions/';
const file=(name:string)=>readFileSync(directory+name,'utf8').replace(/\r\n/g,'\n').trim();
const run=(cmd:string,args:string[])=>execFileSync(cmd,args,{encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe']}).trim();
const issues:string[]=[];
async function check(name:string,fn:()=>Promise<void>){
  try{await fn();}catch{issues.push(name+' — проверка недоступна');}
}
async function main(){
  await check('Коммиты',async()=>{
    const remote=run('git',['ls-remote','--exit-code','origin','refs/heads/main']).split(/\s/)[0]!;
    const url=new URL('/health',process.env.RELEASE_API_URL||process.env.LEYA_API_URL||'https://api.bizgenie.site');
    const response=await fetch(url,{signal:AbortSignal.timeout(10000),redirect:'error'});
    const {commit}=await response.json().catch(()=>({})) as {commit?:string};
    if(!response.ok||!commit||!/^[a-f0-9]{7,40}$/.test(commit)||!remote.startsWith(commit))
      issues.push('Сервер '+(commit&&/^[a-f0-9]{7,40}$/.test(commit)?commit:'без хеша')+', origin/main '+remote.slice(0,10));
    if(run('git',['rev-parse','HEAD'])!==remote)issues.push('Локальная версия отличается от origin/main');
  });
  await check('История миграций Supabase',async()=>{
    const history=run('supabase',['migration','list','--linked','--output','json']);
    const remote=migrationVersions(history);
    if(!remote.size)throw Error();
    for(const name of readdirSync('supabase/migrations').filter(n=>n.endsWith('.sql')))
      if(!remote.has(name.split('_')[0]!))issues.push('Нет в истории миграций: '+name);
  });
  await check('Инструкции',async()=>{
    const core=await supabase.from('system_config').select('value').eq('key',CORE_CONFIG_KEY).maybeSingle();
    if(core.error)throw Error();
    if(typeof core.data?.value==='string' && core.data.value.trim() && core.data.value.trim()!==file('core.md'))issues.push('Переопределено ядро core.md');
    const own=await supabase.from('assistant_instructions').select('content').eq('tenant_id',tenant).eq('status','active').eq('kind','business').maybeSingle();
    const templates=await supabase.from('assistant_instructions').select('template_key,content').eq('kind','template').eq('status','active');
    if(own.error||templates.error)throw Error();
    if(own.data?.content?.trim()!==file('bizgenie.md'))issues.push('Инструкция BizGenie отличается или отсутствует');
    const active=new Map(templates.data.map(t=>[t.template_key,t.content.trim()]));
    for(const name of readdirSync(directory+'templates').filter(n=>n.endsWith('.md'))){
      const key=name.slice(0,-3);
      if(active.get(key)!==file('templates/'+name))issues.push('Шаблон '+key+' отличается или отсутствует');
      active.delete(key);
    }
    for(const key of active.keys())issues.push('Нет файла шаблона '+key);
  });
  await check('Факты',async()=>{
    const expected=parseFactsFile(file('bizgenie-facts.md'),isKnowledgeTopic);
    const rows=await supabase.from('business_facts').select('id,topic,text',{count:'exact'}).eq('tenant_id',tenant).eq('status','active');
    if(rows.error||rows.count!==rows.data.length)throw Error();
    const extra=[...rows.data];
    expected.forEach((f,i)=>{
      const index=extra.findIndex(row=>row.topic===f.topic&&row.text.trim()===f.text);
      if(index<0)issues.push('Нет факта №'+(i+1)+' ('+f.topic+')');
      else extra.splice(index,1);
    });
    for(const row of extra)issues.push('Дополнительный факт '+row.id+' ('+row.topic+')');
  });
  console.log(issues.length?issues.join('\n'):'совпадает');
  if(issues.length)process.exitCode=1;
}
void main();
