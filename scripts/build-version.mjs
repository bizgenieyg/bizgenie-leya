import {execFileSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';
const commit=execFileSync('git',['rev-parse','--short=10','HEAD'],{encoding:'utf8'}).trim();
writeFileSync(new URL('../dist/version.json',import.meta.url),JSON.stringify({commit}));
