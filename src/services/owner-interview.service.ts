import type { DatabaseClient } from '../db/supabase.js';
import type { WhatsAppProvider } from '../providers/whatsapp/whatsapp-provider.interface.js';
import type { AIProvider } from '../providers/ai/ai-provider.interface.js';
import { createTaskAIProvider } from '../providers/ai/index.js';
import type { EmbeddingProvider } from '../providers/embedding/embedding-provider.interface.js';
import { createEmbeddingProvider } from '../providers/embedding/index.js';
import { behavior } from './runtime-settings.service.js';
import { isBusinessOwner, loadOwnerSettings, hasOwnerContact, type OwnerSettings } from './owner-settings.service.js';
import { ownerChat, ownerChatAllowed } from './owner-channels.service.js';
import { renderText } from './templates.service.js';
import { enqueueMessage, outboundIdsForProviderId } from '../workers/outbound-queue.js';
import { scheduleWake } from '../workers/job-wake.js';
import { isWithinQuietHours, nextQuietHoursEnd } from './escalation.service.js';
import { replyId } from '../utils/assistant-text.js';
import { allowedRecipient } from '../utils/incoming-policy.js';
import { requiredTopics } from '../config/knowledge-topics.js';
import { GAP_QUESTIONS, INTERVIEW_POSTPONE_WORDS, LAUNCH_TOPICS, QUESTION_TRANSLATE_PROMPT } from '../config/instructions.js';
import { extractFacts, quoteInSource } from './fact-extraction.service.js';
import { SECTOR_QUESTIONS, SECTOR_ANSWER_MAX_RULES, SECTOR_ANSWER_RULE_CHARS } from '../config/sector.js';
import { insertProposal, confirmProposal } from './owner-rules.service.js';
import { activeFacts, addOwnerFact, saveExtraction } from './business-facts.service.js';
import { meterAI } from './metered-providers.js';
import { reserveKnowledgeIndex } from './knowledge-index-rate-limit.js';
import { intlTimeZone } from '../config/time-zones.js';

/**
 * Task Z owner interview: questions about missing data, one at a time in the owner's WhatsApp (next one
 * after the answer) and as cabinet cards. An answer — text or voice — goes through the fact extraction
 * as an owner source; the owner gets "Записала: …". Client escalations always go first.
 */
const check = (error: unknown, message: string) => { if (error) throw new Error(message); };
const DAY = 24 * 3_600_000;
export interface OwnerQuestion { id: string; question: string; translations?: Record<string, string> | null; priority: 'launch' | 'normal'; source: string; topic: string | null; status: string; postponed_count: number; next_at: string | null; sent_at: string | null; owner_message_ids: string[] }
const lang = (settings: OwnerSettings): 'ru' | 'he' | 'en' => { const l = behavior(settings).owner_language; return l === 'he' || l === 'en' ? l : 'ru'; };
type Language = 'ru' | 'he' | 'en';
const SCRIPT: Record<Language, RegExp> = { ru: /[\u0400-\u04FF]/, he: /[\u05D0-\u05EA]/, en: /[A-Za-z]/ };
/** The language a text is written in (by its letters); null when unclear. */
export const textLanguage = (text: string): Language | null => (['he', 'ru', 'en'] as const).find(l => SCRIPT[l].test(text)) ?? null;
/**
 * Z8: the question in the owner's language at the time it is shown, not when it was queued: gap questions from the
 * config, operator questions from their stored translations (the original when it is already in that language).
 * null — no text in that language yet (translateQuestion fills it).
 */
