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

// Require each non-numeric line to use the requested script, including numbered batch replies.
export function inLanguage(text:string, language:string) {
  return text.split('\n').every(line=>{
    if (!/\p{L}/u.test(line)) return true;
    if (language==='he') return /[א-ת]/.test(line) && !/[а-яё]/i.test(line);
    if (language==='ru') return /[а-яё]/i.test(line) && !/[א-ת]/.test(line);
    return language==='en' && /^[^а-яёא-ת]*$/i.test(line) && /[a-z]/i.test(line);
  });
}

export async function composeOwnerForward(db: DatabaseClient, tenantId: string, input: { question: string; answer: string; language: string }, settings: OwnerSettings, ai?: AIProvider | null, backup?: AIProvider | null): Promise<string> {
  const answer = clientText(input.answer).trim();
  let context: Awaited<ReturnType<typeof loadContext>> | null = null;
  try { context = await loadContext(db, tenantId); } catch { console.warn('owner_forward_context_unavailable'); }
  const ownerName = context?.business?.owner_name?.trim() || '';
  const fallback = () => renderText(settings, 'client.owner_forward_fallback', input.language, { owner_name: ownerName || '—', answer });
  const same = inLanguage(answer,input.language);
  const digits = (s:string)=>s.match(/\d+/g)?.join('|') ?? '';
  const followUp = behavior(settings).polish_owner_answer;
  for (const provider of [ai,backup]) try {
    if (!provider) continue;
    const prompt = fill(OWNER_FORWARD_PROMPT, { assistant_name: context?.assistant?.assistant_name?.trim() || ASSISTANT_NAME_DEFAULT, business_name: context?.business?.business_name ?? '',
      owner_name: ownerName, language: LANGUAGE_NAMES[input.language] ?? input.language, follow_up_rule: followUp ? OWNER_FORWARD_FOLLOW_UP : OWNER_FORWARD_NO_FOLLOW_UP });
    const result = await provider.generateReply({ systemPrompt: prompt, userMessage: JSON.stringify({ client_question: input.question.slice(0, 1000), owner_answer: answer }), generation: { maxOutputTokens: 4096 } });
    const parsed = JSON.parse(result.text.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')) as { translation?: unknown; intro?: unknown; follow_up?: unknown };
    const intro = typeof parsed.intro === 'string' ? clientText(parsed.intro).replace(/[:：]\s*$/, '').trim() : '';
    const body = same ? answer : typeof parsed.translation==='string' ? clientText(parsed.translation).trim() : '';
    if (!intro || !inLanguage(intro,input.language) || !body || !inLanguage(body,input.language) || digits(body)!==digits(answer)) continue;
    const tail = followUp && typeof parsed.follow_up === 'string' ? clientText(parsed.follow_up).trim() : '';
    return [`${intro}:`, `«${body}»`, ...(tail && inLanguage(tail,input.language) ? [tail] : [])].join('\n\n');
  } catch { console.warn('owner_forward_compose_failed'); }
  if (same) return fallback();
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
