import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../../..');

export function isGitObjectId(value: string): boolean {
  return (value.length === 40 || value.length === 64) && !/[^a-f0-9]/.test(value);
}

export function checkReplayArchive(directory: string): void {
  const mismatch = () => new Error('replay archive differs from the committed files');
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) throw mismatch();
  const tree = spawnSync('git', ['ls-tree', '-z', 'HEAD:artifacts/evidence/breaks'], { cwd: root, encoding: 'utf8' });
  if (tree.status !== 0 || !tree.stdout) throw mismatch();
  const entries = tree.stdout.split('\0').filter(Boolean);
  if (entries.length !== readdirSync(directory).length) throw mismatch();
  for (const entry of entries) {
    const match = /^100644 blob (\S+)\t(index\.json|[A-Za-z0-9_-]+\.patch)$/.exec(entry);
    if (!match || !isGitObjectId(match[1]!)) throw mismatch();
    const [, oid, name] = match;
    const file = join(directory, name!);
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw mismatch();
    const bytes = readFileSync(file);
    const digest = createHash(oid!.length === 40 ? 'sha1' : 'sha256').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (digest !== oid) throw mismatch();
  }
}
