import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestDatabase, pgliteDatabaseClient } from './test-support/pglite-harness.js';
import { runSectorMap } from './sector-map.service.js';
import { activeInstructionFor } from './instructions.service.js';
import { planFollowups, recordClientTurn, skipReason, followupStillAllowed, runFollowups } from './followup.service.js';
import { editSectorMap } from './sector-map.service.js';
import { settleAllOutboundQueues } from '../workers/outbound-queue.js';
import type { WhatsAppProvider } from '../providers/whatsapp/whatsapp-provider.interface.js';
import { saveSectorRules, addSectorQuestions, questionText, answerOwnerQuestion, type OwnerQuestion } from './owner-interview.service.js';
import { saveRuntimeSettings } from './runtime-settings.service.js';
import { loadOwnerSettings, invalidateOwnerSettings } from './owner-settings.service.js';
import type { AIProvider } from '../providers/ai/ai-provider.interface.js';

process.env.GEMINI_API_KEY = '';
process.env.SUPABASE_URL = 'https://database.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only';
process.env.KNOWLEDGE_LIMIT_STATE_DIR = `/tmp/leya-sector-test-${process.pid}-${Date.now()}`;

const scripted = (answers: string[], prompts: string[] = []): AIProvider => ({ async generateReply(input) { prompts.push(input.systemPrompt ?? ''); return { text: answers.shift() ?? '' }; } }) as AIProvider;
const TEMPLATE = `Шаблон записи.\n### Продажа\n${'- правило продажи\n'.repeat(20)}### Поддержка\n- …\n### Общее\n- …`;
// A map keeps every template line and only adds what is specific to the sector.
const MAP = `${TEMPLATE}\n- Для этой сферы: клиенты — женщины 30+; не ставь диагнозов [[ASK_OWNER: вопрос]]`;

async function fixture() {
  const pg = await createTestDatabase();
  const db = pgliteDatabaseClient(pg);
  const tenant = async (sector: string) => {
    const id = ((await db.from('tenants').insert({ name: 'Ира', business_name: 'Studio', business_sector: sector, language: 'ru', tier: 'basic', status: 'active' }).select('id').single()).data as { id: string }).id;
    await pg.query('select ensure_tenant_usage_limits($1)', [id]);
    return id;
  };
  await pg.query("insert into assistant_instructions(kind,template_key,version,content,status) values('template','service_booking',1,$1,'active'),('template','general',1,'Общий шаблон.\n### Продажа\n### Поддержка\n### Общее','active')", [TEMPLATE]);
  return { pg, db, tenant };
}

test('sector map: built once in the background, shared by the same sector in another language, replaces the template', async () => {
  const f = await fixture();
  try {
    const ira = await f.tenant('косметолог');
    const prompts: string[] = [];
    const ai = scripted([JSON.stringify({ key: 'cosmetology', existing: false, names: { ru: 'Косметология', he: 'קוסמטיקה', en: 'Cosmetology' }, description: 'уход за лицом и инъекции' }), MAP], prompts);
    assert.equal(await runSectorMap(f.db, ira, null, ai), 'done');
    assert.match(prompts[1]!, /не длиннее \d+ символов/, 'the map prompt gets the size limit');
    const active = await activeInstructionFor(f.db, ira, 'service_booking');
    assert.equal(active?.source, 'sector'); assert.equal(active?.sectorKey, 'cosmetology'); assert.equal(active?.text, MAP);
    // The same sector written in Hebrew: the existing key, no second map, no map call.
    const second = await f.tenant('קוסמטיקאית');
    const calls: string[] = [];
    assert.equal(await runSectorMap(f.db, second, null, scripted([JSON.stringify({ key: 'cosmetology', existing: true, names: {}, description: '' })], calls)), 'done');
    assert.equal(calls.length, 1);
    assert.equal((await f.pg.query('select 1 from sector_maps')).rows.length, 1);
    assert.equal((await activeInstructionFor(f.db, second, 'service_booking'))?.sectorKey, 'cosmetology');
    // A map that rewrote a template line is refused twice: the business keeps its template and the job retries.
    const third = await f.tenant('барбер');
    const rewritten = MAP.replace('Шаблон записи.', 'Спроси район.');
    assert.equal(await runSectorMap(f.db, third, null, scripted([JSON.stringify({ key: 'barber', existing: false, names: { ru: 'Барбер' }, description: '' }), rewritten, rewritten])), 'retry');
    assert.equal((await activeInstructionFor(f.db, third, 'service_booking'))?.source, 'template');
    assert.equal((await f.pg.query("select 1 from sector_maps where sector_key='barber'")).rows.length, 0);
    // Its own instruction still wins over the map.
    await f.pg.query("insert into assistant_instructions(kind,tenant_id,version,content,status) values('business',$1,1,'своя','active')", [ira]);
    assert.equal((await activeInstructionFor(f.db, ira, 'service_booking'))?.source, 'business');
  } finally { await f.pg.close(); }
});

