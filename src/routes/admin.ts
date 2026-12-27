import { behavior,readRuntimeSettings,saveRuntimeSettings } from '../services/runtime-settings.service.js';
import { createException,deleteException,listExceptions,updateException } from '../services/schedule-exceptions.service.js';
import { registry } from '../agents/index.js';
import { usageSummary } from "../services/usage.service.js";
import { supabase } from '../db/supabase.js';
import { loadOwnerSettings, submitOwnerSettings } from '../services/owner-settings.service.js';
import { getTenantRouting } from '../services/tenant.service.js';
import { renameOwnerChannels } from '../services/owner-channels.service.js';
import { createWhatsAppProvider } from '../providers/whatsapp/index.js';
import { readSessionIdentity } from '../utils/incoming-policy.js';
import { renderText } from '../services/templates.service.js';
import { toChatId } from '../utils/whatsapp-id.js';
import { resetTenantCustomerDataAfterNumberChange } from '../services/tenant-reset.service.js';
import express, { Router } from "express";

import { WahaAdminService } from "../services/waha-admin.service.js";
import { knowledgeProfileRouter } from "./knowledge-profile.js";
import { instructionsRouter } from "./instructions.js";
import { isUuid } from "../services/tenant.service.js";
import { requireAdmin } from "../utils/admin-auth.js";
import { HttpError } from "../utils/http-error.js";
import { objectBody, requiredString } from "../utils/validation.js";
import { DEFAULT_TIME_ZONE } from '../config/time-zones.js';
import { enqueueMessage } from '../workers/outbound-queue.js';
import { deleteClientCard,getClientCard,listClientCards,updateClientCard } from '../services/client-cards.service.js';
import { buildOwnerSummary } from '../services/owner-summary.service.js';
import { simulateCustomerMessage, simulateOwnerAnswer } from '../services/simulator.service.js';
import {deleteKnowledgeDocument,indexKnowledgeDocument,listKnowledgeDocuments,reindexKnowledgeDocument,reindexTenantKnowledge} from '../services/knowledge-documents.service.js';
import { resolveTenantClientPhones } from '../services/client-phone.service.js';
import {submitPlatformFeedback} from '../services/platform-feedback.service.js';

const waha = new WahaAdminService();

export const adminRouter = Router();
adminRouter.use(requireAdmin);
adminRouter.use(knowledgeProfileRouter);
adminRouter.use(instructionsRouter);

function queryTenantId(value: unknown): string {
  if (typeof value !== "string" || !isUuid(value)) {
    throw new HttpError(400, "tenantId must be a UUID");
  }
  return value;
}

// Operator tool: move existing sessions to the target webhook events and URL. Restarts each running session (no QR).
// `?dryRun=1` reports the planned change without touching WAHA.
adminRouter.post("/waha/sync-webhooks", async (request, response) => {
  const tenantId = request.query.tenantId === undefined ? undefined : queryTenantId(request.query.tenantId);
  const dryRun = request.query.dryRun === "1" || request.query.dryRun === "true";
  response.setHeader("Cache-Control", "no-store");
  response.json(await waha.syncAllWebhookEvents(tenantId, { dryRun }));
});
adminRouter.post("/waha/create", async (request, response) => {
  const tenantId = requiredString(objectBody(request.body), "tenantId");
  if (!isUuid(tenantId)) throw new HttpError(400, "tenantId must be a UUID");
  const result = await waha.create(tenantId);
  response.status(result.created ? 201 : 200).json(result);
});

adminRouter.get("/waha/qr", async (request, response) => {
  const qr = await waha.qr(queryTenantId(request.query.tenantId));
  response.setHeader("Content-Type", qr.contentType);
  response.setHeader("Cache-Control", "no-store");
  response.status(200).send(qr.data);
});

adminRouter.get("/waha/status", async (request, response) => {
  response.json(await waha.status(queryTenantId(request.query.tenantId)));
});

adminRouter.get("/groups", async (request, response) => {
  response.setHeader("Cache-Control", "private, max-age=120");
  response.json(await waha.groups(queryTenantId(request.query.tenantId)));
});

adminRouter.post("/waha/pairing-code", async (request, response) => {
  const body = objectBody(request.body);
  response.setHeader('Cache-Control', 'no-store');
  response.json(await waha.pairingCode(queryTenantId(request.query.tenantId), typeof body.phone === 'string' ? body.phone.replace(/\D/g, '') : ''));
});
adminRouter.post("/waha/reconnect", async (request, response) => {
  response.json(await waha.reconnect(queryTenantId(request.query.tenantId)));
});

