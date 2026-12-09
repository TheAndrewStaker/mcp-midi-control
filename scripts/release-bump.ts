#!/usr/bin/env tsx
/**
 * Bump every workspace package (and fractal-midi, which tracks the product
 * version) to one new version, in package.json AND package-lock.json, and
 * check that CHANGELOG.md has an entry for it.
 *
 *   npm run release:bump -- 0.10.2
 *
 * Only versions equal to the current root version move, so a third-party
 * dependency that happens to share the number is never touched. The lock
 * file is edited in place (root + `packages/*` workspace entries only), so
 * no network install is needed.
 */
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const next = process.argv[2];
if (!next || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(next)) {
  console.error('usage: npm run release:bump -- <x.y.z>');
  process.exit(2);
}

const root = process.cwd();
const rootPkgPath = join(root, 'package.json');
const current = JSON.parse(readFileSync(rootPkgPath, 'utf8')).version as string;
if (current === next) {
  console.error(`already at ${next}`);
  process.exit(2);
}

const swapVersion = (path: string): boolean => {
  const text = readFileSync(path, 'utf8');
  const re = new RegExp(`^(\\s*"version": )"${current.replace(/\./g, '\\.')}"`, 'm');
  if (!re.test(text)) return false;
  writeFileSync(path, text.replace(re, `$1"${next}"`));
  return true;
};

const moved: string[] = [];
if (swapVersion(rootPkgPath)) moved.push('package.json');
for (const dir of readdirSync(join(root, 'packages'))) {
  const p = join(root, 'packages', dir, 'package.json');
  if (existsSync(p) && swapVersion(p)) moved.push(`packages/${dir}/package.json`);
}

// package-lock.json: the root entry and each "packages/<dir>" workspace entry.
const lockPath = join(root, 'package-lock.json');
const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as {
  version?: string;
  packages: Record<string, { version?: string }>;
};
let lockMoved = 0;
if (lock.version === current) { lock.version = next; lockMoved++; }
for (const [key, entry] of Object.entries(lock.packages)) {
  if ((key === '' || /^packages\/[^/]+$/.test(key)) && entry.version === current) {
    entry.version = next;
    lockMoved++;
  }
}
writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');

console.log(`${current} -> ${next}: ${moved.length} package.json files, ${lockMoved} lock entries`);
if (!moved.includes('packages/fractal-midi/package.json')) {
  console.error('WARNING: packages/fractal-midi/package.json did not move; it must track the product version.');
  process.exitCode = 1;
}
const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
if (!new RegExp(`^## \\[${next.replace(/\./g, '\\.')}\\]`, 'm').test(changelog)) {
  console.error(`WARNING: CHANGELOG.md has no "## [${next}]" entry yet. The release notes are taken from it.`);
  process.exitCode = 1;
}