test('sector map: the map row and its active version are saved together; a sector changed during the job is not overwritten', async () => {
  const f = await fixture();
  try {
    const t = await f.tenant('косметолог');
    const match = JSON.stringify({ key: 'cosmetology', existing: false, names: { ru: 'Косметология' }, description: '' });
    // The version insert fails: no map row is left behind without its text.
    await f.pg.query("create function fail_sector_insert() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$");
    await f.pg.query("create trigger fail_sector before insert on assistant_instructions for each row when (new.kind = 'sector') execute function fail_sector_insert()");
    await assert.rejects(runSectorMap(f.db, t, null, scripted([match, MAP])));
    assert.equal((await f.pg.query('select 1 from sector_maps')).rows.length, 0, 'nothing half-saved');
    await f.pg.query('drop trigger fail_sector on assistant_instructions');
    // The owner changes the sector while the model answers: the old match is not written; the job runs again.
    const changing: AIProvider = { async generateReply() { await f.pg.query("update tenants set business_sector='риелтор' where id=$1", [t]); return { text: JSON.stringify({ key: 'cosmetology', existing: true, names: {}, description: '' }) }; } } as AIProvider;
    await f.pg.query("insert into sector_maps(sector_key,names) values('cosmetology','{}')");
    assert.equal(await runSectorMap(f.db, t, null, changing), 'changed');
    assert.equal((await f.pg.query<{ sector_key: string | null }>('select sector_key from tenants where id=$1', [t])).rows[0]!.sector_key, null);
  } finally { await f.pg.close(); }
});

test('sector question: rules that could not be saved leave the question open and write nothing', async () => {
  const f = await fixture();
  try {
    const t = await f.tenant('маникюр');
    await addSectorQuestions(f.db, t);
    const q = (await f.pg.query("select * from owner_questions where tenant_id=$1 and topic='sector-0'", [t])).rows[0] as unknown as OwnerQuestion;
    const down = { async generateReply(): Promise<never> { throw new Error('down'); } } as AIProvider;
    const result = await answerOwnerQuestion(f.db, t, q, 'Клиентки боятся аллергии', 'whatsapp', { taskAI: down, embedder: null });
    assert.equal(result.status, 'failed');
    assert.equal((await f.pg.query<{ status: string }>('select status from owner_questions where id=$1', [q.id])).rows[0]!.status, 'open');
    assert.equal((await f.pg.query('select 1 from knowledge_sources where tenant_id=$1', [t])).rows.length, 0);
  } finally { await f.pg.close(); }
});

test('sector question: a database error while saving the rules is not «answered» with zero rules', async () => {
  const f = await fixture();
  try {
    const t = await f.tenant('маникюр');
    await addSectorQuestions(f.db, t);
    const q = (await f.pg.query("select * from owner_questions where tenant_id=$1 and topic='sector-1'", [t])).rows[0] as unknown as OwnerQuestion;
    await f.pg.query('alter function confirm_owner_rule_proposal rename to confirm_owner_rule_proposal_off');
    const ai = scripted(['{"rules":["Перед гель-лаком спрашивать про аллергию"]}']);
    const result = await answerOwnerQuestion(f.db, t, q, 'Спрашивайте про аллергию', 'whatsapp', { taskAI: ai, embedder: null });
    assert.equal(result.status, 'failed');
    assert.equal((await f.pg.query<{ status: string }>('select status from owner_questions where id=$1', [q.id])).rows[0]!.status, 'open');
    assert.equal((await f.pg.query('select 1 from knowledge_sources where tenant_id=$1', [t])).rows.length, 0);
  } finally { await f.pg.close(); }
});

test('sector questions: seven, once, in the owner language; an answer becomes up to three rules at once', async () => {
  const f = await fixture();
  try {
    const t = await f.tenant('маникюр');
    assert.equal(await addSectorQuestions(f.db, t), 7);
    assert.equal(await addSectorQuestions(f.db, t), 0, 'once per business');
    const first = (await f.pg.query<{ question: string; topic: string; source: string }>("select question,topic,source from owner_questions where tenant_id=$1 and topic='sector-0'", [t])).rows[0]!;
    assert.match(questionText({ ...first, translations: null }, 'he')!, /אפשר לענות בהודעה קולית/);
    assert.match(questionText({ ...first, translations: null }, 'ru')!, /Можно ответить голосовым/);
    const settings = await loadOwnerSettings(f.db, t);
    const rules = await saveSectorRules(f.db, t, settings, scripted([JSON.stringify({ rules: ['Спроси, был ли опыт с гель-лаком.', 'x'.repeat(301), 'Не обещай результат.', 'Четвёртое.', 'Пятое.'] })]), 'ответ');
    assert.deepEqual(rules, ['Спроси, был ли опыт с гель-лаком.', 'Не обещай результат.', 'Четвёртое.'], 'too long dropped, at most three');
    assert.deepEqual((await f.pg.query<{ text: string }>('select text from owner_rules where tenant_id=$1 order by number', [t])).rows.map(r => r.text), rules);
  } finally { await f.pg.close(); }
});

