import type { DatabaseClient } from '../db/supabase.js';
import type { AIProvider } from '../providers/ai/ai-provider.interface.js';
import type { WhatsAppProvider } from '../providers/whatsapp/whatsapp-provider.interface.js';
import { behavior } from './runtime-settings.service.js';
import { hasOwnerContact, loadOwnerSettings, type OwnerSettings } from './owner-settings.service.js';
import { isWithinQuietHours } from './escalation.service.js';
import { renderText, languageOf } from './templates.service.js';
import { activeFacts, factsMarkdown } from './business-facts.service.js';
import { meterAI } from './metered-providers.js';
import { createAIProvider } from '../providers/ai/index.js';
import { enqueueMessage } from '../workers/outbound-queue.js';
import { formatPhone } from '../utils/whatsapp-id.js';
import { allowedRecipient } from '../utils/incoming-policy.js';
import { zonedDateTimeFormat } from '../utils/time-zone.js';
import { DEFAULT_TIME_ZONE } from '../config/time-zones.js';
import { DAILY_REVIEW_PROMPT } from '../config/instructions.js';

/**
 * Z12 (as chef-bot dailyReport.js): at daily_report_time of the tenant, about yesterday — one line per client
 * (✅ request / ❌ lost + reason / 💬 in progress / ℹ️ info) under the counts, to the «Отчёты» group. No dialogs — nothing
 * is sent. The same model call (one per tenant) finds doubtful replies for the operator (quality_findings).
 */
/** A claim older than this is free again (a crashed or failed attempt); attempts per tenant and day. */
export const DAILY_REPORT_LEASE_MS = 30 * 60_000, DAILY_REPORT_MAX_ATTEMPTS = 3, QUALITY_REPORT_MAX_ATTEMPTS = 3;
const check = (error: unknown) => { if (error) throw new Error('Daily report persistence failed'); };
const OUTCOMES = ['request', 'lost', 'in_progress', 'info_only'] as const;
type Outcome = (typeof OUTCOMES)[number];
const ICONS: Record<Outcome, string> = { request: '✅', lost: '❌', in_progress: '💬', info_only: 'ℹ️' };
const REASONS = ['price', 'date', 'missing', 'silent', 'other'] as const;
const LANGUAGE_NAMES: Record<string, string> = { he: 'иврит', ru: 'русский', en: 'английский' };
const FINDING_KINDS = ['price_not_in_facts', 'term_not_in_facts', 'promise_for_owner', 'contradicts_facts', 'sector_map_conflict', 'other'];
export const QUALITIES = ['good', 'weak', 'bad'] as const;
export const ISSUES = ['dead_end_after_reply', 'not_answered', 'repeated', 'bureaucratic', 'own_opinion', 'other'] as const;
export type Issue = (typeof ISSUES)[number];
export interface ReviewedDialog { id: string; summary: string; outcome: Outcome; reason: (typeof REASONS)[number] | null; followup: boolean; topic: string | null;
  /** Z23: how the assistant talked (null — the model did not say); the main issue and texts only for weak/bad. */
  quality: (typeof QUALITIES)[number] | null; issue: Issue | null; turn_excerpt: string | null; client_text: string | null; stop_reply: string | null }
export interface Finding { id: string; kind: string; reply_excerpt: string; note: string }

const localParts = (now: Date, zone: string) => Object.fromEntries(zonedDateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }, zone)
  .formatToParts(now).map(p => [p.type, p.value])) as Record<string, string>;
export const localDay = (at: Date, zone: string) => { const p = localParts(at, zone); return `${p.year}-${p.month}-${p.day}`; };
/** The local day before `now` and whether the report time has come (HH:MM of the tenant). */
export function reportDue(settings: OwnerSettings, now: Date): { reportDate: string } | null {
  const config = behavior(settings), zone = settings.time_zone ?? DEFAULT_TIME_ZONE, p = localParts(now, zone);
  if (!config.daily_report_enabled || `${p.hour}:${p.minute}` < String(config.daily_report_time)) return null;
  const yesterday = new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day) - 1));
  return { reportDate: yesterday.toISOString().slice(0, 10) };
}

