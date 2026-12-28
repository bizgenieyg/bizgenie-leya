import type { DatabaseClient } from '../db/supabase.js';
import {modelUnavailable, type AIProvider } from '../providers/ai/ai-provider.interface.js';
import type { OwnerSettings } from './owner-settings.service.js';
import type { EmbeddingProvider } from '../providers/embedding/embedding-provider.interface.js';
import { behavior } from './runtime-settings.service.js';
import { renderText } from './templates.service.js';
import { loadContext } from './context.service.js';
import { activeFacts, saveExtraction } from './business-facts.service.js';
import { clientText, isDeferredAnswer } from '../utils/assistant-text.js';
import { ASSISTANT_NAME_DEFAULT, OWNER_FORWARD_FOLLOW_UP, OWNER_FORWARD_NO_FOLLOW_UP, OWNER_FORWARD_PROMPT, OWNER_REPLY_CLASSIFIER_PROMPT } from '../config/instructions.js';
import { createTaskAIProvider } from '../providers/ai/index.js';
import { meterAI } from './metered-providers.js';
import { reserveKnowledgeIndex } from './knowledge-index-rate-limit.js';
import { extractFacts } from './fact-extraction.service.js';

const LANGUAGE_NAMES: Record<string, string> = { he: 'иврит', ru: 'русский', en: 'английский' };
const fill = (template: string, values: Record<string, string>) => template.replace(/\{([a-z_]+)\}/g, (all, key: string) => values[key] ?? all);

/**
 * Z12 (as chef-bot classifyNataliaReply): the owner's reply is the answer or a postponement («позже», «завтра»).
 * Obvious postponements are known without a call; a failed call counts as an answer (as in chef-bot: better to pass a
 * doubtful answer than to leave the client waiting on an API error).
 */
export async function classifyOwnerReply(question: string, answer: string, ai: AIProvider | null | undefined): Promise<'ANSWER' | 'DEFER'> {
  if (isDeferredAnswer(answer)) return 'DEFER';
  if (!ai) return 'ANSWER';
  try {
    const result = await ai.generateReply({ systemPrompt: OWNER_REPLY_CLASSIFIER_PROMPT, userMessage: `Вопрос: «${question.slice(0, 1000)}»\nТекст владельца: «${answer.slice(0, 2000)}»`, generation: { maxOutputTokens: 256 } });
    return /DEFER/i.test(result.text) ? 'DEFER' : 'ANSWER';
  } catch { console.warn('owner_reply_classification_failed'); return 'ANSWER'; }
}

export class TranslationFailed extends Error {}

const contact = /(?:https?:\/\/|www\.)[^\s<>]+|[\w.+-]+@[\w.-]+\.\w+/gi;
const script = {ru:/[а-яё]/i,he:/[א-ת]/,en:/[a-z]/i};
function hasScript(text:string,language:string){
  return script[language as keyof typeof script]?.test(text) ?? false;
}

// A product name, address or contact line does not set the language of the surrounding reply.
// Check numbered answers separately so one translated item cannot mask a foreign sibling.
export function inLanguage(text:string, language:string) {
  return text.replace(contact,'').split(/\n(?=\s*\d+\)\s)/).every(item=>{
    const prose=item.replace(/^\s*\d+\)\s*/,'').trim();
    if (!/\p{L}/u.test(prose)) return true;
    const first=prose.split('\n').find(line=>script.he.test(line)||script.ru.test(line));
    if (first) {
      const primary=first.match(/[א-תа-яё]/i)?.[0] ?? '';
      return hasScript(primary,language);
    }
    if(language==='en') return script.en.test(prose);
    // Latin product codes and abbreviations are not evidence of English prose.
    return prose.split('\n').every(line=>{
      const words=line.trim().split(/\s+/);
      const product=words.some(w=>/\d|[a-z][A-Z]/.test(w)) ||
        (words.length>1 && words.every(w=>/^[A-Z]/.test(w)));
      return words.every(w=>/^[\d.+()-]+$|^[A-Z]{2,6}$/.test(w) ||
        (product && /^(?:[A-Z][\w-]*|[a-z]+[A-Z][\w-]*)$/.test(w)));
    });
  });
}

function numbers(text:string):string[]{
  return text.replace(contact,'').replace(/\b(\d{1,2}):([0-5]\d)(?:\s*([ap])\.?m\.?)?/gi,
    (_,h:string,m:string,period?:string)=>' '+(period?Number(h)%12+(period.toLowerCase()==='p'?12:0):Number(h))+':'+m+' ')
    .match(/\d+:\d+|\d+(?:[.,]\d+)?/g) ?? [];
}