test('follow-up: planned only for an assistant-last dialog; every «never» is a skip reason; refusal and outcome', async () => {
  const f = await fixture();
  try {
    const t = await f.tenant('маникюр');
    await saveRuntimeSettings(f.db, t, { followup_enabled: true, followup_text: { ru: 'Напомню про {topic}' } });
    invalidateOwnerSettings(f.db, t);
    const settings = await loadOwnerSettings(f.db, t);
    const client = async (phone: string) => ((await f.db.from('clients').insert({ tenant_id: t, phone, whatsapp_jid: `${phone}@c.us`, name: 'Анна' }).select('id').single()).data as { id: string }).id;
    const dialog = async (clientId: string, lastFromMe: boolean, at: string) => {
      const conv = (await f.pg.query<{ id: string }>('insert into conversations(tenant_id,client_id) values($1,$2) returning id', [t, clientId])).rows[0]!.id;
      await f.pg.query("insert into messages(tenant_id,conversation_id,from_me,body,created_at) values($1,$2,false,'сколько стоит?',$3::timestamptz - interval '1 minute')", [t, conv, at]);
      const out = (await f.pg.query<{ id: string }>("insert into outbound_messages(tenant_id,session,chat_id,text,kind,dedupe_key,status,priority) values($1,'s','x@c.us','ответ','reply',gen_random_uuid()::text,'sent',0) returning id", [t])).rows[0]!.id;
      await f.pg.query('insert into messages(tenant_id,conversation_id,from_me,body,created_at,outbound_message_id) values($1,$2,$3,$4,$5,$6)', [t, conv, lastFromMe, lastFromMe ? '120 ₪' : 'подумаю', at, lastFromMe ? out : null]);
      return conv;
    };
    const sunday = '2026-12-06T13:00:00Z', now = new Date('2026-12-07T00:00:00Z');
    const anna = await client('972500000101'), boris = await client('972500000102');
    const quiet = await dialog(anna, true, sunday), talking = await dialog(boris, false, sunday);
    assert.equal(await planFollowups(f.db, t, settings, [{ id: quiet, topic: 'гель-лак' }, { id: talking, topic: 'гель-лак' }], now), 1, 'the client wrote last — no touch');
    assert.equal(await planFollowups(f.db, t, settings, [{ id: quiet, topic: 'гель-лак' }], now), 0, 'one touch per episode');
    const row = (await f.pg.query('select id,tenant_id,conversation_id,client_id,topic,episode_last_message_at,scheduled_for from followups')).rows[0] as never as Parameters<typeof skipReason>[1];
    const due = new Date('2026-12-07T13:00:00Z');
    assert.equal(await skipReason(f.db, row, settings, due), null);
    const expectSkip = async (reason: string, change: () => Promise<unknown>, undo: () => Promise<unknown>) => { await change(); invalidateOwnerSettings(f.db, t); assert.equal(await skipReason(f.db, row, await loadOwnerSettings(f.db, t), due), reason); await undo(); invalidateOwnerSettings(f.db, t); };
    await expectSkip('disabled', () => saveRuntimeSettings(f.db, t, { followup_enabled: false }), () => saveRuntimeSettings(f.db, t, { followup_enabled: true }));
    await expectSkip('paused', () => saveRuntimeSettings(f.db, t, { auto_replies_paused: true }), () => saveRuntimeSettings(f.db, t, { auto_replies_paused: false }));
    await expectSkip('assistant_off', () => f.pg.query("update tenants set status='suspended' where id=$1", [t]), () => f.pg.query("update tenants set status='active' where id=$1", [t]));
    await expectSkip('refused', () => f.pg.query('update clients set no_followup_at=now() where id=$1', [anna]), () => f.pg.query('update clients set no_followup_at=null where id=$1', [anna]));
    await expectSkip('recipient', () => f.pg.query("update clients set whatsapp_jid='120363@g.us' where id=$1", [anna]), () => f.pg.query("update clients set whatsapp_jid='972500000101@c.us' where id=$1", [anna]));
    await expectSkip('demo', () => f.pg.query("update conversations set demo_key='client' where id=$1", [quiet]), () => f.pg.query('update conversations set demo_key=null where id=$1', [quiet]));
    await expectSkip('conversation_paused', () => f.pg.query('update conversations set bot_paused=true where id=$1', [quiet]), () => f.pg.query('update conversations set bot_paused=false where id=$1', [quiet]));
    await expectSkip('conversation_moved', () => f.pg.query("insert into messages(tenant_id,conversation_id,from_me,body,created_at) values($1,$2,true,'владелец вручную','2026-12-06T14:00:00Z')", [t, quiet]), () => f.pg.query("delete from messages where body='владелец вручную'"));
    await expectSkip('handed_over', () => f.pg.query("insert into escalations(tenant_id,conversation_id,client_chat_id,client_name,question,session,status) values($1,$2,'972500000101@c.us','Анна','?','s','pending')", [t, quiet]), () => f.pg.query('delete from escalations'));
    assert.equal(await skipReason(f.db, row, settings, new Date('2026-12-09T13:00:00Z')), 'too_late', 'past 48 h of the last message');
    // The client refuses at any time: the flag stays for this business; the touch outcome is recorded.
    await f.pg.query("update followups set status='sent',sent_at='2026-12-07T13:00:00Z' where id=$1", [row.id]);
    await recordClientTurn(f.db, t, anna, ['NO_FOLLOWUP']);
    assert.ok((await f.pg.query<{ no_followup_at: string | null }>('select no_followup_at from clients where id=$1', [anna])).rows[0]!.no_followup_at);
    assert.equal((await f.pg.query<{ outcome: string }>('select outcome from followups where id=$1', [row.id])).rows[0]!.outcome, 'declined');
  } finally { await f.pg.close(); }
});

