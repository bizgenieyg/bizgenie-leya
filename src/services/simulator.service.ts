import { randomUUID } from 'node:crypto';
import { createAIProvider } from '../providers/ai/index.js';
import type { AIProvider } from '../providers/ai/ai-provider.interface.js';
import type { DatabaseClient } from '../db/supabase.js';
import type { ClientRow, ConversationRow } from './tenant.service.js';
import type { ConversationMemory } from './context.service.js';
import { hasOwnerContact, loadOwnerSettings } from './owner-settings.service.js';
import { behavior } from './runtime-settings.service.js';
import { meterAI } from './metered-providers.js';
import { recordUsageEvent, usageAllowsMessage } from './usage.service.js';
import { reserveSimulatorCall } from './simulator-rate-limit.js';
import { processCustomerMessage, type PipelineResult, type PipelineSink } from './message-pipeline.service.js';
import { composeOwnerAnswer, escalationWaitingMessage } from './owner-workflow.service.js';
import { languageOf, renderGreeting, renderText } from './templates.service.js';
import { createEmbeddingProvider } from '../providers/embedding/index.js';
import type { EmbeddingProvider } from '../providers/embedding/embedding-provider.interface.js';
import { normalizeDialogState } from './dialog-state.js';
import { clientText, withoutRepeatedIntroduction } from '../utils/assistant-text.js';
import { HttpError } from '../utils/http-error.js';
import { allowedRecipient } from '../utils/incoming-policy.js';

/** Dialogue trace for evaluations (stage and intent after the turn, whether a request was created). */
export interface SimulationTrace { ownerQuestions?:string[]; stage: string; intent: string; request: boolean; client_turns: number; discovery_asked: string[]; labels?: string[]; requestFields?: { type: string; fields: Record<string, string> } }
export type SimulationResult = PipelineResult & { trace?: SimulationTrace };
/**
 * Evaluation-only options (never exposed through the HTTP route): skip the simulator rate limit,
 * seed a WhatsApp history and a client profile for a new session, return the dialogue trace.
 */
export interface SimulationOptions { now?: Date; root?: string; evaluation?: { history?: ConversationMemory[]; profile?: string; /** Z17: the WhatsApp profile name of the eval client. */ whatsappName?: string };
  /** Embeddings for the semantic repeat check; default — the process-wide provider (null without a key). */
  embedder?: EmbeddingProvider | null }
type SessionState = { introduced: boolean; routed_agent: string | null; route_selected_at: string | null;
  source_label: string | null; reception_message_count: number; client_time_zone: string | null; profile_md?: string; open_request?: string | null; dialog_state?: unknown; preferred_name?: string | null; demo_key?: string | null; demo_turns?: number };

async function sessionState(db: DatabaseClient, tenantId: string, sessionId: string): Promise<SessionState> {
  const find = () => db.from('simulator_sessions').select('*').eq('tenant_id', tenantId).eq('id', sessionId).maybeSingle();
  let row = await find();
  if (row.error) throw new HttpError(500, 'Could not load simulator session');
  if (!row.data) {
    const inserted = await db.from('simulator_sessions').insert({ tenant_id: tenantId, id: sessionId });
    if (inserted.error && inserted.error.code !== '23505') throw new HttpError(500, 'Could not create simulator session');
    row = await find();
  }
  if (row.error || !row.data) throw new HttpError(500, 'Could not load simulator session');
  return row.data as SessionState;
}

