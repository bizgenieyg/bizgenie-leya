import { BEHAVIOR_DEFAULTS, MESSAGE_RETENTION_MIN_DAYS, THINKING_LEVELS } from '../config/behavior.js';
import { TEMPLATE_DEFAULTS } from '../config/templates.js';
import { ownerTemplate } from './templates.service.js';
import { invalidateOwnerSettings, loadOwnerSettings, type OwnerSettings } from './owner-settings.service.js';
import type { DatabaseClient } from '../db/supabase.js';
import { HttpError } from '../utils/http-error.js';
import { DEFAULT_TIME_ZONE,SUPPORTED_TIME_ZONES,supportedTimeZone } from '../config/time-zones.js';
import type { WeeklySchedule } from '../config/behavior.js';
import { logSystemEvent } from './logging.service.js';
import { invalidateTenantRouting } from './tenant.service.js';
import { isTemplateKey, SIMULATOR_SUGGESTIONS } from '../config/instruction-templates.js';
import { activeInstructionFor, resolveTemplate } from './instructions.service.js';
import { DISCOVERY_MAX_CHARS, DISCOVERY_MAX_QUESTIONS, discoveryQuestions } from '../config/discovery.js';
export function ownerLanguage(settings?: Pick<OwnerSettings,'behavior'>):string {
 const values=settings?.behavior;
 for(const language of [values?.owner_language,values?.cabinet_language])
   if(language==='he'||language==='ru'||language==='en')return language;
 return BEHAVIOR_DEFAULTS.owner_language;
}
export function behavior(settings:OwnerSettings) {
 const stored=settings.behavior&&typeof settings.behavior==='object'&&!Array.isArray(settings.behavior)?settings.behavior:{};
 return Object.fromEntries(Object.entries(BEHAVIOR_DEFAULTS).map(([key,fallback])=>[key,key==='owner_language'?ownerLanguage(settings):stored[key]??fallback])) as typeof BEHAVIOR_DEFAULTS;
}
export function templates(settings:OwnerSettings){
 const stored=settings.templates&&typeof settings.templates==='object'?settings.templates:{};
 return Object.fromEntries(Object.entries(TEMPLATE_DEFAULTS).map(([key,languages])=>[key,{...languages,...(stored[key]??{})}]));
}
export async function readRuntimeSettings(db:DatabaseClient,tenantId:string){
 const owner=await loadOwnerSettings(db,tenantId);
 const tenant=await db.from('tenants').select('business_sector,business_name,name').eq('id',tenantId).single();
 if(tenant.error)throw new Error('Tenant profile unavailable');
 const assistant=await db.from('assistant_profiles').select('assistant_name').eq('tenant_id',tenantId).maybeSingle();
 if(assistant.error)throw new Error('Assistant profile unavailable');
 const {data,error}=await db.from('tenant_usage_limits').select('messages_per_month,voice_minutes_per_month,warning_percent,plan,messages_overridden,voice_overridden,warning_overridden').eq('tenant_id',tenantId).maybeSingle();
 if(error)throw new Error('Tenant limits unavailable');
 const planCode=data?.plan;
 const plan=planCode?await db.from('plans').select('code,display_name,messages_per_month,voice_minutes_per_month,warning_percent,unlimited').eq('code',planCode).maybeSingle():{data:null,error:{}};
 if(plan.error||!plan.data){console.error('critical_tenant_plan_integrity_violation',{tenantId});try{await logSystemEvent(db,{tenantId,level:'error',event:'tenant_plan_integrity_violation'});}catch{}throw new Error('Tenant plan unavailable');}
 const config=behavior(owner);
 // Z22: the follow-up example in the cabinet is filled with the real assistant and business names.
 const profile=await db.from('assistant_profiles').select('assistant_name').eq('tenant_id',tenantId).maybeSingle();if(profile.error)throw new Error('Assistant unavailable');
 // Z6, read-only for the cabinet: whether replies go by an instruction (own or template) — then tone, greetings
 // and discovery chips do not apply — and three client questions of the tenant's deal type for the simulator.
 const template=resolveTemplate(config.instruction_template,tenant.data.business_sector);
 const instructionAnswers=config.reply_engine==='instruction'&&(await activeInstructionFor(db,tenantId,template))!==null;
 return { ...config,instruction_answers:instructionAnswers,simulator_suggestions:SIMULATOR_SUGGESTIONS[template],greeting_templates:Object.fromEntries(GREETING_TEMPLATE_KEYS.map(k=>[k,Object.fromEntries(['ru','he','en'].flatMap(l=>{const v=ownerTemplate(owner,k,l);return v?[[l,v]]:[];}))])),greeting_template_defaults:Object.fromEntries(GREETING_TEMPLATE_KEYS.map(k=>[k,TEMPLATE_DEFAULTS[k]])),followup_text_defaults:TEMPLATE_DEFAULTS['client.followup']??{},followup_example:{assistant_name:String(profile.data?.assistant_name??'').trim(),business_name:String(tenant.data.business_name??'').trim(),topic:TEMPLATE_DEFAULTS['owner.followup_example_topic']??{}},client_discovery_questions:discoveryQuestions(config.client_discovery_questions,tenant.data.business_sector,config.cabinet_language??config.owner_language),business_sector:tenant.data.business_sector??null,business_name:tenant.data.business_name??'',owner_name:tenant.data.name??'',translate_owner_answer:owner.translate_owner_answer??BEHAVIOR_DEFAULTS.translate_owner_answer,
 messages_per_month:data?.messages_overridden?data.messages_per_month:plan.data.messages_per_month,
 voice_minutes_per_month:data?.voice_overridden?data.voice_minutes_per_month:plan.data.voice_minutes_per_month,
 warning_percent:data?.warning_overridden?data.warning_percent:plan.data.warning_percent,plan:plan.data.code,plan_name:plan.data.display_name,unlimited:Boolean(plan.data.unlimited),
 auto_replies_paused:owner.auto_replies_paused??false,owner_phone:owner.owner_phone??'',paired:!!owner.owner_chat_id,pending_owner_phone:owner.pending_owner_phone??'',
 quiet_hours_start:owner.quiet_hours_start?.slice(0,5)??'',quiet_hours_end:owner.quiet_hours_end?.slice(0,5)??'',assistant_name:assistant.data?.assistant_name??'',
 time_zone:owner.time_zone??DEFAULT_TIME_ZONE,supported_time_zones:SUPPORTED_TIME_ZONES,weekly_schedule:normalizedSchedule(owner),templates:templates(owner),exceptions:owner.exceptions??[]};
}
const SYSTEM_FIELDS=new Set(['messages_per_month','voice_minutes_per_month','warning_percent','plan']);
const time=(v:unknown)=>typeof v==='string'&&/^([01]\d|2[0-3]):[0-5]\d$/.test(v);
export function normalizedSchedule(settings:OwnerSettings):WeeklySchedule {
 const configured=behavior(settings).weekly_schedule;
 if(validSchedule(configured))return configured;
 const day=settings.quiet_hours_start&&settings.quiet_hours_end
   ? {mode:'working_hours' as const,start:settings.quiet_hours_end.slice(0,5),end:settings.quiet_hours_start.slice(0,5)}
   : {mode:'working_day' as const};
 return Object.fromEntries(Array.from({length:7},(_,i)=>[String(i),day])) as WeeklySchedule;
}
function validSchedule(value:unknown):value is WeeklySchedule {
 if(!value||typeof value!=='object'||Array.isArray(value))return false;
 const schedule=value as Record<string,unknown>;
 return Array.from({length:7},(_,i)=>String(i)).every(day=>{
  const row=schedule[day];if(!row||typeof row!=='object'||Array.isArray(row))return false;
  const r=row as Record<string,unknown>;
  return r.mode==='working_day'||r.mode==='day_off'||(r.mode==='working_hours'&&time(r.start)&&time(r.end)&&r.start!==r.end);
 });
}
export const GREETING_TEMPLATE_KEYS=['client.greeting','client.greeting_known'] as const;
/** Owner-editable greeting templates (ru/he/en), validated like operator templates; empty text = default. */
export function validateGreetingTemplates(value:unknown):Record<string,Record<string,string>>{
 if(!value||typeof value!=='object'||Array.isArray(value))throw new HttpError(400,'Invalid greeting templates');
 const out:Record<string,Record<string,string>>={};
 for(const[k,languages]of Object.entries(value)){
  if(!(GREETING_TEMPLATE_KEYS as readonly string[]).includes(k)||!languages||typeof languages!=='object'||Array.isArray(languages))throw new HttpError(400,'Invalid greeting templates');
  const allowed=new Set(Object.values(TEMPLATE_DEFAULTS[k]!).flatMap(t=>t.match(/\{[^}]*\}/g)??[]));
  out[k]={};
  for(const[lang,t]of Object.entries(languages as Record<string,unknown>)){
   if(!['he','ru','en'].includes(lang)||typeof t!=='string'||t.length>300||/[<>]/.test(t)||(t.match(/\{[^}]*\}/g)??[]).some(p=>!allowed.has(p)))throw new HttpError(400,'Invalid greeting templates');
   if(t.trim())out[k]![lang]=t.trim();
  }
 }
 return out;
}
export function validateRuntimePatch(input:Record<string,unknown>) {
 const notification:Record<string,unknown>={},behaviorPatch:Record<string,unknown>={};
 const integer=(key:string,value:unknown,min:number,max:number)=>{if(!Number.isSafeInteger(value)||Number(value)<min||Number(value)>max)throw new HttpError(400,`Invalid setting: ${key}`);return value;};
 for(const [key,value]of Object.entries(input)){
  if(SYSTEM_FIELDS.has(key))throw new HttpError(403,'System settings cannot be changed by tenant');
  if(['translate_owner_answer','auto_replies_paused'].includes(key)){if(typeof value!=='boolean')throw new HttpError(400,'Expected boolean');notification[key]=value;}
  else if(key==='client_discovery_questions'){
   if(!Array.isArray(value)||value.length>DISCOVERY_MAX_QUESTIONS||value.some(q=>typeof q!=='string'||!q.trim()||q.trim().length>DISCOVERY_MAX_CHARS||/[<>{}]/.test(q)))throw new HttpError(400,'Invalid discovery questions');
   behaviorPatch[key]=value.map(q=>String(q).trim());
  }
  else if(key==='polish_owner_answer'){if(typeof value!=='boolean')throw new HttpError(400,'Expected boolean');behaviorPatch[key]=value;}
  else if(key==='auto_resume_hours')behaviorPatch[key]=integer(key,value,1,48);
  else if(key==='reception_max_messages')behaviorPatch[key]=integer(key,value,0,8760);
  else if(['simulator_hourly_limit','simulator_daily_limit','knowledge_max_files','knowledge_max_pdf_pages','knowledge_max_characters','knowledge_search_results','knowledge_indexing_hourly_limit','knowledge_indexing_daily_limit','knowledge_chunk_characters','knowledge_chunk_overlap'].includes(key))behaviorPatch[key]=integer(key,value,1,1000000);
  else if(['knowledge_max_file_bytes','knowledge_max_total_bytes'].includes(key))behaviorPatch[key]=integer(key,value,1024,1073741824);
  else if(key==='knowledge_similarity_threshold'){if(typeof value!=='number'||value<0||value>1)throw new HttpError(400,'Invalid knowledge threshold');behaviorPatch[key]=value;}
  else if(key==='message_retention_days')behaviorPatch[key]=integer(key,value,MESSAGE_RETENTION_MIN_DAYS,3650);
  else if(key==='lid_backfill_pause_ms')behaviorPatch[key]=integer(key,value,0,60000);
  else if(key==='knowledge_full_context_chars')behaviorPatch[key]=integer(key,value,0,500000);
  else if(key==='knowledge_unit_max_chars')behaviorPatch[key]=integer(key,value,200,20000);
  else if(key==='knowledge_similarity_floor'){if(typeof value!=='number'||value<0||value>1)throw new HttpError(400,'Invalid knowledge threshold');behaviorPatch[key]=value;}
  else if(key==='semantic_repeat_threshold'){if(typeof value!=='number'||value<0.5||value>1)throw new HttpError(400,'Invalid repeat threshold');behaviorPatch[key]=value;}
  else if(key==='sector_map_max_chars')behaviorPatch[key]=integer(key,value,0,50000);
  else if(key==='sector_weekly_weekday')behaviorPatch[key]=integer(key,value,0,6);
  else if(key==='sector_weekly_hour')behaviorPatch[key]=integer(key,value,0,23);
  else if(key==='quality_weekly_weekday')behaviorPatch[key]=integer(key,value,0,6);
  else if(key==='owner_hint_start_hour')behaviorPatch[key]=integer(key,value,0,23);
  else if(key==='owner_hint_end_hour')behaviorPatch[key]=integer(key,value,1,24);
  else if(key==='quality_weekly_hour')behaviorPatch[key]=integer(key,value,0,23);
  else if(key==='quality_samples_retention_days')behaviorPatch[key]=integer(key,value,1,365);
  else if(key==='followup_delay_hours')behaviorPatch[key]=integer(key,value,1,168);
  else if(key==='followup_max_delay_hours')behaviorPatch[key]=integer(key,value,1,336);
  else if(['followup_hours_start','followup_hours_end','followup_friday_cutoff'].includes(key)){if(!time(value))throw new HttpError(400,`Invalid setting: ${key}`);behaviorPatch[key]=value;}
  else if(key==='followup_daily_limit')behaviorPatch[key]=integer(key,value,0,500);
  else if(key==='followup_min_gap_minutes')behaviorPatch[key]=integer(key,value,0,1440);
  else if(key==='followup_client_cooldown_days')behaviorPatch[key]=integer(key,value,1,365);
  else if(key==='followup_enabled'){if(typeof value!=='boolean')throw new HttpError(400,'Invalid setting: followup_enabled');behaviorPatch[key]=value;}
  else if(key==='followup_text'){if(!value||typeof value!=='object'||Array.isArray(value)||Object.entries(value).some(([l,t])=>!['ru','he','en'].includes(l)||typeof t!=='string'||t.length>500||/[<>]/.test(t)||(t.match(/\{[^}]*\}/g)??[]).some(x=>!['{topic}','{assistant_name}','{business_name}'].includes(x))||(t.trim()!==''&&!t.includes('{topic}'))))throw new HttpError(400,'Invalid setting: followup_text');behaviorPatch[key]=Object.fromEntries(Object.entries(value).filter(([,t])=>String(t).trim()).map(([l,t])=>[l,String(t).trim()]));}
  else if(key==='repeat_window')behaviorPatch[key]=integer(key,value,1,10);
  else if(key==='request_offer_turns')behaviorPatch[key]=integer(key,value,1,10);
  else if(key==='cta_min_gap_turns')behaviorPatch[key]=integer(key,value,1,20);
  else if(key==='knowledge_mode'){if(value!=='legacy'&&value!=='facts')throw new HttpError(400,'Invalid knowledge mode');behaviorPatch[key]=value;}
  else if(key==='fact_duplicate_threshold'){if(typeof value!=='number'||value<0.5||value>1)throw new HttpError(400,'Invalid duplicate threshold');behaviorPatch[key]=value;}
  else if(key==='facts_search_results')behaviorPatch[key]=integer(key,value,1,50);
  else if(key==='source_text_max_chars')behaviorPatch[key]=integer(key,value,1000,200000);
  else if(key==='extraction_chunk_chars')behaviorPatch[key]=integer(key,value,500,100000);
  else if(key==='link_timeout_seconds')behaviorPatch[key]=integer(key,value,1,60);
  else if(key==='link_max_bytes')behaviorPatch[key]=integer(key,value,10000,20*1024*1024);
  else if(key==='link_max_pages')behaviorPatch[key]=integer(key,value,0,10);
  else if(key==='owner_rules_max')behaviorPatch[key]=integer(key,value,1,100);
  else if(key==='owner_rule_max_chars')behaviorPatch[key]=integer(key,value,50,300);
  else if(key==='owner_rule_pending_hours')behaviorPatch[key]=integer(key,value,1,168);
  // Z12: reminders and the daily report (operator).
  else if(key==='escalation_remind_max')behaviorPatch[key]=integer(key,value,0,10);
  else if(key==='daily_report_enabled'){if(typeof value!=='boolean')throw new HttpError(400,`Invalid setting: ${key}`);behaviorPatch[key]=value;}
  else if(key==='daily_report_time'){if(!time(value))throw new HttpError(400,'Invalid daily report time');behaviorPatch[key]=value;}
  else if(key==='daily_report_max_dialogs')behaviorPatch[key]=integer(key,value,1,200);
  else if(key==='daily_report_dialog_messages')behaviorPatch[key]=integer(key,value,1,200);
  else if(key==='owner_channel_check_minutes')behaviorPatch[key]=integer(key,value,1,10080);
  else if(key==='audit_max_open_cards')behaviorPatch[key]=integer(key,value,1,50);
  else if(key==='reply_engine'){if(value!=='legacy'&&value!=='instruction')throw new HttpError(400,'Invalid reply engine');behaviorPatch[key]=value;}
  else if(key==='instruction_template'){if(value!==''&&!isTemplateKey(value))throw new HttpError(400,'Invalid instruction template');behaviorPatch[key]=value;}
  else if(key==='reply_fallback_model'){if(typeof value!=='string'||value.length>80||!/^[a-z0-9._-]*$/i.test(value))throw new HttpError(400,'Invalid fallback model');behaviorPatch[key]=value;}
  else if(key==='role_classifier_model'){if(typeof value!=='string'||value.length>80||!/^[a-z0-9._-]*$/i.test(value))throw new HttpError(400,'Invalid reply model');behaviorPatch[key]=value;}
  else if(key==='reply_model'){if(typeof value!=='string'||value.length>80||!/^[a-z0-9._-]*$/i.test(value))throw new HttpError(400,'Invalid reply model');behaviorPatch[key]=value;}
  else if(key==='reply_max_output_tokens'||key==='reply_retry_max_output_tokens')behaviorPatch[key]=integer(key,value,256,65536);
  else if(key==='reply_timeout_ms')behaviorPatch[key]=integer(key,value,1000,300000);
  else if(key==='reply_attempt_timeout_ms')behaviorPatch[key]=integer(key,value,1000,300000);
  else if(key==='reply_hedge_ms')behaviorPatch[key]=integer(key,value,0,60000);
  else if(key==='reply_retry_delay_ms')behaviorPatch[key]=integer(key,value,0,30000);
  else if(key==='role_classifier_max_output_tokens')behaviorPatch[key]=integer(key,value,64,4096);
  else if(key==='reply_thinking_levels'||key==='role_classifier_thinking_levels'){
   if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length>10||Object.entries(value).some(([m,l])=>m.length>80||!/^[a-z0-9._-]+$/i.test(m)||!(THINKING_LEVELS as readonly unknown[]).includes(l)))throw new HttpError(400,'Invalid thinking levels');
   behaviorPatch[key]=value;
  }
  else if(key==='request_required_fields'){
   if(!value||typeof value!=='object'||Array.isArray(value)||Object.entries(value).some(([k,v])=>!/^[a-z_]{1,30}$/.test(k)||!Array.isArray(v)||v.length>10||v.some(f=>typeof f!=='string'||!/^[a-z_]{1,30}$/.test(f))))throw new HttpError(400,'Invalid request fields');
   behaviorPatch[key]=value;
  }
  else if(key==='demo_max_turns')behaviorPatch[key]=integer(key,value,1,30);
  else if(key==='owner_interview_first_batch')behaviorPatch[key]=integer(key,value,0,50);
  else if(key==='owner_interview_daily_limit')behaviorPatch[key]=integer(key,value,0,20);
  else if(key==='knowledge_voice_max_seconds')behaviorPatch[key]=integer(key,value,10,600);
  else if(key==='knowledge_voice_hourly_limit')behaviorPatch[key]=integer(key,value,0,100);
  else if(key==='knowledge_voice_daily_limit')behaviorPatch[key]=integer(key,value,0,1000);
  else if(key==='history_fetch_limit')behaviorPatch[key]=integer(key,value,0,100);
  else if(key==='history_max_characters')behaviorPatch[key]=integer(key,value,0,50000);
  else if(key==='history_timeout_seconds'||key==='lid_lookup_timeout_seconds')behaviorPatch[key]=integer(key,value,1,30);
  else if(key==='inbound_quiet_seconds')behaviorPatch[key]=integer(key,value,0,30);
  else if(['outbound_typing_min_seconds','outbound_typing_max_seconds','outbound_conversation_gap_min_seconds','outbound_conversation_gap_max_seconds','outbound_proactive_gap_min_seconds','outbound_proactive_gap_max_seconds'].includes(key))behaviorPatch[key]=integer(key,value,0,300);
  else if(['outbound_typing_seconds_per_100_min','outbound_typing_seconds_per_100_max'].includes(key)){
   if(typeof value!=='number'||!Number.isFinite(value)||value<0||value>60)throw new HttpError(400,`Invalid setting: ${key}`);
   behaviorPatch[key]=value;
  }
  else if(key==='outbound_reminder_spread_minutes')behaviorPatch[key]=integer(key,value,0,20);
  else if(key==='daily_proactive_limit')behaviorPatch[key]=integer(key,value,0,1000);
  else if(key==='outbound_retention_days')behaviorPatch[key]=integer(key,value,1,365);
  else if(key==='outbound_retry_delays_seconds'){
   if(!Array.isArray(value)||value.length!==3||value.some(item=>!Number.isSafeInteger(item)||item<0||item>3600))throw new HttpError(400,'Invalid outbound retry delays');
   behaviorPatch[key]=value;
  }
  else if(['escalation_remind_minutes','escalation_close_minutes','usage_failure_alert_minutes','pairing_ttl_minutes','stt_timeout_seconds','media_max_bytes','deferred_max_age_hours','context_message_count','context_retention_hours'].includes(key))behaviorPatch[key]=integer(key,value,1,2147483647);
  else if(['stt_confidence_threshold','intent_confidence_threshold'].includes(key)){if(typeof value!=='number'||value<0||value>1)throw new HttpError(400,'Invalid confidence');behaviorPatch[key]=value;}
  else if(key==='route_stickiness_hours')behaviorPatch[key]=integer(key,value,1,8760);
  else if(key==='enabled_agents'){if(!Array.isArray(value)||!value.length||value.some(v=>typeof v!=='string'||!/^[A-Z][A-Z0-9_]*$/.test(v)))throw new HttpError(400,'Invalid agents');behaviorPatch[key]=[...new Set(value)];}
  else if(['campaign_routes','source_routes'].includes(key)){
   const selector=key==='campaign_routes'?'keyword':'source';
   if(!Array.isArray(value)||value.some(row=>!row||typeof row!=='object'||Array.isArray(row)||Object.keys(row).some(k=>![selector,'agent'].includes(k))||typeof (row as Record<string,unknown>)[selector]!=='string'||!(row as Record<string,unknown>)[selector]||typeof (row as Record<string,unknown>).agent!=='string'||!/^[A-Z][A-Z0-9_]*$/.test(String((row as Record<string,unknown>).agent))))throw new HttpError(400,`Invalid setting: ${key}`);
   behaviorPatch[key]=value;
  }
  else if(key==='agent_overrides'){
   if(!value||typeof value!=='object'||Array.isArray(value))throw new HttpError(400,'Invalid agent overrides');
   for(const [name,raw]of Object.entries(value)){
    if(!/^[A-Z][A-Z0-9_]*$/.test(name)||!raw||typeof raw!=='object'||Array.isArray(raw))throw new HttpError(400,'Invalid agent override');
    const o=raw as Record<string,unknown>;
    if(Object.keys(o).some(k=>!['priority','keywords','systemPrompt'].includes(k))||o.priority!==undefined&&!Number.isSafeInteger(o.priority)||o.keywords!==undefined&&(!Array.isArray(o.keywords)||o.keywords.some(k=>typeof k!=='string'||!k.trim()))||o.systemPrompt!==undefined&&typeof o.systemPrompt!=='string')throw new HttpError(400,'Invalid agent override');
   }behaviorPatch[key]=value;
  }else if(['owner_language','cabinet_language'].includes(key)){if(!['he','ru','en'].includes(String(value)))throw new HttpError(400,'Invalid language');behaviorPatch[key]=value;}
  else if(key==='summary_frequency'){if(!['off','daily','weekly'].includes(String(value)))throw new HttpError(400,'Invalid summary frequency');behaviorPatch[key]=value;}
  else if(key==='summary_time'){if(!time(value))throw new HttpError(400,'Invalid summary time');behaviorPatch[key]=value;}
  else if(key==='summary_weekday')behaviorPatch[key]=integer(key,value,0,6);
  else if(key==='time_zone'){if(!supportedTimeZone(value))throw new HttpError(400,'Unsupported timezone');notification[key]=value;}
  else if(key==='weekly_schedule'){if(!validSchedule(value))throw new HttpError(400,'Invalid weekly schedule');behaviorPatch[key]=value;}
  else if(key==='templates'){
   if(!value||typeof value!=='object'||Array.isArray(value))throw new HttpError(400,'Invalid templates');
   for(const[k,languages]of Object.entries(value)){
    if(!TEMPLATE_DEFAULTS[k]||!languages||typeof languages!=='object')throw new HttpError(400,'Unknown template');
    const allowed=new Set(Object.values(TEMPLATE_DEFAULTS[k]!).flatMap(t=>t.match(/\{[^}]*\}/g)??[]));
    for(const[lang,t]of Object.entries(languages))if(!['he','ru','en'].includes(lang)||typeof t!=='string'||!t.trim()||/[<>]/.test(t)||(t.match(/\{[^}]*\}/g)??[]).some(p=>!allowed.has(p)))throw new HttpError(400,'Invalid template placeholders');
   }notification.templates=value;
  }else throw new HttpError(400,`Unknown setting: ${key}`);
 }
 return {notification,behaviorPatch};
}
/**
 * Z9: every changed owner setting in one call and one transaction (save_tenant_settings_bundle, 066): runtime
 * fields, the business profile (tenants), the assistant name (assistant_profiles) and «Не беспокоить» (quiet hours).
 * Everything is validated before the write, so a rejected field saves nothing.
 */