test('RLS on followups: members read their own, viewers cannot write, other tenants see nothing', async () => {
  const f = await fixture();
  try {
    const t = await f.tenant('маникюр'), other = await f.tenant('барбер');
    for (const [tenant, phone] of [[t, '972500000201'], [other, '972500000202']] as const) {
      const c = (await f.pg.query<{ id: string }>("insert into clients(tenant_id,phone,whatsapp_jid) values($1,$2,$2||'@c.us') returning id", [tenant, phone])).rows[0]!.id;
      const conv = (await f.pg.query<{ id: string }>('insert into conversations(tenant_id,client_id) values($1,$2) returning id', [tenant, c])).rows[0]!.id;
      await f.pg.query("insert into followups(tenant_id,conversation_id,client_id,topic,episode_last_message_at,scheduled_for) values($1,$2,$3,'тема',now(),now())", [tenant, conv, c]);
    }
    const owner = (await f.pg.query<{ id: string }>('insert into auth.users default values returning id')).rows[0]!.id;
    const viewer = (await f.pg.query<{ id: string }>('insert into auth.users default values returning id')).rows[0]!.id;
    await f.pg.query("insert into tenant_users(user_id,tenant_id,role) values($1,$2,'owner'),($3,$2,'viewer')", [owner, t, viewer]);
    const as = async (user: string, sql: string) => {
      await f.pg.query('begin'); await f.pg.query('set local role authenticated'); await f.pg.query("select set_config('request.jwt.claim.sub', $1, true)", [user]);
      try { return (await f.pg.query(sql)).rows; } finally { await f.pg.query('rollback'); }
    };
    assert.equal((await as(owner, 'select id from followups')).length, 1);
    assert.equal((await as(viewer, 'select id from followups')).length, 1);
    assert.equal((await as(viewer, "update followups set topic='x' returning id")).length, 0, 'viewer cannot write');
    assert.equal((await as(owner, "update followups set topic='x' returning id")).length, 1);
    await assert.rejects(as(owner, 'select 1 from sector_maps'), 'sector maps are service-only');
  } finally { await f.pg.close(); }
});

test('follow-up send: the outbox row first, then «sent»; every ban is checked again right before the provider call', async () => {
  const f = await fixture();
  try {
    const t = await f.tenant('маникюр');
    await saveRuntimeSettings(f.db, t, { followup_enabled: true, followup_text: { ru: 'Напомню про {topic}', he: 'תזכורת: {topic}', en: 'About {topic}' } });
    invalidateOwnerSettings(f.db, t);
    await f.pg.query("update tenants set business_name='Ноготки' where id=$1", [t]);
    await f.pg.query("insert into assistant_profiles(tenant_id,assistant_name) values($1,'Лея') on conflict (tenant_id) do update set assistant_name='Лея'", [t]);
    await f.pg.query("insert into whatsapp_instances(tenant_id,session_name,waha_url) values($1,'s1','http://waha.test')", [t]);
    const client = ((await f.db.from('clients').insert({ tenant_id: t, phone: '972500000201', whatsapp_jid: '972500000201@c.us' }).select('id').single()).data as { id: string }).id;
    const conv = (await f.pg.query<{ id: string }>('insert into conversations(tenant_id,client_id) values($1,$2) returning id', [t, client])).rows[0]!.id;
    const out = (await f.pg.query<{ id: string }>("insert into outbound_messages(tenant_id,session,chat_id,text,kind,dedupe_key,status,priority) values($1,'s1','x@c.us','ответ','reply',gen_random_uuid()::text,'sent',0) returning id", [t])).rows[0]!.id;
    await f.pg.query("insert into messages(tenant_id,conversation_id,from_me,body,created_at) values($1,$2,false,'сколько стоит?','2026-12-06T12:59:00Z')", [t, conv]);
    await f.pg.query("insert into messages(tenant_id,conversation_id,from_me,body,created_at,outbound_message_id) values($1,$2,true,'120 ₪','2026-12-06T13:00:00Z',$3)", [t, conv, out]);
    const plan = async () => (await f.pg.query<{ id: string }>("insert into followups(tenant_id,conversation_id,client_id,topic,episode_last_message_at,scheduled_for) values($1,$2,$3,'гель-лак','2026-12-06T13:00:00Z','2026-12-07T13:00:00Z') returning id", [t, conv, client])).rows[0]!.id;
    const sent: string[] = [];
    const provider = { async sendMessage(input: { text: string }) { sent.push(input.text); return { id: `w${sent.length}` }; } } as unknown as WhatsAppProvider;
    const now = new Date('2026-12-07T13:00:00Z');

    // The outbox write fails: the touch stays planned (not «sent» with nothing queued).
    const id1 = await plan();
    await f.pg.query("create function fail_outbox() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$");
    await f.pg.query("create trigger fail_outbox before insert on outbound_messages for each row when (new.kind = 'followup') execute function fail_outbox()");
    await runFollowups(f.db, () => provider, now);
    assert.equal((await f.pg.query<{ status: string }>('select status from followups where id=$1', [id1])).rows[0]!.status, 'planned');
    await f.pg.query('drop trigger fail_outbox on outbound_messages');

    // Queued (the touch already «sent»): before the provider call the client refused — the touch is skipped, its record removed.
    const queue = async (id: string) => {
      const q = (await f.pg.query<{ id: string }>("insert into outbound_messages(tenant_id,session,chat_id,text,kind,dedupe_key,status,priority) values($1,'s1','972500000201@c.us','Напомню про гель-лак','followup',$2,'sending',3) returning id", [t, `followup:${id}`])).rows[0]!.id;
      await f.pg.query("update followups set status='queued',outbound_message_id=$2 where id=$1", [id, q]);
      await f.pg.query("insert into messages(tenant_id,conversation_id,from_me,body,created_at,outbound_message_id) values($1,$2,true,'Напомню про гель-лак','2026-12-07T13:00:00Z',$3)", [t, conv, q]);
      return { id: q, tenant_id: t, dedupe_key: `followup:${id}` };
    };
    const first = await queue(id1);
    assert.equal(await followupStillAllowed(f.db, first, now), true, 'its own record and its own «queued» do not stop it');
    await f.pg.query('update clients set no_followup_at=now() where id=$1', [client]);
    assert.equal(await followupStillAllowed(f.db, first, now), false);
    assert.deepEqual((await f.pg.query('select status,skip_reason,sent_at from followups where id=$1', [id1])).rows[0], { status: 'skipped', skip_reason: 'refused', sent_at: null });
    assert.equal((await f.pg.query('select 1 from messages where outbound_message_id=$1', [first.id])).rows.length, 0);
    await f.pg.query('update clients set no_followup_at=null where id=$1', [client]);
    await f.pg.query('delete from followups; delete from outbound_messages where kind=$1', ['followup']).catch(async () => { await f.pg.query('delete from followups'); await f.pg.query("delete from outbound_messages where kind='followup'"); });

    // Through the outbox: the client wrote after the touch was queued — it is not sent and the outbox row is cancelled.
    const id2 = await plan();
    await f.pg.query("insert into messages(tenant_id,conversation_id,from_me,body,created_at) values($1,$2,false,'уже записалась','2026-12-07T13:00:01Z')", [t, conv]);
    await f.pg.query("update followups set status='queued' where id=$1", [id2]);
    const { enqueueMessage } = await import('../workers/outbound-queue.js');
    await enqueueMessage(f.db, t, provider, { session: 's1', chatId: '972500000201@c.us', text: 'Напомню про гель-лак' }, { kind: 'followup', dedupeKey: `followup:${id2}` });
    await settleAllOutboundQueues();
    assert.equal(sent.length, 0, 'not sent');
    assert.equal((await f.pg.query<{ status: string }>('select status from followups where id=$1', [id2])).rows[0]!.status, 'skipped');
    assert.equal((await f.pg.query<{ status: string }>("select status from outbound_messages where kind='followup'")).rows[0]!.status, 'cancelled');
  } finally { await f.pg.close(); }
});