export function questionText(q: { question: string; source?: string | null; topic: string | null; translations?: Record<string, string> | null }, language: Language): string | null {
  if (q.source === 'gap' && q.topic && GAP_QUESTIONS[q.topic]) return GAP_QUESTIONS[q.topic]![language];
  const sector = q.source === 'sector_voice' ? /^sector-(\d)$/.exec(q.topic ?? '') : null;
  if (sector && SECTOR_QUESTIONS[Number(sector[1])]) return SECTOR_QUESTIONS[Number(sector[1])]![language];
  const stored = q.translations?.[language];
  if (typeof stored === 'string' && stored.trim()) return stored;
  return textLanguage(q.question) === language ? q.question : null;
}
/** ru/he/en of one question by the task model; only answers in the right script and without markup are kept. */
export async function translateQuestion(ai: AIProvider, question: string): Promise<Record<Language, string>> {
  const raw = (await ai.generateReply({ systemPrompt: QUESTION_TRANSLATE_PROMPT, userMessage: question })).text;
  let parsed: Record<string, unknown> = {};
  try { parsed = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')) as Record<string, unknown>; } catch { parsed = {}; }
  const out = {} as Record<Language, string>;
  for (const l of ['ru', 'he', 'en'] as const) {
    const v = parsed[l];
    if (typeof v === 'string' && v.trim() && v.length <= 500 && !/[<>{}]/.test(v) && textLanguage(v) === l) out[l] = v.trim();
  }
  return out;
}
/**
 * Stores the translations of an operator question (missing ones only); returns the merged set. The call is a paid
 * service call: it goes under the tenant's knowledge-service limits (knowledge_indexing_hourly/daily_limit), not
 * the client traffic; over the limit nothing is called and the question waits.
 */
async function ensureTranslations(db: DatabaseClient, tenantId: string, q: { id: string; question: string; translations?: Record<string, string> | null }, ai: AIProvider, now = new Date()): Promise<Record<string, string>> {
  const current = { ...(q.translations ?? {}) };
  const config = behavior(await loadOwnerSettings(db, tenantId));
  const reservation = await reserveKnowledgeIndex(tenantId, config.knowledge_indexing_hourly_limit, config.knowledge_indexing_daily_limit, now);
  if (!reservation.allowed) throw new Error('Owner question translation limit reached');
  const translated = await translateQuestion(ai, q.question);
  const merged = { ...translated, ...current };
  check((await db.from('owner_questions').update({ translations: merged }).eq('tenant_id', tenantId).eq('id', q.id)).error, 'Owner question update failed');
  return merged;
}

/** "- [launch] Вопрос?" lines; other lines are ignored. */
export function parseQuestionList(markdown: string): Array<{ priority: 'launch' | 'normal'; question: string }> {
  return markdown.split('\n').flatMap(line => {
    const m = /^\s*[-*]\s*\[(launch|normal)\]\s*(.+?)\s*$/i.exec(line);
    return m && m[2]!.length <= 500 ? [{ priority: m[1]!.toLowerCase() as 'launch' | 'normal', question: m[2]! }] : [];
  });
}
/** `taskAI` (Z8): new operator questions are translated to ru/he/en right away, so cards and WhatsApp follow owner_language. */
export async function importOwnerQuestions(db: DatabaseClient, tenantId: string, markdown: string, deps: { taskAI?: AIProvider | null } = {}) {
  const items = parseQuestionList(markdown);
  let added = 0;
  const base = deps.taskAI === null ? null : deps.taskAI ?? createTaskAIProvider();
  const ai = base ? meterAI(db, tenantId, base, { purpose: 'owner_interview', billable_message: false }) : null;
  for (const item of items) {
    const inserted = await db.from('owner_questions').insert({ tenant_id: tenantId, question: item.question, priority: item.priority, source: 'operator' }).select('id').single();
    if (inserted.error && inserted.error.code !== '23505') throw new Error('Owner question save failed');
    if (inserted.error) continue;
    added++;
    // A failed translation is not fatal: it is retried when the question is sent.
    if (ai) try { await ensureTranslations(db, tenantId, { id: String((inserted.data as { id: string }).id), question: item.question }, ai); } catch { console.error('owner_question_translate_failed', { tenantId }); }
  }
  if (added) await ensureInterviewJob(db, tenantId);
  return { parsed: items.length, added };
}

/** Questions for required topics of the sector that have no active facts; closed when the topic gets facts. */
export async function syncGapQuestions(db: DatabaseClient, tenantId: string): Promise<number> {
  const tenant = await db.from('tenants').select('business_sector').eq('id', tenantId).maybeSingle();
  check(tenant.error, 'Tenant unavailable');
  const settings = await loadOwnerSettings(db, tenantId);
  const have = new Set((await activeFacts(db, tenantId)).map(f => f.topic));
  const existing = await db.from('owner_questions').select('id,topic,status').eq('tenant_id', tenantId).eq('source', 'gap');
  check(existing.error, 'Owner questions unavailable');
  let added = 0;
  for (const topic of requiredTopics(tenant.data?.business_sector as string | null)) {
    const row = (existing.data ?? []).find(r => r.topic === topic);
    if (have.has(topic)) { if (row && ['open', 'cabinet_only'].includes(String(row.status))) check((await db.from('owner_questions').update({ status: 'dropped' }).eq('id', row.id)).error, 'Owner question update failed'); continue; }
    if (row || !GAP_QUESTIONS[topic]) continue;
    const inserted = await db.from('owner_questions').insert({ tenant_id: tenantId, question: GAP_QUESTIONS[topic]![lang(settings)], topic, source: 'gap', priority: LAUNCH_TOPICS.includes(topic) ? 'launch' : 'normal' });
    if (inserted.error && inserted.error.code !== '23505') throw new Error('Owner question save failed');
    if (!inserted.error) added++;
  }
  return added;
}

/** Z22: the seven sector questions, once per business, after the launch questions (normal priority, queued later).
 * New businesses get them when onboarding completes; existing ones only through sector-maps-backfill --questions. */
export async function addSectorQuestions(db: DatabaseClient, tenantId: string): Promise<number> {
  const settings = await loadOwnerSettings(db, tenantId);
  const sector = await db.from('owner_questions').select('id').eq('tenant_id', tenantId).eq('source', 'sector_voice').limit(1);
  check(sector.error, 'Owner questions unavailable');
  if (sector.data?.length) return 0;
  const rows = SECTOR_QUESTIONS.map((q, i) => ({ tenant_id: tenantId, question: q[lang(settings)], topic: `sector-${i}`, source: 'sector_voice', priority: 'normal' }));
  check((await db.from('owner_questions').insert(rows)).error, 'Owner question save failed');
  return rows.length;
}

export async function ensureInterviewJob(db: DatabaseClient, tenantId: string, at = new Date()): Promise<void> {
  const active = await db.from('scheduled_jobs').select('id,scheduled_at').eq('tenant_id', tenantId).eq('job_type', 'owner_interview').in('status', ['pending', 'sending']).limit(1);
  check(active.error, 'Interview job unavailable');
  const current = active.data?.[0];
  if (current) {
    if (new Date(String(current.scheduled_at)) > at) check((await db.from('scheduled_jobs').update({ scheduled_at: at.toISOString() }).eq('id', current.id).eq('status', 'pending')).error, 'Interview job update failed');
  } else {
    const inserted = await db.from('scheduled_jobs').insert({ tenant_id: tenantId, job_type: 'owner_interview', payload: {}, status: 'pending', scheduled_at: at.toISOString() });
    if (inserted.error && inserted.error.code !== '23505') throw new Error('Interview job save failed');
  }
  scheduleWake(at);
}

/** Start of the owner's calendar day (tenant time zone). */
function dayStart(settings: OwnerSettings, now: Date): Date {
  const zone = intlTimeZone(settings.time_zone ?? 'Asia/Jerusalem');
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(now).map(p => [p.type, p.value]));
  const elapsed = (Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second)) * 1000 + now.getMilliseconds();
  return new Date(now.getTime() - elapsed);
}

