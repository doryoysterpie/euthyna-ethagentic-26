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
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';

const ROOT = process.env.EVIDENCE_DIR ?? join(import.meta.dirname, '..', '..', '..', 'artifacts', 'evidence');
const REPO = process.env.REPO_DIR ?? join(import.meta.dirname, '..', '..', '..');

interface Index {
  network: string;
  chainId: number;
  files: { file: string; source: string; sha256: string; network: string; chainId: number }[];
  missing: { file: string; reason: string }[];
  run?: { tag: string; commit: string };
}

const hasIndex = (dir: string) => existsSync(join(dir, 'INDEX.json'));

function setEntries(dir: string) {
  return readdirSync(dir, { withFileTypes: true }).filter(entry => dir !== ROOT || entry.name !== 'breaks');
}

/** Every directory under the root, the root included, that holds an INDEX.json. */
function indexedDirs(dir: string): string[] {
  const subs = setEntries(dir).filter((d) => d.isDirectory()).flatMap((d) => indexedDirs(join(dir, d.name)));
  return hasIndex(dir) ? [dir, ...subs] : subs;
}

/** The files of one set: everything under dir but its INDEX.json and any subdirectory with its own index. */
function setFiles(dir: string, base = dir): string[] {
  return setEntries(dir).flatMap((d) => {
    const path = join(dir, d.name);
    if (d.isDirectory()) return hasIndex(path) ? [] : setFiles(path, base);
    return dir === base && d.name === 'INDEX.json' ? [] : [relative(base, path)];
  });
}

const sets = indexedDirs(ROOT);

test('the evidence directory holds the local and the Sepolia sets', () => {
  assert.deepEqual(sets.map((d) => relative(ROOT, d)).sort(), ['', 'sepolia']);
});

/** The network and chain each set must name. */
const NETWORKS: Record<string, { network: string; chainId: number }> = {
  '.': { network: 'local-anvil', chainId: 31337 },
  sepolia: { network: 'sepolia', chainId: 11155111 },
};

test('the Sepolia set\'s manifest is the repository\'s deployment-manifest.sepolia.json, byte for byte, on chain 11155111', () => {
  const committed = readFileSync(join(REPO, 'deployment-manifest.sepolia.json'));
  const frozen = readFileSync(join(ROOT, 'sepolia', 'manifest.json'));
  assert.ok(committed.equals(frozen), 'the two manifests differ');
  const manifest = JSON.parse(frozen.toString('utf8')) as { chainId: number; settlementVault: string };
  assert.equal(manifest.chainId, 11155111);
  assert.ok(manifest.settlementVault.toLowerCase() === '0xd1a4cf045f90eaa3880aa8dcd29b14a217c739bf', 'unexpected Sepolia settlement vault');
});

/** git in the repository: its exit status and its trimmed standard output. */
function git(...args: string[]): { status: number | null; out: string } {
  const r = spawnSync('git', args, { cwd: REPO, encoding: 'utf8' });
  return { status: r.status, out: (r.stdout ?? '').trim() };
}

test('the Sepolia set names the commit that produced it and a tag a reader can fetch it by; the commit is reachable from the tag, and every commit cited in a source is that commit', () => {
  const index = JSON.parse(readFileSync(join(ROOT, 'sepolia', 'INDEX.json'), 'utf8')) as Index;
  assert.ok(index.run, 'the index names no producing run');
  const { tag, commit } = index.run;
  assert.match(commit, /^[0-9a-f]{40}$/, 'the producing commit is not a full SHA-1');
  assert.match(tag, /^[A-Za-z0-9._-]+$/, 'the tag is not a plain tag name');
  const tagged = git('rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`);
  assert.equal(tagged.status, 0, 'missing evidence tag; run git fetch --tags');
  assert.match(tagged.out, /^[0-9a-f]{40}$/, `the tag ${tag} resolves to no commit`);
  assert.equal(git('merge-base', '--is-ancestor', commit, tagged.out).status, 0, `the producing commit is not reachable from ${tag}`);
  const cited = index.files.flatMap((e) => [...e.source.matchAll(/\b[0-9a-f]{7,40}\b/g)].map((m) => ({ file: e.file, ref: m[0], source: e.source })));
  assert.ok(cited.length > 0, 'no source cites the producing commit');
  for (const c of cited) {
    assert.ok(commit.startsWith(c.ref), `${c.file}: its source cites a commit other than the producing one`);
    assert.ok(c.source.includes(tag), `${c.file}: its source cites the commit without the tag`);
  }
});

/** Every URL in every evidence file. */
function urlsIn(dir: string): { file: string; url: string }[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .flatMap((d) => {
      const path = join(d.parentPath, d.name);
      return [...readFileSync(path, 'utf8').matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>|,]+/gi)].map((m) => ({ file: relative(dir, path), url: m[0] }));
    });
}

test('every URL in the evidence is a loopback endpoint of the local RPC switch, or a public RPC endpoint in sepolia/rpc.json with no query and no key-shaped path', () => {
  const found = urlsIn(ROOT);
  assert.ok(found.some((f) => f.file === join('sepolia', 'rpc.json')), 'sepolia/rpc.json lists no endpoint');
  for (const { file, url } of found) {
    const u = new URL(url);
    if (u.protocol === 'http:' && u.hostname === '127.0.0.1') {
      assert.ok(u.pathname === '/' && u.search === '' && u.username === '', `${file}: a loopback URL with a path, query or credentials`);
      continue;
    }
    assert.equal(file, join('sepolia', 'rpc.json'), `${file} holds a URL that is not a loopback endpoint`);
    assert.equal(u.protocol, 'https:', url);
    assert.equal(u.search, '', `${u.host}: the URL has a query`);
    assert.ok(u.username === '' && u.password === '', `${u.host}: the URL carries credentials`);
    for (const part of u.pathname.split('/')) assert.ok(!/^[A-Za-z0-9_-]{16,}$/.test(part), `${u.host}: a path segment has the shape of a key`);
  }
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

  test(`${name}: the index names its set's network and chain, and every entry names the same`, () => {
    assert.deepEqual({ network: index.network, chainId: index.chainId }, NETWORKS[name], 'the index names another network or chain');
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
