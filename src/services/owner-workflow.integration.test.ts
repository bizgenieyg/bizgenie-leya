import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PGlite } from '@electric-sql/pglite';
import type { DatabaseClient } from '../db/supabase.js';
import type { WhatsAppProvider } from '../providers/whatsapp/whatsapp-provider.interface.js';
import { conversationPaused, createEscalation, handleOwnerMessage, runDueScheduledEscalations } from './owner-workflow.service.js';
import { invalidateOwnerSettings, loadOwnerSettings, ownerDestination, saveOwnerSettings, submitOwnerSettings, type OwnerSettings } from './owner-settings.service.js';
import { isWithinQuietHours, nextQuietHoursEnd } from './escalation.service.js';
import { observeOwnerOutgoing } from './outgoing-owner.service.js';
import { enqueueMessage, settleAllOutboundQueues } from '../workers/outbound-queue.js';
import { clientText, isDeferredAnswer, replyId } from '../utils/assistant-text.js';
import { createTestDatabase, pgliteDatabaseClient } from './test-support/pglite-harness.js';

// Converted to PGlite (real migrations, real Postgres types/constraints/RPCs) per review.
// The previous hand-rolled in-memory mock accepted plain strings ('conversation', 'e',
// 'other-tenant') as ids on columns that are `uuid` in the real schema, ran its own
// simplified re-implementation of `admit_tenant_usage`/`confirm_escalation_learning`
// instead of the real SQL functions, and never enforced the escalations CHECK
// constraints or the compound (conversation_id, tenant_id) foreign key. Running the
// same service code against a real Postgres schema is what would have caught the
// simulator's non-UUID id (see simulator.service.ts git history) — this file guards
// the escalation/owner-reply/timeout paths against the same class of gap.
process.env.SUPABASE_URL = 'https://database.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only';
process.env.GEMINI_API_KEY = '';

const owner = '972500000002@c.us';
// Z10: questions, reminders and interview go to the «Нужен ответ» group; summaries to «Отчёты».
const needsAnswer = '120363000000001@g.us', reports = '120363000000002@g.us';
const customer = '261885798707406@lid';
const defaultsFor = (tenant: string): OwnerSettings => ({ owner_phone: '972500000002', owner_chat_id: owner, mode: 'mute_all', time_zone: 'Asia/Jerusalem', quiet_hours_start: null, quiet_hours_end: null, auto_replies_paused: false });

async function pgHarness({ withGroups = true }: { withGroups?: boolean } = {}) {
  const pg: PGlite = await createTestDatabase();
  const db = pgliteDatabaseClient(pg);
  const tenant = (await db.from('tenants').insert({ name: 'Business', business_name: 'Business', phone: '972500000001', language: 'ru', tier: 'basic', status: 'active' }).select('id').single()).data as { id: string };
  const tenantId = tenant.id;
  await pg.query('insert into notification_settings(tenant_id,owner_phone,owner_chat_id,mode,time_zone,auto_replies_paused) values($1,$2,$3,$4,$5,false)', [tenantId, '972500000002', owner, 'mute_all', 'Asia/Jerusalem']);
  await pg.query("insert into plans(code,display_name,messages_per_month,voice_minutes_per_month,warning_percent,unlimited) values('basic','Базовый',500,60,80,false) on conflict(code) do nothing");
  await pg.query('insert into tenant_usage_limits(tenant_id,plan,messages_per_month,voice_minutes_per_month,warning_percent,messages_overridden,voice_overridden,warning_overridden) values($1,\'basic\',500,60,80,false,false,false)', [tenantId]);
  // Z10: an owner who already has both groups (most tests); the Z10 tests below start without them.
  if (withGroups) await pg.query("insert into owner_channels(tenant_id,topic,chat_id,owner_chat,hint_sent_at) values($1,'needs_answer',$2,$4,now()),($1,'reports',$3,$4,now())", [tenantId, needsAnswer, reports, owner]);
  const clientRow = (await db.from('clients').insert({ tenant_id: tenantId, phone: customer, whatsapp_jid: customer, name: 'Клиент' }).select('id').single()).data as { id: string };
  const conversation = (await db.from('conversations').insert({ tenant_id: tenantId, client_id: clientRow.id, status: 'active', bot_paused: false }).select('id').single()).data as { id: string };

  const sent: { chatId: string; text: string; id: string; replyTo?: string }[] = [];
  const groups: { id: string; name: string; participants: string[]; removed: string[] }[] = [];
  const groupOptions = { refuseEmpty: false, gone: new Set<string>() };
  let failClient = false;
  const provider: WhatsAppProvider = {
    async getSessionStatus() { return { status: 'WORKING', me: { id: '972500000009@c.us', lid: '99999999@lid' } }; },
    async sendMessage(input) {
      if (failClient && input.chatId === customer) throw new Error('network');
      const id = input.chatId.endsWith('@g.us') ? `true_${input.chatId}_MSG${sent.length}_972500000009@c.us` : `true_${input.chatId}_MSG${sent.length}`;
      sent.push({ ...input, id });
      return { id };
    },
    // Z10: owner groups by topic.
    async createGroup(_session, input) { if (groupOptions.refuseEmpty && !input.participants.length) throw new Error('participants required'); const id = `1203630000000${groups.length}@g.us`; groups.push({ id, ...input, removed: [] as string[] }); return id; },
    async removeGroupParticipants(_session, id, participants) { groups.find(g => g.id === id)!.removed.push(...participants); },
    async setGroupDescription() {},
    async setGroupSubject(_session, id, subject) { groups.find(g => g.id === id)!.name = subject; },
    async hasGroup(_session, id) { return !groupOptions.gone.has(id); },
  };

  const admissionCount = async () => Number((await pg.query<{ count: string }>("select count(*)::text as count from usage_events where tenant_id=$1 and event_type='message_received'", [tenantId])).rows[0]!.count);
  const settings = defaultsFor(tenantId);
  return {
    pg, db, tenant: tenantId, conversationId: conversation.id, clientId: clientRow.id, provider, sent, settings, groups, groupOptions,
    admissions: admissionCount,
    deny: async () => { await pg.query("update tenant_usage_limits set messages_per_month=0,messages_overridden=true where tenant_id=$1", [tenantId]); },
    fail: () => { failClient = true; },
    escalation: async (id: string) => (await pg.query('select * from escalations where id=$1', [id])).rows[0] as Record<string, unknown> & { id: string; status: string; owner_message_ids: string[]; learning_message_ids: string[]; learning_state: string; client_message_id: string | null },
    conversation: async () => (await pg.query('select * from conversations where id=$1', [conversation.id])).rows[0] as Record<string, unknown> & { bot_paused: boolean; owner_last_activity_at: string | null; assistant_introduced_at: string | null },
    notificationSettings: async () => (await pg.query('select * from notification_settings where tenant_id=$1', [tenantId])).rows[0] as Record<string, unknown> & { auto_replies_paused: boolean },
    knowledgeCount: async () => Number((await pg.query<{ count: string }>('select count(*)::text as count from knowledge_items where tenant_id=$1', [tenantId])).rows[0]!.count),
    facts: async () => (await pg.query<{ text: string; title: string | null }>("select f.text,s.title from business_facts f join knowledge_sources s on s.id=f.source_id where f.tenant_id=$1 and s.kind='owner_answer' order by f.created_at", [tenantId])).rows,
  };
}
async function seedEscalation(h: Awaited<ReturnType<typeof pgHarness>>, overrides: Partial<{ question: string; created_at: string }> = {}) {
  const row = (await h.db.from('escalations').insert({
    tenant_id: h.tenant, conversation_id: h.conversationId, client_chat_id: customer, client_name: 'Тестовый клиент',
    question: overrides.question ?? 'Можно завтра?', session: 'session', inbound_id: 'incoming', ...overrides,
  }).select('id').single()).data as { id: string };
  return row.id;
}

test('owner reply: short GOWS ID, delivery before closure, quoted confirmation only and tenant isolation', async () => {
  const h = await pgHarness();
  const input = { tenant_id: h.tenant, conversation_id: h.conversationId, client_chat_id: customer, client_name: 'Тестовый клиент', question: 'Можно завтра?', session: 'session', inbound_id: 'incoming' };
  await createEscalation(h.db, h.provider, input, h.settings); await settleAllOutboundQueues();
  assert.equal((await h.pg.query<{count:number}>("select count(*)::int as count from scheduled_jobs where job_type='escalation_timeout' and status='pending'")).rows[0]!.count, 1);
  assert.equal(h.sent.length, 2); assert.match(h.sent[0]!.text, /ассистент владельца/); assert.equal(h.sent[1]!.chatId, needsAnswer);
  let e = await h.escalation((await h.pg.query<{ id: string }>('select id from escalations limit 1')).rows[0]!.id);
  assert.equal(e.status, 'pending');
  assert.match(h.sent[1]!.text, /Тестовый клиент/);

  await handleOwnerMessage(h.db, h.provider, randomUUID(), 'session', owner, 'Ответ', replyId(h.sent[1]!.id), h.settings); await settleAllOutboundQueues();
  e = await h.escalation(e.id); assert.equal(e.status, 'pending'); assert.equal(h.sent.length, 2);

  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', owner, 'Завтра отвечу', e.owner_message_ids[0]!, h.settings); await settleAllOutboundQueues();
  e = await h.escalation(e.id); assert.equal(e.status, 'pending'); assert.equal(await h.knowledgeCount(), 0);

  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', owner, 'Да, можно', e.owner_message_ids[0]!, h.settings); await settleAllOutboundQueues();
  e = await h.escalation(e.id); assert.equal(e.status, 'delivered'); assert.ok(e.client_message_id);
  assert.equal((await h.pg.query<{count:number}>("select count(*)::int as count from scheduled_jobs where job_type='escalation_timeout' and status='cancelled'")).rows[0]!.count, 1);
  // Z12: the owner's words verbatim to the client (no model here — «{owner} пишет»), no «Запомнить?»; without extraction no fact is saved.
  const toClient = h.sent.filter(m => m.chatId === customer).at(-1)!;
  assert.equal(toClient.replyTo, undefined); assert.match(toClient.text, /«Да, можно»/);
  assert.equal(h.sent.at(-1)!.chatId, customer, 'nothing more to the owner');
  assert.equal(e.learning_state, 'declined');
  const facts = await h.facts();
  assert.equal(facts.length, 0, 'no model: never persist the question or a raw answer');
  // Z12 history: the waiting text and the forwarded answer are in the dialog.
  const stored = (await h.pg.query<{ body: string }>('select body from messages where conversation_id=$1 and from_me order by created_at', [h.conversationId])).rows.map(r => r.body);
  assert.equal(stored.length, 2); assert.match(stored[1]!, /«Да, можно»/);
});

test('failed client delivery leaves escalation open and never offers learning', async () => {
  const h = await pgHarness();
  const input = { tenant_id: h.tenant, conversation_id: h.conversationId, client_chat_id: customer, client_name: 'Тестовый клиент', question: 'Можно завтра?', session: 'session', inbound_id: 'incoming' };
  await createEscalation(h.db, h.provider, input, h.settings); h.fail(); await settleAllOutboundQueues();
  await h.pg.query("update notification_settings set behavior=jsonb_set(coalesce(behavior,'{}'::jsonb),'{outbound_retry_delays_seconds}','[0,0,0]'::jsonb) where tenant_id=$1", [h.tenant]);
  invalidateOwnerSettings(h.db,h.tenant);
  let e = await h.escalation((await h.pg.query<{ id: string }>('select id from escalations limit 1')).rows[0]!.id);
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', owner, 'Ответ', e.owner_message_ids[0]!, h.settings); await settleAllOutboundQueues();
  e = await h.escalation(e.id);
  assert.equal(e.status, 'delivery_uncertain'); assert.equal(e.learning_state, 'none'); assert.equal((await h.facts()).length, 0);
});

test('createEscalation with an all-day-off schedule promises a callback and escalates now', async () => {
  const h = await pgHarness();
  const input = { tenant_id: h.tenant, conversation_id: h.conversationId, client_chat_id: customer, client_name: 'Тестовый клиент', question: 'Можно завтра?', session: 'session', inbound_id: 'incoming' };
  const closed = { ...h.settings, behavior: { weekly_schedule: Object.fromEntries(Array.from({ length: 7 }, (_, i) => [String(i), { mode: 'day_off' }])) } };
  const before = Date.now();
  await createEscalation(h.db, h.provider, input, closed); await settleAllOutboundQueues();
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[0]!.text, /свяжется с вами/);
  assert.doesNotMatch(h.sent[0]!.text, /\d{1,2}:\d{2}/);
  assert.equal(h.sent[1]!.chatId, needsAnswer);
  const job = (await h.pg.query<{ scheduled_at: string }>('select scheduled_at from scheduled_jobs limit 1')).rows[0]!;
  assert.ok(new Date(job.scheduled_at).getTime() - before < 5 * 60 * 1000);
});

test('takeover, tenant pause and explicit resume remain separate', async () => {
  const h = await pgHarness();
  const input = { tenant_id: h.tenant, conversation_id: h.conversationId, client_chat_id: customer, client_name: 'Тестовый клиент', question: 'Можно завтра?', session: 'session', inbound_id: 'incoming' };
  await createEscalation(h.db, h.provider, input, h.settings); await settleAllOutboundQueues();
  let e = await h.escalation((await h.pg.query<{ id: string }>('select id from escalations limit 1')).rows[0]!.id);
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', owner, 'Беру на себя', e.owner_message_ids[0]!, h.settings); await settleAllOutboundQueues();
  assert.equal((await h.conversation()).bot_paused, true);
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', owner, 'Ответ', e.owner_message_ids[0]!, h.settings); await settleAllOutboundQueues();
  e = await h.escalation(e.id); assert.equal(e.status, 'pending');
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', owner, 'Пауза всё', null, h.settings); await settleAllOutboundQueues();
  assert.equal((await h.notificationSettings()).auto_replies_paused, true);
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', owner, 'Продолжить всё', null, h.settings); await settleAllOutboundQueues();
  assert.equal((await h.conversation()).bot_paused, true);
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', owner, 'Продолжить', e.owner_message_ids[0]!, h.settings); await settleAllOutboundQueues();
  assert.equal((await h.conversation()).bot_paused, false);
});

test('manual fromMe send pauses dialogue and closes pending escalation; API send is ignored', async () => {
  const h = await pgHarness();
  await seedEscalation(h, { created_at: '2026-09-08T10:00:00Z' });
  const body = { event: 'message', payload: { id: 'manual-1', from: '972500000009@c.us', to: customer, fromMe: true, source: 'app', body: 'Ответ владельца', _data: { Info: { IsFromMe: true, Chat: customer } } } };
  assert.equal(await observeOwnerOutgoing(h.db, h.tenant, body, new Date('2026-09-08T20:00:00Z')), true); await settleAllOutboundQueues();
  assert.equal((await h.conversation()).bot_paused, true);
  const e = await h.pg.query<{ status: string }>('select status from escalations limit 1');
  assert.equal(e.rows[0]!.status, 'resolved_by_owner');
  assert.equal(await observeOwnerOutgoing(h.db, h.tenant, { ...body, payload: { ...body.payload, id: 'api-1', source: 'api' } }, new Date()), false); await settleAllOutboundQueues();
});

test('owner takeover pauses the chat; Leya resumes 1 hour (task Z default) after the owner\'s LAST message, or the configured inactivity', async () => {
  const h = await pgHarness();
  await h.pg.query("update conversations set bot_paused=true,owner_last_activity_at='2026-09-08T10:00:00Z' where id=$1", [h.conversationId]);
  assert.equal(await conversationPaused(h.db, h.tenant, h.conversationId, h.settings, new Date('2026-09-08T10:59:00Z')), true);
  // The owner writes again at 10:40: the hour counts from that message, not from the takeover.
  await h.pg.query("update conversations set owner_last_activity_at='2026-09-08T10:40:00Z' where id=$1", [h.conversationId]);
  assert.equal(await conversationPaused(h.db, h.tenant, h.conversationId, h.settings, new Date('2026-09-08T11:20:00Z')), true);
  assert.equal(await conversationPaused(h.db, h.tenant, h.conversationId, { ...h.settings, behavior: { auto_resume_hours: 12 } }, new Date('2026-09-08T21:00:00Z')), true);
  assert.equal(await conversationPaused(h.db, h.tenant, h.conversationId, h.settings, new Date('2026-09-08T11:40:00Z')), false);
  assert.equal((await h.conversation()).bot_paused, false);
});

test('quiet queue uses Jerusalem time, delivers each once across concurrent schedulers', async () => {
  const h = await pgHarness();
  const night = { ...h.settings, quiet_hours_start: '20:00', quiet_hours_end: '09:00' };
  assert.equal(isWithinQuietHours(night, new Date('2026-09-08T18:00:00Z')), true);
  assert.equal(nextQuietHoursEnd(night, new Date('2026-09-08T18:00:00Z'))!.toISOString(), '2026-09-09T06:00:00.000Z');
  assert.equal(nextQuietHoursEnd(night, new Date('2026-10-24T18:00:00Z'))!.toISOString(), '2026-10-25T07:00:00.000Z');
  await h.pg.query('update notification_settings set quiet_hours_start=$2,quiet_hours_end=$3 where tenant_id=$1', [h.tenant, '20:00:00', '09:00:00']);
  const escalationId = await seedEscalation(h);
  await h.pg.query("update escalations set status='queued' where id=$1", [escalationId]);
  await h.pg.query("insert into scheduled_jobs(tenant_id,job_type,payload,status,scheduled_at) values($1,'owner_escalation',$2,'pending','2026-09-08T00:00:00Z')", [h.tenant, JSON.stringify({ escalation_id: escalationId })]);
  await runDueScheduledEscalations(h.db, () => h.provider, new Date('2026-09-08T18:00:00Z')); await settleAllOutboundQueues();
  assert.equal(h.sent.length, 0);
  await Promise.all([runDueScheduledEscalations(h.db, () => h.provider, new Date('2026-09-09T06:00:00Z')), runDueScheduledEscalations(h.db, () => h.provider, new Date('2026-09-09T06:00:00Z'))]); await settleAllOutboundQueues();
  assert.equal(h.sent.length, 1);
  assert.equal((await h.escalation(escalationId)).status, 'pending');
});

