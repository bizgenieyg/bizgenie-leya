import { reserveKnowledgeIndex } from './knowledge-index-rate-limit.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseClient } from '../db/supabase.js';
import type { AIProvider } from '../providers/ai/ai-provider.interface.js';
import type { WhatsAppProvider } from '../providers/whatsapp/whatsapp-provider.interface.js';
import { SECTOR_PROMPT_DIR } from '../config/sector.js';
import { templateForSector, type TemplateKey } from '../config/instruction-templates.js';
import { meterAI } from './metered-providers.js';
import { createTaskAIProvider } from '../providers/ai/index.js';
import { behavior } from './runtime-settings.service.js';
import { loadOwnerSettings } from './owner-settings.service.js';
import { renderText } from './templates.service.js';
import { MAX_INSTRUCTION_CHARS } from './instructions.service.js';

/**
 * Z22: one «карта сферы» per sector, shared by every business of that sector. A background job matches the owner's
 * free-text sector to an existing map (or builds a new one from the deal-type template), sets tenants.sector_key and
 * tells the operator in «BizGenie · Поддержка». The operator edits a map by quoting that notice. Facts never go in a map.
 */
const check = (error: unknown, message: string) => { if (error) throw new Error(message); };
const KEY = /^[a-z][a-z0-9-]{1,59}$/;
const prompts = new Map<string, string>();
export async function sectorPrompt(name: 'match' | 'map' | 'edit' | 'notice' | 'answer-rules' | 'weekly'): Promise<string> {
  const cached = prompts.get(name);
  if (cached) return cached;
  const text = await readFile(join(process.cwd(), SECTOR_PROMPT_DIR, `${name}.md`), 'utf8');
  prompts.set(name, text);
  return text;
}
/** The first JSON object in a model answer (models sometimes wrap it in a code fence). */
export function parseJsonObject(raw: string): Record<string, unknown> | null {
  const start = raw.indexOf('{'), end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { const v = JSON.parse(raw.slice(start, end + 1)); return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null; } catch { return null; }
}
/** Map text check: not empty, within the limit, the three sections. Facts are kept out by the prompt (the task forbids a regex check). */
export function mapProblem(text: string, maxChars: number): string | null {
  if (!text.trim()) return 'empty';
  if (text.length > Math.min(maxChars, MAX_INSTRUCTION_CHARS)) return 'too_long';
  return ['### Продажа', '### Поддержка', '### Общее'].every(h => text.includes(h)) ? null : 'sections';
}
/** Lines of the template the map lost (a new map keeps the template verbatim and only adds; whitespace-normalised). */
export function lostTemplateLines(text: string, template: string): string[] {
  const norm = (l: string) => l.replace(/\s+/g, ' ').trim();
  const have = new Set(text.split('\n').map(norm));
  return template.split('\n').map(norm).filter(l => l && !have.has(l));
}
export const validMapText = (text: string, maxChars: number): boolean => mapProblem(text, maxChars) === null;

type MapRow = { sector_key: string; names: Record<string, string>; description: string | null; template_key: string | null; notice_message_ids: string[] };
export type Match = { key: string; existing: boolean; names: Record<string, string>; description: string };
export async function matchSector(model: AIProvider, sector: string, maps: MapRow[]): Promise<Match | null> {
  const list = maps.map(m => `- ${m.sector_key}: ${m.names.ru ?? m.names.he ?? m.sector_key} — ${m.description ?? ''}`).join('\n') || '(карт пока нет)';
  const raw = (await model.generateReply({ systemPrompt: await sectorPrompt('match'), userMessage: `СФЕРА: ${sector}\n\nКАРТЫ:\n${list}`, generation: { maxOutputTokens: 1024 } })).text;
  const v = parseJsonObject(raw);
  if (!v || typeof v.key !== 'string' || !KEY.test(v.key)) return null;
  const existing = v.existing === true && maps.some(m => m.sector_key === v.key);
  const names = Object.fromEntries(['he', 'ru', 'en'].flatMap(l => { const n = (v.names as Record<string, unknown> | undefined)?.[l]; return typeof n === 'string' && n.trim() ? [[l, n.trim().slice(0, 80)]] : []; }));
  if (!existing && !names.ru) return null;
  return { key: v.key, existing, names, description: typeof v.description === 'string' ? v.description.trim().slice(0, 300) : '' };
}

async function templateText(db: DatabaseClient, key: TemplateKey): Promise<string | null> {
  for (const k of key === 'general' ? ['general'] : [key, 'general']) {
    const r = await db.from('assistant_instructions').select('content').eq('kind', 'template').eq('template_key', k).eq('status', 'active').maybeSingle();
    check(r.error, 'Template unavailable');
    if (typeof r.data?.content === 'string') return r.data.content;
  }
  return null;
}
/** sector_map_max_chars, 0 = the template's length + 30 %. */
const maxChars = (setting: number, template: string) => setting > 0 ? setting : Math.ceil(template.length * 1.3);

/**
 * A new map version, active at once (the previous one archived) — one transaction (save_sector_map_version). With `create`
 * the map row is made in the same transaction; null — the map already existed (another job made it), nothing saved.
 */
