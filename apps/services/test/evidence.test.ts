import { checkReplayArchive, isGitObjectId } from '../scripts/replay-archive.ts';
import { checkArtifactPrivacy, checkEvidencePrivacy } from '../scripts/evidence-privacy.ts';
// Rechecks the frozen evidence in artifacts/evidence/ against its INDEX.json: every listed file
// exists and has the listed SHA-256, every file in the directory is listed once, every entry names
// the index's network and chain, and no file listed as missing is present.

import { checkLog, checkSummary, optionalEvidence, requiredEvidence } from '../scripts/evidence-policy.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const DIR = process.env.EVIDENCE_DIR ?? join(import.meta.dirname, '..', '..', '..', 'artifacts', 'evidence');

interface Index {
  network: string;
  chainId: number;
  files: { file: string; source: string; sha256: string; network: string; chainId: number }[];
  missing: { file: string; reason: string }[];
}

const index = JSON.parse(readFileSync(join(DIR, 'INDEX.json'), 'utf8')) as Index;
const sha = (file: string) => createHash('sha256').update(readFileSync(join(DIR, file))).digest('hex');

test('Git blob IDs accept the two object formats', () => {
  for (const length of [40, 64]) {
    assert.equal(isGitObjectId('a0123456789bcdef'.repeat(4).slice(0, length)), true, `valid length ${length} refused`);
  }
});

test('Git blob IDs refuse other lengths', () => {
  for (const length of [39, 41, 63]) {
    assert.equal(isGitObjectId('a'.repeat(length)), false, `invalid length ${length} accepted`);
  }
});

test('Git blob IDs refuse non-hex characters', () => {
  for (const character of ['g', ' ', '\n', '-']) {
    assert.equal(isGitObjectId('1'.repeat(39) + character), false, 'non-hex character accepted');
  }
});

test('every file listed in INDEX.json exists and has its listed SHA-256', () => {
  assert.ok(index.files.length > 0, 'the index lists no files');
  for (const entry of index.files) {
    assert.ok(existsSync(join(DIR, entry.file)), `${entry.file} is listed but absent`);
    assert.match(entry.sha256, /^[0-9a-f]{64}$/, `${entry.file}: listed hash is not SHA-256 hex`);
    assert.ok(sha(entry.file) === entry.sha256, `${entry.file}: contents differ from the listed SHA-256`);
  }
});

test('every file in the evidence directory is listed once, and no file listed as missing is present', () => {
  const listed = index.files.map((e) => e.file);
  assert.equal(new Set(listed).size, listed.length, 'a file is listed twice');
  const present = readdirSync(DIR).filter((f) => f !== 'INDEX.json' && f !== 'breaks').sort();
  assert.deepEqual(present, [...listed].sort());
  for (const m of index.missing) {
    assert.ok(!existsSync(join(DIR, m.file)), `${m.file} is listed as missing but present`);
    assert.ok(!listed.includes(m.file), `${m.file} is listed both as a file and as missing`);
    assert.ok(m.reason.trim() !== '', `${m.file}: no reason given`);
  }
});

test('every entry names the network and chain of the index', () => {
  for (const entry of index.files) {
    assert.equal(entry.network, index.network, entry.file);
    assert.equal(entry.chainId, index.chainId, entry.file);
  }
});

test('the frozen cases and parts equal the current acceptance plan', () => {
  const report = JSON.parse(readFileSync(join(DIR, 'acceptance-summary.json'), 'utf8'));
  checkSummary(report.summary);
  checkLog(readFileSync(join(DIR, 'pnpm-test-acceptance.txt'), 'utf8'));
});

test('the index contains all required files and only the allowed missing entries', () => {
  assert.deepEqual(index.files.map(f => f.file).sort(), [...requiredEvidence].sort());
  assert.deepEqual(index.missing, optionalEvidence);
});

test('frozen payloads and indexes contain no local identifiers', () => {
  const artifacts = join(import.meta.dirname, '../../..', 'artifacts');
  checkReplayArchive(join(artifacts, 'evidence', 'breaks'));
  checkArtifactPrivacy(artifacts);
  checkEvidencePrivacy(DIR);
});
