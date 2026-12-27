/** The CLI returns JSON or a table (some releases add backticks even with -o json). */
export function migrationVersions(output:string):Set<string>{
  const raw=output.trim();
  if(raw.startsWith('{')||raw.startsWith('[')){
    const rows=JSON.parse(raw);
    return new Set((Array.isArray(rows)?rows:rows.migrations).map((row:{remote:string})=>row.remote).filter(Boolean));
  }
  return new Set([...raw.replace(/\x60/g,'').matchAll(/^\s*\d*\s*\|\s*(\d+)\s*\|/gm)].map(m=>m[1]!));
}