test('follow-up offer: the owner sees the default text with an example filled in, before approving it', async () => {
  const f = await fixture();
  try {
    const t = await f.tenant('маникюр');
    await f.pg.query("update tenants set business_name='Ноготки' where id=$1", [t]);
    await f.pg.query("insert into assistant_profiles(tenant_id,assistant_name) values($1,'Лея') on conflict (tenant_id) do update set assistant_name='Лея'", [t]);
    await saveRuntimeSettings(f.db, t, { owner_language: 'ru' });
    invalidateOwnerSettings(f.db, t);
    const { offerFollowupText } = await import('./followup-owner.service.js');
    const offer = (await offerFollowupText(f.db, t))!;
    assert.match(offer.text, /Здравствуйте! Это Лея из Ноготки\. Вы спрашивали про запись на следующую неделю/);
    // The cabinet gets the default text and the real names for its example.
    const { readRuntimeSettings } = await import('./runtime-settings.service.js');
    const read = await readRuntimeSettings(f.db, t) as unknown as { followup_text_defaults: Record<string, string>; followup_example: { assistant_name: string; business_name: string; topic: Record<string, string> } };
    assert.match(read.followup_text_defaults.ru!, /\{topic\}/);
    assert.deepEqual([read.followup_example.assistant_name, read.followup_example.business_name, read.followup_example.topic.he], ['Лея', 'Ноготки', 'תור לשבוע הבא']);
  } finally { await f.pg.close(); }
});

