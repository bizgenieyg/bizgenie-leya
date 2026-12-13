import assert from 'node:assert/strict';
import test from 'node:test';
import { allowedAt, followupSlot, followupText, type Calendar } from './followup.service.js';
import { parseReview } from './daily-report.service.js';
import { validMapText, parseJsonObject, lostTemplateLines } from './sector-map.service.js';
import { weeklyDue } from './weekly-proposal.service.js';
import type { OwnerSettings } from './owner-settings.service.js';

process.env.GEMINI_API_KEY = '';

// Israel in December is UTC+2. Monday 7 Dec 2026.
const cal = (extra: Partial<Calendar> = {}): Calendar => ({ zone: 'Asia/Jerusalem', hoursStart: '10:00', hoursEnd: '19:00', fridayCutoff: '13:00', blocked: new Set(), daysOff: [], ...extra });
const at = (iso: string) => new Date(iso);
const il = (d: Date | null) => d && new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d).replace(',', '');

test('allowed time: the window, Friday cutoff, Saturday, blocked dates, days off', () => {
  assert.equal(allowedAt(at('2026-12-07T08:00:00Z'), cal()), true, 'Mon 10:00');
  assert.equal(allowedAt(at('2026-12-07T07:55:00Z'), cal()), false, 'Mon 09:55 — before the window');
  assert.equal(allowedAt(at('2026-12-07T17:00:00Z'), cal()), false, 'Mon 19:00 — the window ends');
  assert.equal(allowedAt(at('2026-12-07T22:00:00Z'), cal()), false, 'night');
  assert.equal(allowedAt(at('2026-12-11T10:55:00Z'), cal()), true, 'Fri 12:55');
  assert.equal(allowedAt(at('2026-12-11T11:00:00Z'), cal()), false, 'Fri 13:00 — Shabbat cutoff');
  assert.equal(allowedAt(at('2026-12-12T10:00:00Z'), cal()), false, 'Saturday');
  assert.equal(allowedAt(at('2026-12-07T10:00:00Z'), cal({ blocked: new Set(['2026-12-07']) })), false, 'a holiday from the list');
  assert.equal(allowedAt(at('2026-12-07T10:00:00Z'), cal({ daysOff: [{ start: '2026-12-06', end: '2026-12-07' }] })), false, 'business day off');
  // A yearly day off entered with an earlier year still holds; a range over the new year wraps.
  assert.equal(allowedAt(at('2026-12-07T10:00:00Z'), cal({ daysOff: [{ start: '2024-12-07', end: '2024-12-07', annual: true }] })), false, 'yearly day off');
  assert.equal(allowedAt(at('2026-12-07T10:00:00Z'), cal({ daysOff: [{ start: '2024-12-07', end: '2024-12-07' }] })), true, 'a one-time day off in a past year');
  assert.equal(allowedAt(at('2027-01-03T10:00:00Z'), cal({ daysOff: [{ start: '2024-12-30', end: '2025-01-04', annual: true }] })), false, 'yearly over the new year');
  assert.equal(allowedAt(at('2027-01-05T10:00:00Z'), cal({ daysOff: [{ start: '2024-12-30', end: '2025-01-04', annual: true }] })), true, 'after the yearly range');
});

test('slot: not before the delay, moved to the next allowed time, never past the max delay', () => {
  // Last message Sun 6 Dec 15:00 → +24 h = Mon 15:00, allowed.
  assert.equal(il(followupSlot(at('2026-12-06T13:00:00Z'), at('2026-12-07T00:00:00Z'), 24, 48, cal())), '2026-12-07 15:00');
  // Last message Sun 20:30 → +24 h = Mon 20:30, out of the window → Tue 10:00 (37.5 h < 48).
  assert.equal(il(followupSlot(at('2026-12-06T18:30:00Z'), at('2026-12-07T00:00:00Z'), 24, 48, cal())), '2026-12-08 10:00');
  // Last message Thu 14:00 → Fri 14:00 is after the cutoff, Saturday is out, Sun 10:00 is 68 h later → nothing.
  assert.equal(followupSlot(at('2026-12-10T12:00:00Z'), at('2026-12-10T12:00:00Z'), 24, 48, cal()), null);
  // A holiday on Monday moves a Sunday-evening episode past 48 h → nothing.
  assert.equal(followupSlot(at('2026-12-06T16:00:00Z'), at('2026-12-06T16:00:00Z'), 24, 48, cal({ blocked: new Set(['2026-12-07', '2026-12-08']) })), null);
});