export async function simulateCustomerMessage(db: DatabaseClient, tenantId: string, sessionId: string, text: string,
  ai: AIProvider | null = createAIProvider(), limitOptions?: SimulationOptions): Promise<SimulationResult> {
  const settings = await loadOwnerSettings(db, tenantId);
  const config = behavior(settings);
  const now = limitOptions?.now ?? new Date();
  const evaluation = limitOptions?.evaluation;
  if (!evaluation) {
    const reservation = await reserveSimulatorCall(tenantId, config.simulator_hourly_limit, config.simulator_daily_limit, now, limitOptions?.root);
    if (!reservation.allowed) throw new HttpError(429, reservation.period === 'hour' ? 'Simulator hourly limit reached' : 'Simulator daily limit reached',
      { code: reservation.period === 'hour' ? 'simulator_hourly_limit' : 'simulator_daily_limit' });
  }

  const state = await sessionState(db, tenantId, sessionId);
  if (evaluation?.profile && !state.profile_md) state.profile_md = evaluation.profile;
  const cutoff = new Date(now.getTime() - config.context_retention_hours * 3600000).toISOString();
  const history = await db.from('simulator_messages').select('from_me,body,created_at')
    .eq('tenant_id', tenantId).eq('session_id', sessionId).gte('created_at', cutoff)
    .order('sequence', { ascending: false }).limit(config.context_message_count);
  if (history.error) throw new HttpError(500, 'Could not load simulator history');
  const previous: ConversationMemory[] = (history.data ?? []).reverse().map(row => ({ fromMe: row.from_me === true,
    text: String(row.body), createdAt: String(row.created_at) }));
  const inserted = await db.from('simulator_messages').insert({ tenant_id: tenantId, session_id: sessionId,
    from_me: false, body: text, created_at: now.toISOString() });
  if (inserted.error) throw new HttpError(500, 'Could not save simulator message');
  const memory = { messages: [...previous, { fromMe: false, text, createdAt: now.toISOString() }].slice(-config.context_message_count),
    introduced: state.introduced };
  const conversation: ConversationRow = { id: sessionId, tenant_id: tenantId, client_id: sessionId, status: 'active',
    routed_agent: state.routed_agent, route_selected_at: state.route_selected_at, source_label: state.source_label,
    reception_message_count: state.reception_message_count, last_message_at: previous.at(-1)?.createdAt ?? null };
  const client: ClientRow = { id: sessionId, tenant_id: tenantId, phone: '', name: limitOptions?.evaluation?.whatsappName ?? null, preferred_name: state.preferred_name ?? null, time_zone: state.client_time_zone };
  let sentReply: string | null = null;
  const saveReply = async (reply: string): Promise<void> => {
    const saved = await db.from('simulator_messages').insert({ tenant_id: tenantId, session_id: sessionId,
      from_me: true, body: reply, created_at: now.toISOString() });
    if (saved.error) throw new HttpError(500, 'Could not save simulator reply');
  };
  const ownerQuestions:string[]=[];
  const sink: PipelineSink = {
    mode: 'simulation',
    // Evaluation only: the seeded WhatsApp history of a first contact, exactly like loadChatHistory in WhatsApp.
    ...(evaluation?.history?.length && !previous.length ? { loadChatHistory: async () => ({ messages: evaluation.history!, introduced: evaluation.history!.some(item => item.fromMe) }) } : {}),
    isConversationPaused: async () => false,
    onClientOptOut: async () => {},
    admit: async () => {
      const summary = await db.rpc('tenant_usage_summary', { p_tenant_id: tenantId, p_default_messages: 0,
        p_default_voice_seconds: 0, p_now: now.toISOString() });
      if (summary.error || !summary.data) return { allowed: true, duplicate: false, unavailable: true };
      return { allowed: usageAllowsMessage(summary.data), duplicate: false };
    },
    afterAdmission: async () => {},
    sendToClient: async reply => { sentReply = reply; return null; },
    persistAssistantMessage: async answer => { await saveReply(answer); },
    createEscalation: async (language, questions, answered, options) => {
      if(evaluation && questions)ownerQuestions.push(...questions);
      if (!hasOwnerContact(settings)) return null;
      if (options?.clientText) { sentReply = options.clientText; await saveReply(options.clientText); return options.clientText; }
      const waiting = escalationWaitingMessage(text, settings, client.time_zone, language, now);
      const reply = answered ? `${clientText(answered)}\n\n${withoutRepeatedIntroduction(waiting.text, true)}` : withoutRepeatedIntroduction(waiting.text, memory.introduced);
      sentReply = reply;
      // Persist the waiting text so the next simulated turn sees that Leya already answered.
      await saveReply(reply);
      return reply;
    },
    createRequest: async (language, summary, repeatReply, clientFirstName) => {
      const tenant = await db.from('tenants').select('name').eq('id', tenantId).maybeSingle();
      const ownerName = String(tenant.data?.name ?? '');
      let reply: string;
      if (state.open_request) {
        const lines = new Set(state.open_request.split('\n'));
        state.open_request = [state.open_request, ...summary.split('\n').filter(line => line.trim() && !lines.has(line))].join('\n').slice(0, 2000);
        reply = withoutRepeatedIntroduction(repeatReply ?? renderText(settings, 'client.request_repeat', language, { owner_name: ownerName }), true);
      } else {
        state.open_request = summary.slice(0, 2000);
        reply = withoutRepeatedIntroduction(repeatReply ?? renderGreeting(settings, 'client.request_sent', language, { owner_name: ownerName, client_first_name: clientFirstName }), memory.introduced);
      }
      sentReply = reply;
      await saveReply(reply);
      return reply;
    },
    openRequest: async () => state.open_request ?? null,
    loadClientProfile: async () => state.profile_md ?? '',
    loadDemo: async () => ({ key: state.demo_key ?? null, turns: Number(state.demo_turns ?? 0) }),
    saveDemo: async demo => { state.demo_key = demo.key; state.demo_turns = demo.turns; },
    notifyOwner: async () => {},
    saveClientName: async name => { state.preferred_name = name; },
    saveClientProfile: async profile => { state.profile_md = profile; },
    loadDialogState: async () => state.dialog_state ?? {},
    saveDialogState: async dialog => { state.dialog_state = dialog; },
    markIntroduced: async () => { memory.introduced = true; },
    recordUsage: async (eventType, options) => {
      if (eventType !== 'model_call') return;
      await recordUsageEvent(db, { tenantId, eventType, ...(options?.eventKey ? { eventKey: options.eventKey } : {}),
        metadata: { ...options?.metadata, simulation: true } });
    },
    recordAgentAction: async () => {},
    updateClientTimeZone: async zone => { client.time_zone = zone; },
    incrementReceptionCounter: async () => { conversation.reception_message_count = Number(conversation.reception_message_count ?? 0) + 1; },
  };
  const model = meterAI(db, tenantId, ai, { simulation: true, purpose: 'simulator_reply' });
  const response = await processCustomerMessage({ db, tenantId, text, client, conversation, memory, settings, ai, model,
    usageKey: randomUUID(), sink, now, embedder: limitOptions?.embedder === undefined ? sharedEmbedder() : limitOptions.embedder });
  const updated = await db.from('simulator_sessions').update({ introduced: memory.introduced, profile_md: state.profile_md ?? '', open_request: state.open_request ?? null, preferred_name: state.preferred_name ?? null, demo_key: state.demo_key ?? null, demo_turns: state.demo_turns ?? 0, dialog_state: state.dialog_state ?? {},
    routed_agent: conversation.routed_agent, route_selected_at: now.toISOString(), source_label: conversation.source_label,
    reception_message_count: conversation.reception_message_count ?? 0, client_time_zone: client.time_zone, updated_at: now.toISOString() })
    .eq('tenant_id', tenantId).eq('id', sessionId);
  if (updated.error) throw new HttpError(500, 'Could not save simulator session');
  const dialog = normalizeDialogState(state.dialog_state);
  return { ...response, reply: sentReply ?? response.reply,
    ...(evaluation ? { trace: { ...(ownerQuestions.length?{ownerQuestions}:{}), stage: dialog.stage, intent: dialog.intent, request: dialog.stage === 'request', client_turns: dialog.client_turns, discovery_asked: dialog.discovery_asked, ...(response.labels ? { labels: response.labels } : {}), ...(response.request ? { requestFields: response.request } : {}) } } : {}) };
}

