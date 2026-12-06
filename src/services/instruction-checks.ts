/**
 * Task Z: the answer is plain text with service labels at the end. Code parses the labels and strips them from
 * the client text. Z12: no checks rewrite the answer; the text after [[REQUEST]] is the model's card for the owner.
 */
export const LABEL_NAMES = ['OFFER', 'REQUEST', 'ASK_OWNER', 'HUMAN', 'DATA_REQUEST', 'DEMO_START', 'DEMO_END', 'NO_FOLLOWUP'] as const;
export type LabelName = (typeof LABEL_NAMES)[number];
export interface Label { name: LabelName; value: string | null }
export interface ParsedReply { text: string; labels: Label[]; unknown: string[]; card?: string }

const LABEL = /\[\[\s*([A-Za-z_]+)\s*(?::\s*([^\]]*?))?\s*\]\]/g;
/** Labels out, client text in. Unknown label names are reported (never executed). */
export function parseLabels(input: string): ParsedReply {
  const labels: Label[] = [], unknown: string[] = [];
  // Z12 (as chef-bot [[ORDER_COMPLETE]]): what follows [[REQUEST: …]] is the card for the owner, never client text.
  let raw = input, card = '';
  const request = /\[\[\s*REQUEST\b[^\]]*\]\]/i.exec(input);
  if (request) {
    const after = input.slice(request.index + request[0].length);
    card = after.replace(LABEL, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 2000);
    raw = input.slice(0, request.index + request[0].length) + '\n' + (after.match(LABEL) ?? []).join('\n');
  }
  const text = raw.replace(LABEL, (_all, name: string, value: string | undefined) => {
    const upper = name.toUpperCase();
    if ((LABEL_NAMES as readonly string[]).includes(upper)) labels.push({ name: upper as LabelName, value: value?.trim() || null });
    else unknown.push(upper);
    return '';
  }).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text, labels, unknown, ...(card ? { card } : {}) };
}
export const hasLabel = (parsed: ParsedReply, name: LabelName) => parsed.labels.some(l => l.name === name);
export const labelValue = (parsed: ParsedReply, name: LabelName) => parsed.labels.find(l => l.name === name)?.value ?? null;
/** Z12: every value of a label that may repeat ([[ASK_OWNER]] — one owner message per question). */
export const labelValues = (parsed: ParsedReply, name: LabelName) => parsed.labels.filter(l => l.name === name).flatMap(l => l.value ? [l.value] : []);

/**
 * Z17: the reply tells the client their message is already with the owner («Передала Юрию…», «העברתי», «I've passed»)
 * — a promise only a label keeps. Without one the code passes it on itself. An offer («передать Юрию?») is not a claim.
 */
const HANDOFF = /(?<![\p{L}])(?:передала|передаю|העברתי|אני מעבירה|i'?ve passed|i have passed|i passed)(?![\p{L}])/giu;
/** Z17 review: «не передала», «לא העברתי», «haven't passed» — not a claim. */
const HANDOFF_NEGATION = /(?<![\p{L}])(?:не|ещё не|еще не|לא|not|haven'?t|never)[ \t]+(?:\p{L}+[ \t]+)?$/iu;
/** Z17 review: «передала вам ссылку», «I've passed you the link» — something handed to the client, not to the owner. */
const HANDOFF_TO_CLIENT = /^[ \t]+(?:вам|тебе|לך|לכם|לכן|you|on to you)(?![\p{L}])/iu;
export const claimsHandoff = (text: string) => [...text.matchAll(HANDOFF)].some(m =>
  !HANDOFF_NEGATION.test(text.slice(Math.max(0, m.index - 30), m.index)) && !HANDOFF_TO_CLIENT.test(text.slice(m.index + m[0].length)));

/** Leftovers that must never reach a client: brackets, placeholders, JS nulls. */
export const unsafeClientText = (text: string) => !text.trim() || /\[\[|\]\]|[<>{}]|\bundefined\b|\bnull\b/.test(text);

/** "consultation | city=Ашдод; when=среда" → {type, fields}. */
export function parseRequestValue(value: string | null): { type: string; fields: Record<string, string> } | null {
  if (!value) return null;
  const [typePart, ...rest] = value.split('|');
  const type = (typePart ?? '').trim().toLowerCase();
  if (!/^[a-z_]{1,30}$/.test(type)) return null;
  const fields: Record<string, string> = {};
  for (const pair of rest.join('|').split(';')) {
    const at = pair.indexOf('=');
    if (at < 0) continue;
    const key = pair.slice(0, at).trim().toLowerCase(), val = pair.slice(at + 1).trim();
    if (/^[a-z_]{1,30}$/.test(key) && val && !/^[….]+$/.test(val)) fields[key] = val.slice(0, 200);
  }
  return { type, fields };
}
/** Required fields of this request type that are empty. */
export const missingFields = (request: { type: string; fields: Record<string, string> }, required: Record<string, string[]>) =>
  (required[request.type] ?? []).filter(field => !request.fields[field]);

// ---- Numbers ---------------------------------------------------------------------------------------------
const UNIT = String.raw`(?:₪|шекел\p{L}*|\$|%|мин\p{L}*|час\p{L}*|дн\p{L}*|день|мес\p{L}*|мл|кг|л(?![\p{L}])|ש"ח|שקל\p{L}*|דק\p{L}*|שע\p{L}*|ימי\p{L}*|יום|חודש\p{L}*|min\p{L}*|hour\p{L}*|day\p{L}*|month\p{L}*|nis|ils|shekel\p{L}*)`;
const NUM = String.raw`\d{1,3}(?:[  .]\d{3})+|\d+(?:[.,]\d+)?`;
const AFTER = new RegExp(String.raw`(${NUM})(?:\s*[-–—]\s*(${NUM}))?\s*${UNIT}`, 'giu');
const BEFORE = new RegExp(String.raw`(?:₪|\$)\s*(${NUM})(?:\s*[-–—]\s*(${NUM}))?`, 'giu');
const CLOCK = /\b([01]?\d|2[0-3]):[0-5]\d\b/g;
/** "1 000" = "1.000" = "1000"; "1,5" = "1.5". */
export const normalizeNumber = (n: string) => /^\d{1,3}(?:[  .]\d{3})+$/.test(n) ? n.replace(/[  .]/g, '') : n.replace(',', '.');

/** Numbers of a reply that must be backed by the tenant's facts/instruction: next to a unit, and HH:MM. */
export function checkedNumbers(text: string): string[] {
  const out = new Set<string>();
  for (const re of [AFTER, BEFORE]) for (const m of text.matchAll(re)) { out.add(normalizeNumber(m[1]!)); if (m[2]) out.add(normalizeNumber(m[2])); }
  for (const m of text.matchAll(CLOCK)) out.add(m[0]!.padStart(5, '0'));
  return [...out];
}
/** Every number in the corpus (facts, instruction, demo text), normalised the same way. */
export function corpusNumbers(corpus: string): Set<string> {
  const out = new Set<string>();
  for (const m of corpus.matchAll(new RegExp(NUM, 'g'))) out.add(normalizeNumber(m[0]!));
  for (const m of corpus.matchAll(CLOCK)) out.add(m[0]!.padStart(5, '0'));
  return out;
}
/** Numbers of the reply absent from the corpus (the check fails when not empty). */
export const unbackedNumbers = (text: string, corpus: string) => { const known = corpusNumbers(corpus); return checkedNumbers(text).filter(n => !known.has(n)); };