/**
 * The review answer: every dialog id once (unknown ids dropped), findings of known dialogs. It is usable (ok) only when
 * every dialog got a valid outcome — an empty or partial review is not the day's result and is tried again.
 */
export function parseReview(raw: string, ids: string[]): { ok: boolean; dialogs: ReviewedDialog[]; findings: Finding[] } {
  let value: Record<string, unknown> = {}, ok = false;
  try { const parsed: unknown = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray((parsed as Record<string, unknown>).dialogs)) { value = parsed as Record<string, unknown>; ok = true; } } catch { /* not ok: the report is not sent */ }
  const list = (key: string) => Array.isArray(value[key]) ? (value[key] as unknown[]).filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : [];
  const byId = new Map(list('dialogs').map(d => [String(d.id), d]));
  const dialogs = ids.map(id => {
    const d = byId.get(id) ?? {};
    const outcome = OUTCOMES.includes(d.outcome as Outcome) ? d.outcome as Outcome : 'info_only';
    const reason = outcome === 'lost' ? (REASONS.includes(d.reason as never) ? d.reason as ReviewedDialog['reason'] : 'other') : null;
    // Z22: a follow-up candidate only for an unfinished dialog with a short clean topic (≤ 6 words).
    const topic = typeof d.topic === 'string' ? d.topic.replace(/[<>{}\[\]]/g, '').trim() : '';
    const followup = outcome === 'in_progress' && d.followup === true && !!topic && topic.length <= 80 && topic.split(/\s+/).length <= 6;
    const quality = QUALITIES.includes(d.quality as never) ? d.quality as ReviewedDialog['quality'] : null;
    const poor = quality === 'weak' || quality === 'bad';
    const text = (v: unknown, max: number) => poor && typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
    return { id, summary: typeof d.summary === 'string' ? d.summary.replace(/[<>{}]/g, '').slice(0, 120) : '—', outcome, reason, followup, topic: followup ? topic : null,
      quality, issue: poor ? (ISSUES.includes(d.issue as never) ? d.issue as Issue : 'other') : null,
      turn_excerpt: text(d.turn_excerpt, 200), client_text: text(d.client_text, 1000), stop_reply: text(d.stop_reply, 1000) };
  });
  // Z23: a dialog without a valid quality is an incomplete review — retried, not saved as the day's result.
  ok = ok && ids.length > 0 && ids.every(id => OUTCOMES.includes(byId.get(id)?.outcome as Outcome) && QUALITIES.includes(byId.get(id)?.quality as never));
  const known = new Set(ids);
  const findings = list('findings').filter(f => known.has(String(f.id))).slice(0, 20).map(f => ({ id: String(f.id), kind: FINDING_KINDS.includes(String(f.kind)) ? String(f.kind) : 'other',
    reply_excerpt: typeof f.reply_excerpt === 'string' ? f.reply_excerpt.slice(0, 500) : '', note: typeof f.note === 'string' ? f.note.slice(0, 500) : '' }));
  return { ok, dialogs, findings };
}

/** Ending letters a name loses or changes when declined (Анна → Анне, Анну; Ира → Иры; Юрий → Юрия; Коэн → Коэна). */
const NAME_ENDING = /[аяоеёыиийьуюэ]+$/iu;
const HEBREW_PREFIX = '(?:[והבלמשכ]{1,2}(?=[\\p{L}]))?';
/**
 * Z12 review: what reaches the operator carries no client data — phones, e-mails, links and the client's names are cut,
 * a name in any case form too: the stem of each part (at least 2 letters, short names too) with up to 3 letters of
 * ending, as a whole word or after Hebrew prefix letters (לדנה, ודנה, שדנה).
 */