test('due escalation is cancelled after owner activity and expires after maximum age', async () => {
  for (const kind of ['owner', 'expired']) {
    const h = await pgHarness();
    const created = '2026-09-08T00:00:00Z';
    await h.pg.query("update notification_settings set behavior=$2 where tenant_id=$1", [h.tenant, JSON.stringify({ deferred_max_age_hours: 12 })]);
    if (kind === 'owner') await h.pg.query('update conversations set owner_last_activity_at=$2 where id=$1', [h.conversationId, '2026-09-08T01:00:00Z']);
    const escalationId = await seedEscalation(h, { created_at: created });
    await h.pg.query("update escalations set status='queued',created_at=$2 where id=$1", [escalationId, created]);
    await h.pg.query("insert into scheduled_jobs(tenant_id,job_type,payload,status,scheduled_at) values($1,'owner_escalation',$2,'pending',$3)", [h.tenant, JSON.stringify({ escalation_id: escalationId }), created]);
    await runDueScheduledEscalations(h.db, () => h.provider, new Date('2026-09-08T13:00:00Z')); await settleAllOutboundQueues();
    assert.equal(h.sent.length, 0);
    assert.equal((await h.escalation(escalationId)).status, kind === 'owner' ? 'resolved_by_owner' : 'expired');
  }
});

test('owner phone must differ from session; one-time numeric code binds LID and is single-use', async () => {
  const h = await pgHarness();
  await assert.rejects(saveOwnerSettings(h.db, h.tenant, { phone: '972500000009' }, { id: '972500000009@c.us' }), /отличаться/);
  const result = await saveOwnerSettings(h.db, h.tenant, { phone: '972500000002', timeZone: 'Asia/Jerusalem' }, { id: '972500000009@c.us' });
  assert.match(result.code, /^\d{6}$/);
  const settings = { ...h.settings, ...(await h.notificationSettings()) } as unknown as OwnerSettings;
  // The owner just replies with the digits from the WhatsApp message we sent them —
  // no command word required — and stray punctuation around the code is tolerated.
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', '88888888@lid', ` ${result.code}. `, null, settings); await settleAllOutboundQueues();
  let row = await h.notificationSettings();
  assert.equal(row.owner_chat_id, '88888888@lid'); assert.equal(row.owner_pairing_hash, null);
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', '77777777@lid', result.code, null, settings); await settleAllOutboundQueues();
  row = await h.notificationSettings();
  assert.equal(row.owner_chat_id, '88888888@lid');
});
test('a customer\'s six-digit message is not swallowed as a pairing attempt when no pairing is pending', async () => {
  const h = await pgHarness();
  const settings = { ...h.settings, ...(await h.notificationSettings()) } as unknown as OwnerSettings;
  assert.equal(settings.owner_pairing_hash ?? null, null);
  const handled = await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', customer, '123456', null, settings); await settleAllOutboundQueues();
  assert.equal(handled, false);
});
test('a wrong code or the right code from an unrelated sender never binds pairing', async () => {
  const h = await pgHarness();
  const result = await saveOwnerSettings(h.db, h.tenant, { phone: '972500000002', timeZone: 'Asia/Jerusalem' }, { id: '972500000009@c.us' });
  const settings = { ...h.settings, ...(await h.notificationSettings()) } as unknown as OwnerSettings;
  const wrongCode = result.code === '000000' ? '111111' : '000000';
  // Z9: the same number again keeps its confirmed chat; neither attempt rebinds it to the unrelated sender.
  const chat = (await h.notificationSettings()).owner_chat_id;
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', '55555555@c.us', wrongCode, null, settings); await settleAllOutboundQueues();
  assert.equal((await h.notificationSettings()).owner_chat_id, chat);
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', '55555555@c.us', result.code, null, settings); await settleAllOutboundQueues();
  assert.equal((await h.notificationSettings()).owner_chat_id, chat, 'a non-@lid sender must also match the owner phone');
});

test('owner phone accepts explicit international country codes from Israel and other countries', async () => {
  const h = await pgHarness();
  const result = await saveOwnerSettings(h.db, h.tenant, { phone: '+972 52-369-5741', timeZone: 'Asia/Jerusalem' }, { id: '972500000009@c.us' });
  assert.equal(result.phone, '972523695741');
  assert.equal((await h.notificationSettings()).pending_owner_phone, '972523695741');
  const settings = { ...h.settings, ...(await h.notificationSettings()) } as unknown as OwnerSettings;
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', '972523695741@c.us', result.code, null, settings); await settleAllOutboundQueues();
  assert.equal((await h.notificationSettings()).owner_chat_id, '972523695741@c.us');

  const us = await saveOwnerSettings(h.db, h.tenant, { phone: '+15551234567', timeZone: 'America/New_York' }, { id: '972500000009@c.us' });
  assert.equal(us.phone, '15551234567');
  // Z9: a set number is replaced only after the new one is confirmed.
  assert.equal((await h.notificationSettings()).owner_phone, '972523695741');
  assert.equal((await h.notificationSettings()).pending_owner_phone, '15551234567');
});
test('saveOwnerSettings rejects local numbers without a country code instead of guessing a country', async () => {
  const h = await pgHarness();
  for (const bad of ['0501234567', '501234567', '123', '', 'not a phone']) {
    await assert.rejects(saveOwnerSettings(h.db, h.tenant, { phone: bad, timeZone: 'Asia/Jerusalem' }, { id: '972500000009@c.us' }), /кодом страны/i);
  }
  assert.equal((await h.notificationSettings()).owner_phone, '972500000002', 'the prior valid phone from pgHarness setup is untouched');
});

test('complete real GOWS client and owner reply payloads traverse worker filters through delivery', async () => {
  const { handleWebhookEvent } = await import('../workers/webhook.worker.js');
  const h = await pgHarness();
  const body = JSON.parse(readFileSync('src/services/fixtures/gows-incoming-lid.json', 'utf8'));
  body.payload.from = customer; body.payload._data.Info.Chat = customer; body.payload.body = 'Неизвестный вопрос';
  await handleWebhookEvent(h.tenant, body, h.db, h.provider, null); await settleAllOutboundQueues();
  await handleWebhookEvent(h.tenant, body, h.db, h.provider, null); await settleAllOutboundQueues();
  let e = (await h.pg.query<{ id: string; status: string; client_name: string }>('select id,status,client_name from escalations limit 1')).rows[0]!;
  assert.equal(e.status, 'pending'); assert.equal(e.client_name, body.payload._data.Info.PushName);
  await h.pg.query('update notification_settings set owner_chat_id=$2 where tenant_id=$1', [h.tenant, '88888888@lid']);
  invalidateOwnerSettings(h.db, h.tenant);
  const full = await h.escalation(e.id);
  const reply = structuredClone(body);
  reply.payload.from = '88888888@lid'; reply.payload._data.Info.Chat = reply.payload.from; reply.payload.body = 'Ответ владельца'; reply.payload.replyTo = { id: full.owner_message_ids[0] };
  await handleWebhookEvent(h.tenant, reply, h.db, h.provider, null); await settleAllOutboundQueues();
  assert.equal((await h.escalation(e.id)).status, 'delivered');
  await h.pg.query('update notification_settings set auto_replies_paused=true where tenant_id=$1', [h.tenant]);
  invalidateOwnerSettings(h.db, h.tenant);
  const count = h.sent.length;
  const pausedBody=structuredClone(body);pausedBody.payload.id='paused-incoming-1';pausedBody.payload.from='55555555@lid';pausedBody.payload._data.Info.Chat='55555555@lid';pausedBody.payload._data.Info.SenderAlt='972500000055@s.whatsapp.net';pausedBody.payload.body='Хочу заказать новую услугу';
  const storedBefore=Number((await h.pg.query<{count:string}>('select count(*)::text count from messages')).rows[0]!.count);
  await handleWebhookEvent(h.tenant, pausedBody, h.db, h.provider, { async generateReply(input) {return input.systemPrompt.includes('классификатор')?{text:'{"agent":"SALE","confidence":0.95}'}:{text:'must not be delivered'};} }); await settleAllOutboundQueues();
  assert.equal(h.sent.length, count);
  assert.equal(Number((await h.pg.query<{count:string}>('select count(*)::text count from messages')).rows[0]!.count),storedBefore+1,'paused inbound is retained');
  assert.equal((await h.pg.query<{routed_agent:string}>('select c.routed_agent from conversations c join clients cl on cl.id=c.client_id where cl.whatsapp_jid=$1',['55555555@lid'])).rows[0]!.routed_agent,'SALE','paused inbound is classified');
});

test('observeOwnerOutgoing guard #1 is idempotent on a re-delivered waha_msg_id', async () => {
  const h = await pgHarness();
  await seedEscalation(h, { created_at: '2026-09-08T10:00:00Z' });
  await enqueueMessage(h.db,h.tenant,h.provider,{session:'session',chatId:customer,text:'Pending bot reply'},
    {kind:'reply',notBefore:new Date(Date.now()+60_000)});
  const body = { event: 'message', payload: { id: 'manual-7', from: '972500000009@c.us', to: customer, fromMe: true, source: 'app', body: 'Ответ владельца', _data: { Info: { IsFromMe: true, Chat: customer } } } };
  assert.equal(await observeOwnerOutgoing(h.db, h.tenant, body, new Date('2026-09-08T20:00:00Z')), true); await settleAllOutboundQueues();
  assert.equal((await h.pg.query<{status:string}>("select status from outbound_messages where text='Pending bot reply'")).rows[0]!.status,'cancelled');
  const rows = Number((await h.pg.query<{ count: string }>('select count(*)::text as count from messages')).rows[0]!.count);
  await h.pg.query('update conversations set bot_paused=false where id=$1', [h.conversationId]);
  assert.equal(await observeOwnerOutgoing(h.db, h.tenant, body, new Date('2026-09-08T20:05:00Z')), false); await settleAllOutboundQueues();
  assert.equal(Number((await h.pg.query<{ count: string }>('select count(*)::text as count from messages')).rows[0]!.count), rows, 'no duplicate stored message');
  assert.equal((await h.conversation()).bot_paused, false, 'no repeated pause/close side effects');
});

test('returning contact with assistant_introduced_at gets no repeated greeting', async () => {
  const { handleWebhookEvent } = await import('../workers/webhook.worker.js');
  const intro = 'Я ассистент владельца. Открыто с 9 до 18.';
  const ai = { async generateReply(i: { systemPrompt: string }) { return { text: i.systemPrompt.includes('классификатор намерений') ? '{"agent":"SALE","confidence":0.9}' : intro }; } };
  const run = async (introduced: boolean) => {
    const h = await pgHarness();
    await h.pg.query("insert into knowledge_items(tenant_id,type,question,answer,active) values($1,'faq','Есть ли доставка в Хайфу?','Да, доставка есть.',true)", [h.tenant]);
    await h.pg.query('update conversations set assistant_introduced_at=$2 where id=$1', [h.conversationId, introduced ? '2026-09-01T00:00:00Z' : null]);
    const body = { event: 'message', payload: { from: customer, fromMe: false, hasMedia: false, body: 'Сколько стоит доставка?', author: null, replyTo: null, _data: { Info: { Chat: customer, PushName: 'Клиент' } } } };
    await handleWebhookEvent(h.tenant, body, h.db, h.provider, ai as never); await settleAllOutboundQueues();
    return h.sent.at(-1)?.text;
  };
  assert.equal(await run(true), 'Открыто с 9 до 18.');
  assert.equal(await run(false), intro);
});

test('assistant formatting strips placeholders and defer detection does not reject substantive tomorrow answer', () => {
  assert.equal(clientText('Ответ <имя> без > скобок'), 'Ответ без скобок');
  assert.equal(clientText('Передаю в SUPPORT / SALE для уточнения'), 'Передаю в для уточнения');
  assert.equal(isDeferredAnswer('Завтра доставка с 9 до 18'), false);
  assert.equal(isDeferredAnswer('позже'), true);
  // Z14 review: a time or a plan is (or may be) the answer — never a postponement by the rule; the classifier decides.
  for (const answer of ['Завтра', 'завтра', 'Утром', 'מחר', 'tomorrow', 'Напишу ему завтра', 'Скажу ему завтра на встрече', 'Завтра на встрече обсудим', 'Завтра отвечу на встрече, приходите к 10'])
    assert.equal(isDeferredAnswer(answer), false, answer);
  for (const word of ['позже', 'Потом', 'уточню завтра', 'Завтра отвечу', 'отвечу позже', 'Не сейчас', 'занята', 'later', 'אחר כך']) assert.equal(isDeferredAnswer(word), true, word);
});

test('owner can pause any dialogue without an escalation; foreign dialogue cannot be changed', async () => {
  const h = await pgHarness();
  // A second real tenant in the SAME database (not a second PGlite instance): the point of
  // this test is that owner-workflow scopes every write by tenant_id even when it's handed
  // someone else's real, valid tenant id — a separate database would make the "foreign"
  // lookup fail on the tenants FK instead of on the intended tenant_id predicate, and mask
  // the thing being tested.
  const otherTenant = (await h.db.from('tenants').insert({ name: 'Other', business_name: 'Other', phone: '972500000099', language: 'ru', tier: 'basic', status: 'active' }).select('id').single()).data as { id: string };
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', owner, `Беру на себя ${h.conversationId}`, null, h.settings); await settleAllOutboundQueues();
  assert.equal((await h.conversation()).bot_paused, true);
  await handleOwnerMessage(h.db, h.provider, otherTenant.id, 'session', owner, `Продолжить диалог ${h.conversationId}`, null, h.settings); await settleAllOutboundQueues();
  assert.equal((await h.conversation()).bot_paused, true, 'a different tenant id cannot touch this conversation');
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', owner, `Продолжить диалог ${h.conversationId}`, null, h.settings); await settleAllOutboundQueues();
  assert.equal((await h.conversation()).bot_paused, false);
});

test('owner timezone changes quiet hours and client time converts across calendar days', async () => {
  const { waitingText } = await import('../utils/assistant-text.js');
  const { clientTimeZoneCommand } = await import('../utils/time-zone.js');
  const settings = { ...defaultsFor('t'), time_zone: 'America/New_York', quiet_hours_start: '20:00', quiet_hours_end: '09:00' };
  const now = new Date('2026-09-09T02:00:00Z');
  assert.equal(isWithinQuietHours(settings, now), true);
  const end = nextQuietHoursEnd(settings, now);
  assert.ok(end);
  assert.equal(end.toISOString(), '2026-09-09T13:00:00.000Z');
  const message = waitingText('Вопрос', { at: end, ownerZone: settings.time_zone, clientZone: 'Asia/Tokyo' });
  assert.match(message, /22:00/); assert.match(message, /ваше местное время/);
  assert.match(waitingText('Вопрос', { at: end, ownerZone: settings.time_zone }), /09:00.*время владельца/);
  assert.equal(clientTimeZoneCommand('Часовой пояс Europe/Berlin'), 'Europe/Berlin');
  assert.equal(clientTimeZoneCommand('Часовой пояс invented/Place'), null);
});

test('translation shares the forwarding call regardless of the legacy toggle', async () => {
  for (const enabled of [false, true]) {
    const h = await pgHarness();
    const settings = { ...h.settings, translate_owner_answer: enabled, behavior: { polish_owner_answer: false } };
    const input = { tenant_id: h.tenant, conversation_id: h.conversationId, client_chat_id: customer, client_name: 'Тестовый клиент', question: 'Можно завтра?', session: 'session', inbound_id: 'incoming' };
    await createEscalation(h.db, h.provider, input, settings); await settleAllOutboundQueues();
    const e = await h.escalation((await h.pg.query<{ id: string }>('select id from escalations limit 1')).rows[0]!.id);
    let calls = 0;
    // Z12: the reply classifier and the forward line are their own calls; only the formatter is counted here.
    await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', owner, 'Yes, available', e.owner_message_ids[0]!, settings, { async generateReply(input: { systemPrompt: string }) {
      if (input.systemPrompt.includes('ANSWER или DEFER')) return { text: 'ANSWER' };
      calls++; return { text: '{"intro":"Уточнила насчёт завтра","translation":"Да, доступно","follow_up":""}' }; } }); await settleAllOutboundQueues();
    assert.equal(calls, 1);
    assert.match(h.sent.filter(m => m.chatId === customer).at(-1)!.text, /Да, доступно/);
  }
});