/** Owner answers the last simulated customer question; returns exactly what the client would get. */
export async function simulateOwnerAnswer(db: DatabaseClient, tenantId: string, sessionId: string, answer: string,
  ai: AIProvider | null = createAIProvider(), limitOptions?: { now?: Date; root?: string }): Promise<{ reply: string }> {
  const settings = await loadOwnerSettings(db, tenantId);
  const config = behavior(settings);
  const now = limitOptions?.now ?? new Date();
  const session = await db.from('simulator_sessions').select('introduced').eq('tenant_id', tenantId).eq('id', sessionId).maybeSingle();
  if (session.error) throw new HttpError(500, 'Could not load simulator session');
  const question = await db.from('simulator_messages').select('body').eq('tenant_id', tenantId).eq('session_id', sessionId)
    .eq('from_me', false).order('sequence', { ascending: false }).limit(1).maybeSingle();
  if (question.error) throw new HttpError(500, 'Could not load simulator history');
  if (!session.data || !question.data) throw new HttpError(409, 'No simulated question to answer', { code: 'simulator_no_question' });
  const reservation = await reserveSimulatorCall(tenantId, config.simulator_hourly_limit, config.simulator_daily_limit, now, limitOptions?.root);
  if (!reservation.allowed) throw new HttpError(429, reservation.period === 'hour' ? 'Simulator hourly limit reached' : 'Simulator daily limit reached',
    { code: reservation.period === 'hour' ? 'simulator_hourly_limit' : 'simulator_daily_limit' });
  const text = String(question.data.body);
  const model = meterAI(db, tenantId, ai, { simulation: true, purpose: 'simulator_owner_answer' });
  const reply = await composeOwnerAnswer(db, tenantId, { question: text, answer, language: languageOf(text),
    introduced: session.data.introduced === true }, settings, model);
  const saved = await db.from('simulator_messages').insert({ tenant_id: tenantId, session_id: sessionId,
    from_me: true, body: reply, created_at: now.toISOString() });
  if (saved.error) throw new HttpError(500, 'Could not save simulator reply');
  // The owner answered: an open simulated request is closed like a real one.
  const updated = await db.from('simulator_sessions').update({ introduced: true, open_request: null, updated_at: now.toISOString() })
    .eq('tenant_id', tenantId).eq('id', sessionId);
  if (updated.error) throw new HttpError(500, 'Could not save simulator session');
  return { reply };
}

let embedder: EmbeddingProvider | null | undefined;
/** One embedding client per process for the semantic repeat check (null without a model key). */
function sharedEmbedder(): EmbeddingProvider | null { if (embedder === undefined) embedder = createEmbeddingProvider(); return embedder; }