adminRouter.post("/waha/disconnect", async (request, response) => {
  response.json(await waha.disconnect(queryTenantId(request.query.tenantId)));
});

// Called once the owner has answered the "different number, clear old data?" prompt
// (whichever way), so the cabinet is not asked about the same swap again.
adminRouter.post("/waha/ack-number-change", async (request, response) => {
  await waha.acknowledgeNumberChange(queryTenantId(request.query.tenantId));
  response.json({ acknowledged: true });
});

// Tenant selection and owner/admin authorization are performed by the Next.js proxy.
adminRouter.get('/owner-settings', async (request,response) => {
  const settings=await loadOwnerSettings(supabase,queryTenantId(request.query.tenantId));
  response.setHeader('Cache-Control','no-store');
  response.json({timeZone:settings.time_zone??DEFAULT_TIME_ZONE,phone:settings.owner_phone??'',quietStart:settings.quiet_hours_start?.slice(0,5)??'',quietEnd:settings.quiet_hours_end?.slice(0,5)??'',paired:!!settings.owner_chat_id,pendingPhone:settings.pending_owner_phone??''});
});
adminRouter.post('/owner-settings', async (request,response) => {
  const tenantId=queryTenantId(request.query.tenantId);
  const routing=await getTenantRouting(supabase,tenantId);
  const provider=createWhatsAppProvider();
  // Z6: before the QR connection the number is saved and the code is sent after it; with a working session —
  // a service message (not client traffic, no usage metering): the owner replies with the digits.
  const result=await submitOwnerSettings(supabase,tenantId,objectBody(request.body),provider,routing?.instance?.session_name??null,
    async(session,chatId,text)=>{await enqueueMessage(supabase,tenantId,provider,{session,chatId,text},{kind:'owner_notice'});});
  // Z16: one number for business and owner — nothing to confirm, both owner groups now.
  if('sameNumber' in result&&routing?.instance?.session_name){
    try{const {ensureOwnerChannels}=await import('../services/owner-channels.service.js');await ensureOwnerChannels(supabase,provider,tenantId,routing.instance.session_name);}
    catch{console.error('owner_channels_ensure_failed',{tenantId});}
  }
  response.setHeader('Cache-Control','no-store');
  response.json(result);
});


adminRouter.get('/usage',async(request,response)=>{
  const tenantId=queryTenantId(request.query.tenantId);
  response.setHeader('Cache-Control','no-store');
  response.json(await usageSummary(supabase,tenantId));
});
adminRouter.patch('/usage-limits',async(request,response)=>{
  const tenantId=queryTenantId(request.query.tenantId),body=objectBody(request.body);
  const messages=body.messagesPerMonth,voice=body.voiceMinutesPerMonth,warning=body.warningPercent,plan=body.plan,usePlanDefaults=body.usePlanDefaults===true;
  if(typeof plan!=='string'||!plan.trim()||plan.length>50||!usePlanDefaults&&(!Number.isSafeInteger(messages)||Number(messages)<0||Number(messages)>2147483647||!Number.isSafeInteger(voice)||Number(voice)<0||Number(voice)>2147483647||!Number.isSafeInteger(warning)||Number(warning)<1||Number(warning)>100))throw new HttpError(400,'Invalid system tariff settings');
  const planCode=plan.trim();
  const configured=await supabase.from('plans').select('code,messages_per_month,voice_minutes_per_month,warning_percent').eq('code',planCode).maybeSingle();
  if(configured.error||!configured.data)throw new HttpError(400,'Unknown plan');
  const {error}=await supabase.from('tenant_usage_limits').upsert({tenant_id:tenantId,messages_per_month:usePlanDefaults?configured.data.messages_per_month:messages,voice_minutes_per_month:usePlanDefaults?configured.data.voice_minutes_per_month:voice,warning_percent:usePlanDefaults?configured.data.warning_percent:warning,plan:planCode,messages_overridden:!usePlanDefaults,voice_overridden:!usePlanDefaults,warning_overridden:!usePlanDefaults,updated_at:new Date().toISOString()},{onConflict:'tenant_id'});
  if(error)throw new HttpError(500,'Could not save usage limits');
  response.json({updated:true});
});
adminRouter.get('/plans',async(_request,response)=>{
  const {data,error}=await supabase.from('plans').select('code,display_name,messages_per_month,voice_minutes_per_month,warning_percent,unlimited').order('code');
  if(error)throw new HttpError(500,'Could not load plans');response.json(data??[]);
});
adminRouter.put('/plans/:code',async(request,response)=>{
  const code=String(request.params.code),body=objectBody(request.body);
  const name=body.displayName,messages=body.messagesPerMonth,voice=body.voiceMinutesPerMonth,warning=body.warningPercent,unlimited=body.unlimited??false;
  if(!/^[a-z][a-z0-9_-]{0,49}$/.test(code)||typeof name!=='string'||!name.trim()||name.length>100||typeof unlimited!=='boolean'||!Number.isSafeInteger(messages)||Number(messages)<0||!Number.isSafeInteger(voice)||Number(voice)<0||!Number.isSafeInteger(warning)||Number(warning)<1||Number(warning)>100)throw new HttpError(400,'Invalid plan');
  const {error}=await supabase.from('plans').upsert({code,display_name:name.trim(),messages_per_month:messages,voice_minutes_per_month:voice,warning_percent:warning,unlimited,updated_at:new Date().toISOString()});
  if(error)throw new HttpError(500,'Could not save plan');response.json({updated:true});
});

