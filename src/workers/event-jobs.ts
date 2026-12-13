import { BEHAVIOR_DEFAULTS, MESSAGE_RETENTION_SWEEP_MS } from '../config/behavior.js';
import type { DatabaseClient } from '../db/supabase.js';
import { createWhatsAppProvider } from '../providers/whatsapp/index.js';
import { nextQuietHoursEnd, isWithinQuietHours } from '../services/escalation.service.js';
import { nextEscalationDeadline } from '../services/escalation-deadline.js';
import { purgeExpiredMessages } from '../services/message-retention.service.js';
import { purgeExpiredSimulatorMessages } from '../services/simulator-retention.service.js';
import { loadOwnerSettings } from '../services/owner-settings.service.js';
import { behavior } from '../services/runtime-settings.service.js';
import { deliverOwnerSummaryIfDue, ensureOwnerSummaryJob } from '../services/owner-summary.service.js';
import { runDueScheduledEscalations, runEscalationTimeouts, scheduleEscalationTimeout, type Escalation } from '../services/owner-workflow.service.js';
import { scheduleWake } from './job-wake.js';
import type { ScheduledJob } from './job-timer.js';

const check = (error: unknown) => { if (error) throw new Error('Scheduled job persistence failed'); };

export async function ensureRetentionSweep(db: DatabaseClient, now = new Date()): Promise<void> {
  const active = await db.from('scheduled_jobs').select('scheduled_at').eq('job_type', 'retention_sweep')
    .in('status', ['pending', 'sending']).limit(1);check(active.error);
  if (active.data?.length) { scheduleWake(new Date(String(active.data[0]!.scheduled_at))); return; }
  const inserted = await db.from('scheduled_jobs').insert({ tenant_id: null, job_type: 'retention_sweep',
    payload: {}, scheduled_at: now.toISOString(), status: 'pending' });
  if (inserted.error?.code !== '23505') check(inserted.error);
  scheduleWake(now);
}

/** Z12: one system-wide hourly job sends each tenant's daily report at its time and the operator's quality message. */
export async function ensureDailyReportJob(db: DatabaseClient, now = new Date()): Promise<void> {
  const active = await db.from('scheduled_jobs').select('scheduled_at').eq('job_type', 'daily_report')
    .in('status', ['pending', 'sending']).limit(1);check(active.error);
  if (active.data?.length) { scheduleWake(new Date(String(active.data[0]!.scheduled_at))); return; }
  const inserted = await db.from('scheduled_jobs').insert({ tenant_id: null, job_type: 'daily_report', payload: {}, scheduled_at: now.toISOString(), status: 'pending' });
  if (inserted.error?.code !== '23505') check(inserted.error);
  scheduleWake(now);
}
async function runDailyReportJob(db: DatabaseClient, job: ScheduledJob, now: Date): Promise<void> {
  const { runDailyReports } = await import('../services/daily-report.service.js');
  await runDailyReports(db, createWhatsAppProvider, now);
  // Next run at the start of the next hour (+1 min): report times are HH:MM of each tenant.
  const next = new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000 + 3_660_000);
  const updated = await db.from('scheduled_jobs').update({ status: 'pending', scheduled_at: next.toISOString(), executed_at: now.toISOString(), error: null })
    .eq('id', job.id).eq('status', 'sending');check(updated.error);
  scheduleWake(next);
}

/** Z22: match the business sector to a map; a failed attempt retries in an hour, at most SECTOR_MAP_MAX_ATTEMPTS times. */
async function runSectorMapJob(db: DatabaseClient, job: ScheduledJob, now: Date): Promise<void> {
  if (!job.tenant_id) return;
  const { runSectorMap } = await import('../services/sector-map.service.js');
  const { SECTOR_MAP_MAX_ATTEMPTS } = await import('../config/sector.js');
  let result: 'done' | 'retry' | 'changed' = 'retry';
  try { result = await runSectorMap(db, job.tenant_id, createWhatsAppProvider()); } catch { console.error('sector_map_failed', { tenantId: job.tenant_id }); }
  // The owner changed the sector while the job ran: run again now for the new one (the attempts start over).
  if (result === 'changed') {
    check((await db.from('scheduled_jobs').update({ status: 'pending', scheduled_at: now.toISOString(), payload: { attempts: 0 } }).eq('id', job.id).eq('status', 'sending')).error);
    scheduleWake(now);
    return;
  }
  const attempts = Number((job.payload as { attempts?: number } | null)?.attempts ?? 0) + 1;
  if (result === 'done' || attempts >= SECTOR_MAP_MAX_ATTEMPTS) {
    check((await db.from('scheduled_jobs').update({ status: result === 'done' ? 'sent' : 'failed', executed_at: now.toISOString() }).eq('id', job.id)).error);
    return;
  }
  const next = new Date(now.getTime() + 3_600_000);
  check((await db.from('scheduled_jobs').update({ status: 'pending', scheduled_at: next.toISOString(), payload: { attempts } }).eq('id', job.id).eq('status', 'sending')).error);
  scheduleWake(next);
}

