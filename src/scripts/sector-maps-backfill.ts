/**
 * Z22: existing businesses without their own instruction go on sector maps only through this script (Yuri runs it).
 * npm run sector-maps:backfill -- [--tenant=<uuid|prefix>] [--questions] [--dry-run]
 * Sets tenants.sector_key and builds missing maps; --questions also queues the seven sector questions.
 */
import { resolveTenant } from '../evals/dialog-eval.js';

const arg = (name: string) => process.argv.find(a => a.startsWith(`--${name}=`))?.split('=')[1];
async function main() {
  const { supabase } = await import('../db/supabase.js');
  const { modelKeyConfigured, createWhatsAppProvider } = await Promise.all([import('../providers/ai/index.js'), import('../providers/whatsapp/index.js')]).then(([a, w]) => ({ ...a, ...w }));
  if (!modelKeyConfigured()) throw new Error('GEMINI_API_KEY is not configured');
  const { runSectorMap } = await import('../services/sector-map.service.js');
  const { addSectorQuestions, ensureInterviewJob } = await import('../services/owner-interview.service.js');
  const tenants = await supabase.from('tenants').select('id,name,business_sector,sector_key'); if (tenants.error) throw new Error('Tenant lookup failed');
  const own = await supabase.from('assistant_instructions').select('tenant_id').eq('kind', 'business').eq('status', 'active'); if (own.error) throw new Error('Instruction lookup failed');
  const withOwn = new Set((own.data ?? []).map(r => String(r.tenant_id)));
  const all = (tenants.data ?? []) as Array<{ id: string; name: string | null; business_sector: string | null; sector_key: string | null }>;
  const input = arg('tenant');
  const list = input ? all.filter(t => t.id === resolveTenant(input, all)) : all.filter(t => !withOwn.has(t.id) && t.business_sector?.trim());
  const dryRun = process.argv.includes('--dry-run'), questions = process.argv.includes('--questions');
  for (const t of list) {
    if (dryRun) { console.log(`${t.id.slice(0, 8)} ${t.name ?? ''}: would map (now ${t.sector_key ?? '—'})`); continue; }
    const result = await runSectorMap(supabase, t.id, createWhatsAppProvider());
    const after = await supabase.from('tenants').select('sector_key').eq('id', t.id).maybeSingle();
    const added = questions ? await addSectorQuestions(supabase, t.id) : 0;
    if (added) await ensureInterviewJob(supabase, t.id);
    console.log(`${t.id.slice(0, 8)} ${t.name ?? ''}: ${result}, sector_key=${after.data?.sector_key ?? '—'}${questions ? `, questions +${added}` : ''}`);
  }
}
main().catch(error => { console.error(error instanceof Error ? error.message : 'sector-maps:backfill failed'); process.exitCode = 1; });