async function saveVersion(db: DatabaseClient, key: string, text: string, createdBy: string, create?: { names: Record<string, string>; description: string | null; templateKey: string }): Promise<number | null> {
  const r = await db.rpc('save_sector_map_version', { p_sector_key: key, p_content: text, p_created_by: createdBy, p_create: Boolean(create),
    p_names: create?.names ?? {}, p_description: create?.description ?? null, p_template_key: create?.templateKey ?? null });
  check(r.error, 'Sector map save failed');
  return r.data === null || r.data === undefined ? null : Number(r.data);
}

/** The match is written only if the owner did not change the sector meanwhile; changed — 'changed' (the job runs again at once). */
async function setSectorKey(db: DatabaseClient, tenantId: string, sector: string, key: string): Promise<boolean> {
  const r = await db.from('tenants').update({ sector_key: key }).eq('id', tenantId).eq('business_sector', sector).select('id');check(r.error, 'Tenant update failed');
  return Boolean(r.data?.length);
}

/** The background job: 'done' (sector_key set or nothing to do) or 'retry' (no model answer, no template). */
export async function runSectorMap(db: DatabaseClient, tenantId: string, provider: WhatsAppProvider | null, ai?: AIProvider | null): Promise<'done' | 'retry' | 'changed'> {
  const tenant = await db.from('tenants').select('business_sector,sector_key').eq('id', tenantId).maybeSingle();check(tenant.error, 'Tenant unavailable');
  const raw = typeof tenant.data?.business_sector === 'string' ? tenant.data.business_sector : '', sector = raw.trim();
  if (!sector) {
    const r = await db.from('tenants').update({ sector_key: null }).eq('id', tenantId).select('business_sector');check(r.error, 'Tenant update failed');
    return String(r.data?.[0]?.business_sector ?? '').trim() ? 'changed' : 'done';
  }
  // A service call: the task model, not counted in the client's monthly messages, within the service-call limits.
  const model = ai === undefined ? meterAI(db, tenantId, createTaskAIProvider(), { purpose: 'sector_map', billable_message: false }) : ai;
  if (!model) return 'retry';
  // The service-call limits of the business: spent — no model call, the job retries later.
  const limits = behavior(await loadOwnerSettings(db, tenantId));
  if (!(await reserveKnowledgeIndex(tenantId, limits.knowledge_indexing_hourly_limit, limits.knowledge_indexing_daily_limit)).allowed) return 'retry';
  const maps = await db.from('sector_maps').select('sector_key,names,description,template_key,notice_message_ids');check(maps.error, 'Sector maps unavailable');
  let match: Match | null = null;
  try { match = await matchSector(model, sector, (maps.data ?? []) as MapRow[]); } catch { console.warn('sector_match_unavailable', { tenantId }); }
  if (!match) return 'retry';
  if (!match.existing) {
    const templateKey = templateForSector(sector), template = await templateText(db, templateKey);
    if (!template) { console.warn('sector_map_no_template', { tenantId }); return 'retry'; }
    const settings = await loadOwnerSettings(db, tenantId), limit = maxChars(behavior(settings).sector_map_max_chars, template);
    // The map is the template verbatim + sector additions within the limit; a rejected draft gets one more try with the reason.
    let text = '', problem: string | null = 'empty';
    const base = `СФЕРА: ${match.names.ru} — ${match.description}\n\nШАБЛОН:\n${template}`;
    for (let attempt = 0; attempt < 2 && problem; attempt++) {
      const feedback = attempt && problem ? `\n\nПРЕДЫДУЩИЙ ВАРИАНТ ОТКЛОНЁН: ${problem === 'too_long' ? `длиннее ${limit} символов — шаблон оставь целиком, сократи только дописанное до ${Math.max(0, limit - template.length)} символов` : problem === 'template_changed' ? `строки шаблона изменены или удалены — скопируй шаблон дословно, только дописывай; потеряно, например: «${lostTemplateLines(text, template)[0]!.slice(0, 200)}»` : 'нет разделов «### Продажа», «### Поддержка», «### Общее»'}.` : '';
      try { text = (await model.generateReply({ systemPrompt: (await sectorPrompt('map')).replace('{max_chars}', String(limit)).replace('{extra_chars}', String(Math.max(0, Math.floor((limit - template.length) * 0.9)))), userMessage: base + feedback, generation: { maxOutputTokens: 8192 } })).text.trim(); }
      catch { console.warn('sector_map_unavailable', { tenantId }); return 'retry'; }
      problem = mapProblem(text, limit) ?? (lostTemplateLines(text, template).length ? 'template_changed' : null);
      if (problem) console.warn('sector_map_invalid', { tenantId, problem, chars: text.length, limit, lost: problem === 'template_changed' ? lostTemplateLines(text, template).length : 0 });
    }
    if (problem) return 'retry';
    const saved = await saveVersion(db, match.key, text, 'model', { names: match.names, description: match.description || null, templateKey });
    if (saved !== null) {
      if (provider) await noticeOperator(db, provider, model, match.key, match.names.ru ?? match.key, text, 'new').catch(() => console.warn('sector_map_notice_failed', { tenantId }));
    }
  }
  return await setSectorKey(db, tenantId, raw, match.key) ? 'done' : 'changed';
}

