// The files the local deploy and the order runner write on the host, each set published with one
// rename, so a reader never sees part of a set:
//   run files: every file is written in full and flushed into a new directory beside the run
//     directory, which is renamed into place only if nothing is at that path (the no-replace rename
//     of docker/publish-keys.py); otherwise the publish is refused and the staged directory removed.
//   deploy outputs: the manifest and chain.env are written in full and flushed into a new version
//     directory under the versions directory, and the pointer `current` (a symbolic link) is swapped
//     to it with one rename. The manifest and chain.env paths are symbolic links through `current`,
//     so a reader resolves both to one version; a missing link is made before the swap. A path that
//     holds anything other than that link is refused before anything is written. After the swap,
//     `current` must name this publish's version and that version must exist; otherwise the publish
//     is reported as a failure.
// A publish deletes nothing it did not create in the same call; earlier versions stay. A write that
// fails removes what it wrote and leaves every target as it was. After the rename the set is
// published: a failure to flush a directory then is reported as published and not flushed
// (PublishResult.flushed false), never as a failure to publish.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readlinkSync, renameSync, rmSync, symlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';

export interface PublishResult {
  /** False when the set was published but a directory holding it could not be flushed. */
  readonly flushed: boolean;
}

/** Test seams: `step` is called after each change a reader could see; `syncDir` replaces the directory flush. */
export interface PublishHooks {
  readonly step?: (what: string) => void;
  readonly syncDir?: (dir: string) => void;
}

const PUBLISH_DIR = resolve(import.meta.dirname, '../../../../docker/publish-keys.py');
const EEXIST = 17;

function tempBeside(path: string, tag: string): string {
  return join(dirname(path), `.${basename(path)}.${process.pid}-${randomBytes(6).toString('hex')}.${tag}`);
}

/** Writes `text` in full to a new file at `path`, flushed; a write that makes no progress is a failure. */
function writeWhole(path: string, text: string): void {
  const fd = openSync(path, 'wx', 0o600);
  try {
    const bytes = Buffer.from(text, 'utf8');
    let done = 0;
    while (done < bytes.length) {
      const written = writeSync(fd, bytes, done, bytes.length - done);
      if (!(written > 0)) throw new Error('write made no progress');
      done += written;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function syncDir(dir: string): void {
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Creates `dir` and writes every file into it in full, flushed; on failure removes `dir` and rethrows. */
function writeDirectory(dir: string, files: Readonly<Record<string, string>>, hooks: PublishHooks): void {
  mkdirSync(dir, { mode: 0o700 });
  try {
    for (const [name, text] of Object.entries(files)) {
      writeWhole(join(dir, name), text);
      hooks.step?.(`wrote ${name}`);
    }
    (hooks.syncDir ?? syncDir)(dir);
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

function flushed(dirs: readonly string[], hooks: PublishHooks): boolean {
  let ok = true;
  for (const dir of new Set(dirs)) {
    try {
      (hooks.syncDir ?? syncDir)(dir);
    } catch {
      ok = false;
    }
  }
  return ok;
}

/** Points `path` at `target` (a relative symbolic link) with one rename. */
function linkWithRename(path: string, target: string): void {
  const temp = tempBeside(path, 'link');
  symlinkSync(target, temp);
  try {
    renameSync(temp, path);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

/**
 * Makes the link `path` -> `target` only if nothing is at `path`, with a no-replace rename, so a file
 * that appeared there after the check is never replaced. The same link already there is accepted.
 */
function linkIfAbsent(path: string, target: string): void {
  const temp = tempBeside(path, 'link');
  symlinkSync(target, temp);
  const r = spawnSync('python3', ['-I', PUBLISH_DIR, temp, path], { stdio: 'ignore' });
  if (r.status === 0) return;
  rmSync(temp, { force: true });
  if (r.status !== EEXIST) throw new Error('a deploy output link could not be made');
  if (linkAt(path) !== target) throw new Error('a deploy output path holds a file that is not a link through the versions directory');
}

/** The link at `path`, or undefined when nothing is there; anything else at `path` is refused. */
function linkAt(path: string): string | undefined {
  try {
    if (!lstatSync(path).isSymbolicLink()) throw new Error('a deploy output path holds a file that is not a link through the versions directory');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  return readlinkSync(path);
}

/** Publishes the deployment manifest and docker/chain.env for the same deployment, as one version. */
export function writeDeployOutputs(
  paths: { manifest: string; chainEnv: string; versions: string },
  manifest: { chainId: number; settlementVault: string },
  manifestJson: unknown,
  hooks: PublishHooks = {},
): PublishResult {
  const files = {
    'manifest.json': `${JSON.stringify(manifestJson, null, 2)}\n`,
    'chain.env': `# Generated by scripts/deploy-local.ts; matches the local deployment manifest\nRECORD_CHAIN_ID=${manifest.chainId}\nRECORD_VERIFYING_CONTRACT=${manifest.settlementVault}\n`,
  };
  const { versions } = paths;
  const current = join(versions, 'current');
  const targets = [[paths.manifest, 'manifest.json'], [paths.chainEnv, 'chain.env']] as const;
  const viaCurrent = (path: string, name: string) => relative(dirname(path), join(current, name));
  const missing = targets.filter(([path, name]) => {
    const link = linkAt(path);
    if (link !== undefined && link !== viaCurrent(path, name)) throw new Error('a deploy output path holds a file that is not a link through the versions directory');
    return link === undefined;
  });

  mkdirSync(versions, { recursive: true, mode: 0o700 });
  const name = `v-${Date.now()}-${randomBytes(6).toString('hex')}`;
  writeDirectory(join(versions, name), files, hooks);
  hooks.step?.('written');
  // A missing link is made before the swap: it resolves through `current`, so it reads as the other
  // link does until the swap moves both.
  for (const [path, file] of missing) {
    linkIfAbsent(path, viaCurrent(path, file));
    hooks.step?.(`linked ${file}`);
  }
  linkWithRename(current, name);
  hooks.step?.('swapped');
  if (readlinkSync(current) !== name || !existsSync(join(versions, name, 'manifest.json'))) {
    throw new Error("the versions directory's current does not name this publish's version");
  }
  return { flushed: flushed([versions, ...targets.map(([path]) => dirname(path))], hooks) };
}

/** Publishes each named file into the new directory `dir` with one no-replace rename; refuses a `dir` that exists. */
export function saveRunFiles(dir: string, files: Readonly<Record<string, string>>, hooks: PublishHooks = {}): PublishResult {
  const parent = dirname(dir);
  mkdirSync(parent, { recursive: true });
  const temp = tempBeside(dir, 'tmp');
  writeDirectory(temp, files, hooks);
  hooks.step?.('written');
  const r = spawnSync('python3', ['-I', PUBLISH_DIR, temp, dir], { stdio: 'ignore' });
  if (r.status !== 0) {
    rmSync(temp, { recursive: true, force: true });
    throw new Error(r.status === EEXIST ? 'the run directory already exists' : 'the run directory could not be published');
  }
  hooks.step?.('renamed');
  return { flushed: flushed([parent], hooks) };
}