/**
 * The job: sends the next question unless quiet hours, a client waits for the owner, a question is already
 * out, or today's limit is used (first day: owner_interview_first_batch, then owner_interview_daily_limit).
 * Returns when it should run again.
 */
export async function runOwnerInterview(db: DatabaseClient, tenantId: string, provider: WhatsAppProvider, now = new Date(), deps: { taskAI?: AIProvider } = {}): Promise<{ sent: string | null; next: Date | null }> {
  const settings = await loadOwnerSettings(db, tenantId), config = behavior(settings);
  const instance = await db.from('whatsapp_instances').select('session_name').eq('tenant_id', tenantId).maybeSingle();
  check(instance.error, 'Instance unavailable');
  if (!hasOwnerContact(settings) || !instance.data?.session_name) return { sent: null, next: null };
  if (isWithinQuietHours(settings, now)) return { sent: null, next: nextQuietHoursEnd(settings, now) ?? new Date(now.getTime() + 3_600_000) };
  const waiting = await db.from('escalations').select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId).in('status', ['queued', 'notifying', 'pending', 'reminding']);
  check(waiting.error, 'Escalations unavailable');
  if ((waiting.count ?? 0) > 0) return { sent: null, next: new Date(now.getTime() + 3_600_000) };
  const rows = await db.from('owner_questions').select('id,question,translations,priority,source,topic,status,postponed_count,next_at,sent_at,owner_message_ids,created_at').eq('tenant_id', tenantId).in('status', ['open', 'sent', 'answered']);
  check(rows.error, 'Owner questions unavailable');
  const all = (rows.data ?? []) as unknown as Array<OwnerQuestion & { created_at: string }>;
  const tomorrow = new Date(dayStart(settings, now).getTime() + DAY + 10 * 3_600_000);
  if (all.some(q => q.status === 'sent')) return { sent: null, next: tomorrow };
  const today = dayStart(settings, now);
  // Z11: the first day's questions are answered in the cabinet («Расскажите о бизнесе»), never in WhatsApp; after that
  // at most one message a day, carrying all of that day's questions (owner_interview_daily_limit).
  const firstAsked = all.map(q => q.created_at).sort()[0];
  if (!firstAsked || new Date(firstAsked) >= today) return { sent: null, next: tomorrow };
  if (all.some(q => q.sent_at && new Date(q.sent_at) >= today)) return { sent: null, next: tomorrow };
  const queue = all.filter(q => q.status === 'open' && (!q.next_at || new Date(q.next_at) <= now))
    .sort((a, b) => (a.priority === b.priority ? 0 : a.priority === 'launch' ? -1 : 1) || a.created_at.localeCompare(b.created_at));
  if (!queue.length) return { sent: null, next: null };
  const language = lang(settings);
  const picked: Array<{ q: OwnerQuestion & { created_at: string }; text: string }> = [];
  for (const q of queue) {
    if (picked.length >= config.owner_interview_daily_limit) break;
    let question = questionText(q, language);
    if (question === null) {
      // No text in the owner's language yet: translate now; until it succeeds the question waits — the owner never
      // gets it in another language.
      const base = deps.taskAI ?? createTaskAIProvider();
      if (base) try { question = questionText({ ...q, translations: await ensureTranslations(db, tenantId, q, meterAI(db, tenantId, base, { purpose: 'owner_interview', billable_message: false })!, now) }, language); }
      catch { console.error('owner_question_translate_failed', { tenantId }); }
    }
    if (question !== null) picked.push({ q, text: question });
  }
  // Over the limit or failed: try again in an hour, never in another language.
  if (!picked.length) return { sent: null, next: new Date(now.getTime() + 3_600_000) };
  const text = picked.length === 1 ? renderText(settings, 'owner.interview_question', language, { question: picked[0]!.text, left: queue.length })
    : renderText(settings, 'owner.interview_bundle', language, { questions: picked.map((p, i) => `${i + 1}. ${p.text}`).join('\n') });
  // Z10: interview questions go to the «Нужен ответ» group.
  const destination = await ownerChat(db, provider, tenantId, instance.data.session_name, settings, 'needs_answer');
  if (!ownerChatAllowed(destination)) return { sent: null, next: null };
  const out = await enqueueMessage(db, tenantId, provider, { session: instance.data.session_name, chatId: destination, text }, { kind: 'owner_notice', dedupeKey: `interview:${today.toISOString().slice(0, 10)}:${picked.map(p => p.q.id).join(',')}` });
  if (!out.id) throw new Error('Interview question not delivered');
  for (const [i, p] of picked.entries())
    check((await db.from('owner_questions').update({ status: 'sent', sent_at: now.toISOString(), bundle_position: picked.length > 1 ? i + 1 : null, owner_message_ids: [...p.q.owner_message_ids, out.id] }).eq('id', p.q.id)).error, 'Owner question update failed');
  return { sent: picked[0]!.q.id, next: tomorrow };
}

