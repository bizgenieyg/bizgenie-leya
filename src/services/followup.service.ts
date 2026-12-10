import type { DatabaseClient } from '../db/supabase.js';
import type { WhatsAppProvider } from '../providers/whatsapp/whatsapp-provider.interface.js';
import { behavior } from './runtime-settings.service.js';
import { isBusinessOwner, loadOwnerSettings, type OwnerSettings } from './owner-settings.service.js';
import { renderText, languageOf } from './templates.service.js';
import { usableFirstName } from './client-consent.js';
import { allowedRecipient } from '../utils/incoming-policy.js';
import { zonedDateTimeFormat } from '../utils/time-zone.js';
import { DEFAULT_TIME_ZONE } from '../config/time-zones.js';

/**
 * Z22: one follow-up touch to a client who went quiet. Candidates come from the nightly review (followup + topic); the
 * touch goes only at an allowed time, within followup_max_delay_hours of the last message, never twice in an episode,
 * never to a client who refused. Message texts are never logged.
 */
const check = (error: unknown, message: string) => { if (error) throw new Error(message); };
const STEP_MS = 5 * 60_000;

export type Calendar = { zone: string; hoursStart: string; hoursEnd: string; fridayCutoff: string; blocked: Set<string>; daysOff: Array<{ start: string; end: string; annual?: boolean }> };
const parts = (at: Date, zone: string) => Object.fromEntries(zonedDateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' }, zone)
  .formatToParts(at).map(p => [p.type, p.value])) as Record<string, string>;

/** Allowed moment: the window, not Friday after the cutoff, not Saturday, not a blocked date, not a business day off. */
export function allowedAt(at: Date, c: Calendar): boolean {
  const p = parts(at, c.zone), day = `${p.year}-${p.month}-${p.day}`, time = `${p.hour}:${p.minute}`;
  if (time < c.hoursStart || time >= c.hoursEnd) return false;
  if (p.weekday === 'Sat' || (p.weekday === 'Fri' && time >= c.fridayCutoff)) return false;
  if (c.blocked.has(day)) return false;
  const md = day.slice(5);
  return !c.daysOff.some(d => {
    if (!d.annual) return day >= d.start && day <= d.end;
    // Every year: by month-day; a range over the new year (12-30 … 01-02) wraps.
    const s = d.start.slice(5), e = d.end.slice(5);
    return d.end.slice(0, 4) > d.start.slice(0, 4) || s > e ? md >= s || md <= e : md >= s && md <= e;
  });
}
/** The first allowed moment not before last + delay and not before `from`; null when it is later than last + max delay. */
export function followupSlot(lastMessageAt: Date, from: Date, delayHours: number, maxDelayHours: number, c: Calendar): Date | null {
  const latest = lastMessageAt.getTime() + maxDelayHours * 3_600_000;
  let t = Math.ceil(Math.max(lastMessageAt.getTime() + delayHours * 3_600_000, from.getTime()) / STEP_MS) * STEP_MS;
  for (; t <= latest; t += STEP_MS) if (allowedAt(new Date(t), c)) return new Date(t);
  return null;
}

export async function tenantCalendar(db: DatabaseClient, tenantId: string, settings: OwnerSettings): Promise<Calendar> {
  const config = behavior(settings);
  const blocked = await db.from('system_config').select('value').eq('key', 'followup_blocked_dates').maybeSingle();check(blocked.error, 'System config unavailable');
  const raw = blocked.data?.value;
  const list = (Array.isArray(raw) ? raw : typeof raw === 'string' ? (() => { try { return JSON.parse(raw) as unknown; } catch { return []; } })() : []) as unknown;
  const days = await db.from('schedule_exceptions').select('start_date,end_date,recurs_annually').eq('tenant_id', tenantId).eq('kind', 'day_off');check(days.error, 'Schedule unavailable');
  return { zone: settings.time_zone ?? DEFAULT_TIME_ZONE, hoursStart: config.followup_hours_start, hoursEnd: config.followup_hours_end, fridayCutoff: config.followup_friday_cutoff,
    blocked: new Set((Array.isArray(list) ? list : []).filter((d): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d))),
    daysOff: (days.data ?? []).map(d => ({ start: String(d.start_date), end: String(d.end_date), annual: d.recurs_annually === true })) };
}