/** Z22: one system-wide job sends planned follow-up touches; wakes at the earliest planned one, at least hourly. */
export async function ensureFollowupsJob(db: DatabaseClient, now = new Date()): Promise<void> {
  const active = await db.from('scheduled_jobs').select('scheduled_at').eq('job_type', 'followups').in('status', ['pending', 'sending']).limit(1);check(active.error);
  if (active.data?.length) {
    if (new Date(String(active.data[0]!.scheduled_at)) > now) check((await db.from('scheduled_jobs').update({ scheduled_at: now.toISOString() }).eq('job_type', 'followups').eq('status', 'pending')).error);
    scheduleWake(now); return;
  }
  const inserted = await db.from('scheduled_jobs').insert({ tenant_id: null, job_type: 'followups', payload: {}, scheduled_at: now.toISOString(), status: 'pending' });
  if (inserted.error?.code !== '23505') check(inserted.error);
  scheduleWake(now);
}
async function runFollowupsJob(db: DatabaseClient, job: ScheduledJob, now: Date): Promise<void> {
  const { runFollowups } = await import('../services/followup.service.js');
  const due = await runFollowups(db, createWhatsAppProvider, now);
  const hour = new Date(now.getTime() + 3_600_000);
  const next = due && due < hour ? new Date(Math.max(due.getTime(), now.getTime() + 1000)) : hour;
  check((await db.from('scheduled_jobs').update({ status: 'pending', scheduled_at: next.toISOString(), executed_at: now.toISOString(), error: null }).eq('id', job.id).eq('status', 'sending')).error);
  scheduleWake(next);
}
/** Z22: one system-wide hourly job sends each business its weekly «Поняла так…» at the operator's day and hour. */
export async function ensureSectorWeeklyJob(db: DatabaseClient, now = new Date()): Promise<void> {
  const active = await db.from('scheduled_jobs').select('scheduled_at').eq('job_type', 'sector_weekly').in('status', ['pending', 'sending']).limit(1);check(active.error);
  if (active.data?.length) { scheduleWake(new Date(String(active.data[0]!.scheduled_at))); return; }
  const inserted = await db.from('scheduled_jobs').insert({ tenant_id: null, job_type: 'sector_weekly', payload: {}, scheduled_at: now.toISOString(), status: 'pending' });
  if (inserted.error?.code !== '23505') check(inserted.error);
  scheduleWake(now);
}
async function runSectorWeeklyJob(db: DatabaseClient, job: ScheduledJob, now: Date): Promise<void> {
  const { runWeeklyProposals } = await import('../services/weekly-proposal.service.js');
  await runWeeklyProposals(db, createWhatsAppProvider, now);
  const next = new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000 + 3_660_000);
  check((await db.from('scheduled_jobs').update({ status: 'pending', scheduled_at: next.toISOString(), executed_at: now.toISOString(), error: null }).eq('id', job.id).eq('status', 'sending')).error);
  scheduleWake(next);
}

export async function seedDurableJobs(db: DatabaseClient, now = new Date()): Promise<void> {
  await ensureRetentionSweep(db, now);
  await ensureDailyReportJob(db, now);
  await ensureFollowupsJob(db, now);
  await ensureSectorWeeklyJob(db, now);
  const instances = await db.from('whatsapp_instances').select('tenant_id,session_name');check(instances.error);
  const settingsByTenant = new Map<string, Awaited<ReturnType<typeof loadOwnerSettings>>>();
  for (const row of instances.data ?? []) {
    const settings = await loadOwnerSettings(db, row.tenant_id);
    settingsByTenant.set(row.tenant_id, settings);
    await ensureOwnerSummaryJob(db, row.tenant_id, settings, now);
  }
  const pending = await db.from('escalations').select('*').eq('status', 'pending');check(pending.error);
  for (const row of pending.data ?? []) {
    const escalation = row as Escalation;
    let settings = settingsByTenant.get(escalation.tenant_id);
    if (!settings) { settings = await loadOwnerSettings(db, escalation.tenant_id); settingsByTenant.set(escalation.tenant_id, settings); }
    await scheduleEscalationTimeout(db, escalation, settings, now);
  }
}

