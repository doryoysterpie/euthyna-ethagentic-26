import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseStrictJson } from '../src/chain/strict-json.ts';
import { isGitObjectId } from './replay-archive.ts';

export interface EvidenceEntry {
  file: string;
  source: string;
  sha256: string;
  network: string;
  chainId: number;
  producingCommit?: string;
  runStartedAt?: string;
}

export function checkRunIndex(indexed: EvidenceEntry[], produced: EvidenceEntry[]): void {
  const byName = new Map(produced.map(entry => [entry.file, entry]));
  if (indexed.length !== byName.size) throw new Error('indexed file count differs from run output');
  for (const entry of indexed) {
    const actual = byName.get(entry.file);
    if (!actual || entry.source !== actual.source || entry.sha256 !== actual.sha256 ||
        entry.chainId !== actual.chainId || entry.network !== actual.network ||
        entry.producingCommit !== actual.producingCommit || entry.runStartedAt !== actual.runStartedAt) {
      throw new Error('indexed source differs from run output: ' + (actual?.file ?? 'unknown file'));
    }
    byName.delete(entry.file);
  }
}

export function keepFrozenSet(source: string, dest: string, repo: string): { directory: string; note?: string } {
  const unchanged = () => new Error('frozen on-chain index or file changed');
  const files = (dir: string, prefix = ''): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const name = prefix + entry.name;
    if (entry.isDirectory()) return files(join(dir, entry.name), name + '/');
    if (!entry.isFile()) throw unchanged();
    return [name];
  });
  if (!lstatSync(source).isDirectory()) throw unchanged();
  const sourceFiles = new Set(files(source));
  if (!sourceFiles.delete('INDEX.json')) throw unchanged();
  const bytes = readFileSync(join(source, 'INDEX.json'));
  const index = parseStrictJson(bytes.toString()) as { chainId: number; run: { commit: string }; files: EvidenceEntry[] };
  if (index.chainId !== 11155111 || !isGitObjectId(index.run.commit) || sourceFiles.size !== index.files.length) throw unchanged();
  mkdirSync(dest);
  for (const entry of index.files) {
    if (!sourceFiles.delete(entry.file) || entry.chainId !== index.chainId) throw unchanged();
    const target = join(dest, entry.file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(source, entry.file), target);
    if (createHash('sha256').update(readFileSync(target)).digest('hex') !== entry.sha256) throw unchanged();
  }
  copyFileSync(join(source, 'INDEX.json'), join(dest, 'INDEX.json'));
  if (!readFileSync(join(dest, 'INDEX.json')).equals(bytes)) throw unchanged();
  const known = spawnSync('git', ['cat-file', '-e', index.run.commit + '^{commit}'], { cwd: repo });
  const ancestor = known.status === 0 && spawnSync('git', ['merge-base', '--is-ancestor', index.run.commit, 'HEAD'], { cwd: repo }).status === 0;
  return ancestor ? { directory: 'sepolia' } : {
    directory: 'sepolia', note: 'The original producing commit ' + index.run.commit + ' predates the rebase and is outside this branch’s history.',
  };
}