/** Touches only after the owner turned them on and approved the text. */
export const followupsActive = (settings: OwnerSettings) => { const c = behavior(settings); return c.followup_enabled === true && Object.keys(c.followup_text ?? {}).length > 0; };

/** Nightly: a planned touch for each candidate dialog whose last message is the assistant's. */
export async function planFollowups(db: DatabaseClient, tenantId: string, settings: OwnerSettings, dialogs: Array<{ id: string; topic: string | null }>, now: Date): Promise<number> {
  if (!followupsActive(settings) || !dialogs.length) return 0;
  const config = behavior(settings), calendar = await tenantCalendar(db, tenantId, settings);
  let planned = 0;
  for (const d of dialogs) {
    if (!d.topic) continue;
    const conv = await db.from('conversations').select('id,client_id').eq('tenant_id', tenantId).eq('id', d.id).maybeSingle();check(conv.error, 'Conversation unavailable');
    if (!conv.data?.client_id) continue;
    const last = await lastMessage(db, tenantId, d.id);
    if (!last?.from_me) continue;
    const slot = followupSlot(new Date(last.created_at), now, config.followup_delay_hours, config.followup_max_delay_hours, calendar);
    if (!slot) continue;
    const inserted = await db.from('followups').insert({ tenant_id: tenantId, conversation_id: d.id, client_id: conv.data.client_id, topic: d.topic.slice(0, 80), episode_last_message_at: last.created_at, scheduled_for: slot.toISOString() });
    if (inserted.error?.code === '23505') continue;
    check(inserted.error, 'Follow-up save failed');
    planned++;
  }
  if (planned) { const { ensureFollowupsJob } = await import('../workers/event-jobs.js'); await ensureFollowupsJob(db, now); }
  return planned;
}

/** The dialog's last message; `ownOutboundId` — the touch's own record is not counted (the check right before the send). */
async function lastMessage(db: DatabaseClient, tenantId: string, conversationId: string, ownOutboundId?: string): Promise<{ from_me: boolean; created_at: string; outbound_message_id: string | null } | null> {
  const r = await db.from('messages').select('from_me,created_at,outbound_message_id').eq('tenant_id', tenantId).eq('conversation_id', conversationId).order('created_at', { ascending: false }).limit(2);
  check(r.error, 'Messages unavailable');
  const rows = (r.data ?? []) as Array<{ from_me: boolean; created_at: string; outbound_message_id: string | null }>;
  return rows.find(m => !ownOutboundId || m.outbound_message_id !== ownOutboundId) ?? null;
}