export async function saveRuntimeSettings(db:DatabaseClient,tenantId:string,input:Record<string,unknown>){
 const {business_sector,business_name,owner_name,assistant_name,greeting_templates,quiet_hours_start,quiet_hours_end,...rest}=input;
 const runtimeInput:Record<string,unknown>={...rest};
 if(greeting_templates!==undefined){
  // Merge owner greetings into the tenant's templates; other templates stay operator-only.
  const greetings=validateGreetingTemplates(greeting_templates),current=(await loadOwnerSettings(db,tenantId)).templates??{};
  // Stored overrides of templates that no longer exist are dropped rather than failing validation.
  const merged:Record<string,Record<string,string>>=Object.fromEntries(Object.entries(current).filter(([k])=>TEMPLATE_DEFAULTS[k]));
  for(const key of GREETING_TEMPLATE_KEYS){merged[key]=greetings[key]??{};}
  runtimeInput.templates=merged;
 }
 if(business_sector!==undefined&&(business_sector!==null&&(typeof business_sector!=='string'||business_sector.trim().length>100)))throw new HttpError(400,'Invalid business sector');
 // Z8 «Настройки → Бизнес»: business and owner names (tenants.business_name / tenants.name) — required, as at signup.
 for(const [key,value] of [['business_name',business_name],['owner_name',owner_name]] as const)if(value!==undefined&&(typeof value!=='string'||!value.trim()||value.trim().length>100))throw new HttpError(400,`Invalid ${key}`);
 if(assistant_name!==undefined&&(typeof assistant_name!=='string'||!assistant_name.trim()||assistant_name.trim().length>60))throw new HttpError(400,'Invalid assistant name');
 const quiet=quiet_hours_start!==undefined||quiet_hours_end!==undefined;
 if(quiet){
  // «Не беспокоить»: both empty (off) or two different times; the same start and end is rejected with a code.
  const start=quiet_hours_start??null,end=quiet_hours_end??null;
  if(start!==null||end!==null){
   if(!time(start)||!time(end))throw new HttpError(400,'Invalid quiet hours',{code:'quiet_hours_invalid'});
   if(start===end)throw new HttpError(400,'Quiet hours start and end are the same',{code:'quiet_hours_equal'});
  }
 }
 const patch=validateRuntimePatch(runtimeInput),existing=await loadOwnerSettings(db,tenantId);
 // Z9: «Не беспокоить» is the one owner availability setting. A stored weekly schedule would override the quiet
 // hours (isWithinQuietHours), so saving them clears it; exceptions keep working on top.
 if(quiet){patch.notification.quiet_hours_start=quiet_hours_start??null;patch.notification.quiet_hours_end=quiet_hours_end??null;patch.behaviorPatch.weekly_schedule=null;}
 const merged={...behavior(existing),...patch.behaviorPatch};
 if(merged.owner_hint_start_hour>=merged.owner_hint_end_hour)throw new HttpError(400,'Invalid owner hint hours');
 if(Number(merged.knowledge_chunk_overlap)>=Number(merged.knowledge_chunk_characters))throw new HttpError(400,'Knowledge chunk overlap must be smaller than chunk size');
 if(Number(merged.escalation_close_minutes)<=Number(merged.escalation_remind_minutes))throw new HttpError(400,'Close timeout must exceed reminder timeout');
 if(Number(merged.outbound_typing_min_seconds)>Number(merged.outbound_typing_max_seconds)||
    Number(merged.outbound_typing_seconds_per_100_min)>Number(merged.outbound_typing_seconds_per_100_max)||
    Number(merged.outbound_conversation_gap_min_seconds)>Number(merged.outbound_conversation_gap_max_seconds)||
    Number(merged.outbound_proactive_gap_min_seconds)>Number(merged.outbound_proactive_gap_max_seconds))throw new HttpError(400,'Outbound minimum must not exceed maximum');
 for(const route of [...merged.campaign_routes,...merged.source_routes])if(!merged.enabled_agents.includes(route.agent))throw new HttpError(400,'Route agent must be enabled');
 const tenant={...(typeof business_name==='string'?{business_name:business_name.trim()}:{}),...(typeof owner_name==='string'?{name:owner_name.trim()}:{}),...(business_sector!==undefined?{business_sector:typeof business_sector==='string'?business_sector.trim():''}:{})};
 const assistant=typeof assistant_name==='string'?{assistant_name:assistant_name.trim()}:{};
 const result=await db.rpc('save_tenant_settings_bundle',{p_tenant_id:tenantId,p_tenant:tenant,p_assistant:assistant,p_notification:patch.notification,p_behavior:patch.behaviorPatch,p_default_time_zone:DEFAULT_TIME_ZONE});
 if(result.error)throw new Error('Settings save failed');
 invalidateOwnerSettings(db,tenantId);
 if(Object.keys(tenant).length)invalidateTenantRouting(db,tenantId);
 if('business_sector' in tenant){const {scheduleSectorMap}=await import('./sector-map.service.js');await scheduleSectorMap(db,tenantId).catch(()=>console.warn('sector_map_schedule_failed',{tenantId}));}
 if(quiet||['summary_frequency','summary_time','summary_weekday','time_zone'].some(key=>key in runtimeInput)){
  const {rescheduleOwnerSummary}=await import('./owner-summary.service.js');
  await rescheduleOwnerSummary(db,tenantId,await loadOwnerSettings(db,tenantId));
 }
 if(quiet||['escalation_remind_minutes','escalation_close_minutes','deferred_max_age_hours','weekly_schedule','time_zone','auto_replies_paused'].some(key=>key in runtimeInput)){
  const {rescheduleTenantEscalationTimeouts}=await import('./owner-workflow.service.js');
  await rescheduleTenantEscalationTimeouts(db,tenantId,await loadOwnerSettings(db,tenantId));
 }
 return readRuntimeSettings(db,tenantId);
}
