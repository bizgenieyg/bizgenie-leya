import { reserveKnowledgeIndex } from './knowledge-index-rate-limit.js';
import type { DatabaseClient } from '../db/supabase.js';
import type { AIProvider } from '../providers/ai/ai-provider.interface.js';
import type { WhatsAppProvider } from '../providers/whatsapp/whatsapp-provider.interface.js';
import { behavior } from './runtime-settings.service.js';
import { hasOwnerContact, loadOwnerSettings, type OwnerSettings } from './owner-settings.service.js';
import { renderText } from './templates.service.js';
import { meterAI } from './metered-providers.js';
import { createTaskAIProvider } from '../providers/ai/index.js';
import { insertProposal, attachMessage } from './owner-rules.service.js';
import { isWithinQuietHours } from './escalation.service.js';
import { zonedDateTimeFormat } from '../utils/time-zone.js';
import { DEFAULT_TIME_ZONE } from '../config/time-zones.js';
import { SECTOR_ANSWER_RULE_CHARS } from '../config/sector.js';

/**
 * Z22: once a week (operator day and hour, the business's zone) — «Поняла так: … Сохранить как правило?» from the
 * reasons the nightly review gave for the week's lost clients. One model call, at most one rule; nothing to say —
 * nothing is sent. Not on a day an interview question went out: then the next day.
 */
const check = (error: unknown, message: string) => { if (error) throw new Error(message); };
const LANGUAGE_NAMES: Record<string, string> = { he: 'иврит', ru: 'русский', en: 'английский' };
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const local = (at: Date, zone: string) => Object.fromEntries(zonedDateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', weekday: 'short', hourCycle: 'h23' }, zone)
  .formatToParts(at).map(p => [p.type, p.value])) as Record<string, string>;

/** Due: the configured weekday at or after the hour, or a later day of the same week when it was put off. */
export function weeklyDue(settings: OwnerSettings, now: Date, lastSentAt: Date | null): boolean {
  const config = behavior(settings), p = local(now, settings.time_zone ?? DEFAULT_TIME_ZONE);
  const today = WEEKDAYS.indexOf(p.weekday ?? ''), since = (today - config.sector_weekly_weekday + 7) % 7;
  if (since === 0 && Number(p.hour) < config.sector_weekly_hour) return false;
  // One per week: nothing since the local start of this week's day (a put-off send goes on a later day of the week).
  const weekStart = now.getTime() - since * 86_400_000 - (Number(p.hour) + 1) * 3_600_000;
  return !lastSentAt || lastSentAt.getTime() < weekStart;
}

export async function runWeeklyProposals(db: DatabaseClient, providerFor: () => WhatsAppProvider, now = new Date()): Promise<void> {
  const instances = await db.from('whatsapp_instances').select('tenant_id,session_name');check(instances.error, 'Instances unavailable');
  for (const row of instances.data ?? []) {
    if (!row.session_name) continue;
    try { await runTenantWeekly(db, String(row.tenant_id), String(row.session_name), providerFor(), now); }
    catch { console.error('weekly_proposal_failed', { tenantId: row.tenant_id }); }
  }
}

/** Z23: issues that come from the core, not from this business — never proposed to the owner. */
const CORE_ISSUES = ['dead_end_after_reply', 'bureaucratic'];
type WeekDialog = { outcome?: string; reason?: string | null; summary?: string; issue?: string | null; turn_excerpt?: string | null };
/** The model's input: why clients left, and the week's weak replies of this business (core failures go only to the operator). Empty — null. */
export function weeklyInput(week: WeekDialog[]): string | null {
  const coreFailure = (d: WeekDialog) => !!d.issue && CORE_ISSUES.includes(d.issue);
  // A client lost to a core failure (a dead-end greeting) is the operator's, not a rule for this business.
  const lost = week.filter(d => d.outcome === 'lost' && !coreFailure(d)).slice(0, 40);
  const issues = week.filter(d => d.issue && !coreFailure(d) && d.turn_excerpt).slice(0, 20);
  const lines = [...lost.map(d => `- ${d.reason ?? 'other'}: ${String(d.summary ?? '').slice(0, 120)}`), ...issues.map(d => `- ответ ассистента (${d.issue}): «${String(d.turn_excerpt).slice(0, 200)}»`)];
  return lines.length ? lines.join('\n') : null;
}