const normalize = (text: string) => text.trim().toLowerCase().replace(/[.!…]+$/g, '').replace(/ё/g, 'е');
export const isPostpone = (text: string) => INTERVIEW_POSTPONE_WORDS.includes(normalize(text));

/** Which question an owner message answers: by quote, else the only question out when no client waits. */
/** Z11: «2. ответ» / «2) ответ» / «2 — ответ» — the number of a bundled question and the answer without it. */
export function bundleAnswer(text: string): { position: number | null; answer: string } {
  const m = /^\s*(\d{1,2})\s*[.)\-—–:]\s*/.exec(text);
  return m ? { position: Number(m[1]), answer: text.slice(m[0].length) } : { position: null, answer: text };
}
export async function questionForReply(db: DatabaseClient, tenantId: string, quoted: string | null, text = ''): Promise<OwnerQuestion | null> {
  const select = 'id,question,priority,source,topic,status,postponed_count,next_at,sent_at,owner_message_ids,bundle_position';
  if (quoted) {
    const keys = [replyId(quoted), quoted, ...await outboundIdsForProviderId(db, tenantId, quoted)];
    for (const key of keys) {
      const r = await db.from('owner_questions').select(select).eq('tenant_id', tenantId).contains('owner_message_ids', [key]).order('bundle_position', { ascending: true });
      check(r.error, 'Owner questions unavailable');
      const rows = (r.data ?? []) as unknown as Array<OwnerQuestion & { bundle_position: number | null }>;
      if (!rows.length) continue;
      if (rows.length === 1) return rows[0]!;
      // A bundle: the number at the start picks the question; without it — the first still waiting.
      const { position } = bundleAnswer(text);
      return rows.find(q => q.bundle_position === position) ?? rows.find(q => q.status === 'sent') ?? rows[0]!;
    }
    return null;
  }
  const sent = await db.from('owner_questions').select(select).eq('tenant_id', tenantId).eq('status', 'sent');
  check(sent.error, 'Owner questions unavailable');
  const waiting = await db.from('escalations').select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId).in('status', ['pending', 'reminding']);
  check(waiting.error, 'Escalations unavailable');
  return (sent.data ?? []).length === 1 && (waiting.count ?? 0) === 0 ? sent.data![0] as unknown as OwnerQuestion : null;
}