test('follow-up after an outbox restart: two queued touches keep the gap; «sent» only after the provider confirms', async () => {
  const f = await fixture();
  try {
    const t = await f.tenant('маникюр');
    await saveRuntimeSettings(f.db, t, { followup_enabled: true, followup_text: { ru: 'Напомню про {topic}' } });
    invalidateOwnerSettings(f.db, t);
    await f.pg.query("insert into whatsapp_instances(tenant_id,session_name,waha_url) values($1,'s1','http://waha.test')", [t]);
    const sent: Array<{ text: string; at: number }> = [];
    const statusAtSend: string[] = [];
    const provider = { async sendMessage(input: { text: string }) {
      statusAtSend.push(...(await f.pg.query<{ status: string }>("select status from followups order by created_at")).rows.map(r => r.status));
      sent.push({ text: input.text, at: Date.now() }); return { id: `w${sent.length}` }; } } as unknown as WhatsAppProvider;
    const now = new Date();
    const ids: string[] = [];
    for (const n of [1, 2]) {
      const client = ((await f.db.from('clients').insert({ tenant_id: t, phone: `97250000030${n}`, whatsapp_jid: `97250000030${n}@c.us` }).select('id').single()).data as { id: string }).id;
      const conv = (await f.pg.query<{ id: string }>('insert into conversations(tenant_id,client_id) values($1,$2) returning id', [t, client])).rows[0]!.id;
      const last = new Date(now.getTime() - 20 * 3_600_000).toISOString();
      const out = (await f.pg.query<{ id: string }>("insert into outbound_messages(tenant_id,session,chat_id,text,kind,dedupe_key,status,priority) values($1,'s1','x@c.us','ответ','reply',gen_random_uuid()::text,'sent',0) returning id", [t])).rows[0]!.id;
      await f.pg.query('insert into messages(tenant_id,conversation_id,from_me,body,created_at,outbound_message_id) values($1,$2,true,$3,$4,$5)', [t, conv, '120 ₪', last, out]);
      const id = (await f.pg.query<{ id: string }>("insert into followups(tenant_id,conversation_id,client_id,topic,episode_last_message_at,scheduled_for,status) values($1,$2,$3,'гель-лак',$4,$4,'queued') returning id", [t, conv, client, last])).rows[0]!.id;
      // Both were queued before the restart: their outbox rows are due now.
      await f.pg.query("insert into outbound_messages(tenant_id,session,chat_id,text,kind,dedupe_key,status,priority,not_before) values($1,$2,$3,'Напомню про гель-лак','followup',$4,'pending',3,now())", [t, 's1', `97250000030${n}@c.us`, `followup:${id}`]);
      ids.push(id);
    }
    const { startOutboundQueue, stopOutboundQueue } = await import('../workers/outbound-queue.js');
    const { allowedAt, tenantCalendar } = await import('./followup.service.js');
    // The calendar window is not part of this test: allow any hour.
    await saveRuntimeSettings(f.db, t, { followup_hours_start: '00:00', followup_hours_end: '23:59', followup_friday_cutoff: '23:59' });
    invalidateOwnerSettings(f.db, t);
    await f.pg.query("insert into system_config(key,value) values('followup_blocked_dates','[]'::jsonb) on conflict (key) do update set value='[]'::jsonb").catch(() => undefined);
    // Saturday / Friday evening in the business zone: no touches at all, nothing to compare.
    if (!allowedAt(new Date(), await tenantCalendar(f.db, t, await loadOwnerSettings(f.db, t)))) return;
    startOutboundQueue(f.db, provider);
    await settleAllOutboundQueues();
    await stopOutboundQueue(f.db);
    assert.equal(sent.length, 1, 'one touch now, the other waits for the gap');
    assert.ok(!statusAtSend.includes('sent'), 'nothing is «sent» before the provider call');
    const rows = (await f.pg.query<{ status: string; sent_at: Date | null }>('select status,sent_at from followups order by status')).rows;
    assert.deepEqual(rows.map(r => r.status).sort(), ['queued', 'sent']);
    const waiting = (await f.pg.query<{ not_before: Date; status: string }>("select not_before,status from outbound_messages where kind='followup' and status<>'sent'")).rows[0]!;
    assert.equal(waiting.status, 'pending');
    assert.ok(waiting.not_before.getTime() - sent[0]!.at >= 5 * 60_000 - 1000, 'the second touch is not earlier than the gap');
  } finally { await f.pg.close(); }
});

test('service limit spent: the sector map and a sector answer do not call the model', async () => {
  const f = await fixture();
  try {
    const t = await f.tenant('маникюр');
    await saveRuntimeSettings(f.db, t, { knowledge_indexing_hourly_limit: 1 });
    invalidateOwnerSettings(f.db, t);
    const { reserveKnowledgeIndex } = await import('./knowledge-index-rate-limit.js');
    assert.equal((await reserveKnowledgeIndex(t, 1, 100)).allowed, true, 'the only call of this hour is spent');
    let calls = 0;
    const counting = { async generateReply() { calls++; return { text: '{"rules":["правило"]}' }; } } as AIProvider;
    assert.equal(await runSectorMap(f.db, t, null, counting), 'retry');
    await addSectorQuestions(f.db, t);
    const q = (await f.pg.query("select * from owner_questions where tenant_id=$1 and topic='sector-2'", [t])).rows[0] as unknown as OwnerQuestion;
    assert.equal((await answerOwnerQuestion(f.db, t, q, 'ответ', 'whatsapp', { taskAI: counting, embedder: null })).status, 'failed');
    assert.equal(calls, 0, 'no model call while the service limit is spent');
  } finally { await f.pg.close(); }
});

test('operator edit of a sector map: a spent service limit stops the model call', async () => {
  const f = await fixture();
  try {
    const t = await f.tenant('маникюр');
    await saveRuntimeSettings(f.db, t, { knowledge_indexing_hourly_limit: 1 });
    invalidateOwnerSettings(f.db, t);
    await f.pg.query("insert into sector_maps(sector_key,names,template_key) values('nails','{\"ru\":\"Маникюр\"}','service_booking')");
    await f.pg.query("insert into assistant_instructions(kind,sector_key,version,content,status) values('sector','nails',1,$1,'active')", [MAP]);
    const { reserveKnowledgeIndex } = await import('./knowledge-index-rate-limit.js');
    assert.equal((await reserveKnowledgeIndex(t, 1, 100)).allowed, true);
    let calls = 0;
    const counting = { async generateReply() { calls++; return { text: JSON.stringify({ text: MAP, change: 'x' }) }; } } as AIProvider;
    assert.equal(await editSectorMap(f.db, {} as WhatsAppProvider, t, 'nails', 'добавь про аллергию', counting), 'failed');
    assert.equal(calls, 0);
  } finally { await f.pg.close(); }
});