// Numeric values in the original must survive. A word in the source may become a digit.
function preservesValues(answer:string,body:string) {
  const values=numbers(body);
  return numbers(answer).every(value=>{
    const index=values.indexOf(value);
    if(index<0)return false;
    values.splice(index,1);
    return true;
  }) && (answer.match(contact)??[]).every(address=>body.includes(address));
}

export async function composeOwnerForward(db: DatabaseClient, tenantId: string, input: { question: string; answer: string; language: string }, settings: OwnerSettings, ai?: AIProvider | null, backup?: AIProvider | null): Promise<string> {
  const answer = clientText(input.answer).trim();
  let context: Awaited<ReturnType<typeof loadContext>> | null = null;
  try { context = await loadContext(db, tenantId); } catch { console.warn('owner_forward_context_unavailable'); }
  const ownerName = context?.business?.owner_name?.trim() || '';
  const fallback = (body:string) => renderText(settings, 'client.owner_forward_fallback', input.language, { owner_name: ownerName || '—', answer:body });
  const same = inLanguage(answer,input.language);
  const followUp = behavior(settings).polish_owner_answer;
  for (const provider of [ai,backup]) try {
    if (!provider) continue;
    const prompt = fill(OWNER_FORWARD_PROMPT, { assistant_name: context?.assistant?.assistant_name?.trim() || ASSISTANT_NAME_DEFAULT, business_name: context?.business?.business_name ?? '',
      owner_name: ownerName, language: LANGUAGE_NAMES[input.language] ?? input.language, follow_up_rule: followUp ? OWNER_FORWARD_FOLLOW_UP : OWNER_FORWARD_NO_FOLLOW_UP });
    const result = await provider.generateReply({ systemPrompt: prompt, userMessage: JSON.stringify({ client_question: input.question.slice(0, 1000), owner_answer: answer }), generation: { maxOutputTokens: 4096 } });
    const parsed = JSON.parse(result.text.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')) as { translation?: unknown; intro?: unknown; follow_up?: unknown };
    const intro = typeof parsed.intro === 'string' ? clientText(parsed.intro).replace(/[:：]\s*$/, '').trim() : '';
    const body = same ? answer : typeof parsed.translation==='string' ? clientText(parsed.translation).trim() : '';
    if (!body || (!same && (!hasScript(body.replace(contact,''),input.language) || !inLanguage(body,input.language) || !preservesValues(answer,body)))) continue;
    if (!hasScript(intro,input.language) || !inLanguage(intro,input.language)) return fallback(body);
    const tail = followUp && typeof parsed.follow_up === 'string' ? clientText(parsed.follow_up).trim() : '';
    return [`${intro}:`, `«${body}»`, ...(tail && hasScript(tail,input.language) && inLanguage(tail,input.language) ? [tail] : [])].join('\n\n');
  } catch { console.warn('owner_forward_compose_failed'); }
  if (same) return fallback(answer);
  throw new TranslationFailed();
}

export async function learnOwnerAnswer(db: DatabaseClient, tenantId: string, settings: OwnerSettings, input: { question: string; answer: string }, embedder: EmbeddingProvider | null = null, model:AIProvider|null=createTaskAIProvider()): Promise<boolean> {
  const answer=clientText(input.answer).trim(), config=behavior(settings);
  if (!answer || !model || modelUnavailable(model)) return false;
  try {
    const quota=await reserveKnowledgeIndex(tenantId,config.knowledge_indexing_hourly_limit,config.knowledge_indexing_daily_limit);
    if (!quota.allowed) return false;
    const ai=meterAI(db,tenantId,model,{purpose:'knowledge_extraction',billable_message:false})!;
    const extraction=await extractFacts(ai,answer,await activeFacts(db,tenantId),config.extraction_chunk_chars,input.question,true);
    if (!extraction.facts.length && !extraction.conflicts.length) return false;
    // Never persist the conversation, even as the source title or evidence.
    for(const fact of extraction.facts) fact.quote=fact.text;
    for(const conflict of extraction.conflicts) conflict.quote=conflict.new_text;
    const source=await db.from('knowledge_sources').insert({tenant_id:tenantId,kind:'owner_answer',status:'ready'}).select('id').single();
    if(source.error || !source.data) return false;
    const result=await saveExtraction(db,tenantId,String(source.data.id),extraction,{status:'active',createdBy:'owner',embedder,duplicateThreshold:config.fact_duplicate_threshold});
    return result.saved>0;
  } catch { console.warn('owner_answer_learning_failed', { tenantId }); return false; }
}