export interface AnswerDeps { taskAI?: AIProvider | null; embedder?: EmbeddingProvider | null }
/**
 * An answer (WhatsApp text/voice or the cabinet): postpone words put the question off (twice → cabinet only);
 * otherwise the answer becomes owner facts (extraction, or the answer itself when nothing is extracted).
 */
export async function answerOwnerQuestion(db: DatabaseClient, tenantId: string, question: OwnerQuestion, answer: string, via: 'whatsapp' | 'cabinet', deps: AnswerDeps = {}, now = new Date()):
  Promise<{ status: 'postponed' | 'cabinet_only' | 'answered' | 'failed'; facts: string[]; rules?: string[] }> {
  const settings = await loadOwnerSettings(db, tenantId), config = behavior(settings);
  if (isPostpone(answer)) {
    const count = question.postponed_count + 1;
    const status = count >= 2 ? 'cabinet_only' : 'open';
    check((await db.from('owner_questions').update({ status, postponed_count: count, next_at: new Date(dayStart(settings, now).getTime() + DAY).toISOString() }).eq('id', question.id)).error, 'Owner question update failed');
    return { status: status === 'open' ? 'postponed' : 'cabinet_only', facts: [] };
  }
  const taskAI = meterAI(db, tenantId, deps.taskAI === undefined ? createTaskAIProvider() : deps.taskAI, { purpose: 'owner_interview', billable_message: false });
  // Z22: an answer to a sector question becomes up to SECTOR_ANSWER_MAX_RULES rules, saved at once. They could not be
  // saved (no model, a failure) — the question stays open and nothing else is written: the owner is told to try later.
  // The service limit first: when it is spent, no model call at all.
  const reservation = await reserveKnowledgeIndex(tenantId, config.knowledge_indexing_hourly_limit, config.knowledge_indexing_daily_limit, now);
  let rules: string[] = [];
  if (question.source === 'sector_voice') {
    try { if (!taskAI || !reservation.allowed) throw new Error('no model'); rules = await saveSectorRules(db, tenantId, settings, taskAI, answer); }
    catch { console.warn('sector_rules_failed', { tenantId }); return { status: 'failed', facts: [] }; }
  }
  const title = `${via === 'whatsapp' ? 'Ответ владельца в WhatsApp' : 'Ответ владельца в кабинете'}, ${now.toISOString().slice(0, 10)}`;
  const text = `Вопрос: ${question.question}\nОтвет: ${answer.trim()}`.slice(0, 20_000);
  const source = await db.from('knowledge_sources').insert({ tenant_id: tenantId, kind: 'owner_answer', title, original_text: text, status: 'ready' }).select('id').single();
  check(source.error || !source.data, 'Knowledge source save failed');
  const sourceId = String(source.data!.id);
  let facts: string[] = [];
  const embedder = deps.embedder === undefined ? createEmbeddingProvider() : deps.embedder;
  if (taskAI && reservation.allowed) {
    try {
      const existing = (await activeFacts(db, tenantId)).map(f => ({ id: f.id, topic: f.topic, text: f.text }));
      const extraction = await extractFacts(taskAI, text, existing, config.extraction_chunk_chars, title);
      // The question line is not the owner's statement: only facts quoting the answer are kept.
      extraction.facts = extraction.facts.filter(f => quoteInSource(f.quote, answer));
      await saveExtraction(db, tenantId, sourceId, extraction, { status: 'active', createdBy: 'owner', embedder, duplicateThreshold: config.fact_duplicate_threshold });
      facts = extraction.facts.map(f => f.text);
    } catch { console.warn('owner_interview_extraction_failed', { tenantId }); }
  }
  if (question.source === 'sector_voice') {
    check((await db.from('owner_questions').update({ status: 'answered', answered_at: now.toISOString(), answer_source_id: sourceId }).eq('id', question.id)).error, 'Owner question update failed');
    return { status: 'answered', facts, rules };
  }
  if (!facts.length) facts = [(await addOwnerFact(db, tenantId, question.topic ?? 'other', answer.trim().slice(0, 500), embedder, { kind: 'owner_answer', title })).text];
  check((await db.from('owner_questions').update({ status: 'answered', answered_at: now.toISOString(), answer_source_id: sourceId }).eq('id', question.id)).error, 'Owner question update failed');
  return { status: 'answered', facts };
}