adminRouter.get('/schedule-exceptions',async(request,response)=>response.json(await listExceptions(supabase,queryTenantId(request.query.tenantId))));
adminRouter.post('/schedule-exceptions',async(request,response)=>response.status(201).json(await createException(supabase,queryTenantId(request.query.tenantId),objectBody(request.body))));
adminRouter.patch('/schedule-exceptions',async(request,response)=>response.json(await updateException(supabase,queryTenantId(request.query.tenantId),request.query.id,objectBody(request.body))));
adminRouter.delete('/schedule-exceptions',async(request,response)=>{await deleteException(supabase,queryTenantId(request.query.tenantId),request.query.id);response.status(204).send();});

adminRouter.get('/tenant-settings',async(request,response)=>{
 response.setHeader('Cache-Control','no-store');response.json(await readRuntimeSettings(supabase,queryTenantId(request.query.tenantId)));
});
// Owner-triggered, e.g. after switching to a different business WhatsApp number: wipes
// customer data (clients/conversations/messages/escalations/agent actions/owner-summary
// jobs) for the tenant. Never automatic — settings, schedule and knowledge base stay.
adminRouter.post('/reset-tenant-data',async(request,response)=>{
 const tenantId=queryTenantId(request.query.tenantId);
 await resetTenantCustomerDataAfterNumberChange(supabase,waha,tenantId);
 response.json({reset:true});
});
adminRouter.get('/clients',async(request,response)=>{response.setHeader('Cache-Control','no-store');response.json(await listClientCards(supabase,queryTenantId(request.query.tenantId),typeof request.query.search==='string'?request.query.search:'',Number(request.query.page)||1,Number(request.query.limit)||20,typeof request.query.status==='string'?request.query.status:''));});
adminRouter.get('/clients/:id',async(request,response)=>{response.setHeader('Cache-Control','no-store');response.json(await getClientCard(supabase,queryTenantId(request.query.tenantId),String(request.params.id)));});
adminRouter.patch('/clients/:id',async(request,response)=>response.json(await updateClientCard(supabase,queryTenantId(request.query.tenantId),String(request.params.id),objectBody(request.body))));
adminRouter.delete('/clients/:id',async(request,response)=>{await deleteClientCard(supabase,queryTenantId(request.query.tenantId),String(request.params.id),request.query.permanent==='true');response.status(204).send();});
adminRouter.get('/knowledge-documents',async(request,response)=>{response.setHeader('Cache-Control','no-store');response.json(await listKnowledgeDocuments(supabase,queryTenantId(request.query.tenantId)))});
adminRouter.post('/knowledge-documents',express.raw({type:'application/octet-stream',limit:'10mb'}),async(request,response)=>{const tenantId=queryTenantId(request.query.tenantId),encoded=request.header('x-file-name')??'',name=decodeURIComponent(encoded),type=request.header('x-file-type')??'';if(!name||name.length>255||!Buffer.isBuffer(request.body)||!request.body.length)throw new HttpError(400,'Invalid knowledge file',{code:'knowledge_invalid_file'});response.status(201).json(await indexKnowledgeDocument(supabase,tenantId,{name,type,data:request.body}))});
adminRouter.delete('/knowledge-documents/:id',async(request,response)=>{await deleteKnowledgeDocument(supabase,queryTenantId(request.query.tenantId),String(request.params.id));response.status(204).send()});
adminRouter.post('/knowledge/reindex',async(request,response)=>response.json(await reindexTenantKnowledge(supabase,queryTenantId(request.query.tenantId))));
adminRouter.post('/clients/resolve-phones',async(request,response)=>{const tenantId=queryTenantId(request.query.tenantId),config=behavior(await loadOwnerSettings(supabase,tenantId));response.json(await resolveTenantClientPhones(supabase,createWhatsAppProvider(),tenantId,{pauseMs:config.lid_backfill_pause_ms,timeoutSeconds:config.lid_lookup_timeout_seconds}));});
adminRouter.post('/knowledge-documents/:id/reindex',async(request,response)=>response.json(await reindexKnowledgeDocument(supabase,queryTenantId(request.query.tenantId),String(request.params.id))));
adminRouter.get('/owner-summary',async(request,response)=>{const tenantId=queryTenantId(request.query.tenantId),to=request.query.to?new Date(String(request.query.to)):new Date(),from=request.query.from?new Date(String(request.query.from)):new Date(to.getTime()-7*86400000);if(!Number.isFinite(from.getTime())||!Number.isFinite(to.getTime())||from>=to||to.getTime()-from.getTime()>366*86400000)throw new HttpError(400,'Invalid summary period');response.setHeader('Cache-Control','no-store');response.json(await buildOwnerSummary(supabase,tenantId,from,to));});
adminRouter.post('/feedback',async(request,response)=>{const tenantId=queryTenantId(request.query.tenantId),message=requiredString(objectBody(request.body),'message').trim();if(!message||message.length>2000)throw new HttpError(400,'Feedback must contain 1 to 2000 characters');response.status(201).json(await submitPlatformFeedback(tenantId,message));});
adminRouter.post('/simulator',async(request,response)=>{const tenantId=queryTenantId(request.query.tenantId),body=objectBody(request.body),text=requiredString(body,'text').trim(),sessionId=requiredString(body,'sessionId').trim();if(!text||text.length>2000)throw new HttpError(400,'Message must contain 1 to 2000 characters',{code:'simulator_invalid_message'});if(!isUuid(sessionId))throw new HttpError(400,'sessionId must be a UUID',{code:'simulator_invalid_session'});response.setHeader('Cache-Control','no-store');try{response.json(await simulateCustomerMessage(supabase,tenantId,sessionId,text));}catch(error){console.error('simulator_request_failed',{tenantId,errorName:error instanceof Error?error.name:'unknown',errorMessage:error instanceof Error?error.message:String(error),stack:error instanceof Error?error.stack:undefined});if(error instanceof HttpError)throw error;throw new HttpError(503,'Simulator unavailable',{code:'simulator_processing_unavailable'});}});
adminRouter.post('/simulator/owner-answer',async(request,response)=>{const tenantId=queryTenantId(request.query.tenantId),body=objectBody(request.body),answer=requiredString(body,'answer').trim(),sessionId=requiredString(body,'sessionId').trim();if(!answer||answer.length>2000)throw new HttpError(400,'Answer must contain 1 to 2000 characters',{code:'simulator_invalid_message'});if(!isUuid(sessionId))throw new HttpError(400,'sessionId must be a UUID',{code:'simulator_invalid_session'});response.setHeader('Cache-Control','no-store');try{response.json(await simulateOwnerAnswer(supabase,tenantId,sessionId,answer));}catch(error){console.error('simulator_owner_answer_failed',{tenantId,errorName:error instanceof Error?error.name:'unknown'});if(error instanceof HttpError)throw error;throw new HttpError(503,'Simulator unavailable',{code:'simulator_processing_unavailable'});}});
// This endpoint is reachable only with ADMIN_SECRET (requireAdmin). There is no separate
// operator credential, so a `?scope=operator` flag would be security theatre — anyone
// holding ADMIN_SECRET could add it. The real tenant-facing boundary is the Next.js proxy,
// which only forwards the owner-editable field set; operator-only fields (templates,
// escalation timings, retention, routing, …) can be changed solely by a caller that holds
// ADMIN_SECRET directly, exactly like PATCH /usage-limits. validateRuntimePatch still
// rejects billing/system fields here unconditionally.
adminRouter.patch('/tenant-settings',async(request,response)=>{
 const input=objectBody(request.body),tenantId=queryTenantId(request.query.tenantId);
 if(Array.isArray(input.enabled_agents)&&input.enabled_agents.some(name=>!registry.list().some(a=>a.name===name)))throw new HttpError(400,'Unknown agent');
 const saved=await saveRuntimeSettings(supabase,tenantId,input);
 // Z10: the owner groups are named in the owner's language with the assistant name — rename them on a change.
 if('owner_language' in input||'cabinet_language' in input||'assistant_name' in input){
  const session=(await getTenantRouting(supabase,tenantId))?.instance?.session_name;
  if(typeof session==='string'&&session)try{await renameOwnerChannels(supabase,createWhatsAppProvider(),tenantId,session);}catch{console.error('owner_channel_rename_failed',{tenantId});}
 }
 response.json(saved);
});