test('timeout reminder is once, quoted reply matches it, quiet hours do not count, closure follows delivery', async () => {
  const { runEscalationTimeouts } = await import('./owner-workflow.service.js');
  const h = await pgHarness();
  await h.pg.query('update notification_settings set quiet_hours_start=$2,quiet_hours_end=$3,behavior=$4 where tenant_id=$1', [h.tenant, '20:00:00', '09:00:00', JSON.stringify({ escalation_remind_minutes: 60, escalation_close_minutes: 120 })]);
  const escalationId = await seedEscalation(h);
  await h.pg.query("update escalations set status='pending',owner_message_ids=array['initial'],pending_since='2026-09-08T16:30:00Z' where id=$1", [escalationId]);
  await runEscalationTimeouts(h.db, () => h.provider, new Date('2026-09-09T06:29:00Z')); await settleAllOutboundQueues(); assert.equal(h.sent.length, 0);
  await runEscalationTimeouts(h.db, () => h.provider, new Date('2026-09-09T06:30:00Z')); await settleAllOutboundQueues(); assert.equal(h.sent.length, 1);
  assert.equal((await h.escalation(escalationId)).owner_message_ids.length, 2);
  await runEscalationTimeouts(h.db, () => h.provider, new Date('2026-09-09T06:40:00Z')); await settleAllOutboundQueues(); assert.equal(h.sent.length, 1);
  await runEscalationTimeouts(h.db, () => h.provider, new Date('2026-09-09T07:30:00Z')); await settleAllOutboundQueues(); assert.equal(h.sent.length, 2);
  assert.equal((await h.escalation(escalationId)).status, 'closed_unanswered');
  assert.match(h.sent[1]!.text, /свяжется/);
});

