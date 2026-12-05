import { checkReplayArchive } from '../scripts/replay-archive.ts';
import { checkArtifactPrivacy, checkEvidencePrivacy } from '../scripts/evidence-privacy.ts';
// Rechecks the frozen evidence in artifacts/evidence/ against its indexes. Each directory there that
// holds an INDEX.json is one evidence set: artifacts/evidence/ itself (the local Anvil run) and
// artifacts/evidence/sepolia/ (the live Sepolia run). For each set, every listed file exists and has
// the listed SHA-256, every file under the set's directory is listed once (a subdirectory with its
// own INDEX.json belongs to that set alone), every entry names the index's network and chain, and
// no file listed as missing is present.

import { checkLog, checkSummary, optionalEvidence, requiredEvidence } from '../scripts/evidence-policy.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';

const ROOT = process.env.EVIDENCE_DIR ?? join(import.meta.dirname, '..', '..', '..', 'artifacts', 'evidence');

interface Index {
  network: string;
  chainId: number;
  files: { file: string; source: string; sha256: string; network: string; chainId: number }[];
  missing: { file: string; reason: string }[];
}

const hasIndex = (dir: string) => existsSync(join(dir, 'INDEX.json'));

/** Every directory under the root, the root included, that holds an INDEX.json. */
function indexedDirs(dir: string): string[] {
  const subs = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).flatMap((d) => indexedDirs(join(dir, d.name)));
  return hasIndex(dir) ? [dir, ...subs] : subs;
}

/** The files of one set: everything under dir but its INDEX.json and any subdirectory with its own index. */
function setFiles(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const path = join(dir, d.name);
    if (dir === ROOT && d.isDirectory() && d.name === 'breaks') return [];
    if (d.isDirectory()) return hasIndex(path) ? [] : setFiles(path, base);
    return dir === base && d.name === 'INDEX.json' ? [] : [relative(base, path)];
  });
}

const sets = indexedDirs(ROOT);

test('the evidence directory holds the local and the Sepolia sets', () => {
  assert.deepEqual(sets.map((d) => relative(ROOT, d)).sort(), ['', 'sepolia']);
});

for (const dir of sets) {
  const name = relative(ROOT, dir) || '.';
  const index = JSON.parse(readFileSync(join(dir, 'INDEX.json'), 'utf8')) as Index;
  const sha = (file: string) => createHash('sha256').update(readFileSync(join(dir, file))).digest('hex');

  test(`${name}: every file listed in INDEX.json exists and has its listed SHA-256`, () => {
    assert.ok(index.files.length > 0, 'the index lists no files');
    for (const entry of index.files) {
      assert.ok(existsSync(join(dir, entry.file)), `${entry.file} is listed but absent`);
      assert.ok(/^[0-9a-f]{64}$/.test(entry.sha256), `${entry.file}: listed hash is not SHA-256 hex`);
      assert.equal(sha(entry.file), entry.sha256, `${entry.file}: contents differ from the listed SHA-256`);
    }
  });

  test(`${name}: every file in the set is listed once, and no file listed as missing is present`, () => {
    const listed = index.files.map((e) => e.file);
    assert.equal(new Set(listed).size, listed.length, 'a file is listed twice');
    assert.deepEqual(setFiles(dir).sort(), [...listed].sort());
    for (const m of index.missing) {
      assert.ok(!existsSync(join(dir, m.file)), `${m.file} is listed as missing but present`);
      assert.ok(!listed.includes(m.file), `${m.file} is listed both as a file and as missing`);
      assert.ok(m.reason.trim() !== '', `${m.file}: no reason given`);
    }
  });

  test(`${name}: every entry names the network and chain of the index`, () => {
    for (const entry of index.files) {
      assert.ok(entry.network === index.network, entry.file + ': network differs');
      assert.ok(entry.chainId === index.chainId, entry.file + ': chain differs');
    }
  });
}

test('the frozen cases and parts equal the current acceptance plan', () => {
  const report = JSON.parse(readFileSync(join(ROOT, 'acceptance-summary.json'), 'utf8'));
  checkSummary(report.summary);
  checkLog(readFileSync(join(ROOT, 'pnpm-test-acceptance.txt'), 'utf8'));
});

test('the index contains all required files and only the allowed missing entries', () => {
  const index = JSON.parse(readFileSync(join(ROOT, 'INDEX.json'), 'utf8')) as Index;
  assert.deepEqual(index.files.map(f => f.file).sort(), [...requiredEvidence].sort());
  assert.deepEqual(index.missing, optionalEvidence);
});

test('frozen payloads and indexes contain no local identifiers', () => {
  const artifacts = join(import.meta.dirname, '../../..', 'artifacts');
  checkReplayArchive(join(artifacts, 'evidence', 'breaks'));
  checkArtifactPrivacy(artifacts);
  checkEvidencePrivacy(ROOT);
});
