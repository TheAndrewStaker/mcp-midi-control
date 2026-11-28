/**
 * Edit a project on an MPC that stays in standalone mode, card in the unit.
 *
 * The first three steps of the on-device check loop, for a maintainer with a
 * unit in developer mode (SSH on). No card swap and no Controller Mode:
 *
 *   1. pull   the project's .xpj from the unit's card over SSH into a staging
 *             folder laid out like a card
 *   2. edit   it there through the REAL server (spawned over stdio with the
 *             staging folder as its card), so the tool surface is what runs
 *   3. push   the edited file back (temp name, sha256 checked on the unit,
 *             then renamed over the original)
 *
 * Loading the project on the unit and reading its screen is a separate step
 * (Remote Screen); this script prints the changes the tool reported so that
 * step has something to compare the screen with.
 *
 *   npx tsx scripts/mpc-device-loop.ts --host 192.168.86.30 \
 *     --project "_Tests/MCP Edit Test" --spec edits.json --stage <folder> \
 *     [--known-hosts <file>] [--host-key-alias <name>] [--card /media/MPCSD] [--dry-run]
 *
 * `--spec` is the `spec` argument of apply_preset. `--dry-run` stops after the
 * tool's preview and pushes nothing. The unit's storage is written only by the
 * push, and only at the one project file named.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const need = (name: string): string => {
  const v = arg(name);
  if (v === undefined) throw new Error(`missing --${name}`);
  return v;
};

const host = need('host');
const project = need('project').replace(/\\/g, '/').replace(/\.xpj$/i, '');
const spec = JSON.parse(readFileSync(need('spec'), 'utf8')) as unknown;
const stage = path.resolve(need('stage'));
const card = arg('card') ?? '/media/MPCSD';
const dryRun = process.argv.includes('--dry-run');

const sshArgs = [
  '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'StrictHostKeyChecking=yes',
  ...(arg('known-hosts') ? ['-o', `UserKnownHostsFile=${arg('known-hosts')}`] : []),
  ...(arg('host-key-alias') ? ['-o', `HostKeyAlias=${arg('host-key-alias')}`] : []),
  `root@${host}`,
];
/** Run one command on the unit. Paths are single-quoted, so they may hold spaces and brackets. */
function ssh(command: string, input?: Buffer): Buffer {
  const r = spawnSync('ssh', [...sshArgs, command], { input, maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`ssh failed (${r.status}): ${command}\n${r.stderr.toString()}`);
  return r.stdout;
}
const q = (p: string): string => `'${p.replace(/'/g, `'\\''`)}'`;
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

const remote = `${card}/Projects/${project}.xpj`;
const local = path.join(stage, 'Projects', ...`${project}.xpj`.split('/'));

// 1. pull
const before = ssh(`cat ${q(remote)}`);
mkdirSync(path.dirname(local), { recursive: true });
mkdirSync(path.join(stage, 'Expansions'), { recursive: true });
writeFileSync(local, before);
console.log(`pulled ${remote} (${before.length} bytes, sha256 ${sha(before).slice(0, 12)})`);

// 2. edit through the real server
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.resolve(process.cwd(), 'packages', 'server-all', 'dist', 'server', 'index.js')],
  env: { ...process.env, MCP_MPC_CARD_ROOT: stage, MCP_MIDI_BACKUP_DIR: path.join(stage, 'backups') } as Record<string, string>,
  stderr: 'ignore',
});
const client = new Client({ name: 'mpc-device-loop', version: '1.0.0' }, { capabilities: {}, versionNegotiation: { mode: 'auto' } });
await client.connect(transport);
let result: { ok?: boolean; file_edit?: { changes?: string[] }; warning?: string };
try {
  const r = await client.callTool({
    name: 'apply_preset',
    arguments: { port: 'mpc-one-g2', target_location: project, spec, ...(dryRun ? {} : { save_authorized: true, confirm_overwrite: true }) },
  }) as { content?: { type: string; text?: string }[]; isError?: boolean };
  const text = r.content?.find((c) => c.type === 'text')?.text ?? '';
  if (r.isError) throw new Error(`apply_preset refused: ${text}`);
  result = JSON.parse(text) as typeof result;
} finally {
  await client.close();
}
for (const c of result.file_edit?.changes ?? []) console.log(`  ${c}`);
if (dryRun) {
  console.log('dry run: nothing pushed');
  process.exit(0);
}

// 3. push: temp name, check on the unit, rename over the original
const after = readFileSync(local);
if (after.equals(before)) throw new Error('the tool reported a write but the staged file is unchanged');
const tmp = `${remote}.mcp-push`;
ssh(`cat > ${q(tmp)}`, after);
const onUnit = ssh(`sha256sum ${q(tmp)}`).toString().split(/\s+/)[0];
if (onUnit !== sha(after)) {
  ssh(`rm -f ${q(tmp)}`);
  throw new Error(`the pushed copy does not match (unit ${onUnit.slice(0, 12)}, local ${sha(after).slice(0, 12)}); the original is untouched`);
}
ssh(`mv ${q(tmp)} ${q(remote)} && sync`);
console.log(`pushed (${after.length} bytes, sha256 ${sha(after).slice(0, 12)}, checked on the unit)`);