/** The business sector changed: match it again in the background (one pending job per business). */
export async function scheduleSectorMap(db: DatabaseClient, tenantId: string, now = new Date()): Promise<void> {
  const inserted = await db.from('scheduled_jobs').insert({ tenant_id: tenantId, job_type: 'sector_map', payload: {}, scheduled_at: now.toISOString(), status: 'pending' });
  if (inserted.error?.code !== '23505') check(inserted.error, 'Sector map job failed');
  const { scheduleWake } = await import('../workers/job-wake.js');
  scheduleWake(now);
}

async function noticeOperator(db: DatabaseClient, provider: WhatsAppProvider, model: AIProvider, key: string, name: string, text: string, kind: 'new' | 'updated', change = ''): Promise<void> {
  const { platformChat } = await import('./support.service.js');
  const target = await platformChat(db, provider);
  if (!target) return;
  const settings = await loadOwnerSettings(db, target.tenant);
  let message: string;
  if (kind === 'new') {
    const summary = (await model.generateReply({ systemPrompt: await sectorPrompt('notice'), userMessage: text, generation: { maxOutputTokens: 1024 } })).text.trim().slice(0, 1200);
    message = renderText(settings, 'operator.sector_map_new', 'ru', { name, key, summary });
  } else message = renderText(settings, 'operator.sector_map_updated', 'ru', { name, change });
  const { enqueueMessage } = await import('../workers/outbound-queue.js');
  const sent = await enqueueMessage(db, target.tenant, provider, { session: target.session, chatId: target.chat, text: message }, { kind: 'owner_notice', dedupeKey: `sector-map:${key}:notice:${Date.now()}` });
  const row = await db.from('sector_maps').select('notice_message_ids').eq('sector_key', key).maybeSingle();check(row.error, 'Sector map unavailable');
  check((await db.from('sector_maps').update({ notice_message_ids: [...((row.data?.notice_message_ids ?? []) as string[]), sent.id].slice(-20), updated_at: new Date().toISOString() }).eq('sector_key', key)).error, 'Sector map update failed');
}

/** The sector map whose operator notice is one of these outbound ids. */
export async function sectorMapByNotice(db: DatabaseClient, outboundIds: string[]): Promise<string | null> {
  for (const id of outboundIds) {
    const r = await db.from('sector_maps').select('sector_key').contains('notice_message_ids', [id]).limit(1);check(r.error, 'Sector map lookup failed');
    if (r.data?.[0]) return String(r.data[0].sector_key);
  }
  return null;
}

/** The operator quoted a map notice: the model applies only the requested change; the new version is active at once. */
export async function editSectorMap(db: DatabaseClient, provider: WhatsAppProvider, platformTenant: string, key: string, request: string, ai?: AIProvider | null): Promise<'updated' | 'failed'> {
  const model = ai === undefined ? meterAI(db, platformTenant, createTaskAIProvider(), { purpose: 'sector_map', billable_message: false }) : ai;
  const current = await db.from('assistant_instructions').select('content').eq('kind', 'sector').eq('sector_key', key).eq('status', 'active').maybeSingle();check(current.error, 'Sector map unavailable');
  const map = await db.from('sector_maps').select('names,template_key').eq('sector_key', key).maybeSingle();check(map.error, 'Sector map unavailable');
  if (!model || typeof current.data?.content !== 'string' || !map.data) return 'failed';
  const settings = await loadOwnerSettings(db, platformTenant);
  // The service-call limits of the platform business: spent — no model call.
  if (!(await reserveKnowledgeIndex(platformTenant, behavior(settings).knowledge_indexing_hourly_limit, behavior(settings).knowledge_indexing_daily_limit)).allowed) return 'failed';
  const template = await templateText(db, (map.data.template_key ?? 'general') as TemplateKey) ?? current.data.content;
  const limit = maxChars(behavior(settings).sector_map_max_chars, template);
  let v: Record<string, unknown> | null = null;
  try { v = parseJsonObject((await model.generateReply({ systemPrompt: (await sectorPrompt('edit')).replace('{max_chars}', String(limit)), userMessage: `КАРТА:\n${current.data.content}\n\nПРОСЬБА ОПЕРАТОРА:\n${request.slice(0, 2000)}`, generation: { maxOutputTokens: 8192 } })).text); }
  catch { console.warn('sector_map_edit_unavailable', { key }); }
  if (!v || typeof v.text !== 'string' || !validMapText(v.text, limit)) return 'failed';
  await saveVersion(db, key, v.text.trim(), 'operator');
  const names = (map.data.names ?? {}) as Record<string, string>;
  await noticeOperator(db, provider, model, key, names.ru ?? key, v.text, 'updated', typeof v.change === 'string' ? v.change.slice(0, 200) : '');
  return 'updated';
}
