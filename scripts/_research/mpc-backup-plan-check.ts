/**
 * Read-only: plan an MPC project backup against an existing history root and
 * print what would be copied. Writes nothing to the card or the history.
 *
 *   npx tsx scripts/_research/mpc-backup-plan-check.ts <card root> <history root>
 */
import { join } from 'node:path';

import { projectUnitsIn } from '@mcp-midi-control/akai-mpc/storage/projectTrees.js';
import { planTreeBackup } from '@mcp-midi-control/core/storage/treeBackup.js';

const [card, root] = process.argv.slice(2);
if (!card || !root) throw new Error('usage: <card root> <history root>');
const t0 = Date.now();
const units = projectUnitsIn(join(card, 'Projects'));
const files = units.reduce((n, u) => n + u.files.length, 0);
console.log(`${units.length} projects, ${files} files, listed in ${Date.now() - t0} ms`);
const plan = await planTreeBackup(units, root);
const by = (r: string) => plan.filter((p) => p.reason === r);
console.log(`unchanged ${by('unchanged').length}, changed ${by('changed').length}, new ${by('new').length}, planned in ${Date.now() - t0} ms`);
for (const p of plan.filter((x) => x.reason !== 'unchanged').slice(0, 40)) {
  console.log(`  ${p.reason.padEnd(8)} ${(p.bytes / 1e6).toFixed(1).padStart(8)} MB  ${p.unit.key}`);
}
