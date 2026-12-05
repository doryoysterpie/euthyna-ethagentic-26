// The files the local deploy and the order runner write on the host. Each set is written into one new
// directory that the call creates itself (mkdir fails if anything is at that path), so no file is ever
// renamed over, replaced or deleted:
//   deploy outputs: manifest.json and chain.env, in a directory named from the deployment (its chain
//     ID and vault address) under the deployments directory. Its path is what Compose and the order
//     runner are given.
//   run files: AuditBundle.json, the decoded calldata and the settlement facts, in the run directory.
// Each file is written in full and flushed, then the directory and its parent are flushed. A set is
// published only if every file read back from the directory is the text written and passes the
// caller's check; otherwise the call fails. A directory flush that fails is reported as published and
// not flushed (PublishResult.flushed false). A failed call removes the files it created and then the
// directory it created, which is removed only if nothing else is in it; nothing outside the new
// directory is touched, and the directory's path is returned only on success. The deploy reserves
// its directory before it sends any transaction (reserveDeployment), and fills it afterwards.

import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export interface PublishResult {
  /** False when the set was published but a directory holding it could not be flushed. */
  readonly flushed: boolean;
}

/** Test seams: `step` is called after each file is written; `syncDir` replaces the directory flush. */
export interface PublishHooks {
  readonly step?: (what: string) => void;
  readonly syncDir?: (dir: string) => void;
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

/** Creates `dir` after its parent; refused with `exists` if anything is at that path. */
function reserveDirectory(dir: string, exists: string): void {
  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(exists);
    throw err;
  }
}

/** Removes a directory this module created, if it is empty; a directory holding anything is left. */
export function releaseDirectory(dir: string): void {
  try {
    rmdirSync(dir);
  } catch {
    // Not empty, or already gone: left as it is.
  }
}

/**
 * Writes every file into the reserved directory `dir` in full and flushed, flushes it and its parent,
 * and reads the set back: the directory must hold exactly these files, each the text written and
 * passing `check`. On failure it removes the files it created, then the directory if it is empty.
 */
function fillDirectory(
  dir: string,
  files: Readonly<Record<string, string>>,
  check: (name: string, text: string) => boolean,
  hooks: PublishHooks,
): PublishResult {
  const created: string[] = [];
  try {
    for (const [name, text] of Object.entries(files)) {
      created.push(name);
      writeWhole(join(dir, name), text);
      hooks.step?.(`wrote ${name}`);
    }
    let flushed = true;
    for (const d of [dir, dirname(dir)]) {
      try {
        (hooks.syncDir ?? syncDir)(d);
      } catch {
        flushed = false;
      }
    }
    hooks.step?.('flushed');
    const names = Object.keys(files).sort();
    const held = readdirSync(dir).sort();
    if (held.length !== names.length || held.some((n, i) => n !== names[i])) throw new Error('the directory read back does not hold exactly the files written');
    for (const name of names) {
      const text = readFileSync(join(dir, name), 'utf8');
      if (text !== files[name] || !check(name, text)) throw new Error('a file read back is not the file written');
    }
    return { flushed };
  } catch (err) {
    for (const name of created) {
      try {
        unlinkSync(join(dir, name));
      } catch {
        // Never created, or already gone.
      }
    }
    releaseDirectory(dir);
    throw err;
  }
}

/** The deployment directory's name: the chain ID and the vault address, lower case. */
export function deploymentName(manifest: { chainId: number; settlementVault: string }): string {
  return `${manifest.chainId}-${manifest.settlementVault.toLowerCase()}`;
}

/** The chain.env text Compose loads for a deployment. */
export function chainEnvText(manifest: { chainId: number; settlementVault: string }): string {
  return `# Generated by scripts/deploy-local.ts; matches the deployment manifest beside it\nRECORD_CHAIN_ID=${manifest.chainId}\nRECORD_VERIFYING_CONTRACT=${manifest.settlementVault}\n`;
}

/** Creates the empty deployment directory `<root>/<chainId>-<vault>` and returns its path; refused if anything is at that path. */
export function reserveDeployment(root: string, manifest: { chainId: number; settlementVault: string }): string {
  const dir = join(root, deploymentName(manifest));
  reserveDirectory(dir, 'the deployment directory already exists');
  return dir;
}

/** Reserves the deployment directory under `root`, then fills it (fillDeployment). */
export function writeDeployOutputs(
  root: string,
  manifest: { chainId: number; settlementVault: string },
  manifestJson: unknown,
  readManifest: (text: string) => { chainId: number; settlementVault: string },
  hooks: PublishHooks = {},
): PublishResult & { dir: string } {
  return fillDeployment(reserveDeployment(root, manifest), manifest, manifestJson, readManifest, hooks);
}

/**
 * Writes the deployment manifest and chain.env into the reserved directory `dir`, which must be the
 * one named for `manifest`, and returns its path. `readManifest` parses the manifest read back; it
 * must name the same chain and vault as `manifest`. On failure the directory is left empty and removed.
 */
export function fillDeployment(
  dir: string,
  manifest: { chainId: number; settlementVault: string },
  manifestJson: unknown,
  readManifest: (text: string) => { chainId: number; settlementVault: string },
  hooks: PublishHooks = {},
): PublishResult & { dir: string } {
  if (basename(dir) !== deploymentName(manifest)) {
    releaseDirectory(dir);
    throw new Error('the deployment is not the one its directory was reserved for');
  }
  const files = { 'manifest.json': `${JSON.stringify(manifestJson, null, 2)}\n`, 'chain.env': chainEnvText(manifest) };
  const check = (name: string, text: string): boolean => {
    if (name === 'chain.env') return text === chainEnvText(manifest);
    let read: { chainId: number; settlementVault: string };
    try {
      read = readManifest(text);
    } catch {
      return false;
    }
    return read.chainId === manifest.chainId && read.settlementVault.toLowerCase() === manifest.settlementVault.toLowerCase();
  };
  const r = fillDirectory(dir, files, check, hooks);
  return { ...r, dir };
}

/**
 * Reads a deployment directory back before the stack starts: it must hold manifest.json and chain.env,
 * neither empty; the manifest must parse with `readManifest`; and chain.env must be exactly the text
 * chainEnvText writes for that manifest. Throws a fixed message naming the fault.
 */
export function checkDeploymentDir(dir: string, readManifest: (text: string) => { chainId: number; settlementVault: string }): void {
  const read = (name: string): string => {
    let text: string;
    try {
      text = readFileSync(join(dir, name), 'utf8');
    } catch {
      throw new Error(`the deployment directory holds no readable ${name}`);
    }
    if (text === '') throw new Error(`${name} in the deployment directory is empty`);
    return text;
  };
  const manifestText = read('manifest.json');
  const envText = read('chain.env');
  let manifest: { chainId: number; settlementVault: string };
  try {
    manifest = readManifest(manifestText);
  } catch {
    throw new Error('manifest.json in the deployment directory is not a valid manifest');
  }
  if (envText !== chainEnvText(manifest)) throw new Error('chain.env does not match manifest.json in the deployment directory');
}

/** Publishes each named file into the new directory `dir`; refuses a `dir` that exists. `check` is applied to each file read back. */
export function saveRunFiles(
  dir: string,
  files: Readonly<Record<string, string>>,
  check: (name: string, text: string) => boolean = () => true,
  hooks: PublishHooks = {},
): PublishResult {
  reserveDirectory(dir, 'the run directory already exists');
  return fillDirectory(dir, files, check, hooks);
}