export function withoutPersonalData(text: string, names: string[]): string {
  let out = text.replace(/[^\s,;:«»()]+@[^\s,;:«»()]+\.[^\s,;:«»()]+/g, '…').replace(/https?:\/\/[^\s,;«»()]+/g, '…').replace(/\+?\d[\d\s().-]{6,}\d/g, '…');
  const stems = names.flatMap(n => n.split(/[\s-]+/)).map(n => n.trim()).filter(n => n.length >= 2)
    .map(n => { const stem = n.replace(NAME_ENDING, ''); return stem.length >= 2 ? stem : n; })
    // A fleeting vowel drops when declined: Павел → Павлу, Лев → Льва, Пётр → Петра (ё and е are one letter here).
    .flatMap(stem => { const m = /^(.+)[еёо]([^аяоеёыиийьуюэ\s])$/iu.exec(stem); return m ? [stem, m[1]! + m[2]!, m[1]! + 'ь' + m[2]!] : [stem]; })
    .filter(stem => stem.length >= 2).sort((a, b) => b.length - a.length);
  const pattern = (stem: string) => stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[её]/giu, '[её]');
  for (const stem of stems)
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{M}])${HEBREW_PREFIX}${pattern(stem)}[\\p{L}\\p{M}]{0,3}(?![\\p{L}\\p{M}])`, 'giu'), '…');
  // A full name cut part by part is one gap.
  return out.replace(/…(?:[ \t]+…)+/g, '…');
}

/** One tenant: claims the day (one report per day even after a restart), reviews, sends, keeps the findings. */
export async function runTenantDailyReport(db: DatabaseClient, tenantId: string, session: string, provider: WhatsAppProvider, now = new Date(), ai?: AIProvider | null): Promise<'sent' | 'empty' | 'skipped' | 'retry'> {
  const settings = await loadOwnerSettings(db, tenantId), config = behavior(settings), zone = settings.time_zone ?? DEFAULT_TIME_ZONE;
  const due = reportDue(settings, now);
  if (!due || isWithinQuietHours(settings, now) || !hasOwnerContact(settings)) return 'skipped';
  // The day is claimed as a lease (one report per day even after a restart); a failed or crashed attempt is tried again
  // after the lease, at most DAILY_REPORT_MAX_ATTEMPTS times, then marked failed.
  const claimed = await db.from('owner_daily_reports').insert({ tenant_id: tenantId, report_date: due.reportDate, claimed_at: now.toISOString() }).select('tenant_id');
  let attempt = 1;
  if (claimed.error?.code === '23505') {
    const row = await db.from('owner_daily_reports').select('attempts,claimed_at,sent_at,failed_at').eq('tenant_id', tenantId).eq('report_date', due.reportDate).maybeSingle();check(row.error);
    if (!row.data || row.data.sent_at || row.data.failed_at || new Date(String(row.data.claimed_at)).getTime() > now.getTime() - DAILY_REPORT_LEASE_MS) return 'skipped';
    attempt = Number(row.data.attempts) + 1;
    if (attempt > DAILY_REPORT_MAX_ATTEMPTS) { check((await db.from('owner_daily_reports').update({ failed_at: now.toISOString() }).eq('tenant_id', tenantId).eq('report_date', due.reportDate).is('sent_at', null)).error); console.error('daily_report_gave_up', { tenantId }); return 'skipped'; }
    const taken = await db.from('owner_daily_reports').update({ attempts: attempt, claimed_at: now.toISOString() }).eq('tenant_id', tenantId).eq('report_date', due.reportDate).eq('claimed_at', String(row.data.claimed_at)).is('sent_at', null).select('tenant_id');check(taken.error);
    if (!taken.data?.length) return 'skipped';
  } else check(claimed.error);
  const done = (values: Record<string, unknown>) => db.from('owner_daily_reports').update(values).eq('tenant_id', tenantId).eq('report_date', due.reportDate);
  try {
  // Messages of the report day (two days back covers any zone), grouped by dialog.
  const rows = await db.from('messages').select('conversation_id,from_me,body,created_at').eq('tenant_id', tenantId)
    .gte('created_at', new Date(now.getTime() - 72 * 3_600_000).toISOString()).order('created_at', { ascending: true }).limit(5000);check(rows.error);
  const dialogs = new Map<string, Array<{ fromMe: boolean; text: string; at: string }>>();
  for (const row of rows.data ?? []) {
    if (typeof row.body !== 'string' || !row.body.trim() || localDay(new Date(String(row.created_at)), zone) !== due.reportDate) continue;
    const list = dialogs.get(String(row.conversation_id)) ?? [];
    list.push({ fromMe: row.from_me === true, text: row.body.slice(0, 600), at: String(row.created_at) });
    dialogs.set(String(row.conversation_id), list);
  }
  // A dialog is a client's: at least one message from the client that day.
  const ids = [...dialogs.entries()].filter(([, list]) => list.some(m => !m.fromMe)).map(([id]) => id).slice(0, config.daily_report_max_dialogs);
  // Z15: replies stopped («стоп») — a line in the report; without dialogs the line alone still goes.
  const pausedLine = settings.auto_replies_paused ? renderText(settings, 'owner.paused_line', config.owner_language) : '';
  if (!ids.length) {
    if (pausedLine) {
      const { ownerChat, ownerChatAllowed } = await import('./owner-channels.service.js');
      const to = await ownerChat(db, provider, tenantId, session, settings, 'reports');
      if (!ownerChatAllowed(to)) { console.warn('daily_report_channel_unavailable', { tenantId }); return 'retry'; }
      await enqueueMessage(db, tenantId, provider, { session, chatId: to, text: `${pausedLine}\n\n${await helpLine(db, tenantId, settings)}` }, { kind: 'summary', dedupeKey: `daily-report:${tenantId}:${due.reportDate}` });
    }
    check((await done({ conversations: 0, sent_at: now.toISOString() })).error); return 'empty';
  }
  const facts = factsMarkdown(await activeFacts(db, tenantId), null);
  const { activeInstructionFor } = await import('./instructions.service.js');
  const map = await activeInstructionFor(db, tenantId, 'general').catch(() => null);
  // The map conflict check sees the owner's rules too: a map rule may disagree with them, not only with the facts.
  const { activeRules, rulesBlock } = await import('./owner-rules.service.js');
  const ownerRules = map?.source === 'sector' ? rulesBlock(await activeRules(db, tenantId)) : null;
  const mapBlock = map?.source === 'sector' ? `\n\nКАРТА СФЕРЫ:\n${map.text}${ownerRules ? `\n\nПРАВИЛА ВЛАДЕЛЬЦА:\n${ownerRules}` : ''}` : '';
  // Z23: a dialog that began before the report day is a continuation, not a first reply; a long dialog keeps its opening
  // (the client's first message and the reply to it) so the sample the model quotes is really there.
  // The conversation's own start counts too: older messages may already be gone by message_retention_days.
  const started = await db.from('conversations').select('id,created_at').eq('tenant_id', tenantId).in('id', ids);check(started.error);
  const continued = new Set<string>((started.data ?? []).filter(c => localDay(new Date(String(c.created_at)), zone) < due.reportDate).map(c => String(c.id)));
  for (const id of ids.filter(i => !continued.has(i))) {
    const earlier = await db.from('messages').select('id').eq('tenant_id', tenantId).eq('conversation_id', id).lt('created_at', dialogs.get(id)![0]!.at).limit(1);check(earlier.error);
    if (earlier.data?.length) continued.add(id);
  }
  const line = (m: { fromMe: boolean; text: string }) => `${m.fromMe ? 'Ассистент' : 'Клиент'}: ${m.text}`;
  const shown = (list: Array<{ fromMe: boolean; text: string }>) => {
    const limit = config.daily_report_dialog_messages;
    if (list.length <= limit) return list.map(line).join('\n');
    const head = limit >= 3 ? list.slice(0, 2) : [];
    return [...head.map(line), '…', ...list.slice(-(limit - head.length)).map(line)].join('\n');
  };
  const transcript = ids.map(id => `--- id: ${id}${continued.has(id) ? ' (продолжение беседы прошлых дней)' : ''}\n${shown(dialogs.get(id)!)}`).join('\n\n');
  const model = ai === undefined ? meterAI(db, tenantId, createAIProvider(), { purpose: 'daily_review' }) : ai;
  let raw = '';
  try { raw = model ? (await model.generateReply({ systemPrompt: DAILY_REVIEW_PROMPT.replace('{language}', LANGUAGE_NAMES[config.owner_language] ?? config.owner_language), userMessage: `ФАКТЫ:\n${facts || '(нет)'}${mapBlock}\n\nДИАЛОГИ:\n${transcript}`, generation: { maxOutputTokens: 8192 } })).text : ''; }
  catch { console.warn('daily_review_unavailable', { tenantId, attempt }); }
  const review = parseReview(raw, ids);
  // No model or no usable answer: nothing is sent as if it were the day's result — the next hour tries again.
  if (!review.ok) { console.warn('daily_review_invalid', { tenantId, attempt }); return 'retry'; }
  // Names for the owner (their own clients): the name the client gave, else the WhatsApp name, else the phone.
  const conversations = await db.from('conversations').select('id,client_id').eq('tenant_id', tenantId).in('id', ids);check(conversations.error);
  const clientIds = (conversations.data ?? []).map(c => String(c.client_id));
  const clients = clientIds.length ? await db.from('clients').select('id,preferred_name,name,phone').eq('tenant_id', tenantId).in('id', clientIds) : { data: [], error: null };check(clients.error);
  const clientOf = new Map((conversations.data ?? []).map(c => [String(c.id), (clients.data ?? []).find(x => String(x.id) === String(c.client_id))]));
  const language = config.owner_language;
  const counts = { request: 0, lost: 0, in_progress: 0, info_only: 0 };
  const lines = review.dialogs.map(d => {
    counts[d.outcome]++;
    const c = clientOf.get(d.id);
    const name = String(c?.preferred_name || c?.name || formatPhone(c?.phone) || '—');
    const reason = d.reason ? ` (${renderText(settings, `owner.daily_reason_${d.reason}`, language)})` : '';
    return renderText(settings, 'owner.daily_report_line', language, { icon: ICONS[d.outcome], name, summary: d.summary, reason });
  });
  const date = zonedDateTimeFormat('ru', { day: '2-digit', month: '2-digit', year: 'numeric' }, 'UTC').format(new Date(`${due.reportDate}T12:00:00Z`));
  const { followupReportLine, planFollowups } = await import('./followup.service.js');
  const followupLine = await followupReportLine(db, tenantId, settings, due.reportDate, zone);
  const text = renderText(settings, 'owner.daily_report', language, { date, total: String(ids.length), request: String(counts.request), in_progress: String(counts.in_progress), lost: String(counts.lost), info: String(counts.info_only), lines: lines.join('\n') + (followupLine ? `\n\n${followupLine}` : '') });
  const { ownerChat, ownerChatAllowed } = await import('./owner-channels.service.js');
  const to = await ownerChat(db, provider, tenantId, session, settings, 'reports');
  if (!ownerChatAllowed(to)) { console.warn('daily_report_channel_unavailable', { tenantId }); return 'retry'; }
  await enqueueMessage(db, tenantId, provider, { session, chatId: to, text: `${pausedLine ? `${pausedLine}\n\n` : ''}${text}\n\n${await helpLine(db, tenantId, settings)}` }, { kind: 'summary', dedupeKey: `daily-report:${tenantId}:${due.reportDate}` });
  // The operator's findings without client data: phones, e-mails, links and the names of that dialog's client are cut.
  const namesOf = (id: string) => { const c = clientOf.get(id); return [c?.preferred_name, c?.name].filter((n): n is string => typeof n === 'string' && !!n.trim()); };
  if (review.findings.length) check((await db.from('quality_findings').insert(review.findings.map(f => ({ tenant_id: tenantId, conversation_id: f.id, report_date: due.reportDate, kind: f.kind,
    reply_excerpt: withoutPersonalData(f.reply_excerpt, namesOf(f.id)) || null, note: withoutPersonalData(f.note, namesOf(f.id)) || null })))).error);
  // Z23: the quality of each dialog goes with the day's result (counted by code for the operator's weekly summary); the
  // two replies of a weak/bad dialog are kept apart for quality_samples_retention_days. The owner's report does not change.
  const meta = (id: string) => { const list = dialogs.get(id)!, first = list.find(m => !m.fromMe)?.text ?? '';
    const lang = first.trim() ? languageOf(first) : null; return { client_turns: list.filter(m => !m.fromMe).length, new_dialog: !continued.has(id), language: ['he', 'ru', 'en'].includes(String(lang)) ? lang : null }; };
  const clean = (v: string | null, id: string) => v ? withoutPersonalData(v, namesOf(id)) || null : null;
  const samples = review.dialogs.filter(d => d.quality === 'weak' || d.quality === 'bad').map(d => ({ tenant_id: tenantId, conversation_id: d.id, report_date: due.reportDate,
    language: meta(d.id).language, quality: d.quality, issue: d.issue ?? 'other', client_text: clean(d.client_text, d.id), reply_text: clean(d.stop_reply, d.id) }));
  for (const sample of samples) check((await db.from('dialog_quality_samples').upsert(sample, { onConflict: 'conversation_id,report_date' })).error);
  check((await done({ conversations: ids.length, sent_at: new Date().toISOString(), dialogs: review.dialogs.map(d => ({ id: d.id, outcome: d.outcome, reason: d.reason, summary: d.summary, followup: d.followup, topic: d.topic,
    quality: d.quality, issue: d.issue, turn_excerpt: clean(d.turn_excerpt, d.id), ...meta(d.id) })) })).error);
  try { await planFollowups(db, tenantId, settings, review.dialogs.filter(d => d.followup), now); } catch { console.warn('followup_plan_failed', { tenantId }); }
  return 'sent';
  } catch (error) { console.error('daily_report_attempt_failed', { tenantId, attempt }); throw error; }
}

/** Z16: the report's last line — where to ask for help. */
async function helpLine(db: DatabaseClient, tenantId: string, settings: OwnerSettings): Promise<string> {
  const { channelName } = await import('./owner-channels.service.js');
  return renderText(settings, 'owner.daily_report_help', behavior(settings).owner_language, { group: await channelName(db, tenantId, settings, 'needs_answer') });
}

async function systemValue(db: DatabaseClient, key: string): Promise<string> {
  const row = await db.from('system_config').select('value').eq('key', key).maybeSingle();check(row.error);
  return typeof row.data?.value === 'string' ? row.data.value.trim() : '';
}
/** The operator's message: unreported findings of all tenants, at most one a day; no number or session — table only. */
export async function runPlatformQualityReport(db: DatabaseClient, provider: WhatsAppProvider, now = new Date()): Promise<boolean> {
  const number = (await systemValue(db, 'platform_report_number')).replace(/\D/g, ''), tenant = await systemValue(db, 'platform_report_tenant');
  if (!number || !tenant) return false;
  // At most one message per operator's day (in the platform tenant's zone). Each finding is bound to the message it goes
  // in (report_key = the message's dedupe key) BEFORE the message is created, so there is no moment when a message
  // exists without its findings; a crash between the two leaves bound findings and no message — the next run binds
  // the open findings again under the same key and creates it. A finding is marked reported only once that very message
  // is confirmed sent — never by time or count, so a finding that was not in it is never marked. A message still in the queue — wait; failed, cancelled or
  // expired — its findings stay open and go in a new attempt (at most QUALITY_REPORT_MAX_ATTEMPTS a day).
  const settings = await loadOwnerSettings(db, tenant), today = localDay(now, settings.time_zone ?? DEFAULT_TIME_ZONE);
  const base = `quality-report:${today}`;
  const attempts = await db.from('outbound_messages').select('dedupe_key,status').eq('tenant_id', tenant).like('dedupe_key', `${base}%`).order('created_at', { ascending: true });check(attempts.error);
  const delivered = (attempts.data ?? []).find(m => m.status === 'sent');
  if (delivered) {
    check((await db.from('quality_findings').update({ reported_at: now.toISOString() }).eq('report_key', String(delivered.dedupe_key)).is('reported_at', null)).error);
    return false;
  }
  if ((attempts.data ?? []).some(m => m.status === 'pending' || m.status === 'sending') || (attempts.data?.length ?? 0) >= QUALITY_REPORT_MAX_ATTEMPTS) return false;
  const key = attempts.data?.length ? `${base}:${attempts.data.length}` : base;
  const recent = await db.from('quality_findings').select('reported_at').gte('reported_at', new Date(now.getTime() - 48 * 3_600_000).toISOString()).limit(500);check(recent.error);
  if ((recent.data ?? []).some(f => localDay(new Date(String(f.reported_at)), settings.time_zone ?? DEFAULT_TIME_ZONE) === today)) return false;
  const open = await db.from('quality_findings').select('id,tenant_id,kind,reply_excerpt,note,report_date').is('reported_at', null).order('created_at', { ascending: true }).limit(50);check(open.error);
  if (!open.data?.length) return false;
  const instance = await db.from('whatsapp_instances').select('session_name').eq('tenant_id', tenant).maybeSingle();check(instance.error);
  const chatId = `${number}@c.us`;
  if (!instance.data?.session_name || !allowedRecipient(chatId)) return false;
  const tenantIds = [...new Set(open.data.map(f => String(f.tenant_id)))];
  const tenants = await db.from('tenants').select('id,name').in('id', tenantIds);check(tenants.error);
  const nameOf = new Map((tenants.data ?? []).map(t => [String(t.id), String(t.name ?? '')]));
  const lines = open.data.map(f => `• ${nameOf.get(String(f.tenant_id)) || '—'} — ${f.kind}: «${withoutPersonalData(String(f.reply_excerpt ?? ''), []).slice(0, 200)}»${f.note ? ` (${withoutPersonalData(String(f.note), []).slice(0, 200)})` : ''}`);
  const date = String(open.data.at(-1)!.report_date instanceof Date ? (open.data.at(-1)!.report_date as Date).toISOString() : open.data.at(-1)!.report_date).slice(0, 10);
  const text = renderText(settings, 'operator.quality_report', 'ru', { date, count: String(open.data.length), lines: lines.join('\n') });
  check((await db.from('quality_findings').update({ report_key: key }).in('id', open.data.map(f => f.id)).is('reported_at', null)).error);
  await enqueueMessage(db, tenant, provider, { session: String(instance.data.session_name), chatId, text }, { kind: 'owner_notice', dedupeKey: key });
  return true;
}

type WeekDialog = { quality?: string | null; issue?: string | null; turn_excerpt?: string | null; client_turns?: number; new_dialog?: boolean; language?: string | null };
/** Z23: the lines of the weekly summary — per language: dialogs, dead ends right after the first reply, top-3 issues with excerpts. */
export function qualityWeeklyLines(dialogs: WeekDialog[]): string[] {
  const lines: string[] = [];
  for (const lang of ['he', 'ru', 'en', null] as const) {
    const list = dialogs.filter(d => (d.language ?? null) === lang);
    if (!list.length) continue;
    const deadEnd = list.filter(d => d.issue === 'dead_end_after_reply' && d.new_dialog === true && Number(d.client_turns) === 1).length;
    const byIssue = new Map<string, WeekDialog[]>();
    for (const d of list) if (d.issue) byIssue.set(d.issue, [...(byIssue.get(d.issue) ?? []), d]);
    const top = [...byIssue.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])).slice(0, 3);
    lines.push(`${lang ?? '—'}: бесед ${list.length}, оборвались после первого ответа ${deadEnd} (${Math.round(deadEnd * 100 / list.length)}%)`);
    for (const [issue, ds] of top) {
      const excerpts = ds.map(d => d.turn_excerpt).filter((x): x is string => typeof x === 'string' && !!x.trim()).slice(0, 2).map(x => `«${withoutPersonalData(x, []).slice(0, 200)}»`);
      lines.push(`  • ${issue}: ${ds.length}${excerpts.length ? ` — ${excerpts.join('; ')}` : ''}`);
    }
  }
  return lines;
}

/** Z23: once a week (quality_weekly_weekday / quality_weekly_hour of the platform business) — the summary to the operator. */
export async function runWeeklyQualitySummary(db: DatabaseClient, provider: WhatsAppProvider, now = new Date()): Promise<boolean> {
  const number = (await systemValue(db, 'platform_report_number')).replace(/\D/g, ''), tenant = await systemValue(db, 'platform_report_tenant');
  if (!number || !tenant) return false;
  const settings = await loadOwnerSettings(db, tenant), config = behavior(settings), zone = settings.time_zone ?? DEFAULT_TIME_ZONE;
  const p = Object.fromEntries(zonedDateTimeFormat('en-US', { weekday: 'short', hour: '2-digit', hourCycle: 'h23' }, zone).formatToParts(now).map(x => [x.type, x.value])) as Record<string, string>;
  if (['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday ?? '') !== config.quality_weekly_weekday || Number(p.hour) < config.quality_weekly_hour) return false;
  const today = localDay(now, zone), key = `quality-weekly:${today}`;
  const sent = await db.from('outbound_messages').select('id').eq('tenant_id', tenant).eq('dedupe_key', key).limit(1);check(sent.error);
  if (sent.data?.length) return false;
  const from = new Date(Date.parse(`${today}T00:00:00Z`) - 7 * 86_400_000).toISOString().slice(0, 10);
  const reports = await db.from('owner_daily_reports').select('dialogs').gte('report_date', from).lt('report_date', today).limit(5000);check(reports.error);
  const dialogs = (reports.data ?? []).flatMap(r => Array.isArray(r.dialogs) ? r.dialogs as WeekDialog[] : []);
  if (!dialogs.length) return false;
  const instance = await db.from('whatsapp_instances').select('session_name').eq('tenant_id', tenant).maybeSingle();check(instance.error);
  const chatId = `${number}@c.us`;
  if (!instance.data?.session_name || !allowedRecipient(chatId)) return false;
  const text = renderText(settings, 'operator.quality_weekly', 'ru', { date: today, lines: qualityWeeklyLines(dialogs).join('\n') });
  await enqueueMessage(db, tenant, provider, { session: String(instance.data.session_name), chatId, text }, { kind: 'owner_notice', dedupeKey: key });
  return true;
}

/** The hourly job: each tenant's report when its time has come, then the operator's message. */
export async function runDailyReports(db: DatabaseClient, providerFor: () => WhatsAppProvider, now = new Date()): Promise<void> {
  const instances = await db.from('whatsapp_instances').select('tenant_id,session_name');check(instances.error);
  for (const row of instances.data ?? []) {
    if (!row.session_name) continue;
    try { await runTenantDailyReport(db, String(row.tenant_id), String(row.session_name), providerFor(), now); }
    catch { console.error('daily_report_failed', { tenantId: row.tenant_id }); }
  }
  try { await runPlatformQualityReport(db, providerFor(), now); } catch { console.error('quality_report_failed'); }
  try { await runWeeklyQualitySummary(db, providerFor(), now); } catch { console.error('quality_weekly_failed'); }
  // Z16: both owner groups for owners connected before; then every group's welcome, once.
  try { const { ensureAllOwnerChannels } = await import('./owner-channels.service.js'); await ensureAllOwnerChannels(db, providerFor); } catch { console.error('owner_channels_ensure_failed'); }
  try { const { sendPendingHints } = await import('./owner-channels.service.js'); await sendPendingHints(db, providerFor); } catch { console.error('owner_channel_hints_failed'); }
}