test('follow-up bookkeeping: a delivered touch left «queued» is fixed from the outbox; the cooldown counts from delivery', async () => {
  const f = await fixture();
  try {
    const t = await f.tenant('маникюр');
    await saveRuntimeSettings(f.db, t, { followup_enabled: true, followup_text: { ru: 'Напомню про {topic}' } });
    invalidateOwnerSettings(f.db, t);
    const client = ((await f.db.from('clients').insert({ tenant_id: t, phone: '972500000401', whatsapp_jid: '972500000401@c.us' }).select('id').single()).data as { id: string }).id;
    const conv = (await f.pg.query<{ id: string }>('insert into conversations(tenant_id,client_id) values($1,$2) returning id', [t, client])).rows[0]!.id;
    const now = new Date();
    const day = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString();
    // Planned 40 days ago, delivered 10 days ago; the «sent» mark was lost.
    const old = (await f.pg.query<{ id: string }>("insert into followups(tenant_id,conversation_id,client_id,topic,episode_last_message_at,scheduled_for,status,created_at) values($1,$2,$3,'гель-лак',$4,$4,'queued',$4) returning id", [t, conv, client, day(40)])).rows[0]!.id;
    const out = (await f.pg.query<{ id: string }>("insert into outbound_messages(tenant_id,session,chat_id,text,kind,dedupe_key,status,priority,sent_at,waha_msg_id) values($1,'s1','972500000401@c.us','Напомню','followup',$2,'sent',3,$3,'wa0') returning id", [t, `followup:${old}`, day(10)])).rows[0]!.id;
    await f.pg.query('update followups set outbound_message_id=$2 where id=$1', [old, out]);
    await runFollowups(f.db, () => ({}) as WhatsAppProvider, now);
    const row = (await f.pg.query<{ status: string; sent_at: Date }>('select status,sent_at from followups where id=$1', [old])).rows[0]!;
    assert.equal(row.status, 'sent');
    assert.equal(row.sent_at.toISOString(), day(10));
    // A new touch for the same client: 10 days after the delivery (cooldown 30) — not allowed, though planned 40 days ago.
    const next = { id: '00000000-0000-0000-0000-000000000001', tenant_id: t, conversation_id: conv, client_id: client, topic: 'гель-лак', episode_last_message_at: day(1), scheduled_for: now.toISOString() };
    const out2 = (await f.pg.query<{ id: string }>("insert into outbound_messages(tenant_id,session,chat_id,text,kind,dedupe_key,status,priority) values($1,'s1','x@c.us','ответ','reply',gen_random_uuid()::text,'sent',0) returning id", [t])).rows[0]!.id;
    await f.pg.query("insert into messages(tenant_id,conversation_id,from_me,body,created_at,outbound_message_id) values($1,$2,true,'120 ₪',$3,$4)", [t, conv, day(1), out2]);
    assert.equal(await skipReason(f.db, next, await loadOwnerSettings(f.db, t), now), 'cooldown');
  } finally { await f.pg.close(); }
});

test('follow-up pace and failures by the outbox: a delivery with a lost mark keeps the gap; a final send failure ends «queued»', async () => {
  const f = await fixture();
  try {
    const t = await f.tenant('маникюр');
    await saveRuntimeSettings(f.db, t, { followup_enabled: true, followup_text: { ru: 'Напомню про {topic}' }, followup_hours_start: '00:00', followup_hours_end: '23:59', followup_friday_cutoff: '23:59' });
    invalidateOwnerSettings(f.db, t);
    await f.pg.query("insert into whatsapp_instances(tenant_id,session_name,waha_url) values($1,'s1','http://waha.test')", [t]);
    const { allowedAt, tenantCalendar } = await import('./followup.service.js');
    if (!allowedAt(new Date(), await tenantCalendar(f.db, t, await loadOwnerSettings(f.db, t)))) return; // Saturday in the business zone
    const now = new Date(), ago = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();
    const touch = async (n: number) => {
      const client = ((await f.db.from('clients').insert({ tenant_id: t, phone: `97250000050${n}`, whatsapp_jid: `97250000050${n}@c.us` }).select('id').single()).data as { id: string }).id;
      const conv = (await f.pg.query<{ id: string }>('insert into conversations(tenant_id,client_id) values($1,$2) returning id', [t, client])).rows[0]!.id;
      const reply = (await f.pg.query<{ id: string }>("insert into outbound_messages(tenant_id,session,chat_id,text,kind,dedupe_key,status,priority) values($1,'s1','x@c.us','ответ','reply',gen_random_uuid()::text,'sent',0) returning id", [t])).rows[0]!.id;
      await f.pg.query("insert into messages(tenant_id,conversation_id,from_me,body,created_at,outbound_message_id) values($1,$2,true,'120 ₪',$3,$4)", [t, conv, ago(20), reply]);
      const id = (await f.pg.query<{ id: string }>("insert into followups(tenant_id,conversation_id,client_id,topic,episode_last_message_at,scheduled_for,status) values($1,$2,$3,'гель-лак',$4,$4,'queued') returning id", [t, conv, client, ago(20)])).rows[0]!.id;
      return { id, client };
    };
    // Delivered a minute ago, its «sent» mark lost: the next touch still waits for the gap.
    const a = await touch(1);
    await f.pg.query("insert into outbound_messages(tenant_id,session,chat_id,text,kind,dedupe_key,status,priority,sent_at,waha_msg_id) values($1,'s1','x@c.us','Напомню','followup',$2,'sent',3,$3,'wa1')", [t, `followup:${a.id}`, new Date(now.getTime() - 60_000).toISOString()]);
    const b = await touch(2);
    const outB = (await f.pg.query<{ id: string }>("insert into outbound_messages(tenant_id,session,chat_id,text,kind,dedupe_key,status,priority) values($1,'s1','97250000050'||'2@c.us','Напомню','followup',$2,'sending',3) returning id", [t, `followup:${b.id}`])).rows[0]!.id;
    const verdict = await followupStillAllowed(f.db, { id: outB, tenant_id: t, dedupe_key: `followup:${b.id}` }, now);
    assert.ok(verdict instanceof Date && verdict.getTime() > now.getTime(), 'the gap counts the delivery from the outbox');
    await f.pg.query("delete from outbound_messages where kind='followup'");
    // The last send attempt fails: the touch is not left «queued» (it would block the client for 30 days).
    const c = await touch(3);
    await f.pg.query("insert into outbound_messages(tenant_id,session,chat_id,text,kind,dedupe_key,status,priority,attempts,not_before) values($1,'s1','972500000503@c.us','Напомню','followup',$2,'pending',3,3,now())", [t, `followup:${c.id}`]);
    const failing = { async sendMessage(): Promise<never> { throw new Error('down'); } } as unknown as WhatsAppProvider;
    const { startOutboundQueue, stopOutboundQueue } = await import('../workers/outbound-queue.js');
    startOutboundQueue(f.db, failing);
    await settleAllOutboundQueues();
    await stopOutboundQueue(f.db);
    assert.deepEqual((await f.pg.query('select status,skip_reason from followups where id=$1', [c.id])).rows[0], { status: 'skipped', skip_reason: 'send_failed' });
  } finally { await f.pg.close(); }
});