/** The model turns a sector answer into rules; each is saved through the same confirm as an owner's rule. */
export async function saveSectorRules(db: DatabaseClient, tenantId: string, settings: OwnerSettings, ai: AIProvider, answer: string): Promise<string[]> {
  const { sectorPrompt, parseJsonObject } = await import('./sector-map.service.js');
  const raw = (await ai.generateReply({ systemPrompt: await sectorPrompt('answer-rules'), userMessage: answer.slice(0, 4000), generation: { maxOutputTokens: 1024 } })).text;
  const list = parseJsonObject(raw)?.rules;
  const rules = (Array.isArray(list) ? list : []).filter((r): r is string => typeof r === 'string' && r.trim().length > 0 && r.length <= SECTOR_ANSWER_RULE_CHARS && !/[<>{}\[\]]/.test(r))
    .map(r => r.trim()).slice(0, SECTOR_ANSWER_MAX_RULES);
  const saved: string[] = [];
  for (const rule of rules) {
    const p = await insertProposal(db, tenantId, { action: 'add', status: 'pending', source: 'whatsapp', rule_text: rule });
    try { await confirmProposal(db, tenantId, settings, p, null); saved.push(rule); }
    catch (error) {
      // The rules are full: stop, what is saved stays. Any other failure (a database error) is not «answered».
      if ((error as { details?: { code?: string } })?.details?.code === 'rules_full' || String((error as Error)?.message).includes('rules_full')) break;
      throw error;
    }
  }
  // The model gave rules but none could be saved: the answer is not recorded, the question stays open.
  if (rules.length && !saved.length) throw new Error('Sector rules not saved');
  return saved;
}