export async function runTenantWeekly(db: DatabaseClient, tenantId: string, session: string, provider: WhatsAppProvider, now: Date, ai?: AIProvider | null): Promise<'sent' | 'nothing' | 'skipped'> {
  const settings = await loadOwnerSettings(db, tenantId), config = behavior(settings), zone = settings.time_zone ?? DEFAULT_TIME_ZONE;
  if (!hasOwnerContact(settings) || isWithinQuietHours(settings, now)) return 'skipped';
  const last = await db.from('owner_rule_proposals').select('created_at').eq('tenant_id', tenantId).contains('payload', { weekly: true }).order('created_at', { ascending: false }).limit(1);check(last.error, 'Proposals unavailable');
  const lastAt = last.data?.[0]?.created_at ? new Date(String(last.data[0].created_at)) : null;
  if (!weeklyDue(settings, now, lastAt)) return 'skipped';
  // Not on the day an interview question went out (the business's day).
  const day = (at: Date) => { const p = local(at, zone); return `${p.year}-${p.month}-${p.day}`; };
  const asked = await db.from('owner_questions').select('sent_at').eq('tenant_id', tenantId).gte('sent_at', new Date(now.getTime() - 86_400_000).toISOString());check(asked.error, 'Owner questions unavailable');
  if ((asked.data ?? []).some(q => q.sent_at && day(new Date(String(q.sent_at))) === day(now))) return 'skipped';
  // The week's lost dialogs from the nightly reviews; a marker row stops a second call this week either way.
  const reports = await db.from('owner_daily_reports').select('dialogs').eq('tenant_id', tenantId).gte('report_date', new Date(now.getTime() - 7 * 86_400_000).toISOString().slice(0, 10));check(reports.error, 'Reports unavailable');
  const input = weeklyInput((reports.data ?? []).flatMap(r => Array.isArray(r.dialogs) ? r.dialogs as WeekDialog[] : []));
  // Nothing to propose: a closed marker row (does not touch the owner's waiting proposal), so the week is not retried.
  const empty = async () => check((await db.from('owner_rule_proposals').insert({ tenant_id: tenantId, action: 'add', status: 'superseded', source: 'whatsapp', payload: { weekly: true, empty: true }, decided_at: now.toISOString() })).error, 'Proposal save failed');
  if (!input) { await empty(); return 'nothing'; }
  const model = ai === undefined ? meterAI(db, tenantId, createTaskAIProvider(), { purpose: 'weekly_proposal', billable_message: false }) : ai;
  if (!model) return 'skipped';
  // The service-call limits of the business: spent — no model call this time.
  if (!(await reserveKnowledgeIndex(tenantId, config.knowledge_indexing_hourly_limit, config.knowledge_indexing_daily_limit, now)).allowed) return 'skipped';
  const { sectorPrompt, parseJsonObject } = await import('./sector-map.service.js');
  let rule = '';
  try {
    const raw = (await model.generateReply({ systemPrompt: (await sectorPrompt('weekly')).replace('{language}', LANGUAGE_NAMES[config.owner_language] ?? config.owner_language),
      userMessage: input, generation: { maxOutputTokens: 512 } })).text;
    const value = parseJsonObject(raw)?.rule;
    rule = typeof value === 'string' ? value.trim() : '';
  } catch { console.warn('weekly_proposal_unavailable', { tenantId }); return 'skipped'; }
  if (!rule || rule.length > SECTOR_ANSWER_RULE_CHARS || /[<>{}[\]]/.test(rule)) { await empty(); return 'nothing'; }
  const { ownerChat, ownerChatAllowed } = await import('./owner-channels.service.js');
  const to = await ownerChat(db, provider, tenantId, session, settings, 'needs_answer');
  if (!ownerChatAllowed(to)) return 'skipped';
  const proposal = await insertProposal(db, tenantId, { action: 'add', status: 'pending', source: 'whatsapp', rule_text: rule, payload: { weekly: true } });
  const { enqueueMessage } = await import('../workers/outbound-queue.js');
  const sent = await enqueueMessage(db, tenantId, provider, { session, chatId: to, text: renderText(settings, 'owner.weekly_proposal', config.owner_language, { rule }) }, { kind: 'owner_notice', dedupeKey: `weekly-proposal:${proposal.id}` });
  if (sent.id) await attachMessage(db, proposal, sent.id);
  return 'sent';
}