type Planned = { id: string; tenant_id: string; conversation_id: string; client_id: string; topic: string; episode_last_message_at: string; scheduled_for: string };
/** Why a planned touch must not go (null — it may go). Each «никогда» of the task is one line here. */
export async function skipReason(db: DatabaseClient, f: Planned, settings: OwnerSettings, now: Date, ownOutboundId?: string): Promise<string | null> {
  const config = behavior(settings);
  if (!followupsActive(settings)) return 'disabled';
  if (settings.auto_replies_paused) return 'paused';
  const tenant = await db.from('tenants').select('status').eq('id', f.tenant_id).maybeSingle();check(tenant.error, 'Tenant unavailable');
  if (!['trial', 'active'].includes(String(tenant.data?.status ?? ''))) return 'assistant_off';
  const client = await db.from('clients').select('whatsapp_jid,no_followup_at,auto_reply_allowed').eq('tenant_id', f.tenant_id).eq('id', f.client_id).maybeSingle();check(client.error, 'Client unavailable');
  if (!client.data || client.data.no_followup_at) return 'refused';
  if (client.data.auto_reply_allowed === false) return 'opted_out';
  const jid = String(client.data.whatsapp_jid ?? '');
  if (!allowedRecipient(jid) || isBusinessOwner(jid, settings)) return 'recipient';
  const conv = await db.from('conversations').select('bot_paused,demo_key').eq('tenant_id', f.tenant_id).eq('id', f.conversation_id).maybeSingle();check(conv.error, 'Conversation unavailable');
  if (!conv.data || conv.data.bot_paused === true) return 'conversation_paused';
  if (conv.data.demo_key) return 'demo';
  // After the assistant's last message nobody wrote — not the client, not the owner by hand.
  const last = await lastMessage(db, f.tenant_id, f.conversation_id, ownOutboundId);
  if (!last || !last.from_me || !last.outbound_message_id || new Date(last.created_at).getTime() !== new Date(f.episode_last_message_at).getTime()) return 'conversation_moved';
  // A request, a handoff to a person or a question to the owner in this dialog; or the client is booked.
  const since = new Date(new Date(f.episode_last_message_at).getTime() - config.followup_client_cooldown_days * 86_400_000).toISOString();
  const escalation = await db.from('escalations').select('id').eq('tenant_id', f.tenant_id).eq('conversation_id', f.conversation_id).gte('created_at', since).limit(1);check(escalation.error, 'Escalations unavailable');
  if (escalation.data?.length) return 'handed_over';
  // The calendar (Z20) is built in parallel: until its tables exist, nobody is booked.
  const booking = await db.from('calendar_bookings').select('id').eq('tenant_id', f.tenant_id).eq('client_id', f.client_id).in('status', ['pending', 'confirmed']).gte('ends_at', now.toISOString()).limit(1);
  const noCalendar = ['42P01', 'PGRST205'].includes(String((booking.error as { code?: string } | null)?.code ?? ''));
  if (!noCalendar) check(booking.error, 'Bookings unavailable');
  if (booking.data?.length) return 'booked';
  // One touch per client per cooldown, counted from the delivery; a touch still in the outbox counts too.
  const sentSince = new Date(now.getTime() - config.followup_client_cooldown_days * 86_400_000).toISOString();
  const delivered = await db.from('followups').select('id').eq('tenant_id', f.tenant_id).eq('client_id', f.client_id).eq('status', 'sent').neq('id', f.id).gte('sent_at', sentSince).limit(1);check(delivered.error, 'Follow-ups unavailable');
  const inOutbox = await db.from('followups').select('id').eq('tenant_id', f.tenant_id).eq('client_id', f.client_id).eq('status', 'queued').neq('id', f.id).limit(1);check(inOutbox.error, 'Follow-ups unavailable');
  if (delivered.data?.length || inOutbox.data?.length) return 'cooldown';
  if (now.getTime() > new Date(f.episode_last_message_at).getTime() + config.followup_max_delay_hours * 3_600_000) return 'too_late';
  return null;
}

/** The touch text in the client's language: only the owner's approved text (no approved text in this language — no touch); «Здравствуйте, {имя}!» when the name is known. */
export function followupText(settings: OwnerSettings, language: string, values: { topic: string; assistantName: string; businessName: string; name: string | null }, draft?: string): string | null {
  if (!values.topic.trim()) return null;
  // `draft` — the example shown to the owner before approval (the text «да» would approve), never sent to a client.
  const approved = draft ?? behavior(settings).followup_text?.[language];
  const fill = (t: string) => t.replace(/\{topic\}/g, values.topic).replace(/\{assistant_name\}/g, values.assistantName).replace(/\{business_name\}/g, values.businessName);
  if (!approved?.trim()) return null;
  let text = fill(approved);
  if (values.name) {
    const greeting = renderText(settings, 'client.followup_named', language, { name: values.name });
    // The default starts with a bare greeting («Здравствуйте!» / «שלום!» / «Hi!»): it is replaced by the named one.
    const bare = renderText(settings, 'client.followup_named', language, { name: '' }).replace(/[\s,]+!$/, '!').replace(/\s+!/, '!');
    text = text.startsWith(bare) ? greeting + text.slice(bare.length) : `${greeting} ${text}`;
  }
  return /\{[^}]*\}|undefined|null|[<>]/.test(text) || !values.assistantName || !values.businessName ? null : text;
}

