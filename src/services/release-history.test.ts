import test from 'node:test';
import assert from 'node:assert/strict';
import {migrationVersions} from './release-history.js';
test('release history ignores local-only migrations in table and JSON',()=>{
 assert.deepEqual([...migrationVersions('  `001` | `001` | time\n  `002` | ` ` | time')],['001']);
 assert.deepEqual([...migrationVersions('{"migrations":[{"remote":"001"},{"remote":""}]}')],['001']);
});
