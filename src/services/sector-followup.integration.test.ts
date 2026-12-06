import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestDatabase, pgliteDatabaseClient } from './test-support/pglite-harness.js';
import { runSectorMap } from './sector-map.service.js';
import { activeInstructionFor } from './instructions.service.js';
import { planFollowups, recordClientTurn, skipReason } from './followup.service.js';
import { saveSectorRules, addSectorQuestions, questionText } from './owner-interview.service.js';
import { saveRuntimeSettings } from './runtime-settings.service.js';
import { loadOwnerSettings, invalidateOwnerSettings } from './owner-settings.service.js';
import type { AIProvider } from '../providers/ai/ai-provider.interface.js';

process.env.GEMINI_API_KEY = '';
process.env.SUPABASE_URL = 'https://database.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only';

const scripted = (answers: string[], prompts: string[] = []): AIProvider => ({ async generateReply(input) { prompts.push(input.systemPrompt ?? ''); return { text: answers.shift() ?? '' }; } }) as AIProvider;
const MAP = 'Ты — ассистент {business_name}.\n### Продажа\n- клиенты: женщины 30+\n- до цены спроси зону и опыт\n### Поддержка\n- после процедуры — уход из Фактов\n### Общее\n- цены только из Фактов\n- не ставь диагнозов [[ASK_OWNER: вопрос]]';

async function fixture() {
  const pg = await createTestDatabase();
  const db = pgliteDatabaseClient(pg);
  const tenant = async (sector: string) => {
    const id = ((await db.from('tenants').insert({ name: 'Ира', business_name: 'Studio', business_sector: sector, language: 'ru', tier: 'basic', status: 'active' }).select('id').single()).data as { id: string }).id;
    await pg.query('select ensure_tenant_usage_limits($1)', [id]);
    return id;
  };
  await pg.query("insert into assistant_instructions(kind,template_key,version,content,status) values('template','service_booking',1,$1,'active'),('template','general',1,'Общий шаблон.\n### Продажа\n### Поддержка\n### Общее','active')", [`Шаблон записи.\n### Продажа\n${'- правило продажи\n'.repeat(20)}### Поддержка\n- …\n### Общее\n- …`]);
  return { pg, db, tenant };
}

test('sector map: built once in the background, shared by the same sector in another language, replaces the template', async () => {
  const f = await fixture();
  try {
    const ira = await f.tenant('косметолог');
    const prompts: string[] = [];
    const ai = scripted([JSON.stringify({ key: 'cosmetology', existing: false, names: { ru: 'Косметология', he: 'קוסמטיקה', en: 'Cosmetology' }, description: 'уход за лицом и инъекции' }), MAP], prompts);
    assert.equal(await runSectorMap(f.db, ira, null, ai), 'done');
    assert.match(prompts[1]!, /Не длиннее \d+ символов/, 'the map prompt gets the size limit');
    const active = await activeInstructionFor(f.db, ira, 'service_booking');
    assert.equal(active?.source, 'sector'); assert.equal(active?.sectorKey, 'cosmetology'); assert.equal(active?.text, MAP);
    // The same sector written in Hebrew: the existing key, no second map, no map call.
    const second = await f.tenant('קוסמטיקאית');
    const calls: string[] = [];
    assert.equal(await runSectorMap(f.db, second, null, scripted([JSON.stringify({ key: 'cosmetology', existing: true, names: {}, description: '' })], calls)), 'done');
    assert.equal(calls.length, 1);
    assert.equal((await f.pg.query('select 1 from sector_maps')).rows.length, 1);
    assert.equal((await activeInstructionFor(f.db, second, 'service_booking'))?.sectorKey, 'cosmetology');
    // A map with a price is refused: the business keeps its template and the job retries.
    const third = await f.tenant('барбер');
    assert.equal(await runSectorMap(f.db, third, null, scripted([JSON.stringify({ key: 'barber', existing: false, names: { ru: 'Барбер' }, description: '' }), `${MAP}\n- стрижка 80 ₪`])), 'retry');
    assert.equal((await activeInstructionFor(f.db, third, 'service_booking'))?.source, 'template');
    // Its own instruction still wins over the map.
    await f.pg.query("insert into assistant_instructions(kind,tenant_id,version,content,status) values('business',$1,1,'своя','active')", [ira]);
    assert.equal((await activeInstructionFor(f.db, ira, 'service_booking'))?.source, 'business');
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