async function runRetentionSweep(db: DatabaseClient, job: ScheduledJob, now: Date): Promise<void> {
  const oldInbound = await db.from('inbound_events').delete().in('status', ['done', 'ignored', 'failed'])
    .lt('processed_at', new Date(now.getTime() - 7 * 24 * 60 * 60_000).toISOString());
  if (oldInbound.error) console.error('inbound_retention_sweep_failed');
  const instances = await db.from('whatsapp_instances').select('tenant_id');check(instances.error);
  for (const row of instances.data ?? []) {
    let settings: Awaited<ReturnType<typeof loadOwnerSettings>>;
    try { settings = await loadOwnerSettings(db, row.tenant_id); }
    catch { console.error('retention_settings_load_failed', { tenantId: row.tenant_id }); continue; }
    const outboundCutoff = new Date(now.getTime() - Number(behavior(settings).outbound_retention_days) * 24 * 60 * 60_000).toISOString();
    const sentOutbound = await db.from('outbound_messages').delete().eq('tenant_id',row.tenant_id).eq('status','sent').lt('sent_at',outboundCutoff);
    if(sentOutbound.error) console.error('outbound_retention_sweep_failed',{tenantId:row.tenant_id});
    const terminalOutbound = await db.from('outbound_messages').delete().eq('tenant_id',row.tenant_id)
      .in('status',['failed','cancelled','expired']).lt('created_at',outboundCutoff);
    if(terminalOutbound.error) console.error('outbound_retention_sweep_failed',{tenantId:row.tenant_id});
    try {
      await purgeExpiredMessages(db, row.tenant_id, behavior(settings).message_retention_days, now);
    } catch { console.error('message_retention_sweep_failed', { tenantId: row.tenant_id }); }
    try {
      await purgeExpiredSimulatorMessages(db, row.tenant_id, behavior(settings).context_retention_hours, now);
    } catch { console.error('simulator_retention_sweep_failed', { tenantId: row.tenant_id }); }
  }
  // Z23: the replies of weak/bad dialogs, past quality_samples_retention_days — for every tenant that has them, connected
  // to WhatsApp or not (a disconnected or deleted number must not keep them forever).
  const tenantIds: string[] = [];
  for (let after = '00000000-0000-0000-0000-000000000000'; ;) {
    const page = await db.from('tenants').select('id').gt('id', after).order('id', { ascending: true }).limit(1000);
    if (page.error) { console.error('quality_samples_retention_sweep_failed'); break; }
    const ids = (page.data ?? []).map(t => String(t.id));
    tenantIds.push(...ids);
    if (ids.length < 1000) break;
    after = ids.at(-1)!;
  }
  for (const tenantId of tenantIds) {
    let days: number;
    try { days = Number(behavior(await loadOwnerSettings(db, tenantId)).quality_samples_retention_days); }
    catch { days = Number(BEHAVIOR_DEFAULTS.quality_samples_retention_days); }
    const samples = await db.from('dialog_quality_samples').delete().eq('tenant_id', tenantId).lt('created_at', new Date(now.getTime() - days * 24 * 60 * 60_000).toISOString());
    if (samples.error) console.error('quality_samples_retention_sweep_failed', { tenantId });
  }
  const next = new Date(now.getTime() + MESSAGE_RETENTION_SWEEP_MS);
  const updated = await db.from('scheduled_jobs').update({ status: 'pending', scheduled_at: next.toISOString(), executed_at: now.toISOString(), error: null })
    .eq('id', job.id).eq('status', 'sending');check(updated.error);
  scheduleWake(next);
}

