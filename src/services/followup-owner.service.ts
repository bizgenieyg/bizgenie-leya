import type { DatabaseClient } from '../db/supabase.js';
import { behavior, saveRuntimeSettings } from './runtime-settings.service.js';
import { invalidateOwnerSettings, loadOwnerSettings, type OwnerSettings } from './owner-settings.service.js';
import { renderText } from './templates.service.js';
import { insertProposal, isNo, isYes, type Proposal } from './owner-rules.service.js';
import { TEMPLATE_DEFAULTS } from '../config/templates.js';
import { followupText } from './followup.service.js';

/**
 * Z22: the owner approves the follow-up text in «Нужен ответ» before any touch goes: «да» — the default texts (ru/he/en),
 * an own text — in the owner's language, with {topic}. The cabinet saves the text directly (saving is the approval).
 */
const check = (error: unknown, message: string) => { if (error) throw new Error(message); };
const lang = (settings: OwnerSettings) => { const l = behavior(settings).owner_language; return l === 'he' || l === 'en' ? l : 'ru'; };

/** The offer with an example, when no text is approved yet; null when one already is. */
export async function offerFollowupText(db: DatabaseClient, tenantId: string): Promise<{ proposal: Proposal; text: string } | null> {
  const settings = await loadOwnerSettings(db, tenantId), l = lang(settings);
  if (Object.keys(behavior(settings).followup_text ?? {}).length) return null;
  const tenant = await db.from('tenants').select('business_name').eq('id', tenantId).maybeSingle();check(tenant.error, 'Tenant unavailable');
  const profile = await db.from('assistant_profiles').select('assistant_name').eq('tenant_id', tenantId).maybeSingle();check(profile.error, 'Assistant unavailable');
  const example = followupText(settings, l, { topic: renderText(settings, 'owner.followup_example_topic', l), assistantName: String(profile.data?.assistant_name ?? '').trim() || 'Leya',
    businessName: String(tenant.data?.business_name ?? '').trim() || '—', name: null }, TEMPLATE_DEFAULTS['client.followup']![l]!) ?? '';
  const proposal = await insertProposal(db, tenantId, { action: 'followup_text', status: 'pending', source: 'whatsapp' });
  return { proposal, text: renderText(settings, 'owner.followup_approve', l, { example, topic: '{topic}' }) };
}

/** The owner's answer; null — not about this proposal. keepOpen — the proposal still waits (the text was invalid). */
export async function answerFollowupText(db: DatabaseClient, tenantId: string, settings: OwnerSettings, p: Proposal, text: string): Promise<{ text: string; keepOpen: boolean } | null> {
  const l = lang(settings), close = (status: string) => db.from('owner_rule_proposals').update({ status, decided_at: new Date().toISOString() }).eq('id', p.id).eq('status', 'pending');
  if (isNo(text)) { check((await close('declined')).error, 'Proposal update failed'); return { text: renderText(settings, 'owner.setting_declined', l), keepOpen: false }; }
  let approved: Record<string, string>;
  if (isYes(text)) approved = Object.fromEntries((['ru', 'he', 'en'] as const).map(x => [x, TEMPLATE_DEFAULTS['client.followup']![x]!]));
  else {
    const own = text.trim();
    if (!own.includes('{topic}') || own.length > 500 || /[<>]/.test(own)) return { text: renderText(settings, 'owner.followup_text_invalid', l, { topic: '{topic}' }), keepOpen: true };
    approved = { [l]: own };
  }
  try { await saveRuntimeSettings(db, tenantId, { followup_text: approved }); }
  catch { return { text: renderText(settings, 'owner.followup_text_invalid', l, { topic: '{topic}' }), keepOpen: true }; }
  check((await close('applied')).error, 'Proposal update failed');
  invalidateOwnerSettings(db, tenantId);
  return { text: renderText(settings, 'owner.followup_approved', l), keepOpen: false };
}