/**
 * Owner channel hook (before the "reply with a quote" hint): an answer to an interview question.
 * Returns true when the message was taken as such.
 */
export async function handleInterviewReply(db: DatabaseClient, provider: WhatsAppProvider, tenantId: string, session: string, from: string, text: string, quoted: string | null, settings: OwnerSettings, replyChat?: string, deps: AnswerDeps = {}, now = new Date()): Promise<boolean> {
  if (!isBusinessOwner(from, settings)) return false;
  const question = await questionForReply(db, tenantId, quoted, text);
  if (!question || !text.trim()) return false;
  const answer = quoted && (question as { bundle_position?: number | null }).bundle_position ? bundleAnswer(text).answer : text;
  const result = await answerOwnerQuestion(db, tenantId, question, answer.trim() || text, 'whatsapp', deps, now);
  const language = lang(settings);
  const reply = result.rules?.length ? renderText(settings, 'owner.sector_rules_saved', language, { rules: result.rules.join('; ').slice(0, 900) })
    : result.status === 'answered' && !result.facts.length ? renderText(settings, 'owner.interview_recorded', language, { facts: answer.trim().slice(0, 300) })
    : result.status === 'answered' ? renderText(settings, 'owner.interview_recorded', language, { facts: result.facts.join('; ').slice(0, 900) })
    : result.status === 'failed' ? renderText(settings, 'owner.interview_save_failed', language) : renderText(settings, 'owner.interview_postponed', language);
  const out = await enqueueMessage(db, tenantId, provider, { session, chatId: replyChat ?? from, text: reply }, { kind: 'owner_notice', dedupeKey: `interview-reply:${question.id}:${now.getTime()}` });
  // A correction may quote "Записала": it points at the same question.
  if (out.id && result.status === 'answered') check((await db.from('owner_questions').update({ owner_message_ids: [...question.owner_message_ids, out.id] }).eq('id', question.id)).error, 'Owner question update failed');
  await ensureInterviewJob(db, tenantId, now);
  return true;
}

/** Cards in the cabinet: open, sent and cabinet-only questions. */
export async function ownerQuestionCards(db: DatabaseClient, tenantId: string) {
  const r = await db.from('owner_questions').select('id,question,translations,priority,source,topic,status,postponed_count').eq('tenant_id', tenantId).in('status', ['open', 'sent', 'cabinet_only']).order('created_at', { ascending: true });
  check(r.error, 'Owner questions unavailable');
  const language = lang(await loadOwnerSettings(db, tenantId));
  // The cabinet never calls the model: a question without a text in the owner's language shows its original until translated.
  return (r.data ?? []).map(({ translations, ...q }) => ({ ...q, question: questionText({ ...q, translations } as never, language) ?? String(q.question) })).sort((a, b) => (a.priority === b.priority ? 0 : a.priority === 'launch' ? -1 : 1));
}