async function runTimeout(db: DatabaseClient, job: ScheduledJob, now: Date): Promise<void> {
  const tenantId = job.tenant_id, escalationId = job.payload.escalation_id;
  if (!tenantId || typeof escalationId !== 'string') return;
  await runEscalationTimeouts(db, createWhatsAppProvider, now, tenantId, escalationId);
  const found = await db.from('escalations').select('*').eq('tenant_id', tenantId).eq('id', escalationId).maybeSingle();check(found.error);
  const escalation = found.data as Escalation | null;
  if (!escalation || escalation.status !== 'pending') return;
  const settings = await loadOwnerSettings(db, tenantId);
  const expiry = new Date(new Date(escalation.created_at ?? now).getTime() + Number(behavior(settings).deferred_max_age_hours) * 3_600_000 + 1);
  let notBefore: Date | undefined;
  if (isWithinQuietHours(settings, now)) notBefore = nextQuietHoursEnd(settings, now) ?? expiry;
  else if (settings.auto_replies_paused) notBefore = expiry;
  else {
    const conversation = await db.from('conversations').select('bot_paused,owner_last_activity_at')
      .eq('tenant_id', tenantId).eq('id', escalation.conversation_id).maybeSingle();check(conversation.error);
    if (conversation.data?.bot_paused) {
      const hours = Number(behavior(settings).auto_resume_hours);
      const resumeAt = hours > 0 && conversation.data.owner_last_activity_at
        ? new Date(new Date(conversation.data.owner_last_activity_at).getTime() + hours * 3_600_000) : expiry;
      notBefore = resumeAt < expiry ? resumeAt : expiry;
    }
  }
  const due = nextEscalationDeadline(settings, escalation, now);
  if (!notBefore && due <= now) notBefore = new Date(now.getTime() + 60_000);
  await scheduleEscalationTimeout(db, escalation, settings, now, notBefore);
}

async function runSummary(db: DatabaseClient, job: ScheduledJob, now: Date): Promise<void> {
  if (!job.tenant_id) return;
  const instance = await db.from('whatsapp_instances').select('session_name').eq('tenant_id', job.tenant_id).maybeSingle();check(instance.error);
  if (!instance.data?.session_name) {
    const cancelled = await db.from('scheduled_jobs').update({ status: 'cancelled', executed_at: now.toISOString() }).eq('id', job.id);check(cancelled.error);
    return;
  }
  await deliverOwnerSummaryIfDue(db, job.tenant_id, instance.data.session_name, createWhatsAppProvider(), now);
  const current = await db.from('scheduled_jobs').select('status,scheduled_at').eq('id', job.id).maybeSingle();check(current.error);
  if (!current.data) return;
  if (current.data.status === 'pending' && new Date(current.data.scheduled_at) <= now) {
    const settings = await loadOwnerSettings(db, job.tenant_id);
    const next = isWithinQuietHours(settings, now) ? nextQuietHoursEnd(settings, now) : null;
    const retry = next ?? new Date(now.getTime() + 60 * 60_000);
    const deferred = await db.from('scheduled_jobs').update({ scheduled_at: retry.toISOString() }).eq('id', job.id).eq('status', 'pending');check(deferred.error);
    scheduleWake(retry);
  }
}

export async function runEventJob(db: DatabaseClient, job: ScheduledJob): Promise<void> {
  const now = new Date();
  if (job.job_type === 'retention_sweep') return runRetentionSweep(db, job, now);
  if (job.job_type === 'daily_report') return runDailyReportJob(db, job, now);
  if (job.job_type === 'sector_map') return runSectorMapJob(db, job, now);
  if (job.job_type === 'followups') return runFollowupsJob(db, job, now);
  if (job.job_type === 'sector_weekly') return runSectorWeeklyJob(db, job, now);
  if (job.job_type === 'owner_escalation') {
    await runDueScheduledEscalations(db, createWhatsAppProvider, now, job.tenant_id ?? undefined, job.id);
    return;
  }
  if (job.job_type === 'escalation_timeout') return runTimeout(db, job, now);
  if (job.job_type === 'owner_summary') return runSummary(db, job, now);
  if (job.job_type === 'owner_interview') return runInterview(db, job, now);
}

/** Task Z: one interview question at a time; the job moves itself to the next run or ends. */
async function runInterview(db: DatabaseClient, job: ScheduledJob, now: Date): Promise<void> {
  if (!job.tenant_id) return;
  const { runOwnerInterview } = await import('../services/owner-interview.service.js');
  const { next } = await runOwnerInterview(db, job.tenant_id, createWhatsAppProvider(), now);
  const updated = next
    ? await db.from('scheduled_jobs').update({ status: 'pending', scheduled_at: next.toISOString() }).eq('id', job.id)
    : await db.from('scheduled_jobs').update({ status: 'cancelled', executed_at: now.toISOString() }).eq('id', job.id);
  check(updated.error);
  if (next) scheduleWake(next);
}