const settings = (behavior: Record<string, unknown> = {}) => ({ time_zone: 'Asia/Jerusalem', behavior }) as unknown as OwnerSettings;
test('text: only the approved text in the client language, the name greeting, no topic → nothing', () => {
  const v = { topic: 'маникюр с покрытием', assistantName: 'Лея', businessName: 'Ноготки', name: null };
  const approved = settings({ followup_text: { ru: 'Здравствуйте! Это {assistant_name} из {business_name}. Вы спрашивали про {topic}.', he: 'שלום! כאן {assistant_name}. {topic}' } });
  assert.equal(followupText(approved, 'ru', v), 'Здравствуйте! Это Лея из Ноготки. Вы спрашивали про маникюр с покрытием.');
  const named = followupText(approved, 'ru', { ...v, name: 'Анна' })!;
  assert.match(named, /^Здравствуйте, Анна! Это Лея/);
  assert.doesNotMatch(named, /Здравствуйте!.*Здравствуйте/);
  assert.match(followupText(approved, 'he', { ...v, topic: 'לק ג׳ל' })!, /^שלום! כאן Лея/);
  assert.equal(followupText(approved, 'en', v), null, 'no approved text in this language — no touch, never the unapproved default');
  assert.equal(followupText(settings(), 'ru', v), null, 'nothing approved');
  assert.equal(followupText(approved, 'ru', { ...v, topic: ' ' }), null, 'no topic — no touch');
  assert.equal(followupText(approved, 'ru', { ...v, assistantName: '' }), null, 'no empty placeholders');
  const own = followupText(settings({ followup_text: { ru: 'Напомню про {topic} 🙂' } }), 'ru', { ...v, name: 'Анна' })!;
  assert.equal(own, 'Здравствуйте, Анна! Напомню про маникюр с покрытием 🙂');
});

test('nightly review: a follow-up candidate only for in_progress with a short topic', () => {
  const raw = JSON.stringify({ dialogs: [
    { id: 'a', summary: 's', outcome: 'in_progress', reason: null, followup: true, topic: 'гель-лак на выходных' },
    { id: 'b', summary: 's', outcome: 'lost', reason: 'price', followup: true, topic: 'цена' },
    { id: 'c', summary: 's', outcome: 'in_progress', reason: null, followup: true, topic: 'очень длинная тема из более чем шести слов подряд' },
    { id: 'd', summary: 's', outcome: 'in_progress', reason: null, followup: true, topic: null },
  ], findings: [{ id: 'a', kind: 'sector_map_conflict', reply_excerpt: 'x', note: 'y' }] });
  const r = parseReview(raw, ['a', 'b', 'c', 'd']);
  assert.deepEqual(r.dialogs.map(d => [d.id, d.followup, d.topic]), [['a', true, 'гель-лак на выходных'], ['b', false, null], ['c', false, null], ['d', false, null]]);
  assert.equal(r.findings[0]!.kind, 'sector_map_conflict');
});

test('sector map text: three sections within the limit (no regex check of facts); JSON from a fenced answer', () => {
  const ok = 'Вступление.\n### Продажа\n- …\n### Поддержка\n- …\n### Общее\n- цены только из Фактов';
  assert.equal(validMapText(ok, 5000), true);
  assert.equal(validMapText(ok.replace('### Поддержка', '### Помощь'), 5000), false, 'a section is missing');
  assert.equal(validMapText(ok, 20), false, 'too long');
  assert.equal(validMapText(`${ok}\n- отмена не позже чем за 24 часа`, 5000), true, 'numbers are not checked by a regex');
  const template = 'Вступление.\n### Продажа\n- Адрес один — не спрашивай.\n### Поддержка\n### Общее';
  assert.deepEqual(lostTemplateLines(`${template}\n- Для этой сферы: клиенты — невесты.`, template), [], 'additions only');
  assert.deepEqual(lostTemplateLines(template.replace('- Адрес один — не спрашивай.', '- Спроси район.'), template), ['- Адрес один — не спрашивай.'], 'a template rule rewritten');
  assert.deepEqual(parseJsonObject('```json\n{"rules": ["a"]}\n```'), { rules: ['a'] });
});

test('weekly: the configured day and hour, once a week, later in the week when put off', () => {
  const s = settings({ sector_weekly_weekday: 0, sector_weekly_hour: 10 });
  assert.equal(weeklyDue(s, at('2026-12-06T07:00:00Z'), null), false, 'Sun 09:00');
  assert.equal(weeklyDue(s, at('2026-12-06T08:00:00Z'), null), true, 'Sun 10:00');
  assert.equal(weeklyDue(s, at('2026-12-07T08:00:00Z'), null), true, 'Mon — put off from Sunday');
  assert.equal(weeklyDue(s, at('2026-12-07T08:00:00Z'), at('2026-12-06T08:30:00Z')), false, 'sent this week');
  assert.equal(weeklyDue(s, at('2026-12-13T08:00:00Z'), at('2026-12-06T08:30:00Z')), true, 'next Sunday');
});

test('Z23 weekly proposal input: the business\'s weak replies go in; core failures (greeting, bureaucratic) never', async () => {
  const { weeklyInput } = await import('./weekly-proposal.service.js');
  assert.equal(weeklyInput([{ issue: 'dead_end_after_reply', turn_excerpt: 'Я Лея, ИИ-ассистент' }, { issue: 'bureaucratic', turn_excerpt: 'Чем могу помочь?' }]), null);
  const input = weeklyInput([{ outcome: 'lost', reason: 'price', summary: 'дорого' }, { issue: 'own_opinion', turn_excerpt: 'Звучит очень интересно!' }, { issue: 'bureaucratic', turn_excerpt: 'канцелярит' }])!;
  assert.match(input, /- price: дорого/); assert.match(input, /own_opinion.*Звучит очень интересно/);
  assert.doesNotMatch(input, /канцелярит/);
  // A client lost right after a core dead-end greeting is not this business's reason either.
  assert.equal(weeklyInput([{ outcome: 'lost', reason: 'silent', summary: 'поздоровался и замолчал', issue: 'dead_end_after_reply', turn_excerpt: 'Чем могу помочь?' }]), null);
});