/** The system job: sends due touches within the daily limit and the gap; returns the next moment worth waking for. */
export async function runFollowups(db: DatabaseClient, providerFor: () => WhatsAppProvider, now: Date): Promise<Date | null> {
  const due = await db.from('followups').select('id,tenant_id,conversation_id,client_id,topic,episode_last_message_at,scheduled_for').eq('status', 'planned').lte('scheduled_for', now.toISOString()).order('scheduled_for').limit(200);
  check(due.error, 'Follow-ups unavailable');
  for (const f of (due.data ?? []) as Planned[]) {
    try { await sendOne(db, providerFor(), f, now); } catch { console.error('followup_send_failed', { tenantId: f.tenant_id, followupId: f.id }); }
  }
  await reconcileQueued(db);
  await closeOutcomes(db, now);
  const next = await db.from('followups').select('scheduled_for').eq('status', 'planned').order('scheduled_for').limit(1);check(next.error, 'Follow-ups unavailable');
  const at = next.data?.[0]?.scheduled_for;
  return at ? new Date(String(at)) : null;
}

async function sendOne(db: DatabaseClient, provider: WhatsAppProvider, f: Planned, now: Date): Promise<void> {
  const settings = await loadOwnerSettings(db, f.tenant_id), config = behavior(settings);
  const skip = (reason: string) => db.from('followups').update({ status: 'skipped', skip_reason: reason }).eq('id', f.id).eq('status', 'planned');
  const reason = await skipReason(db, f, settings, now);
  if (reason) { check((await skip(reason)).error, 'Follow-up update failed'); return; }
  // Calendar again at send time (a day off or a blocked date may have been added); limits of the business.
  const calendar = await tenantCalendar(db, f.tenant_id, settings);
  const { gapUntil, overLimit } = await tenantPace(db, f.tenant_id, null, config, now, true);
  if (overLimit || gapUntil > now || !allowedAt(now, calendar)) {
    const from = overLimit ? new Date(now.getTime() + 3_600_000) : gapUntil > now ? gapUntil : now;
    const slot = followupSlot(new Date(f.episode_last_message_at), from, config.followup_delay_hours, config.followup_max_delay_hours, calendar);
    if (!slot) { check((await skip(overLimit ? 'daily_limit' : 'no_slot')).error, 'Follow-up update failed'); return; }
    check((await db.from('followups').update({ scheduled_for: slot.toISOString() }).eq('id', f.id).eq('status', 'planned')).error, 'Follow-up update failed');
    return;
  }
  const client = await db.from('clients').select('whatsapp_jid,name,preferred_name,language').eq('tenant_id', f.tenant_id).eq('id', f.client_id).maybeSingle();check(client.error, 'Client unavailable');
  const lastClient = await db.from('messages').select('body').eq('tenant_id', f.tenant_id).eq('conversation_id', f.conversation_id).eq('from_me', false).order('created_at', { ascending: false }).limit(1);check(lastClient.error, 'Messages unavailable');
  const body = lastClient.data?.[0]?.body;
  const language = typeof body === 'string' && body.trim() ? languageOf(body) : 'he';
  const tenant = await db.from('tenants').select('business_name').eq('id', f.tenant_id).maybeSingle();check(tenant.error, 'Tenant unavailable');
  const profile = await db.from('assistant_profiles').select('assistant_name').eq('tenant_id', f.tenant_id).maybeSingle();check(profile.error, 'Assistant unavailable');
  const session = await db.from('whatsapp_instances').select('session_name').eq('tenant_id', f.tenant_id).maybeSingle();check(session.error, 'Instance unavailable');
  const c = client.data as { whatsapp_jid: string; name: string | null; preferred_name: string | null } | null;
  const businessName = String(tenant.data?.business_name ?? '').trim();
  const text = followupText(settings, language, { topic: f.topic, assistantName: String(profile.data?.assistant_name ?? '').trim(), businessName,
    name: usableFirstName(c?.preferred_name || c?.name, businessName, language) });
  if (!text || !c || !session.data?.session_name) { check((await skip(!text ? 'no_text' : 'no_session')).error, 'Follow-up update failed'); return; }
  // The outbox first (the dedupe key makes a repeat after a crash the same row), then the touch is marked sent with it.
  // The outbox checks every ban again right before the send (followupStillAllowed).
  const { enqueueMessage } = await import('../workers/outbound-queue.js');
  const queued = await enqueueMessage(db, f.tenant_id, provider, { session: String(session.data.session_name), chatId: c.whatsapp_jid, text }, { kind: 'followup', dedupeKey: `followup:${f.id}` });
  // «queued», not «sent»: a touch is sent only when the provider confirms it (markFollowupSent).
  const claimed = await db.from('followups').update({ status: 'queued', outbound_message_id: queued.id }).eq('id', f.id).eq('status', 'planned').select('id');check(claimed.error, 'Follow-up update failed');
  if (!claimed.data?.length) return;
  check((await db.from('messages').insert({ conversation_id: f.conversation_id, tenant_id: f.tenant_id, from_me: true, body: text, msg_type: 'text', outbound_message_id: queued.id })).error, 'Message save failed');
}