function wav() {
  const bytes = Buffer.alloc(44 + 32000); bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(16000, 24); bytes.writeUInt32LE(32000, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(32000, 40); return bytes;
}
function voiceRouting(h: Awaited<ReturnType<typeof pgHarness>>) {
  return { tenant: { id: h.tenant, name: 'Business', phone: '972500000001', status: 'active', language: 'ru' }, instance: { tenant_id: h.tenant, session_name: 'session' } } as never;
}

test('voice runs full GOWS identity, quota, transcription, agent, FAQ pipeline and wipes buffer', async () => {
  const { handleVoiceUsage } = await import('./voice-usage.service.js');
  const h = await pgHarness();
  await h.pg.query("insert into knowledge_items(tenant_id,type,question,answer,active) values($1,'faq','Какая цена?','Цена 100',true)", [h.tenant]);
  const body = JSON.parse(readFileSync('src/services/fixtures/gows-incoming-lid.json', 'utf8'));
  body.payload.from = customer; body.payload._data.Info.Chat = customer; body.payload.body = null; body.payload.hasMedia = true; body.payload.media = { mimetype: 'audio/wav', url: 'http://internal/api/files/session/id.wav' };
  const bytes = wav(); let calls = 0;
  await handleVoiceUsage(h.db, voiceRouting(h), body, h.provider, { async transcribe() { calls++; return { text: 'Какая цена?', confidence: 0.99, ambiguous: false, language: 'ru' }; } }, { async download() { return bytes; } }); await settleAllOutboundQueues();
  assert.equal(calls, 1); assert.equal(await h.admissions(), 1); assert.equal(h.sent.at(-1)?.text, 'Цена 100'); assert.ok(bytes.every(b => b === 0));
  for (const type of ['message_received', 'message_sent', 'stt_call', 'voice_received']) {
    const rows = (await h.pg.query<{ agent: string }>('select agent from usage_events where tenant_id=$1 and event_type=$2', [h.tenant, type])).rows;
    assert.ok(rows.length, `expected at least one ${type} event`);
    assert.ok(rows.every(r => typeof r.agent === 'string' && r.agent.length > 0));
  }
  const message = (await h.pg.query<{ body: string; raw_payload: { payload: { media: unknown } } }>('select body,raw_payload from messages limit 1')).rows[0]!;
  assert.equal(message.body, 'Какая цена?'); assert.equal(message.raw_payload.payload.media, null);
});

test('voice pause and quota stop STT; uncertainty asks for clarification without FAQ', async () => {
  const { handleVoiceUsage } = await import('./voice-usage.service.js');
  for (const mode of ['paused', 'denied', 'uncertain', 'disabled']) {
    const h = await pgHarness();
    if (mode === 'paused') await h.pg.query('update conversations set bot_paused=true where id=$1', [h.conversationId]);
    if (mode === 'denied') await h.deny();
    let calls = 0, downloads = 0;
    const body = JSON.parse(readFileSync('src/services/fixtures/gows-incoming-lid.json', 'utf8'));
    body.payload.from = customer; body.payload._data.Info.Chat = customer; body.payload.body = null; body.payload.hasMedia = true; body.payload.media = { mimetype: 'audio/wav', url: 'http://internal/api/files/session/id.wav' };
    await handleVoiceUsage(h.db, voiceRouting(h), body, h.provider, mode === 'disabled' ? null : { async transcribe() { calls++; return { text: 'Неясно завтра', confidence: 0.4, ambiguous: true, language: 'ru' }; } }, { async download() { downloads++; return wav(); } }); await settleAllOutboundQueues();
    assert.equal(calls, mode === 'uncertain' ? 1 : 0);
    if (mode === 'paused') {
      assert.equal(downloads, 0); assert.equal(await h.admissions(), 0); assert.equal(h.sent.length, 0);
      assert.equal(Number((await h.pg.query<{count:string}>("select count(*)::text count from messages where msg_type='voice'")).rows[0]!.count),1);
      const first = (await h.pg.query<{ event_type: string }>('select event_type from usage_events limit 1')).rows[0];
      assert.equal(first?.event_type, 'message_observed');
    } else {
      assert.match(h.sent.filter(m => m.chatId === customer).at(-1)!.text, mode === 'uncertain' ? /уточните/ : mode === 'denied' ? /недоступны/ : /не удалось распознать/);
    }
  }
});

test('voice opt-out exits before download, STT, admission or client response', async () => {
  const { handleVoiceUsage } = await import('./voice-usage.service.js');
  const h = await pgHarness();
  await h.pg.query('update clients set auto_reply_allowed=false where id=$1', [h.clientId]);
  const body = JSON.parse(readFileSync('src/services/fixtures/gows-incoming-lid.json', 'utf8'));
  body.payload.from = customer; body.payload._data.Info.Chat = customer; body.payload.body = null; body.payload.hasMedia = true; body.payload.media = { mimetype: 'audio/wav', url: 'http://internal/api/files/session/id.wav' };
  let transcriptions = 0, downloads = 0;
  await handleVoiceUsage(h.db, voiceRouting(h), body, h.provider, { async transcribe() { transcriptions++; return { text: 'Текст', confidence: 1, ambiguous: false, language: 'ru' }; } }, { async download() { downloads++; return wav(); } }); await settleAllOutboundQueues();
  assert.equal(downloads, 0); assert.equal(transcriptions, 0); assert.equal(await h.admissions(), 0); assert.equal(h.sent.length, 0);
  const first = (await h.pg.query<{ metadata: { reason: string } }>('select metadata from usage_events limit 1')).rows[0]!;
  assert.equal(first.metadata.reason, 'client_opt_out');
});

async function ownerAnswerRun(settings: Partial<OwnerSettings>, question: string, answer: string, ai: Parameters<typeof handleOwnerMessage>[8]) {
  const h = await pgHarness();
  await h.pg.query("insert into knowledge_items(tenant_id,type,question,answer,active) values($1,'faq','Сколько стоит маникюр?','Маникюр 120 шекелей',true)", [h.tenant]);
  const input = { tenant_id: h.tenant, conversation_id: h.conversationId, client_chat_id: customer, client_name: 'Клиент', question, session: 'session', inbound_id: 'incoming' };
  await createEscalation(h.db, h.provider, input, { ...h.settings, ...settings }); await settleAllOutboundQueues();
  const e = await h.escalation((await h.pg.query<{ id: string }>('select id from escalations limit 1')).rows[0]!.id);
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', owner, answer, e.owner_message_ids[0]!, { ...h.settings, ...settings }, ai); await settleAllOutboundQueues();
  const delivered = await h.escalation(e.id);
  return { h, delivered, text: h.sent.filter(m => m.chatId === customer).at(-1)!.text };
}

const forwarding = (intro: string, followUp: string, defer = false) => ({ prompts: [] as string[], async generateReply(input: { systemPrompt: string; userMessage: string }) {
  this.prompts.push(input.systemPrompt);
  if (input.systemPrompt.includes('ANSWER или DEFER')) return { text: defer ? 'DEFER' : 'ANSWER' };
  return { text: JSON.stringify({ intro, follow_up: followUp }) }; } });

test('Z12: the owner answer goes verbatim after «Уточнила у … насчёт …», then the short follow-up', async () => {
  const ai = forwarding('Уточнила у Юрия насчёт записи в субботу', 'Записать вас на субботу?');
  const yes = await ownerAnswerRun({}, 'Можно в субботу?', 'да', ai);
  assert.equal(yes.delivered.status, 'delivered'); assert.equal(yes.delivered.answer, 'да');
  assert.equal(yes.text, 'Уточнила у Юрия насчёт записи в субботу:\n\n«да»\n\nЗаписать вас на субботу?');
  assert.ok(ai.prompts.some(p => /intro — на языке клиента \(русский\)/.test(p)));
  const off = await ownerAnswerRun({ behavior: { polish_owner_answer: false } }, 'Можно в субботу?', 'да', forwarding('Уточнила у Юрия насчёт субботы', 'Лишняя реплика.'));
  assert.equal(off.text, 'Уточнила у Юрия насчёт субботы:\n\n«да»', '«Дописывать мои короткие ответы» off — no follow-up');
  const down = await ownerAnswerRun({}, 'Можно в субботу?', 'да', { async generateReply() { throw new Error('down'); } });
  assert.equal(down.delivered.status, 'delivered'); assert.match(down.text, /пишет:\n\n«да»$/);
});

test('Z12: a postponement is not forwarded and the question stays open; a client who left gets nothing, without extraction no fact is saved', async () => {
  const later = await ownerAnswerRun({}, 'Можно в субботу?', 'гляну вечером', forwarding('x', 'y', true));
  assert.equal(later.delivered.status, 'pending');
  assert.equal(later.h.sent.filter(m => m.chatId === customer).length, 1, 'only the waiting text');
  const h = await pgHarness();
  const input = { tenant_id: h.tenant, conversation_id: h.conversationId, client_chat_id: customer, client_name: 'Клиент', question: 'Есть ли доставка?', session: 'session', inbound_id: 'incoming' };
  await createEscalation(h.db, h.provider, input, h.settings); await settleAllOutboundQueues();
  await h.pg.query("insert into messages(conversation_id,tenant_id,from_me,body,msg_type) values($1,$2,false,'Нет, спасибо, уже заказал в другом месте','text')", [h.conversationId, h.tenant]);
  const e = await h.escalation((await h.pg.query<{ id: string }>('select id from escalations limit 1')).rows[0]!.id);
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', owner, 'Да, доставляем по городу', e.owner_message_ids[0]!, h.settings, forwarding('x', 'y')); await settleAllOutboundQueues();
  assert.equal((await h.escalation(e.id)).status, 'client_left');
  assert.equal(h.sent.filter(m => m.chatId === customer).length, 1, 'not forwarded');
  assert.match(h.sent.at(-1)!.text, /Клиент уже попрощался/);
  assert.equal((await h.facts()).length,0);
});

test('Z12: simulator returns exactly the text real delivery sends for the same input', async () => {
  const { simulateOwnerAnswer } = await import('./simulator.service.js');
  const { mkdtemp, rm } = await import('node:fs/promises'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const ai = forwarding('Уточнила у Юрия насчёт субботы', 'Записать вас?');
  const real = await ownerAnswerRun({}, 'Можно в субботу?', 'да', ai);
  const session = randomUUID(), root = await mkdtemp(join(tmpdir(), 'leya-owner-sim-'));
  try {
    await real.h.pg.query('insert into simulator_sessions(tenant_id,id,introduced) values($1,$2,true)', [real.h.tenant, session]);
    await real.h.pg.query('insert into simulator_messages(tenant_id,session_id,from_me,body) values($1,$2,false,$3)', [real.h.tenant, session, 'Можно в субботу?']);
    const simulated = await simulateOwnerAnswer(real.h.db, real.h.tenant, session, 'да', ai, { root });
    assert.equal(simulated.reply, real.text);
    const saved = await real.h.pg.query<{ body: string }>('select body from simulator_messages where session_id=$1 and from_me order by sequence desc limit 1', [session]);
    assert.equal(saved.rows[0]!.body, real.text);
    const events = await real.h.pg.query<{ purpose: string; simulation: string | null }>("select metadata->>'purpose' purpose,metadata->>'simulation' simulation from usage_events where tenant_id=$1 and event_type='model_call' and metadata->>'purpose' like 'owner_answer_%' order by created_at", [real.h.tenant]);
    assert.deepEqual(events.rows.map(r => [r.purpose, r.simulation]), [['owner_answer_forward', null], ['owner_answer_forward', 'true']]);
    await assert.rejects(simulateOwnerAnswer(real.h.db, real.h.tenant, randomUUID(), 'да', ai, { root }), (e: { status?: number }) => e.status === 409);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('echo of our own send before messages.waha_msg_id is stamped never pauses the dialogue', async () => {
  const h = await pgHarness();
  const echo = (id: string, text: string) => ({ event: 'message', payload: { id, from: '972500000009@c.us', to: customer, fromMe: true, source: 'app', body: text, _data: { Info: { IsFromMe: true, Chat: customer } } } });
  // Stage 1: the sender stamped outbound_messages.waha_msg_id, the linked messages row is not stamped yet.
  await h.pg.query("insert into outbound_messages(tenant_id,session,chat_id,text,kind,priority,status,dedupe_key,waha_msg_id,started_at) values($1,'session',$2,'Ответ бота','reply',0,'sent','echo-1',$3,now())", [h.tenant, customer, `true_${customer}_ECHO1`]);
  assert.equal(await observeOwnerOutgoing(h.db, h.tenant, echo(`true_${customer}_ECHO1`, 'Ответ бота')), false);
  // Stage 2: the echo overtakes even sendText's return — row still `sending`, matched by contact and text.
  await h.pg.query("insert into outbound_messages(tenant_id,session,chat_id,text,kind,priority,status,dedupe_key,started_at) values($1,'session',$2,'Второй ответ','reply',0,'sending','echo-2',now())", [h.tenant, customer]);
  assert.equal(await observeOwnerOutgoing(h.db, h.tenant, echo('UNKNOWN2', 'Второй ответ')), false);
  assert.equal((await h.conversation()).bot_paused, false);
  // A genuinely manual message with different text still means owner takeover.
  assert.equal(await observeOwnerOutgoing(h.db, h.tenant, echo('MANUAL3', 'Я сам отвечу')), true);
  assert.equal((await h.conversation()).bot_paused, true);
});

// ---- Task Z: owner interview ------------------------------------------------------------------------------
async function interviewHarness() {
  const h = await pgHarness();
  await h.pg.query("insert into whatsapp_instances(tenant_id,waha_url,session_name,status) values($1,'http://waha','session','WORKING') on conflict (tenant_id) do update set session_name='session'", [h.tenant]);
  const { importOwnerQuestions, runOwnerInterview } = await import('./owner-interview.service.js');
  await importOwnerQuestions(h.db, h.tenant, '# Вопросы\n- [normal] Как вас называть?\n- [launch] В какие дни вы принимаете?\n- [launch] Нужна ли предоплата?');
  // Z11: the first day's questions are answered in the cabinet; these tests start from a later day, one question a day.
  await h.pg.query("update owner_questions set created_at='2026-09-01T09:00:00Z' where tenant_id=$1", [h.tenant]);
  await h.pg.query(`update notification_settings set behavior=coalesce(behavior,'{}'::jsonb)||'{"owner_interview_daily_limit":1}' where tenant_id=$1`, [h.tenant]);
  invalidateOwnerSettings(h.db, h.tenant);
  const run = async (at: string) => { const r = await runOwnerInterview(h.db, h.tenant, h.provider, new Date(at)); await settleAllOutboundQueues(); return r; };
  const question = async (text: string) => (await h.pg.query('select * from owner_questions where question=$1', [text])).rows[0] as { status: string; postponed_count: number; answer_source_id: string | null };
  return { ...h, run, question };
}

test('owner interview: launch questions first, one at a time; a quoted answer → fact with its source → "Записала" → next question', async () => {
  const h = await interviewHarness();
  await h.run('2026-09-30T09:00:00Z');
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0]!.text, /В какие дни вы принимаете\?/, 'launch before normal');
  assert.equal(h.sent[0]!.chatId, needsAnswer);
  assert.equal((await h.run('2026-09-30T09:05:00Z')).sent, null, 'the next one waits for the answer');
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', owner, 'Вс–чт с 10 до 19, пятница до 14', h.sent[0]!.id, h.settings); await settleAllOutboundQueues();
  const answered = await h.question('В какие дни вы принимаете?');
  assert.equal(answered.status, 'answered');
  const source = (await h.pg.query<{ kind: string; title: string; original_text: string }>('select kind,title,original_text from knowledge_sources where id=$1', [answered.answer_source_id])).rows[0]!;
  assert.equal(source.kind, 'owner_answer'); assert.match(source.title, /^Ответ владельца в WhatsApp, \d{4}-\d{2}-\d{2}$/);
  const facts = (await h.pg.query<{ text: string; status: string; created_by: string }>("select text,status,created_by from business_facts where tenant_id=$1", [h.tenant])).rows;
  assert.deepEqual(facts.map(f => [f.text, f.status]), [['Вс–чт с 10 до 19, пятница до 14', 'active']], 'no key in tests: the answer itself becomes the fact');
  assert.match(h.sent.find(m => /^Записала:/.test(m.text))!.text, /Вс–чт с 10 до 19/);
  // Z11: at most one message a day — the next question comes the next day.
  assert.equal((await h.run('2026-09-30T09:10:00Z')).sent, null, 'not twice on the same day');
  await h.run('2026-10-01T09:10:00Z');
  assert.match(h.sent.at(-1)!.text, /Нужна ли предоплата\?/);
  // Without a quote: the only question out, no client waiting → it is the answer.
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', owner, 'Предоплата не нужна', null, h.settings); await settleAllOutboundQueues();
  assert.equal((await h.question('Нужна ли предоплата?')).status, 'answered');
});

test('owner interview: "пропустить" twice → cabinet only; limits per day; quiet hours; a waiting client goes first', async () => {
  const h = await interviewHarness();
  await h.pg.query("update notification_settings set behavior=$2 where tenant_id=$1", [h.tenant, JSON.stringify({ owner_interview_first_batch: 1, owner_interview_daily_limit: 1 })]);
  invalidateOwnerSettings(h.db, h.tenant);
  await h.run('2026-09-30T09:00:00Z');
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', owner, 'пропустить', h.sent[0]!.id, h.settings); await settleAllOutboundQueues();
  assert.equal(h.sent.at(-1)!.text, 'Хорошо, спрошу позже.');
  assert.equal((await h.question('В какие дни вы принимаете?')).status, 'open');
  assert.equal((await h.run('2026-09-30T10:00:00Z')).sent, null, 'first-day limit (1) used');
  const nextDay = await h.run('2026-10-01T09:00:00Z');
  assert.ok(nextDay.sent);
  const out = h.sent.at(-1)!;
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', owner, 'потом', out.id, h.settings); await settleAllOutboundQueues();
  const skipped = await h.pg.query<{ status: string; postponed_count: number }>("select status,postponed_count from owner_questions where postponed_count>0 order by postponed_count desc");
  assert.ok(skipped.rows.length >= 1);
  // The same question postponed twice goes to the cabinet only.
  await h.pg.query("update owner_questions set status='sent',postponed_count=1 where question='Нужна ли предоплата?'");
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', owner, 'не знаю', null, h.settings); await settleAllOutboundQueues();
  assert.equal((await h.question('Нужна ли предоплата?')).status, 'cabinet_only');
  // Quiet hours and a waiting client.
  await h.pg.query("update notification_settings set quiet_hours_start='20:00:00',quiet_hours_end='09:00:00' where tenant_id=$1", [h.tenant]);
  invalidateOwnerSettings(h.db, h.tenant);
  assert.equal((await h.run('2026-10-02T20:30:00Z')).sent, null);
  await seedEscalation(h);
  assert.equal((await h.run('2026-10-02T09:30:00Z')).sent, null, 'client escalations go first');
});

test('owner interview: a voice answer is transcribed (service limits, audio wiped) and recorded like text', async () => {
  const { handleVoiceUsage } = await import('./voice-usage.service.js');
  const h = await interviewHarness();
  await h.run('2026-09-30T09:00:00Z');
  const body = JSON.parse(readFileSync('src/services/fixtures/gows-incoming-lid.json', 'utf8'));
  body.payload.from = owner; body.payload._data.Info.Chat = owner; body.payload._data.Info.Sender = owner; body.payload.body = null; body.payload.hasMedia = true;
  body.payload.media = { mimetype: 'audio/wav', url: 'http://internal/api/files/session/id.wav' };
  body.payload.replyTo = { id: h.sent[0]!.id };
  const bytes = wav();
  await handleVoiceUsage(h.db, voiceRouting(h), body, h.provider, { async transcribe() { return { text: 'Принимаю по вторникам и четвергам', confidence: 0.99, ambiguous: false, language: 'ru' }; } }, { async download() { return bytes; } });
  await settleAllOutboundQueues();
  assert.ok(bytes.every(b => b === 0), 'audio wiped');
  assert.equal((await h.question('В какие дни вы принимаете?')).status, 'answered');
  assert.equal(await h.admissions(), 0, 'not the client monthly limit');
  const stt = (await h.pg.query<{ metadata: Record<string, unknown> }>("select metadata from usage_events where event_type='stt_call'")).rows[0]!;
  assert.equal(stt.metadata.purpose, 'owner_voice');
});

test('Z6 onboarding: owner number before the QR is saved without a code; after the connection the code is sent and pairing completes', async () => {
  const h = await pgHarness();
  await h.pg.query('update notification_settings set owner_phone=null, owner_chat_id=null where tenant_id=$1', [h.tenant]);
  let status = 'SCAN_QR_CODE';
  const provider: WhatsAppProvider = { ...h.provider, async getSessionStatus() { return status === 'WORKING' ? { status, me: { id: '972500000009@c.us', lid: '99999999@lid' } } : { status }; } };
  const send = async (session: string, chatId: string, text: string) => { await enqueueMessage(h.db, h.tenant, provider, { session, chatId, text }, { kind: 'owner_notice' }); };
  const body = { phone: '+972 50-000-0002', timeZone: 'Asia/Jerusalem', quietStart: '22:00', quietEnd: '07:00' };

  // No session at all, then a session still waiting for the QR: the number is kept, no code, nothing sent.
  assert.deepEqual(await submitOwnerSettings(h.db, h.tenant, body, provider, null, send), { sent: false, pending: 'whatsapp' });
  assert.deepEqual(await submitOwnerSettings(h.db, h.tenant, body, provider, 'session', send), { sent: false, pending: 'whatsapp' });
  await settleAllOutboundQueues();
  let row = await h.notificationSettings();
  assert.equal(row.owner_phone, '972500000002'); assert.equal(row.owner_chat_id, null); assert.equal(row.owner_pairing_hash, null, 'no pairing pending — customer messages are not intercepted');
  assert.equal(h.sent.length, 0);
  invalidateOwnerSettings(h.db, h.tenant);
  const saved = await loadOwnerSettings(h.db, h.tenant);
  assert.equal(saved.time_zone, 'Asia/Jerusalem'); assert.equal(saved.quiet_hours_start?.slice(0, 5), '22:00');

  // QR scanned: the onboarding returns to the owner step, the same request now sends the code to the saved number.
  status = 'WORKING';
  assert.deepEqual(await submitOwnerSettings(h.db, h.tenant, { phone: saved.owner_phone, timeZone: 'Asia/Jerusalem', quietStart: '22:00', quietEnd: '07:00' }, provider, 'session', send), { sent: true });
  await settleAllOutboundQueues();
  const message = h.sent.find(m => m.chatId === '972500000002@c.us');
  const code = /\b(\d{6})\b/.exec(message?.text ?? '')?.[1];
  assert.ok(code, 'the pairing code went to the owner number');
  const settings = { ...h.settings, ...(await h.notificationSettings()) } as unknown as OwnerSettings;
  await handleOwnerMessage(h.db, provider, h.tenant, 'session', '88888888@lid', code!, null, settings); await settleAllOutboundQueues();
  row = await h.notificationSettings();
  assert.equal(row.owner_chat_id, '88888888@lid', 'paired'); assert.equal(row.owner_pairing_hash, null);
  // Z10: the business number itself = one number for business and personal: saved as the owner, no code to oneself.
  const sentBefore = h.sent.length;
  assert.deepEqual(await submitOwnerSettings(h.db, h.tenant, { phone: '972500000009', timeZone: 'Asia/Jerusalem' }, provider, 'session', send), { sent: false, sameNumber: true });
  row = await h.notificationSettings();
  assert.deepEqual([row.owner_phone, row.owner_chat_id, row.owner_pairing_hash], ['972500000009', '972500000009@c.us', null]);
  await settleAllOutboundQueues(); assert.equal(h.sent.length, sentBefore, 'nothing is sent to the own chat');
});

test('Z8: interview questions follow owner_language — a gap question queued in Russian is sent and shown in Hebrew', async () => {
  const h = await pgHarness();
  await h.pg.query("insert into whatsapp_instances(tenant_id,waha_url,session_name,status) values($1,'http://waha','session','WORKING') on conflict (tenant_id) do update set session_name='session'", [h.tenant]);
  const { GAP_QUESTIONS } = await import('../config/instructions.js');
  const { ownerQuestionCards, runOwnerInterview } = await import('./owner-interview.service.js');
  const { saveRuntimeSettings } = await import('./runtime-settings.service.js');
  await h.pg.query("insert into owner_questions(tenant_id,question,priority,source,topic,created_at) values($1,$2,'launch','gap','booking','2026-09-01T09:00:00Z')", [h.tenant, GAP_QUESTIONS.booking!.ru]);
  await saveRuntimeSettings(h.db, h.tenant, { owner_language: 'he' });
  invalidateOwnerSettings(h.db, h.tenant);
  await runOwnerInterview(h.db, h.tenant, h.provider, new Date('2026-09-30T09:00:00Z')); await settleAllOutboundQueues();
  assert.equal(h.sent.length, 1);
  assert.ok(h.sent[0]!.text.includes(GAP_QUESTIONS.booking!.he), 'the question in Hebrew');
  assert.doesNotMatch(h.sent[0]!.text, /[Ѐ-ӿ]/, 'no Russian left in the message');
  assert.equal((await ownerQuestionCards(h.db, h.tenant))[0]!.question, GAP_QUESTIONS.booking!.he);
});

test('Z8 review: operator questions follow owner_language too — translated on import, or at send; never sent in another language', async () => {
  const h = await pgHarness();
  await h.pg.query("insert into whatsapp_instances(tenant_id,waha_url,session_name,status) values($1,'http://waha','session','WORKING') on conflict (tenant_id) do update set session_name='session'", [h.tenant]);
  const { importOwnerQuestions, ownerQuestionCards, runOwnerInterview } = await import('./owner-interview.service.js');
  const { saveRuntimeSettings } = await import('./runtime-settings.service.js');
  let calls = 0;
  const translator = (ok: boolean) => ({ async generateReply() { calls++; return { text: ok ? JSON.stringify({ ru: 'Нужна ли предоплата?', he: 'האם צריך מקדמה?', en: 'Is a deposit needed?' }) : 'не JSON' }; } });
  await saveRuntimeSettings(h.db, h.tenant, { owner_language: 'he' });
  invalidateOwnerSettings(h.db, h.tenant);
  await importOwnerQuestions(h.db, h.tenant, '- [launch] Нужна ли предоплата?', { taskAI: translator(true) as never });
  await h.pg.query("update owner_questions set created_at='2026-09-01T09:00:00Z' where tenant_id=$1", [h.tenant]);
  assert.equal(calls, 1, 'one call per imported question');
  assert.equal((await ownerQuestionCards(h.db, h.tenant))[0]!.question, 'האם צריך מקדמה?');
  await runOwnerInterview(h.db, h.tenant, h.provider, new Date('2026-09-30T09:00:00Z'), { taskAI: translator(true) as never }); await settleAllOutboundQueues();
  assert.equal(calls, 1, 'stored translation, no second call');
  assert.ok(h.sent[0]!.text.includes('האם צריך מקדמה?')); assert.doesNotMatch(h.sent[0]!.text, /[Ѐ-ӿ]/);

  // A question imported before the translations (no text in Hebrew): translated at send; a bad answer → it waits.
  await h.pg.query("update owner_questions set status='answered' where tenant_id=$1", [h.tenant]);
  await h.pg.query("insert into owner_questions(tenant_id,question,priority,source,created_at) values($1,'Как вас называть?','launch','operator','2026-09-01T09:00:00Z')", [h.tenant]);
  const waited = await runOwnerInterview(h.db, h.tenant, h.provider, new Date('2026-10-01T09:00:00Z'), { taskAI: translator(false) as never }); await settleAllOutboundQueues();
  assert.equal(waited.sent, null); assert.equal(h.sent.length, 1, 'not sent in Russian');
  const sent = await runOwnerInterview(h.db, h.tenant, h.provider, new Date('2026-10-01T10:00:00Z'), { taskAI: translator(true) as never }); await settleAllOutboundQueues();
  assert.ok(sent.sent); assert.doesNotMatch(h.sent.at(-1)!.text, /[Ѐ-ӿ]/);
});

test('Z8 review: question translation is a paid service call under the knowledge-service limits — over the limit nothing is called', async () => {
  const previous = process.env.KNOWLEDGE_LIMIT_STATE_DIR;
  process.env.KNOWLEDGE_LIMIT_STATE_DIR = `/tmp/leya-translate-limit-${process.pid}-${Date.now()}`;
  try {
    const h = await pgHarness();
    await h.pg.query("insert into whatsapp_instances(tenant_id,waha_url,session_name,status) values($1,'http://waha','session','WORKING') on conflict (tenant_id) do update set session_name='session'", [h.tenant]);
    const { importOwnerQuestions, runOwnerInterview } = await import('./owner-interview.service.js');
    const { saveRuntimeSettings } = await import('./runtime-settings.service.js');
    await saveRuntimeSettings(h.db, h.tenant, { owner_language: 'he', knowledge_indexing_hourly_limit: 1, knowledge_indexing_daily_limit: 1 });
    invalidateOwnerSettings(h.db, h.tenant);
    let calls = 0;
    const ai = { async generateReply() { calls++; return { text: JSON.stringify({ ru: 'Вопрос?', he: 'שאלה?', en: 'Question?' }) }; } };
    await importOwnerQuestions(h.db, h.tenant, '- [launch] Первый вопрос?\n- [launch] Второй вопрос?', { taskAI: ai as never });
    assert.equal(calls, 1, 'the second translation is over the limit: no call');
    await h.pg.query("update owner_questions set status='answered' where tenant_id=$1 and translations <> '{}'::jsonb", [h.tenant]);
    const r = await runOwnerInterview(h.db, h.tenant, h.provider, new Date(), { taskAI: ai as never }); await settleAllOutboundQueues();
    assert.equal(calls, 1, 'at send too: no call over the limit');
    assert.equal(r.sent, null); assert.equal(h.sent.length, 0, 'the untranslated question waits');
  } finally { process.env.KNOWLEDGE_LIMIT_STATE_DIR = previous; }
});

test('Z9: a new owner number waits for confirmation; questions keep going to the old one until the code comes from the new number', async () => {
  const h = await pgHarness();
  const first = await saveOwnerSettings(h.db, h.tenant, { phone: '972523695741' }, { id: '972500000009@c.us' });
  let settings = { ...h.settings, ...(await h.notificationSettings()) } as unknown as OwnerSettings;
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', '972523695741@c.us', first.code, null, settings); await settleAllOutboundQueues();
  const quietBefore = (await h.notificationSettings()).quiet_hours_start;
  const next = await saveOwnerSettings(h.db, h.tenant, { phone: '972541112233' }, { id: '972500000009@c.us' });
  invalidateOwnerSettings(h.db, h.tenant);
  let loaded = await loadOwnerSettings(h.db, h.tenant);
  assert.deepEqual([loaded.owner_phone, loaded.owner_chat_id, loaded.pending_owner_phone], ['972523695741', '972523695741@c.us', '972541112233']);
  assert.equal(ownerDestination(loaded), '972523695741@c.us', 'questions and requests still go to the confirmed number');
  assert.equal((await h.notificationSettings()).quiet_hours_start, quietBefore, 'a phone change without quiet hours leaves them as they are');
  // The code from the old number does not confirm the new one.
  settings = { ...h.settings, ...(await h.notificationSettings()) } as unknown as OwnerSettings;
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', '972523695741@c.us', next.code, null, settings); await settleAllOutboundQueues();
  assert.equal((await h.notificationSettings()).owner_phone, '972523695741');
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', '972541112233@c.us', next.code, null, settings); await settleAllOutboundQueues();
  invalidateOwnerSettings(h.db, h.tenant);
  loaded = await loadOwnerSettings(h.db, h.tenant);
  assert.deepEqual([loaded.owner_phone, loaded.owner_chat_id, loaded.pending_owner_phone], ['972541112233', '972541112233@c.us', null]);
});

test('Z9 review: with WhatsApp stopped a new number does not replace the confirmed one; it is confirmed after the connection', async () => {
  const h = await pgHarness();
  const before = await h.notificationSettings();
  assert.ok(before.owner_chat_id, 'the harness owner is confirmed');
  const stopped = { ...h.provider, getSessionStatus: async () => ({ status: 'STOPPED' }) } as unknown as typeof h.provider;
  const result = await submitOwnerSettings(h.db, h.tenant, { phone: '972541112233' }, stopped, 'session', async () => { throw new Error('nothing is sent'); });
  assert.deepEqual(result, { sent: false, pending: 'whatsapp' });
  invalidateOwnerSettings(h.db, h.tenant);
  const loaded = await loadOwnerSettings(h.db, h.tenant);
  assert.deepEqual([loaded.owner_phone, loaded.owner_chat_id, loaded.pending_owner_phone], [before.owner_phone, before.owner_chat_id, '972541112233']);
  assert.equal(ownerDestination(loaded), before.owner_chat_id, 'questions still go to the confirmed number');
  // After the connection the same request sends the code to the new number; the old one stays until it comes back.
  const next = await saveOwnerSettings(h.db, h.tenant, { phone: '972541112233' }, { id: '972500000009@c.us' });
  const settings = { ...h.settings, ...(await h.notificationSettings()) } as unknown as OwnerSettings;
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', '972541112233@c.us', next.code, null, settings); await settleAllOutboundQueues();
  assert.equal((await h.notificationSettings()).owner_phone, '972541112233');
});

// ---------------------------------------------------------------- Z10: owner groups by topic
const businessId = '972500000009@c.us';
const groupMessage = (chat: string, text: string, options: { from?: string; fromMe?: boolean; source?: string; id?: string; quoted?: string } = {}) => ({
  event: 'message.any', session: 'session', me: { id: businessId },
  payload: { id: options.id ?? `false_${chat}_G${Math.random().toString(36).slice(2)}`, from: chat, fromMe: options.fromMe === true, body: text, hasMedia: false,
    ...(options.source ? { source: options.source } : {}), ...(options.fromMe ? {} : { participant: options.from ?? owner }),
    ...(options.quoted ? { replyTo: { id: options.quoted } } : {}),
    _data: { Info: { Chat: chat, IsGroup: true, IsFromMe: options.fromMe === true, ...(options.fromMe ? {} : { Sender: options.from ?? owner }) } } },
});
async function escalate(h: Awaited<ReturnType<typeof pgHarness>>, question = 'Можно завтра?', inbound = randomUUID()) {
  await createEscalation(h.db, h.provider, { tenant_id: h.tenant, conversation_id: h.conversationId, client_chat_id: customer, client_name: 'Клиент', question, session: 'session', inbound_id: inbound },
    { ...h.settings, ...(await h.notificationSettings()) } as unknown as OwnerSettings); await settleAllOutboundQueues();
}
const channels = async (h: Awaited<ReturnType<typeof pgHarness>>) => (await h.pg.query<{ topic: string; chat_id: string; status: string }>('select topic,chat_id,status from owner_channels where tenant_id=$1 order by created_at', [h.tenant])).rows;

test('Z10: separate numbers — the «Нужен ответ» group is created at the first question with the owner in it; the private chat hears once where messages go', async () => {
  const h = await pgHarness({ withGroups: false });
  await h.pg.query("insert into assistant_profiles(tenant_id,assistant_name) values($1,'Мира') on conflict (tenant_id) do update set assistant_name='Мира'", [h.tenant]);
  await h.pg.query(`update notification_settings set behavior=coalesce(behavior,'{}'::jsonb)||'{"owner_language":"ru"}' where tenant_id=$1`, [h.tenant]);
  assert.equal(h.groups.length, 0, 'nothing is created in advance');
  await escalate(h);
  assert.equal(h.groups.length, 1, 'only the topic that has a message');
  assert.deepEqual([h.groups[0]!.name, h.groups[0]!.participants], ['Мира · Нужен ответ', [owner]]);
  assert.deepEqual((await channels(h)).map(c => [c.topic, c.status]), [['needs_answer', 'active']]);
  const inGroup = h.sent.filter(m => m.chatId === h.groups[0]!.id);
  assert.match(inGroup[0]!.text, /^Сюда приходят вопросы клиентов и заявки/, 'Z15: the hint is the first message of a new group');
  assert.match(inGroup[1]!.text, /Можно завтра\?/, 'the question is in the group');
  const moved = h.sent.filter(m => m.chatId === owner);
  assert.equal(moved.length, 1); assert.match(moved[0]!.text, /«Мира · Нужен ответ» и «Мира · Отчёты»/);
  await escalate(h, 'А в субботу?');
  assert.equal(h.groups.length, 1, 'the stored group is reused');
  assert.equal(h.sent.filter(m => m.chatId === owner).length, 1, 'the private-chat line is sent once');
});

test('Z10: one number for business and personal — a group without participants; nothing goes to the chat with oneself', async () => {
  const h = await pgHarness({ withGroups: false });
  await h.pg.query("update notification_settings set owner_phone='972500000009', owner_chat_id=$2 where tenant_id=$1", [h.tenant, businessId]);
  await escalate(h);
  assert.equal(h.groups.length, 1); assert.deepEqual(h.groups[0]!.participants, []);
  assert.equal(h.groups[0]!.name, 'Leya · Нужен ответ', 'global default');
  assert.ok(!h.sent.some(m => m.chatId === businessId), 'never a message to oneself');
  assert.ok(h.sent.some(m => m.chatId === h.groups[0]!.id));
  const created = (await h.pg.query<{ details: { path: string } }>("select details from system_logs where tenant_id=$1 and event='owner_channel_created'", [h.tenant])).rows;
  assert.equal(created[0]?.details.path, 'no_participants');
});

test('Z10: one number, WhatsApp wants a participant — the operator bootstrap number is added and removed at once; without it nothing is sent', async () => {
  const h = await pgHarness({ withGroups: false });
  h.groupOptions.refuseEmpty = true;
  await h.pg.query("update notification_settings set owner_phone='972500000009', owner_chat_id=$2 where tenant_id=$1", [h.tenant, businessId]);
  await h.pg.query("insert into system_config(key,value) values('group_bootstrap_number','null'::jsonb) on conflict(key) do update set value='null'::jsonb");
  await escalate(h);
  assert.equal(h.groups.length, 0, 'no bootstrap number → no group');
  assert.ok(!h.sent.some(m => m.chatId === businessId), 'and still nothing to oneself');
  await h.pg.query(`update system_config set value='"+972 50-777-1234"'::jsonb where key='group_bootstrap_number'`);
  await escalate(h, 'Ещё вопрос');
  assert.equal(h.groups.length, 1);
  assert.deepEqual([h.groups[0]!.participants, h.groups[0]!.removed], [['972507771234@c.us'], ['972507771234@c.us']]);
  const created = (await h.pg.query<{ details: { path: string } }>("select details from system_logs where tenant_id=$1 and event='owner_channel_created'", [h.tenant])).rows;
  assert.equal(created.at(-1)?.details.path, 'bootstrap');
});

test('Z10: a group that is gone (or the assistant was removed) is created again, with one line about it', async () => {
  const h = await pgHarness();
  await h.pg.query("update owner_channels set checked_at=now()-interval '2 days' where tenant_id=$1", [h.tenant]);
  h.groupOptions.gone.add(needsAnswer);
  await escalate(h);
  const rows = await channels(h);
  assert.deepEqual(rows.filter(r => r.topic === 'needs_answer').map(r => r.status).sort(), ['active', 'lost']);
  const fresh = rows.find(r => r.topic === 'needs_answer' && r.status === 'active')!.chat_id;
  const inFresh = h.sent.filter(m => m.chatId === fresh);
  assert.equal(inFresh.length, 3); assert.match(inFresh[0]!.text, /Previous group is unavailable|Прежняя группа|previous group/i);
  assert.match(inFresh[1]!.text, /^(Client questions and requests come here|Сюда приходят вопросы)/, 'Z15: the new group gets the hint once');
  assert.ok(!h.sent.some(m => m.chatId === needsAnswer), 'nothing to the lost group');
  assert.ok(!h.sent.some(m => m.chatId === owner), 'no private-chat line for a recreated group');
});

test('Z10: the owner answers in the group with a quote → the client gets it; the assistant\'s own messages in the group are not the owner', async () => {
  const h = await pgHarness();
  await h.pg.query("insert into whatsapp_instances(tenant_id,waha_url,session_name,status) values($1,'http://waha','session','WORKING') on conflict (tenant_id) do update set session_name='session'", [h.tenant]);
  const { handleOwnerGroupMessage } = await import('./owner-group-inbound.service.js');
  await escalate(h);
  const notice = h.sent.find(m => m.chatId === needsAnswer)!;
  // Separate numbers: the owner is a participant.
  assert.equal(await handleOwnerGroupMessage(h.db, h.tenant, groupMessage(needsAnswer, 'Да, можно', { quoted: notice.id }), h.provider), true);
  await settleAllOutboundQueues();
  assert.ok(h.sent.some(m => m.chatId === customer && /можно/i.test(m.text)), 'the answer reaches the client');
  // A group that is not an owner group, or someone else in the group, is not the owner.
  assert.equal(await handleOwnerGroupMessage(h.db, h.tenant, groupMessage('120363999999999@g.us', 'Да'), h.provider), false);
  assert.equal(await handleOwnerGroupMessage(h.db, h.tenant, groupMessage(needsAnswer, 'Пауза всё', { from: '972533333333@c.us' }), h.provider), false);
  // One number: the owner writes from the business account — outgoing; the assistant's own sends are skipped.
  await h.pg.query("update notification_settings set owner_phone='972500000009', owner_chat_id=$2 where tenant_id=$1", [h.tenant, businessId]);
  invalidateOwnerSettings(h.db, h.tenant);
  const own = h.sent.at(-1)!;
  assert.equal(await handleOwnerGroupMessage(h.db, h.tenant, groupMessage(needsAnswer, 'что угодно', { fromMe: true, source: 'api' }), h.provider), false, 'an API send is the assistant');
  assert.equal(await handleOwnerGroupMessage(h.db, h.tenant, groupMessage(needsAnswer, own.text, { fromMe: true, id: own.id }), h.provider), false, 'a known sent id is the assistant');
  const before = h.sent.length;
  assert.equal(await handleOwnerGroupMessage(h.db, h.tenant, groupMessage(needsAnswer, 'Пауза всё', { fromMe: true, source: 'app' }), h.provider), true, 'the owner typed it');
  await settleAllOutboundQueues();
  assert.equal((await h.notificationSettings()).auto_replies_paused, true);
  assert.ok(h.sent.slice(before).every(m => m.chatId === needsAnswer), 'the reply goes to the group, not to oneself');
});

test('Z10: a new owner language or assistant name renames the existing groups', async () => {
  const h = await pgHarness({ withGroups: false });
  await h.pg.query("insert into assistant_profiles(tenant_id,assistant_name) values($1,'Мира') on conflict (tenant_id) do update set assistant_name='Мира'", [h.tenant]);
  await escalate(h);
  assert.equal(h.groups[0]!.name, 'Мира · Нужен ответ');
  const { saveRuntimeSettings } = await import('./runtime-settings.service.js');
  const { renameOwnerChannels } = await import('./owner-channels.service.js');
  await h.pg.query("select public.ensure_tenant_usage_limits($1)", [h.tenant]).catch(() => undefined);
  await saveRuntimeSettings(h.db, h.tenant, { owner_language: 'he', assistant_name: 'Лея' });
  await renameOwnerChannels(h.db, h.provider, h.tenant, 'session');
  assert.equal(h.groups[0]!.name, 'Лея · צריך תשובה');
});

test('Z10 review: a confirmed new owner number gets a new group; the old number is taken out of the old one and gets nothing more', async () => {
  const h = await pgHarness({ withGroups: false });
  await escalate(h);
  const first = h.groups[0]!;
  assert.deepEqual(first.participants, [owner]);
  // The new number is confirmed (Z9 pairing): owner_phone / owner_chat_id switch to it.
  const next = '972541112233@c.us';
  await h.pg.query("update notification_settings set owner_phone='972541112233', owner_chat_id=$2, pending_owner_phone=null where tenant_id=$1", [h.tenant, next]);
  invalidateOwnerSettings(h.db, h.tenant);
  const before = h.sent.length;
  await escalate(h, 'Новый вопрос');
  assert.equal(h.groups.length, 2, 'a new group');
  assert.deepEqual(h.groups[1]!.participants, [next]);
  assert.deepEqual(first.removed, [owner], 'the previous number is removed from the old group');
  const after = h.sent.slice(before);
  assert.ok(after.some(m => m.chatId === h.groups[1]!.id && /Новый вопрос/.test(m.text)));
  assert.ok(!after.some(m => m.chatId === first.id || m.chatId === owner), 'nothing more to the old group or the old number');
  assert.deepEqual((await channels(h)).map(c => [c.chat_id, c.status]), [[first.id, 'retired'], [h.groups[1]!.id, 'active']]);
});

test('Z10 review: two first messages at once create one group (also when re-creating a lost one)', async () => {
  const h = await pgHarness({ withGroups: false });
  const { ownerChannel } = await import('./owner-channels.service.js');
  const settings = { ...h.settings, ...(await h.notificationSettings()) } as unknown as OwnerSettings;
  const deps = { send: async () => {} };
  const ids = await Promise.all([1, 2, 3].map(() => ownerChannel(h.db, h.provider, h.tenant, 'session', settings, 'needs_answer', deps)));
  assert.equal(h.groups.length, 1); assert.equal(new Set(ids).size, 1);
  await h.pg.query("update owner_channels set checked_at=now()-interval '2 days' where tenant_id=$1", [h.tenant]);
  h.groupOptions.gone.add(h.groups[0]!.id);
  const again = await Promise.all([1, 2].map(() => ownerChannel(h.db, h.provider, h.tenant, 'session', settings, 'needs_answer', deps)));
  assert.equal(h.groups.length, 2, 'one replacement'); assert.equal(new Set(again).size, 1);
});

test('Z10 review: a request with settings loaded before the new number was confirmed does not bring the old owner back', async () => {
  const h = await pgHarness({ withGroups: false });
  const { ownerChannel } = await import('./owner-channels.service.js');
  const stale = { ...h.settings, ...(await h.notificationSettings()) } as unknown as OwnerSettings;
  const next = '972541112233@c.us';
  await h.pg.query("update notification_settings set owner_phone='972541112233', owner_chat_id=$2 where tenant_id=$1", [h.tenant, next]);
  invalidateOwnerSettings(h.db, h.tenant);
  const fresh = { ...h.settings, ...(await h.notificationSettings()) } as unknown as OwnerSettings;
  const deps = { send: async () => {} };
  const id = await ownerChannel(h.db, h.provider, h.tenant, 'session', fresh, 'needs_answer', deps);
  assert.equal(await ownerChannel(h.db, h.provider, h.tenant, 'session', stale, 'needs_answer', deps), id, 'the stale request gets the current group');
  assert.equal(h.groups.length, 1); assert.deepEqual(h.groups[0]!.participants, [next]); assert.deepEqual(h.groups[0]!.removed, []);
});

test('Z10 review: the creation queue holds when the first creation fails — the waiting calls create one group, one after another', async () => {
  const h = await pgHarness({ withGroups: false });
  const { ownerChannel } = await import('./owner-channels.service.js');
  const settings = { ...h.settings, ...(await h.notificationSettings()) } as unknown as OwnerSettings;
  const create = h.provider.createGroup!.bind(h.provider);
  let calls = 0;
  h.provider.createGroup = async (session, input) => { calls++; await new Promise(resolve => setTimeout(resolve, 20)); if (calls === 1) throw new Error('WAHA down'); return create(session, input); };
  const results = await Promise.allSettled([1, 2, 3].map(() => ownerChannel(h.db, h.provider, h.tenant, 'session', settings, 'needs_answer', { send: async () => {} })));
  assert.deepEqual(results.map(r => r.status), ['rejected', 'fulfilled', 'fulfilled']);
  assert.equal(h.groups.length, 1, 'one group after the failure');
  const ids = results.flatMap(r => r.status === 'fulfilled' ? [r.value] : []);
  assert.equal(new Set(ids).size, 1);
});

// ---------------------------------------------------------------- Z11
test('Z12: an owner answer by quote reaches the client without automatic raw storage — no «Запомнить на будущее?»', async () => {
  const h = await pgHarness();
  await escalate(h, 'Можно с ребёнком?');
  const notice = h.sent.find(m => m.chatId === needsAnswer)!;
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', owner, 'Да, можно', notice.id, { ...h.settings, ...(await h.notificationSettings()) } as unknown as OwnerSettings, null, randomUUID(), needsAnswer); await settleAllOutboundQueues();
  assert.ok(h.sent.some(m => m.chatId === customer && /«Да, можно»/.test(m.text)), 'the client got the answer verbatim');
  assert.equal(h.sent.filter(m => /Запомнить на будущее/.test(m.text)).length, 0);
  const facts = await h.facts();
  assert.equal(facts.length, 0, 'no model: never persist the question or a raw answer');
});

test('Z11: interview — the first day only in the cabinet; then one message a day with all of the day\'s questions; a number picks the question', async () => {
  const h = await pgHarness();
  await h.pg.query("insert into whatsapp_instances(tenant_id,waha_url,session_name,status) values($1,'http://waha','session','WORKING') on conflict (tenant_id) do update set session_name='session'", [h.tenant]);
  const { importOwnerQuestions, runOwnerInterview } = await import('./owner-interview.service.js');
  await importOwnerQuestions(h.db, h.tenant, '- [launch] В какие дни вы принимаете?\n- [launch] Нужна ли предоплата?\n- [normal] Как вас называть?');
  const created = new Date((await h.pg.query<{ c: string }>('select min(created_at)::text c from owner_questions where tenant_id=$1', [h.tenant])).rows[0]!.c);
  await runOwnerInterview(h.db, h.tenant, h.provider, new Date(created.getTime() + 60_000)); await settleAllOutboundQueues();
  assert.equal(h.sent.length, 0, 'the first day: nothing in WhatsApp (the cards are in the cabinet)');
  const next = new Date(created.getTime() + 26 * 3_600_000);
  await runOwnerInterview(h.db, h.tenant, h.provider, next); await settleAllOutboundQueues();
  assert.equal(h.sent.length, 1, 'one message');
  assert.match(h.sent[0]!.text, /1\. В какие дни вы принимаете\?\n2\. Нужна ли предоплата\?/, 'owner_interview_daily_limit (2) questions in it');
  await runOwnerInterview(h.db, h.tenant, h.provider, new Date(next.getTime() + 3_600_000)); await settleAllOutboundQueues();
  assert.equal(h.sent.length, 1, 'not a second message that day');
  await handleOwnerMessage(h.db, h.provider, h.tenant, 'session', owner, '2. Предоплата не нужна', h.sent[0]!.id, { ...h.settings, ...(await h.notificationSettings()) } as unknown as OwnerSettings, null, randomUUID(), needsAnswer); await settleAllOutboundQueues();
  const status = async (q: string) => (await h.pg.query<{ status: string }>('select status from owner_questions where question=$1', [q])).rows[0]!.status;
  assert.equal(await status('Нужна ли предоплата?'), 'answered', 'the number picked the question');
  assert.equal(await status('В какие дни вы принимаете?'), 'sent');
  assert.deepEqual((await h.pg.query<{ text: string }>("select text from business_facts where tenant_id=$1", [h.tenant])).rows.map(r => r.text), ['Предоплата не нужна'], 'without the number');
});

test('Z12: reminders after 4 hours without an answer, at most 2, each with the question', async () => {
  const { runEscalationTimeouts } = await import('./owner-workflow.service.js');
  const h = await pgHarness();
  const id = await seedEscalation(h, { question: 'Делаете ли видео?' });
  const start = new Date('2026-10-28T06:00:00Z');
  const original = (await h.pg.query<{ id: string }>("insert into outbound_messages(tenant_id,session,chat_id,text,kind,priority,status,dedupe_key,waha_msg_id) values($1,'session',$2,'❓ вопрос','owner_notice',0,'sent','z12-original','WA_ORIGINAL') returning id", [h.tenant, needsAnswer])).rows[0]!.id;
  await h.pg.query("update escalations set status='pending',owner_message_ids=array[$3],pending_since=$2,created_at=$2 where id=$1", [id, start.toISOString(), original]);
  const at = (hours: number) => new Date(start.getTime() + hours * 3_600_000);
  const reminders = () => h.sent.filter(m => /Напоминание/.test(m.text));
  await runEscalationTimeouts(h.db, () => h.provider, at(3.9)); await settleAllOutboundQueues();
  assert.equal(reminders().length, 0, 'not before 4 hours');
  await runEscalationTimeouts(h.db, () => h.provider, at(4.1)); await settleAllOutboundQueues();
  await runEscalationTimeouts(h.db, () => h.provider, at(5)); await settleAllOutboundQueues();
  assert.equal(reminders().length, 1);
  assert.match(reminders()[0]!.text, /«Делаете ли видео\?»/); assert.equal(reminders()[0]!.chatId, needsAnswer);
  assert.equal(reminders()[0]!.replyTo, 'WA_ORIGINAL', 'a reply to the original question (its WhatsApp id)');
  await runEscalationTimeouts(h.db, () => h.provider, at(8.2)); await settleAllOutboundQueues();
  await runEscalationTimeouts(h.db, () => h.provider, at(11)); await settleAllOutboundQueues();
  assert.equal(reminders().length, 2, 'the second one 4 hours after the first, then no more');
  assert.equal((await h.escalation(id) as unknown as { reminder_count: number }).reminder_count, 2);
});

test('Z12: each ASK_OWNER is its own owner message with only the question; a request shows the model card + phone', async () => {
  const { openQuestionsFor } = await import('./owner-workflow.service.js');
  const h = await pgHarness();
  const input = { tenant_id: h.tenant, conversation_id: h.conversationId, client_chat_id: customer, client_name: 'Анна', question: 'хочу видео и скидку', session: 'session', inbound_id: 'incoming', client_phone: '972501234567' };
  await createEscalation(h.db, h.provider, input, h.settings, null, { questions: ['делаете ли видео?', 'есть ли скидка на год?'], separate: true, clientText: 'Уточню у владельца.' }); await settleAllOutboundQueues();
  const notices = h.sent.filter(m => m.chatId === needsAnswer).map(m => m.text);
  assert.deepEqual(notices, ['❓ Вопрос от клиента Анна (+972 50-123-4567): делаете ли видео?\n\nОтветьте реплеем — передам клиенту.', '❓ Вопрос от клиента Анна (+972 50-123-4567): есть ли скидка на год?\n\nОтветьте реплеем — передам клиенту.']);
  assert.deepEqual((await h.pg.query<{ batch_id: string | null }>('select batch_id from escalations')).rows.map(r => r.batch_id), [null, null]);
  assert.deepEqual(await openQuestionsFor(h.db, h.tenant, h.conversationId), ['делаете ли видео?', 'есть ли скидка на год?']);
  assert.equal(h.sent.filter(m => m.chatId === customer).at(-1)!.text, 'Уточню у владельца.', 'the client gets the model text');

  const g = await pgHarness();
  const card = '👤 Клиент: Анна\n📞 Хочет: звонок\n🕐 Удобно (пожелание клиента): среда 14:00';
  await createEscalation(g.db, g.provider, { ...input, tenant_id: g.tenant, conversation_id: g.conversationId, question: 'meeting\ntopic: звонок', owner_card: card }, g.settings, null, { kind: 'request', clientText: 'Передала.' }); await settleAllOutboundQueues();
  assert.equal(g.sent.find(m => m.chatId === needsAnswer)!.text, `📩 Заявка\n${card}\n📱 +972 50-123-4567\n\nОтветьте реплеем — передам клиенту.`);
});

test('Z12: daily report at 09:00 local about yesterday — one line per client, findings kept; nothing when there were no dialogs', async () => {
  const { runTenantDailyReport } = await import('./daily-report.service.js');
  const h = await pgHarness();
  const empty = await runTenantDailyReport(h.db, h.tenant, 'session', h.provider, new Date('2026-10-28T07:05:00Z'), { async generateReply() { throw new Error('no call expected'); } });
  assert.equal(empty, 'empty'); assert.equal(h.sent.length, 0, 'no dialogs — no report');
  const g = await pgHarness();
  await g.pg.query("insert into messages(conversation_id,tenant_id,from_me,body,msg_type,created_at) values($1,$2,false,'Сколько стоит абонемент?','text','2026-10-27T10:00:00Z'),($1,$2,true,'Абонемент — 900 ₪.','text','2026-10-27T10:00:05Z')", [g.conversationId, g.tenant]);
  await g.pg.query("update clients set preferred_name='Анна' where id=$1", [g.clientId]);
  const ai = { async generateReply(input: { userMessage: string }) {
    assert.match(input.userMessage, /Клиент: Сколько стоит абонемент\?/);
    return { text: JSON.stringify({ dialogs: [{ id: g.conversationId, summary: 'спрашивала абонемент', outcome: 'lost', quality: 'good', reason: 'price' }], findings: [{ id: g.conversationId, kind: 'price_not_in_facts', reply_excerpt: 'Абонемент — 900 ₪.', note: 'цены нет в фактах' }] }) }; } };
  assert.equal(await runTenantDailyReport(g.db, g.tenant, 'session', g.provider, new Date('2026-10-28T05:00:00Z'), ai), 'skipped', '07:00 local — not yet');
  assert.equal(await runTenantDailyReport(g.db, g.tenant, 'session', g.provider, new Date('2026-10-28T07:05:00Z'), ai), 'sent'); await settleAllOutboundQueues();
  const report = g.sent.find(m => m.chatId === reports)!;
  assert.match(report.text, /^📊 Отчёт за 27\.10\.2026\n\nВсего обращений: 1\n✅ Заявки: 0\n💬 В процессе: 0\n❌ Не сложилось: 1/);
  assert.match(report.text, /❌ Анна — спрашивала абонемент \(дорого\)/);
  assert.deepEqual((await g.pg.query<{ kind: string; reply_excerpt: string }>('select kind,reply_excerpt from quality_findings')).rows, [{ kind: 'price_not_in_facts', reply_excerpt: 'Абонемент — 900 ₪.' }]);
  assert.equal(await runTenantDailyReport(g.db, g.tenant, 'session', g.provider, new Date('2026-10-28T08:05:00Z'), ai), 'skipped', 'once a day');
});

test('Z22 review: the sector map conflict check gets the owner\'s rules with the map', async () => {
  const { runTenantDailyReport } = await import('./daily-report.service.js');
  const g = await pgHarness();
  await g.pg.query("insert into sector_maps(sector_key,names) values('nails','{\"ru\":\"Маникюр\"}')");
  await g.pg.query("insert into assistant_instructions(kind,sector_key,version,content,status) values('sector','nails',1,'Карта.\n### Продажа\n### Поддержка\n### Общее','active')");
  await g.pg.query("update tenants set sector_key='nails' where id=$1", [g.tenant]);
  await g.pg.query("insert into owner_rules(tenant_id,number,text,source) values($1,1,'Город не спрашивай.','cabinet')", [g.tenant]);
  await g.pg.query("insert into messages(conversation_id,tenant_id,from_me,body,msg_type,created_at) values($1,$2,false,'Сколько стоит?','text','2026-10-27T10:00:00Z')", [g.conversationId, g.tenant]);
  let seen = '';
  const ai = { async generateReply(input: { userMessage: string }) { seen = input.userMessage; return { text: JSON.stringify({ dialogs: [{ id: g.conversationId, summary: 'цена', outcome: 'info_only', quality: 'good' }], findings: [] }) }; } };
  assert.equal(await runTenantDailyReport(g.db, g.tenant, 'session', g.provider, new Date('2026-10-28T07:05:00Z'), ai), 'sent'); await settleAllOutboundQueues();
  assert.match(seen, /КАРТА СФЕРЫ:\nКарта\.[\s\S]*ПРАВИЛА ВЛАДЕЛЬЦА:\n1\. Город не спрашивай\./);
});

test('Z12 review: a failed review is not sent as a report and is tried again; a crash frees the day after the lease; at most 3 attempts', async () => {
  const { runTenantDailyReport, DAILY_REPORT_LEASE_MS } = await import('./daily-report.service.js');
  const h = await pgHarness();
  await h.pg.query("insert into messages(conversation_id,tenant_id,from_me,body,msg_type,created_at) values($1,$2,false,'Сколько стоит?','text','2026-10-27T10:00:00Z')", [h.conversationId, h.tenant]);
  const down = { async generateReply(): Promise<never> { throw new Error('down'); } };
  const t0 = new Date('2026-10-28T07:05:00Z'), later = (n: number) => new Date(t0.getTime() + n * (DAILY_REPORT_LEASE_MS + 60_000));
  assert.equal(await runTenantDailyReport(h.db, h.tenant, 'session', h.provider, t0, down), 'retry');
  assert.equal(await runTenantDailyReport(h.db, h.tenant, 'session', h.provider, t0, { async generateReply() { return { text: 'не JSON' }; } }), 'skipped', 'inside the lease');
  assert.equal(await runTenantDailyReport(h.db, h.tenant, 'session', h.provider, later(1), { async generateReply() { return { text: 'не JSON' }; } }), 'retry', 'unusable answer — not a report');
  await settleAllOutboundQueues();
  assert.equal(h.sent.filter(m => m.chatId === reports).length, 0, 'no «информация» report out of a failure');
  // A crash (thrown error) after the claim: the day is free again after the lease.
  const crash = { async generateReply() { return { text: JSON.stringify({ dialogs: [{ id: h.conversationId, summary: 'цена', outcome: 'info_only', quality: 'good' }], findings: [] }) }; } };
  assert.equal(await runTenantDailyReport(h.db, h.tenant, 'session', h.provider, later(2), crash), 'sent', 'third attempt succeeds'); await settleAllOutboundQueues();
  assert.equal(h.sent.filter(m => m.chatId === reports).length, 1);
  const g = await pgHarness();
  await g.pg.query("insert into messages(conversation_id,tenant_id,from_me,body,msg_type,created_at) values($1,$2,false,'Сколько стоит?','text','2026-10-27T10:00:00Z')", [g.conversationId, g.tenant]);
  for (const n of [0, 1, 2]) assert.equal(await runTenantDailyReport(g.db, g.tenant, 'session', g.provider, later(n), down), 'retry');
  assert.equal(await runTenantDailyReport(g.db, g.tenant, 'session', g.provider, later(3), down), 'skipped');
  assert.ok((await g.pg.query<{ failed_at: string | null }>('select failed_at from owner_daily_reports')).rows[0]!.failed_at, 'gave up after 3 attempts');
});

test('Z12 review: findings reach the operator without the client\'s name, phone, e-mail or links', async () => {
  const { runTenantDailyReport, withoutPersonalData } = await import('./daily-report.service.js');
  assert.equal(withoutPersonalData('Передала Анне, Анну и Анной ждём; Коэну и Коэна тоже. Аннотация остаётся.', ['Анна Коэн']), 'Передала …, … и … ждём; … и … тоже. Аннотация остаётся.');
  assert.equal(withoutPersonalData('Иры нет, передайте Ире, Иру ждём; Иркутск остаётся', ['Ира']), '… нет, передайте …, … ждём; Иркутск остаётся');
  assert.equal(withoutPersonalData('תודה לדנה, ודנה ביקשה; דנהל', ['דנה']), 'תודה …, … ביקשה; …');
  assert.equal(withoutPersonalData('Ян и Яну, Яна', ['Яна']), '… и …, …');
  assert.equal(withoutPersonalData('Перезвоню Павлу, у Павла заказ, Павел ждёт, с Павлом', ['Павел']), 'Перезвоню …, у … заказ, … ждёт, с …');
  assert.equal(withoutPersonalData('Льву передали, Лев доволен; Петру и Пётру', ['Лев', 'Пётр']), '… передали, … доволен; … и …');
  assert.equal(withoutPersonalData('Юрия попросили, Юрию передали', ['Юрий']), '… попросили, … передали');
  assert.equal(withoutPersonalData('Anna\'s order, Annabelle', ['Anna']), '…\'s order, Annabelle');
  assert.equal(withoutPersonalData('Анна Коэн, перезвоню на +972 50-123-4567 или anna@mail.com, https://x.co/a', ['Анна Коэн']), '…, перезвоню на … или …, …');
  const h = await pgHarness();
  await h.pg.query("update clients set preferred_name='Анна', name='Anna Cohen' where id=$1", [h.clientId]);
  await (await import('./runtime-settings.service.js')).saveRuntimeSettings(h.db, h.tenant, { owner_language: 'he' });
  await h.pg.query("insert into messages(conversation_id,tenant_id,from_me,body,msg_type,created_at) values($1,$2,false,'Перезвоните','text','2026-10-27T10:00:00Z')", [h.conversationId, h.tenant]);
  const prompts: string[] = [];
  const ai = { async generateReply(input: { systemPrompt: string }) { prompts.push(input.systemPrompt); return { text: JSON.stringify({ dialogs: [{ id: h.conversationId, summary: 'звонок', outcome: 'in_progress', quality: 'good' }],
    findings: [{ id: h.conversationId, kind: 'promise_for_owner', reply_excerpt: 'Анна, Юрий перезвонит вам на 0501234567 в 14:00', note: 'Anna Cohen: время обещано' }] }) }; } };
  assert.equal(await runTenantDailyReport(h.db, h.tenant, 'session', h.provider, new Date('2026-10-28T07:05:00Z'), ai), 'sent');
  const row = (await h.pg.query<{ reply_excerpt: string; note: string }>('select reply_excerpt,note from quality_findings')).rows[0]!;
  assert.equal(row.reply_excerpt, '…, Юрий перезвонит вам на … в 14:00');
  assert.equal(row.note, '…: время обещано');
  assert.match(prompts[0]!, /summary пиши на языке: иврит/, 'the owner language reaches the review');
  assert.doesNotMatch(prompts[0]!, /\{language\}/);
});

test('Z12 review: the new operator settings are saved and validated through the settings API', async () => {
  const { saveRuntimeSettings, readRuntimeSettings } = await import('./runtime-settings.service.js');
  const h = await pgHarness();
  await saveRuntimeSettings(h.db, h.tenant, { escalation_remind_max: 1, daily_report_enabled: false, daily_report_time: '08:30', daily_report_max_dialogs: 10, daily_report_dialog_messages: 20 });
  const s = await readRuntimeSettings(h.db, h.tenant) as unknown as Record<string, unknown>;
  assert.deepEqual([s.escalation_remind_max, s.daily_report_enabled, s.daily_report_time, s.daily_report_max_dialogs, s.daily_report_dialog_messages], [1, false, '08:30', 10, 20]);
  for (const bad of [{ escalation_remind_max: 99 }, { daily_report_enabled: 'yes' }, { daily_report_time: '25:00' }, { daily_report_max_dialogs: 0 }])
    await assert.rejects(saveRuntimeSettings(h.db, h.tenant, bad), /Invalid/, JSON.stringify(bad));
});

test('Z12: the operator message — all unreported findings once a day; without platform_report_number only the table', async () => {
  const { runPlatformQualityReport } = await import('./daily-report.service.js');
  const h = await pgHarness();
  await h.pg.query("insert into quality_findings(tenant_id,report_date,kind,reply_excerpt,note) values($1,'2026-10-27','promise_for_owner','Юрий перезвонит в 14:00','время обещано за владельца')", [h.tenant]);
  assert.equal(await runPlatformQualityReport(h.db, h.provider), false);
  await h.pg.query("insert into whatsapp_instances(tenant_id,waha_url,session_name,status) values($1,'http://waha','session','WORKING') on conflict (tenant_id) do update set session_name='session'", [h.tenant]);
  await h.pg.query("insert into system_config(key,value) values('platform_report_number',to_jsonb('972500000002'::text)),('platform_report_tenant',to_jsonb($1::text))", [h.tenant]);
  assert.equal(await runPlatformQualityReport(h.db, h.provider), true); await settleAllOutboundQueues();
  const message = h.sent.at(-1)!;
  assert.equal(message.chatId, '972500000002@c.us');
  assert.match(message.text, /🔎 Контроль ответов за 2026-10-27: 1\n\n• Business — promise_for_owner: «Юрий перезвонит в 14:00» \(время обещано за владельца\)/);
  assert.equal(await runPlatformQualityReport(h.db, h.provider), false, 'once a day');
  // A new finding later the same local day (21 h after the first message) is kept for tomorrow, not a second message.
  await h.pg.query("insert into quality_findings(tenant_id,report_date,kind,reply_excerpt) values($1,'2026-10-28','other','ещё')", [h.tenant]);
  const sentBefore = h.sent.length;
  await h.pg.query("update quality_findings set reported_at = date_trunc('day', now() at time zone 'Asia/Jerusalem') at time zone 'Asia/Jerusalem' + interval '1 minute' where reported_at is not null");
  assert.equal(await runPlatformQualityReport(h.db, h.provider), false, 'the same local day');
  await settleAllOutboundQueues(); assert.equal(h.sent.length, sentBefore);
  const day2 = new Date(Date.now() + 24 * 3_600_000), day3 = new Date(Date.now() + 48 * 3_600_000);
  assert.equal(await runPlatformQualityReport(h.db, h.provider, day2), true, 'the next day'); await settleAllOutboundQueues();
  // The send went out but the mark failed; the retry with the same findings is deduped (no second message) and marks them.
  const sentAfter = h.sent.length;
  await h.pg.query("update quality_findings set reported_at = null where report_date = '2026-10-28'");
  await runPlatformQualityReport(h.db, h.provider, day2); await settleAllOutboundQueues();
  assert.equal(h.sent.length, sentAfter, 'same findings — no second message');
  assert.equal((await h.pg.query("select 1 from quality_findings where reported_at is null")).rows.length, 0);
  // Same failure, but a finding came in before the retry: still one message that day; the findings that were in it are
  // marked, the new one waits for tomorrow's message.
  await h.pg.query("update quality_findings set reported_at = null where report_date = '2026-10-28'");
  await h.pg.query("insert into quality_findings(tenant_id,report_date,kind,reply_excerpt,created_at) values($1,'2026-10-28','other','новая находка',now() + interval '1 second')", [h.tenant]);
  assert.equal(await runPlatformQualityReport(h.db, h.provider, day2), false); await settleAllOutboundQueues();
  assert.equal(h.sent.length, sentAfter, 'one message a day');
  assert.deepEqual((await h.pg.query<{ reply_excerpt: string }>("select reply_excerpt from quality_findings where reported_at is null")).rows.map(r => r.reply_excerpt), ['новая находка']);
  assert.equal(await runPlatformQualityReport(h.db, h.provider, day3), true, 'tomorrow'); await settleAllOutboundQueues();
  assert.match(h.sent.at(-1)!.text, /новая находка/);
  // Not marked until the message is confirmed sent; a failed delivery leaves the findings unsent and a new attempt goes out.
  const unmarked = async () => (await h.pg.query<{ reply_excerpt: string }>("select reply_excerpt from quality_findings where reported_at is null")).rows.map(r => r.reply_excerpt);
  assert.deepEqual(await unmarked(), ['новая находка'], 'enqueued, not yet confirmed');
  await h.pg.query("update outbound_messages set status='failed' where id = (select id from outbound_messages where dedupe_key like 'quality-report:%' order by created_at desc limit 1)");
  const beforeRetry = h.sent.length;
  assert.equal(await runPlatformQualityReport(h.db, h.provider, day3), true, 'failed delivery — a new attempt'); await settleAllOutboundQueues();
  assert.equal(h.sent.length, beforeRetry + 1);
  assert.deepEqual(await unmarked(), ['новая находка']);
  // (the finding was dated a second ahead to stay out of day 2's message; here it is older than the day 3 attempt)
  await h.pg.query("update quality_findings set created_at = now() - interval '1 hour' where reported_at is null");
  assert.equal(await runPlatformQualityReport(h.db, h.provider, day3), false, 'sent — marked, no more that day');
  assert.deepEqual(await unmarked(), []);
  // Review 6: more than the 50 a message holds — the second and third runs mark exactly the 50 sent, never the 51st.
  const day4 = new Date(Date.now() + 72 * 3_600_000);
  await h.pg.query("insert into quality_findings(tenant_id,report_date,kind,reply_excerpt,created_at) select $1,'2026-10-29','other','n'||g,now() - interval '2 hours' + g * interval '1 second' from generate_series(1,51) g", [h.tenant]);
  assert.equal(await runPlatformQualityReport(h.db, h.provider, day4), true); await settleAllOutboundQueues();
  for (let run = 2; run <= 3; run++) {
    assert.equal(await runPlatformQualityReport(h.db, h.provider, day4), false);
    assert.deepEqual(await unmarked(), ['n51'], `run ${run}`);
  }
  // Review 7: findings are bound before the message is created. A crash after binding and before creating leaves bound
  // findings without a message — the next run creates it under the same key, and they are marked only after it is sent.
  const day5 = new Date(Date.now() + 96 * 3_600_000);
  const { localDay } = await import('./daily-report.service.js');
  const key5 = `quality-report:${localDay(day5, 'Asia/Jerusalem')}`;
  await h.pg.query("insert into quality_findings(tenant_id,report_date,kind,reply_excerpt,report_key) values($1,'2026-10-30','other','после сбоя',$2)", [h.tenant, key5]);
  assert.equal(await runPlatformQualityReport(h.db, h.provider, day5), true); await settleAllOutboundQueues();
  const bound = await h.pg.query<{ report_key: string; reported_at: Date | null }>("select report_key,reported_at from quality_findings where reply_excerpt in ('после сбоя','n51')");
  assert.ok(bound.rows.every(r => r.report_key === key5 && r.reported_at === null), 'bound before the message, not yet marked');
  assert.match(h.sent.at(-1)!.text, /после сбоя/);
  assert.equal(await runPlatformQualityReport(h.db, h.provider, day5), false);
  assert.deepEqual(await unmarked(), []);
});

// ---------------------------------------------------------------- Z14: owner reply in the group, request card, reminder, foreign groups
const groupReply = (quoted: string, text: string) => { const b = JSON.parse(readFileSync('src/services/fixtures/gows-owner-group-reply.json', 'utf8'));
  b.payload.body = text; b.payload._data.Message.extendedTextMessage.text = text; b.payload.replyTo.id = quoted; b.payload._data.Message.extendedTextMessage.contextInfo.stanzaID = quoted; return b; };
const inboundRow = (h: Awaited<ReturnType<typeof pgHarness>>, payload: Record<string, unknown>) => ({ id: randomUUID(), tenant_id: h.tenant, waha_event_id: randomUUID(), chat_id: String((payload.payload as Record<string, unknown> | undefined)?.from ?? 'system'), kind: 'ignored', payload, received_at: new Date().toISOString(), process_after: new Date().toISOString(), status: 'processing', attempts: 0 });
async function requestInGroup(h: Awaited<ReturnType<typeof pgHarness>>) {
  await h.pg.query("update notification_settings set owner_chat_id='77777777@lid' where tenant_id=$1", [h.tenant]);
  await h.pg.query("update owner_channels set owner_chat='77777777@lid' where tenant_id=$1", [h.tenant]);
  await h.pg.query("insert into whatsapp_instances(tenant_id,waha_url,session_name,status) values($1,'http://waha','session','WORKING') on conflict (tenant_id) do update set session_name='session'", [h.tenant]);
  invalidateOwnerSettings(h.db, h.tenant);
  await createEscalation(h.db, h.provider, { tenant_id: h.tenant, conversation_id: h.conversationId, client_chat_id: customer, client_name: 'Diana✨', question: 'consultation\nname: Диана\nservice: AI-ассистент', session: 'session', inbound_id: randomUUID(), client_phone: '972500000077' },
    { ...h.settings, owner_chat_id: '77777777@lid' }, null, { kind: 'request', clientText: 'Передала.' }); await settleAllOutboundQueues();
  const id = (await h.pg.query<{ id: string }>("select id from escalations where kind='request' order by created_at desc limit 1")).rows[0]!.id;
  const notice = h.sent.find(m => m.chatId === needsAnswer)!;
  return { id, notice, bare: /_(MSG\d+)_/.exec(notice.id)![1]! };
}
const forwardAI = (calls: string[]) => ({ async generateReply(input: { systemPrompt: string; userMessage: string }) {
  calls.push(input.systemPrompt.slice(0, 40));
  if (input.systemPrompt.includes('Ответь одним словом: ANSWER или DEFER')) return { text: /позже|не сейчас/i.test(input.userMessage) ? 'DEFER' : 'ANSWER' };
  if (input.systemPrompt.includes('"intro"')) return { text: JSON.stringify({ intro: 'Уточнила у Юрия насчёт консультации по AI-ассистенту', follow_up: 'Если появятся вопросы до встречи — пишите.' }) };
  return { text: '' };
} });

test('Z14: the owner\'s reply in the «Нужен ответ» group (real GOWS payload, @lid sender, quote of the request) reaches the client; no reminders', async () => {
  const { processRows } = await import('../workers/inbound-queue.js');
  const { handleOwnerGroupMessage } = await import('./owner-group-inbound.service.js');
  const { runEscalationTimeouts } = await import('./owner-workflow.service.js');
  const { filterIncoming } = await import('../utils/incoming-policy.js');
  const h = await pgHarness();
  const { id, notice, bare } = await requestInGroup(h);
  assert.match(notice.id, /^true_120363000000001@g\.us_MSG\d+_972500000009@c\.us$/, 'a group id carries the sender, as in production');
  const body = groupReply(bare, 'Завтра на встрече обсудим');
  assert.equal((filterIncoming(body) as { reason?: string }).reason, 'non_private_chat');
  const calls: string[] = [];
  assert.equal(await handleOwnerGroupMessage(h.db, h.tenant, body, h.provider, forwardAI(calls)), true, 'the owner\'s group message is handled');
  await settleAllOutboundQueues();
  const toClient = h.sent.filter(m => m.chatId === customer).at(-1)!;
  assert.equal(toClient.text, 'Уточнила у Юрия насчёт консультации по AI-ассистенту:\n\n«Завтра на встрече обсудим»\n\nЕсли появятся вопросы до встречи — пишите.');
  assert.ok(['delivered', 'answered', 'delivering'].includes((await h.escalation(id)).status));
  const before = h.sent.length;
  await runEscalationTimeouts(h.db, () => h.provider, new Date(Date.now() + 5 * 3_600_000)); await settleAllOutboundQueues();
  assert.ok(!h.sent.slice(before).some(m => /Напоминание/.test(m.text)), 'no reminder after the answer');
  // The same path through the inbound worker (no model: the answer goes as «… пишет»).
  const g = await pgHarness();
  const second = await requestInGroup(g);
  await processRows(g.db, [inboundRow(g, groupReply(second.bare, 'Позвоню ему вечером'))]); await settleAllOutboundQueues();
  assert.match(g.sent.filter(m => m.chatId === customer).at(-1)!.text, /«Позвоню ему вечером»/);
});

test('Z14: a postponement is only a word to the assistant — arrangements and plans go to the client', async () => {
  const { classifyOwnerReply } = await import('./owner-forward.service.js');
  const calls: string[] = [];
  for (const text of ['Завтра на встрече обсудим', 'Позвоню ему вечером']) assert.equal(await classifyOwnerReply('заявка', text, forwardAI(calls)), 'ANSWER', text);
  for (const text of ['позже', 'Не сейчас']) assert.equal(await classifyOwnerReply('заявка', text, forwardAI(calls)), 'DEFER', text);
  const { OWNER_REPLY_CLASSIFIER_PROMPT } = await import('../config/instructions.js');
  assert.match(OWNER_REPLY_CLASSIFIER_PROMPT, /завтра на встрече обсудим/); assert.match(OWNER_REPLY_CLASSIFIER_PROMPT, /Сомневаешься — ANSWER/);
});

test('Z14: a request without the model\'s card — a readable card (no label keys), the client\'s words; the reminder repeats it after 4 hours', async () => {
  const { runEscalationTimeouts } = await import('./owner-workflow.service.js');
  const { fallbackRequestCard } = await import('./request-card.js');
  const h = await pgHarness();
  const { id, notice } = await requestInGroup(h);
  assert.equal(notice.text, '📩 Заявка\n👤 Клиент: Диана\n📞 Хочет: консультация\n• Услуга: AI-ассистент\n📱 +972 50-000-0077\n\nОтветьте реплеем — передам клиенту.');
  assert.doesNotMatch(notice.text, /consultation|name:|service:/);
  assert.equal(fallbackRequestCard(h.settings, 'ru', { name: 'Diana', type: 'weird_type', fields: { color_code: 'синий' }, clientMessages: ['Здравствуйте', 'Хочу консультацию', 'Когда можно?', 'Завтра удобно'] }),
    '👤 Клиент: Diana\n📞 Хочет: заявка\n• Детали: синий\n💬 Клиент писал:\n«Хочу консультацию»\n«Когда можно?»\n«Завтра удобно»');
  const start = new Date('2026-10-31T06:00:00Z');
  await h.pg.query('update escalations set pending_since=$2,created_at=$2 where id=$1', [id, start.toISOString()]);
  const reminders = () => h.sent.filter(m => /Напоминание/.test(m.text));
  await runEscalationTimeouts(h.db, () => h.provider, new Date(start.getTime() + 2.1 * 3_600_000)); await settleAllOutboundQueues();
  assert.equal(reminders().length, 0, 'not after 2 hours');
  await runEscalationTimeouts(h.db, () => h.provider, new Date(start.getTime() + 4.1 * 3_600_000)); await settleAllOutboundQueues();
  assert.equal(reminders().length, 1);
  assert.equal(reminders()[0]!.text, '🔔 Напоминание — заявка ждёт ответа:\n👤 Клиент: Диана\n📞 Хочет: консультация\n• Услуга: AI-ассистент\n📱 +972 50-000-0077\n\nОтветьте реплеем — передам клиенту.');
});

test('Z14: migration 070 drops the stored pre-Z12 reminder default (120) and keeps a deliberate value', async () => {
  const h = await pgHarness();
  const sql = readFileSync('supabase/migrations/20261031090000_070_reset_old_remind_default.sql', 'utf8');
  await h.pg.query("update notification_settings set behavior='{\"escalation_remind_minutes\":120,\"owner_language\":\"ru\"}'::jsonb where tenant_id=$1", [h.tenant]);
  await h.pg.exec(sql);
  assert.deepEqual((await h.notificationSettings()).behavior, { owner_language: 'ru' });
  await h.pg.query("update notification_settings set behavior='{\"escalation_remind_minutes\":300}'::jsonb where tenant_id=$1", [h.tenant]);
  await h.pg.exec(sql);
  assert.deepEqual((await h.notificationSettings()).behavior, { escalation_remind_minutes: 300 });
});

test('Z14: the business number added to and removed from a foreign group — no reply, no client, no dialog, nothing to the owner', async () => {
  const { processRows } = await import('../workers/inbound-queue.js');
  const h = await pgHarness();
  await h.pg.query("insert into whatsapp_instances(tenant_id,waha_url,session_name,status) values($1,'http://waha','session','WORKING') on conflict (tenant_id) do update set session_name='session'", [h.tenant]);
  const count = async (table: string) => Number((await h.pg.query<{ c: string }>(`select count(*)::text c from ${table} where tenant_id=$1`, [h.tenant])).rows[0]!.c);
  const before = { clients: await count('clients'), conversations: await count('conversations'), escalations: await count('escalations'), messages: await count('messages') };
  const foreign = '120363999999999@g.us';
  const events = [
    { event: 'group.v2.join', session: 'session', payload: { group: { id: foreign, subject: 'Чужая группа' }, timestamp: 1 } },
    { event: 'group.v2.participants', session: 'session', payload: { group: { id: foreign }, type: 'add', participants: [{ id: '972500000009@c.us' }] } },
    groupReply('NOTHING', 'Всем привет, сколько стоит?'),
    { event: 'group.v2.leave', session: 'session', payload: { group: { id: foreign } } },
  ];
  const message = events[2] as ReturnType<typeof groupReply>;
  message.payload.from = foreign; message.payload._data.Info.Chat = foreign; message.payload.participant = '55555555@lid'; message.payload._data.Info.Sender = '55555555@lid';
  for (const payload of events) await processRows(h.db, [inboundRow(h, payload as Record<string, unknown>)]);
  // From the owner too: a foreign group is not an owner group.
  const fromOwner = groupReply('NOTHING', 'Это я, владелец'); fromOwner.payload.from = foreign; fromOwner.payload._data.Info.Chat = foreign;
  await processRows(h.db, [inboundRow(h, fromOwner)]);
  await settleAllOutboundQueues();
  assert.equal(h.sent.length, 0, 'nothing sent anywhere');
  assert.deepEqual({ clients: await count('clients'), conversations: await count('conversations'), escalations: await count('escalations'), messages: await count('messages') }, before);
});

test('Z23: the nightly review rates each dialog; a dead end after a bureaucratic greeting is kept for the operator, the owner report does not change', async () => {
  const { runTenantDailyReport, qualityWeeklyLines } = await import('./daily-report.service.js');
  const g = await pgHarness();
  await g.pg.query("insert into messages(conversation_id,tenant_id,from_me,body,msg_type,created_at) values($1,$2,false,'הי','text','2026-10-27T10:00:00Z'),($1,$2,true,'שלום רפאל, אני ליה, העוזרת הווירטואלית של BizGenie. במה אוכל לעזור לך היום?','text','2026-10-27T10:00:05Z')", [g.conversationId, g.tenant]);
  const ai = { async generateReply(input: { systemPrompt?: string }) {
    assert.match(input.systemPrompt ?? '', /dead_end_after_reply/, 'the same call rates the quality');
    return { text: JSON.stringify({ dialogs: [{ id: g.conversationId, summary: 'поздоровался и замолчал', outcome: 'lost', reason: 'silent', quality: 'bad', issue: 'dead_end_after_reply',
      turn_excerpt: 'שלום [имя], אני ליה, העוזרת הווירטואלית של BizGenie', client_text: 'הי', stop_reply: 'שלום [имя], אני ליה, העוזרת הווירטואלית של BizGenie. במה אוכל לעזור לך היום?' }], findings: [] }) }; } };
  assert.equal(await runTenantDailyReport(g.db, g.tenant, 'session', g.provider, new Date('2026-10-28T07:05:00Z'), ai), 'sent'); await settleAllOutboundQueues();
  const report = g.sent.find(m => m.chatId === reports)!;
  assert.doesNotMatch(report.text, /dead_end|quality|качеств/i, 'the owner report is as before');
  const day = (await g.pg.query<{ dialogs: Array<Record<string, unknown>> }>('select dialogs from owner_daily_reports where tenant_id=$1', [g.tenant])).rows[0]!.dialogs[0]!;
  assert.equal(day.quality, 'bad'); assert.equal(day.issue, 'dead_end_after_reply'); assert.equal(day.client_turns, 1); assert.equal(day.language, 'he');
  const sample = (await g.pg.query('select quality,issue,language,client_text,reply_text from dialog_quality_samples where tenant_id=$1', [g.tenant])).rows;
  assert.equal(sample.length, 1); assert.equal((sample[0] as { issue: string }).issue, 'dead_end_after_reply'); assert.equal((sample[0] as { client_text: string }).client_text, 'הי');
  // A good dialog: no sample, quality kept.
  const h = await pgHarness();
  await h.pg.query("insert into messages(conversation_id,tenant_id,from_me,body,msg_type,created_at) values($1,$2,false,'Привет','text','2026-10-27T10:00:00Z'),($1,$2,true,'Привет! Как вас зовут?','text','2026-10-27T10:00:05Z'),($1,$2,false,'Аня','text','2026-10-27T10:01:00Z')", [h.conversationId, h.tenant]);
  const good = { async generateReply() { return { text: JSON.stringify({ dialogs: [{ id: h.conversationId, summary: 'знакомство', outcome: 'in_progress', quality: 'good', issue: 'bureaucratic', turn_excerpt: 'x' }], findings: [] }) }; } };
  assert.equal(await runTenantDailyReport(h.db, h.tenant, 'session', h.provider, new Date('2026-10-28T07:05:00Z'), good), 'sent');
  const d2 = (await h.pg.query<{ dialogs: Array<Record<string, unknown>> }>('select dialogs from owner_daily_reports where tenant_id=$1', [h.tenant])).rows[0]!.dialogs[0]!;
  assert.equal(d2.quality, 'good'); assert.equal(d2.issue, null, 'no issue for a good dialog'); assert.equal(d2.client_turns, 2);
  assert.equal((await h.pg.query('select 1 from dialog_quality_samples')).rows.length, 0);
  // The weekly summary is counted by code: share of dead ends after the first reply, top issues with excerpts, by language.
  const lines = qualityWeeklyLines([day as never, d2 as never, { language: 'he', quality: 'weak', issue: 'repeated', turn_excerpt: 'שוב', client_turns: 3 }]);
  assert.equal(lines[0], 'he: бесед 2, оборвались после первого ответа 1 (50%)');
  assert.match(lines.join('\n'), /dead_end_after_reply: 1 — «שלום \[имя\]/);
  assert.match(lines.join('\n'), /^ru: бесед 1, оборвались после первого ответа 0 \(0%\)$/m);
});

test('Z23 review: a continued dialog is not a first-reply dead end; a long dialog keeps its opening for the model', async () => {
  const { runTenantDailyReport, qualityWeeklyLines } = await import('./daily-report.service.js');
  const g = await pgHarness();
  await g.pg.query("insert into messages(conversation_id,tenant_id,from_me,body,msg_type,created_at) values($1,$2,false,'вчера','text','2026-10-20T10:00:00Z'),($1,$2,true,'ответ','text','2026-10-20T10:00:05Z'),($1,$2,false,'А сколько стоит?','text','2026-10-27T10:00:00Z'),($1,$2,true,'Чем могу помочь?','text','2026-10-27T10:00:05Z')", [g.conversationId, g.tenant]);
  let seen = '';
  const ai = { async generateReply(input: { userMessage: string }) { seen = input.userMessage;
    return { text: JSON.stringify({ dialogs: [{ id: g.conversationId, summary: 'цена', outcome: 'lost', reason: 'silent', quality: 'bad', issue: 'dead_end_after_reply', turn_excerpt: 'Чем могу помочь?', client_text: 'А сколько стоит?', stop_reply: 'Чем могу помочь?' }], findings: [] }) }; } };
  assert.equal(await runTenantDailyReport(g.db, g.tenant, 'session', g.provider, new Date('2026-10-28T07:05:00Z'), ai), 'sent');
  assert.match(seen, /продолжение беседы/, 'the model is told the dialog began earlier');
  const day = (await g.pg.query<{ dialogs: Array<Record<string, unknown>> }>('select dialogs from owner_daily_reports where tenant_id=$1', [g.tenant])).rows[0]!.dialogs[0]!;
  assert.equal(day.new_dialog, false); assert.equal(day.client_turns, 1);
  assert.equal(qualityWeeklyLines([day as never])[0], 'ru: бесед 1, оборвались после первого ответа 0 (0%)');
  // A dialog longer than daily_report_dialog_messages: the client's first message and the reply to it stay in.
  const h = await pgHarness();
  await h.pg.query("update notification_settings set behavior = coalesce(behavior,'{}'::jsonb) || '{\"daily_report_dialog_messages\":4}' where tenant_id=$1", [h.tenant]);
  const rows = Array.from({ length: 10 }, (_, i) => `($1,$2,${i % 2 === 1},'m${i}','text','2026-10-27T10:${String(i).padStart(2, '0')}:00Z')`).join(',');
  await h.pg.query(`insert into messages(conversation_id,tenant_id,from_me,body,msg_type,created_at) values ${rows}`, [h.conversationId, h.tenant]);
  let seenH = '';
  const ai2 = { async generateReply(input: { userMessage: string }) { seenH = input.userMessage; return { text: JSON.stringify({ dialogs: [{ id: h.conversationId, summary: 'x', outcome: 'in_progress', quality: 'good' }], findings: [] }) }; } };
  assert.equal(await runTenantDailyReport(h.db, h.tenant, 'session', h.provider, new Date('2026-10-28T07:05:00Z'), ai2), 'sent');
  assert.match(seenH, /Клиент: m0\nАссистент: m1\n…\nКлиент: m8\nАссистент: m9/);
  // Older messages already gone by retention: the conversation's own start still marks the continuation.
  const k = await pgHarness();
  await k.pg.query("update conversations set created_at='2026-09-01T10:00:00Z' where id=$1", [k.conversationId]);
  await k.pg.query("insert into messages(conversation_id,tenant_id,from_me,body,msg_type,created_at) values($1,$2,false,'А сколько стоит?','text','2026-10-27T10:00:00Z'),($1,$2,true,'Чем могу помочь?','text','2026-10-27T10:00:05Z')", [k.conversationId, k.tenant]);
  let seenK = '';
  const ai3 = { async generateReply(input: { userMessage: string }) { seenK = input.userMessage; return { text: JSON.stringify({ dialogs: [{ id: k.conversationId, summary: 'x', outcome: 'lost', reason: 'silent', quality: 'bad', issue: 'dead_end_after_reply', turn_excerpt: 'x' }], findings: [] }) }; } };
  assert.equal(await runTenantDailyReport(k.db, k.tenant, 'session', k.provider, new Date('2026-10-28T07:05:00Z'), ai3), 'sent');
  assert.match(seenK, /продолжение беседы/);
  assert.equal((await k.pg.query<{ dialogs: Array<Record<string, unknown>> }>('select dialogs from owner_daily_reports where tenant_id=$1', [k.tenant])).rows[0]!.dialogs[0]!.new_dialog, false);
  assert.doesNotMatch(seenH, /продолжение беседы/);
});

test('Z23 retention: old quality samples are deleted even for a tenant without a WhatsApp connection', async () => {
  const { runEventJob } = await import('../workers/event-jobs.js');
  const g = await pgHarness();
  await g.pg.query('delete from whatsapp_instances where tenant_id=$1', [g.tenant]);
  await g.pg.query("insert into dialog_quality_samples(tenant_id,conversation_id,report_date,quality,issue,created_at) values($1,$2,'2026-01-01','bad','other',now() - interval '91 days'),($1,$2,'2026-10-27','bad','other',now() - interval '10 days')", [g.tenant, g.conversationId]);
  const job = (await g.pg.query<{ id: string }>("insert into scheduled_jobs(job_type,payload,scheduled_at,status) values('retention_sweep','{}','2026-10-28T00:00:00Z','sending') returning id")).rows[0]!;
  await runEventJob(g.db, { id: job.id, tenant_id: null, job_type: 'retention_sweep', payload: {}, scheduled_at: '2026-10-28T00:00:00Z', status: 'sending' });
  assert.deepEqual((await g.pg.query<{ report_date: string }>("select report_date::text from dialog_quality_samples where tenant_id=$1", [g.tenant])).rows.map(r => r.report_date), ['2026-10-27']);
});

test('Z23.1 translations preserve price and time and fail closed',async()=>{
  const {composeOwnerForward,TranslationFailed}=await import('./owner-forward.service.js');
  const h=await pgHarness();
  const down={async generateReply(){throw new Error('down');}};
  for(const [answer,language,translation] of [['מחיר 199 ₪ בשעה 15:30','ru','Цена 199 ₪ в 15:30'],['Цена 199 ₪ в 15:30','he','מחיר 199 ₪ בשעה 15:30'],['Price 199 ₪ at 15:30','ru','Цена 199 ₪ в 15:30']] as const){
    const input={answer,language,question:'?'};
    const model=(translation:string)=>({async generateReply(){return {text:JSON.stringify({intro:language==='ru'?'Ответ':'תשובה',translation})}}});
    const result=await composeOwnerForward(h.db,h.tenant,input,h.settings,down,model(translation));
    assert.ok(result.includes('«'+translation+'»'));
    await assert.rejects(composeOwnerForward(h.db,h.tenant,input,h.settings,model(translation.replace('199','249')),model(answer)),TranslationFailed);
  }
  const failed=await ownerAnswerRun({},'Можно завтра?','Yes',down);
  assert.equal(failed.delivered.status,'pending');
  assert.match(failed.h.sent.at(-1)!.text,/Не удалось перевести/);
  assert.equal(failed.h.sent.filter(m=>m.chatId===customer).length,1);
});

test('Z23.1 owner learning only saves standalone facts, conflicts need review',async()=>{
  const h=await pgHarness();
  const {learnOwnerAnswer}=await import('./owner-forward.service.js');
  const learn=(answer:string,result:object)=>learnOwnerAnswer(h.db,h.tenant,h.settings,{question:'Илья 0521234567 спрашивает о доставке',answer},null,{async generateReply(){return {text:JSON.stringify(result)}}});
  assert.equal(await learn('Для Ильи скидка',{facts:[]}),false);
  const text='Доставка стоит 50 ₪';
  assert.equal(await learn(text,{facts:[{topic:'services_prices',text,quote:text}]}),true);
  const row=(await h.pg.query<{id:string;topic:string;text:string}>('select * from business_facts')).rows[0]!;
  assert.equal(row.text,text);assert.equal(row.topic,'services_prices');
  const next='Доставка стоит 60 ₪';
  assert.equal(await learn(next,{conflicts:[{fact_id:row.id,new_text:next,quote:next}]}),false);
  assert.equal((await h.facts()).length,1);
  assert.equal((await h.pg.query("select * from knowledge_audit_items where check_type='conflict'")).rows.length,1);
});

test('Z23.1 owner language and daytime hints respect local quiet hours',async()=>{
 const {hintAllowed,channelLanguage}=await import('./owner-channels.service.js');
 const h=await pgHarness();
 const settings={...h.settings,mode:'mute_all',time_zone:'Asia/Jerusalem',behavior:{cabinet_language:'ru'},quiet_hours_start:'12:00',quiet_hours_end:'14:00'};
 assert.equal(hintAllowed({...settings,behavior:{owner_hint_start_hour:11}},new Date(Date.UTC(2026,11,24,8))),false);
 assert.equal(channelLanguage(settings),'ru');
 assert.equal(channelLanguage({...settings,behavior:{cabinet_language:'he'}}),'he');
 assert.equal(channelLanguage({...settings,behavior:{cabinet_language:'he',owner_language:'en'}}),'en');
 assert.deepEqual([8,11,21].map(hour=>hintAllowed(settings,new Date(Date.UTC(2026,11,24,hour)))),[true,false,false]);
});

test('Z23.1 unknown and closed quotes notify the same group',async()=>{
 const h=await pgHarness();
 const id=await seedEscalation(h);
 await h.pg.query("update escalations set status='delivered',answer='готово',client_message_id='msg',owner_message_ids=array['closed'] where id=$1",[id]);
 for(const quote of ['missing','closed']){
   await handleOwnerMessage(h.db,h.provider,h.tenant,'session',owner,'Да',quote,h.settings,null,randomUUID(),needsAnswer);
   await settleAllOutboundQueues();
   assert.equal(h.sent.at(-1)?.chatId,needsAnswer);
   assert.match(h.sent.at(-1)!.text,/Клиенту ничего не отправлено/);
 }
 assert.equal(h.sent.length,2);
});

test('Z23.1 review: links, names, email and addresses survive even without a formatter',async()=>{
  const {composeOwnerForward}=await import('./owner-forward.service.js');
  const h=await pgHarness();
  try {
    for(const answer of ['https://example.org/portfolio/','Да, вот портфолио:\nhttps://example.org/work?id=15','Пишите на\ninfo@example.org','iPhone 15 Pro','Samsung Galaxy S24','Apple Watch','Приезжайте завтра:\nרחוב הרצל 15, תל אביב','Наш адрес: רחוב הרצל 15']){
      const result=await composeOwnerForward(h.db,h.tenant,{answer,question:'?',language:'ru'},h.settings,null);
      assert.ok(result.includes('«'+answer+'»'),answer);
    }
  } finally {await h.pg.close();}
});

test('Z23.1 review: preserve valid translations independently of the intro and clock notation',async()=>{
  const {composeOwnerForward,TranslationFailed}=await import('./owner-forward.service.js');
  const h=await pgHarness();
  try {
    const forward=(answer:string,language:string,translation:string,intro:string)=>{
      const ai={async generateReply(){return {text:JSON.stringify({translation,intro})}}};
      return composeOwnerForward(h.db,h.tenant,{answer,language,question:'?'},h.settings,ai);
    };
    for(const [answer,language,translation,intro] of [
      ['Завтра в пять','he','מחר ב-5','בדקתי עם Юрий לגבי המפגש'],
      ['Завтра в 15:30 за 199 ₪','en','Tomorrow at 3:30 PM for 199 ₪','Ответ'],
      ['Портфолио:\nhttps://example.org/work','he','תיק עבודות:\nhttps://example.org/work',''],
      ['Завтра в 00:15','en','Tomorrow at 12:15 AM','I checked'],
    ] as const){
      const result=await forward(answer,language,translation,intro);
      assert.ok(result.includes('«'+translation+'»'));
      assert.ok(!result.includes('Ответ:'));
    }
    await assert.rejects(forward('Да, вот ссылка: https://example.org/work','he','כן, הנה: https://example.org/other','תשובה'),TranslationFailed);
    await assert.rejects(forward('Цена 199 ₪','en','Price 299 ₪','I checked'),TranslationFailed);
    await assert.rejects(forward('Завтра в 15:30','en','Tomorrow at 3:30 AM','I checked'),TranslationFailed);
    await assert.rejects(forward('Да, завтра','he','Да, завтра','תשובה'),TranslationFailed);
  } finally {await h.pg.close();}
});

test('Z23.1 repeat review: contacts, product names, punctuation, times and grouped amounts',async t=>{
  const {composeOwnerForward,TranslationFailed}=await import('./owner-forward.service.js');
  const h=await pgHarness();
  t.after(()=>h.pg.close());
  const send=(answer:string,translation?:string,language='en')=>composeOwnerForward(h.db,h.tenant,
    {question:'?',answer,language},h.settings,translation===undefined?null:{
      async generateReply(){return {text:JSON.stringify({intro:'I checked',translation})};}
    });
  for(const answer of ['instagram.com/olga_nails','wa.me/972521234567','@olga_nails','Zoom','Bit']){
    await t.test(answer,async()=>{
      for(const lang of ['ru','he'])assert.ok((await send(answer,undefined,lang)).includes('«'+answer+'»'));
    });
  }
  for(const [answer,translation] of [
    ['Да, вот ссылка: https://x.co.il/a, посмотрите','Have a look: https://x.co.il/a'],
    ['Вот ссылка: https://x.co.il/a.','Link: https://x.co.il/a'],
    ['Пишите @olga_nails, пожалуйста','Please message @olga_nails.'],
    ['в 10:00','10 AM'],['в 22:00','10 PM'],['Цена 1000 ₪','Price 1,000 ₪'],
    ['Стоимость 1 200 ₪','1,200 ₪'],['Оплата 1 200 ₪','Payment 1,200 ₪'],
    ['Стоимость 1,200 ₪','Price 1200 ₪'],
  ] as const)await t.test(answer,async()=>assert.ok((await send(answer,translation)).includes('«'+translation+'»')));
  for(const [answer,translation] of [
    ['Цена 199 ₪','199 ₪ instead of 299 ₪'],['Не оплачивайте 1000 ₪','1,000 ₪'],
    ['в 10:00','10 PM'],['Стоимость 1000 ₪','Price 1,100 ₪'],['Пишите @olga_nails','Message @olga_nails2'],
    ['Вот ссылка: https://x.co.il/a, посмотрите','See https://x.co.il/another'],
  ] as const)await t.test('reject '+translation,()=>assert.rejects(send(answer,translation),TranslationFailed));
});