test('follow-up: the provider confirmed but the outbox «sent» write failed — it still counts as delivered', async () => {
  const f = await fixture();
  try {
    const t = await f.tenant('маникюр');
    await saveRuntimeSettings(f.db, t, { followup_enabled: true, followup_text: { ru: 'Напомню про {topic}' }, followup_hours_start: '00:00', followup_hours_end: '23:59', followup_friday_cutoff: '23:59' });
    invalidateOwnerSettings(f.db, t);
    await f.pg.query("insert into whatsapp_instances(tenant_id,session_name,waha_url) values($1,'s1','http://waha.test')", [t]);
    const { allowedAt, tenantCalendar } = await import('./followup.service.js');
    if (!allowedAt(new Date(), await tenantCalendar(f.db, t, await loadOwnerSettings(f.db, t)))) return; // Saturday in the business zone
    const ago = new Date(Date.now() - 20 * 3_600_000).toISOString();
    const ids: string[] = [];
    for (const n of [1, 2]) {
      const client = ((await f.db.from('clients').insert({ tenant_id: t, phone: `97250000060${n}`, whatsapp_jid: `97250000060${n}@c.us` }).select('id').single()).data as { id: string }).id;
      const conv = (await f.pg.query<{ id: string }>('insert into conversations(tenant_id,client_id) values($1,$2) returning id', [t, client])).rows[0]!.id;
      const reply = (await f.pg.query<{ id: string }>("insert into outbound_messages(tenant_id,session,chat_id,text,kind,dedupe_key,status,priority) values($1,'s1','x@c.us','ответ','reply',gen_random_uuid()::text,'sent',0) returning id", [t])).rows[0]!.id;
      await f.pg.query("insert into messages(tenant_id,conversation_id,from_me,body,created_at,outbound_message_id) values($1,$2,true,'120 ₪',$3,$4)", [t, conv, ago, reply]);
      const id = (await f.pg.query<{ id: string }>("insert into followups(tenant_id,conversation_id,client_id,topic,episode_last_message_at,scheduled_for,status) values($1,$2,$3,'гель-лак',$4,$4,'queued') returning id", [t, conv, client, ago])).rows[0]!.id;
      await f.pg.query("insert into outbound_messages(tenant_id,session,chat_id,text,kind,dedupe_key,status,priority,not_before) values($1,'s1',$2,'Напомню','followup',$3,'pending',3,now())", [t, `97250000060${n}@c.us`, `followup:${id}`]);
      ids.push(id);
    }
    await f.pg.query("create function fail_sent() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$");
    await f.pg.query("create trigger fail_sent before update on outbound_messages for each row when (new.kind = 'followup' and new.status = 'sent') execute function fail_sent()");
    const sent: number[] = [];
    const provider = { async sendMessage() { sent.push(Date.now()); return { id: `w${sent.length}` }; } } as unknown as WhatsAppProvider;
    const { startOutboundQueue, stopOutboundQueue } = await import('../workers/outbound-queue.js');
    startOutboundQueue(f.db, provider);
    await settleAllOutboundQueues();
    await stopOutboundQueue(f.db);
    assert.equal(sent.length, 1, 'the second touch waits for the gap');
    const statuses = (await f.pg.query<{ status: string }>('select status from followups order by status')).rows.map(r => r.status);
    assert.deepEqual(statuses, ['queued', 'sent'], 'the confirmed touch is «sent», not «skipped»');
  } finally { await f.pg.close(); }
});