/**
 * The business's pace by the outbox (the source of truth for delivery, even when a «sent» mark was lost): the gap after
 * the last delivered touch and the daily limit. `withQueued` — touches waiting in the outbox count towards the limit too.
 */
// Delivered = the provider returned a message id (status «sent», or «failed» with sent_state_uncertain when only the
// local bookkeeping failed); such a row always has sent_at.
async function tenantPace(db: DatabaseClient, tenantId: string, ownOutboundId: string | null, config: ReturnType<typeof behavior>, now: Date, withQueued: boolean): Promise<{ gapUntil: Date; overLimit: boolean }> {
  const dayStart = new Date(now.getTime() - 86_400_000).toISOString();
  let sentQuery = db.from('outbound_messages').select('sent_at').eq('tenant_id', tenantId).eq('kind', 'followup').not('waha_msg_id', 'is', null).gte('sent_at', dayStart);
  if (ownOutboundId) sentQuery = sentQuery.neq('id', ownOutboundId);
  const sent = await sentQuery.order('sent_at', { ascending: false });check(sent.error, 'Outbox unavailable');
  let count = sent.data?.length ?? 0;
  if (withQueued) { const q = await db.from('outbound_messages').select('id').eq('tenant_id', tenantId).eq('kind', 'followup').in('status', ['pending', 'sending']);check(q.error, 'Outbox unavailable'); count += q.data?.length ?? 0; }
  const lastSent = sent.data?.[0]?.sent_at ? new Date(String(sent.data[0].sent_at)) : null;
  return { gapUntil: lastSent ? new Date(lastSent.getTime() + config.followup_min_gap_minutes * 60_000) : now, overLimit: count >= config.followup_daily_limit };
}

/** The outbox gave up on a touch (failed, expired, cancelled): it was not delivered — skipped, its record removed from the dialog. */
export async function markFollowupNotSent(db: DatabaseClient, outbound: { id: string; tenant_id: string; dedupe_key?: string | null }, reason = 'send_failed'): Promise<void> {
  const id = String(outbound.dedupe_key ?? '').startsWith('followup:') ? String(outbound.dedupe_key).slice('followup:'.length) : null;
  if (!id) return;
  check((await db.from('followups').update({ status: 'skipped', skip_reason: reason, sent_at: null }).eq('tenant_id', outbound.tenant_id).eq('id', id).in('status', ['planned', 'queued'])).error, 'Follow-up update failed');
  check((await db.from('messages').delete().eq('tenant_id', outbound.tenant_id).eq('outbound_message_id', outbound.id)).error, 'Message delete failed');
}

/** The provider confirmed the send: only now the touch is «sent», at the moment of delivery. */
export async function markFollowupSent(db: DatabaseClient, outbound: { id: string; tenant_id: string; dedupe_key?: string | null }, at = new Date()): Promise<void> {
  const id = String(outbound.dedupe_key ?? '').startsWith('followup:') ? String(outbound.dedupe_key).slice('followup:'.length) : null;
  if (!id) return;
  check((await db.from('followups').update({ status: 'sent', sent_at: at.toISOString(), outbound_message_id: outbound.id }).eq('tenant_id', outbound.tenant_id).eq('id', id).in('status', ['planned', 'queued'])).error, 'Follow-up update failed');
}

/**
 * The outbox, right before the provider call: every ban again, and the pace (a Date — not yet, try at that moment) (the client may have written or refused, the owner may
 * have paused, a day off may have been added since the touch was queued). Not allowed — the touch is skipped with the
 * reason and its unsent record is removed from the dialog.
 */
export async function followupStillAllowed(db: DatabaseClient, outbound: { id: string; tenant_id: string; dedupe_key?: string | null }, now = new Date()): Promise<boolean | Date> {
  const id = String(outbound.dedupe_key ?? '').startsWith('followup:') ? String(outbound.dedupe_key).slice('followup:'.length) : null;
  if (!id) return false;
  const row = await db.from('followups').select('id,tenant_id,conversation_id,client_id,topic,episode_last_message_at,scheduled_for,status').eq('tenant_id', outbound.tenant_id).eq('id', id).maybeSingle();check(row.error, 'Follow-ups unavailable');
  const f = row.data as (Planned & { status: string }) | null;
  if (!f || !['planned', 'queued'].includes(f.status)) return false;
  const settings = await loadOwnerSettings(db, f.tenant_id);
  const reason = (await skipReason(db, f, settings, now, outbound.id)) ?? (allowedAt(now, await tenantCalendar(db, f.tenant_id, settings)) ? null : 'no_slot');
  if (!reason) {
    // The gap and the daily limit again, by delivered touches: after a restart several queued touches must not go at once.
    const { gapUntil, overLimit } = await tenantPace(db, f.tenant_id, outbound.id, behavior(settings), now, false);
    if (overLimit) return new Date(now.getTime() + 3_600_000);
    return gapUntil > now ? gapUntil : true;
  }
  check((await db.from('followups').update({ status: 'skipped', skip_reason: reason, sent_at: null }).eq('id', f.id).in('status', ['planned', 'queued'])).error, 'Follow-up update failed');
  check((await db.from('messages').delete().eq('tenant_id', f.tenant_id).eq('outbound_message_id', outbound.id)).error, 'Message delete failed');
  return false;
}

/** A touch whose «sent»/«not sent» mark was lost: the outbox row decides (delivered — its time; given up — skipped). */
async function reconcileQueued(db: DatabaseClient): Promise<void> {
  const queued = await db.from('followups').select('id,tenant_id,outbound_message_id').eq('status', 'queued').not('outbound_message_id', 'is', null).limit(500);check(queued.error, 'Follow-ups unavailable');
  for (const f of queued.data ?? []) {
    const out = await db.from('outbound_messages').select('id,status,sent_at,waha_msg_id').eq('id', String(f.outbound_message_id)).maybeSingle();check(out.error, 'Outbox unavailable');
    if (out.data?.waha_msg_id) await markFollowupSent(db, { id: String(out.data.id), tenant_id: String(f.tenant_id), dedupe_key: `followup:${f.id}` }, new Date(String(out.data.sent_at ?? new Date().toISOString())));
    else if (['failed', 'expired', 'cancelled'].includes(String(out.data?.status ?? '')) || !out.data) await markFollowupNotSent(db, { id: String(f.outbound_message_id), tenant_id: String(f.tenant_id), dedupe_key: `followup:${f.id}` });
    else if (out.data.status === 'sent' && out.data.sent_at) await markFollowupSent(db, { id: String(out.data.id), tenant_id: String(f.tenant_id), dedupe_key: `followup:${f.id}` }, new Date(String(out.data.sent_at)));
  }
}

/** Touches with no answer after followup_max_delay_hours get 'no_reply'. */
async function closeOutcomes(db: DatabaseClient, now: Date): Promise<void> {
  const open = await db.from('followups').select('id,tenant_id,sent_at').eq('status', 'sent').is('outcome', null).limit(500);check(open.error, 'Follow-ups unavailable');
  for (const f of open.data ?? []) {
    const config = behavior(await loadOwnerSettings(db, String(f.tenant_id)));
    if (now.getTime() - new Date(String(f.sent_at)).getTime() > config.followup_max_delay_hours * 3_600_000)
      check((await db.from('followups').update({ outcome: 'no_reply' }).eq('id', f.id).is('outcome', null)).error, 'Follow-up update failed');
  }
}

/**
 * The client wrote after a touch: replied; with [[NO_FOLLOWUP]] — declined and the refusal flag (forever, this business);
 * with a request — request. Called by the pipeline for every client turn; also sets the flag without a touch.
 */
export async function recordClientTurn(db: DatabaseClient, tenantId: string, clientId: string, labels: string[], now = new Date()): Promise<void> {
  if (labels.includes('NO_FOLLOWUP')) check((await db.from('clients').update({ no_followup_at: now.toISOString() }).eq('tenant_id', tenantId).eq('id', clientId).is('no_followup_at', null)).error, 'Client update failed');
  const last = await db.from('followups').select('id,outcome').eq('tenant_id', tenantId).eq('client_id', clientId).eq('status', 'sent').order('sent_at', { ascending: false }).limit(1);check(last.error, 'Follow-ups unavailable');
  const f = last.data?.[0];
  if (!f || (f.outcome && f.outcome !== 'replied')) return;
  const outcome = labels.includes('NO_FOLLOWUP') ? 'declined' : labels.includes('REQUEST') || labels.includes('BOOK') ? 'request' : f.outcome ? null : 'replied';
  if (outcome) check((await db.from('followups').update({ outcome }).eq('id', f.id)).error, 'Follow-up update failed');
}

/** The morning report line for the report day; null when there were no touches. */
export async function followupReportLine(db: DatabaseClient, tenantId: string, settings: OwnerSettings, reportDate: string, zone: string): Promise<string | null> {
  const from = new Date(Date.parse(`${reportDate}T00:00:00Z`) - 36 * 3_600_000).toISOString(), to = new Date(Date.parse(`${reportDate}T00:00:00Z`) + 60 * 3_600_000).toISOString();
  const rows = await db.from('followups').select('sent_at,outcome').eq('tenant_id', tenantId).eq('status', 'sent').gte('sent_at', from).lt('sent_at', to);check(rows.error, 'Follow-ups unavailable');
  const day = (at: string) => { const p = parts(new Date(at), zone); return `${p.year}-${p.month}-${p.day}`; };
  const list = (rows.data ?? []).filter(r => day(String(r.sent_at)) === reportDate);
  if (!list.length) return null;
  const replied = list.filter(r => ['replied', 'declined', 'request'].includes(String(r.outcome))).length, requests = list.filter(r => r.outcome === 'request').length;
  return renderText(settings, 'owner.followup_report_line', behavior(settings).owner_language, { n: list.length, m: replied, k: requests });
}
