// The files the local deploy and the order runner write on the host. Each set is written into a new
// staging directory with a unique name (mkdtemp) beside its final path, then published by one rename
// of that directory to the final path:
//   deploy outputs: manifest.json and chain.env, published as `<root>/<chainId>-<vault>`. Its path is
//     what Compose and the order runner are given.
//   run files: AuditBundle.json, the decoded calldata and the settlement facts, published as the run
//     directory.
// The staging directory is made, and the final path checked to be free, before the caller sends any
// transaction. Each file is created exclusively (`wx`), written in full and flushed; the staging
// directory is flushed; the set is read back (exactly these files, each the text written and passing
// the caller's check); then the directory is renamed to the final path and the parent is flushed. A
// file is recorded as this call's own only once its exclusive open has succeeded, so a failed call
// removes only files it created, then the staging directory if it is empty. A crash leaves at most a
// staging directory with a unique name, which no later call uses. The final path is checked to be free
// just before the rename; a non-empty directory there makes the rename fail, and an empty directory
// created there after that check would be replaced. A directory flush that fails is reported as
// published and not flushed (PublishResult.flushed false).

import { closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export interface PublishResult {
  /** False when the set was published but a directory holding it could not be flushed. */
  readonly flushed: boolean;
}

/**
 * Test seams: `staged` receives the staging directory once it is made; `step` is called after each
 * file is written, after the flush and before the rename; `syncDir` replaces the directory flush.
 */
export interface PublishHooks {
  readonly staged?: (dir: string) => void;
  readonly step?: (what: string) => void;
  readonly syncDir?: (dir: string) => void;
}

/** A staging directory and the final path it is published to. */
export interface Stage {
  readonly staging: string;
  readonly dir: string;
}

/**
 * Writes `text` in full to a new file at `path`, flushed; a write that makes no progress is a
 * failure. `opened` is called once the exclusive open has succeeded, before anything is written.
 */
function writeWhole(path: string, text: string, opened: () => void): void {
  const fd = openSync(path, 'wx', 0o600);
  opened();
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

/** Removes a staging directory this module made, if it is empty; one holding anything is left. */
export function discardStage(stage: Stage): void {
  try {
    rmdirSync(stage.staging);
  } catch {
    // Not empty, or already gone: left as it is.
  }
}

/**
 * Makes a staging directory under `root` (created if missing) for the final path `dir`, which must be
 * in `root` and free; refused with `exists` if anything is at `dir`. Nothing is written but the
 * staging directory.
 */
function stage(root: string, dir: string, exists: string, hooks: PublishHooks): Stage {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!statSync(root).isDirectory()) throw new Error('the output root is not a directory');
  if (existsSync(dir)) throw new Error(exists);
  const staging = mkdtempSync(join(root, '.staging-'));
  hooks.staged?.(staging);
  return { staging, dir };
}

/**
 * Writes every file into the staging directory, flushes it, reads the set back, renames the staging
 * directory to the final path and flushes the parent. On failure it removes the files it created and
 * then the staging directory if it is empty.
 */
function publish(
  s: Stage,
  files: Readonly<Record<string, string>>,
  check: (name: string, text: string) => boolean,
  exists: string,
  hooks: PublishHooks,
): PublishResult {
  const created: string[] = [];
  try {
    for (const [name, text] of Object.entries(files)) {
      writeWhole(join(s.staging, name), text, () => created.push(name));
      hooks.step?.(`wrote ${name}`);
    }
    let flushed = true;
    try {
      (hooks.syncDir ?? syncDir)(s.staging);
    } catch {
      flushed = false;
    }
    hooks.step?.('flushed');
    const names = Object.keys(files).sort();
    const held = readdirSync(s.staging).sort();
    if (held.length !== names.length || held.some((n, i) => n !== names[i])) throw new Error('the directory read back does not hold exactly the files written');
    for (const name of names) {
      const text = readFileSync(join(s.staging, name), 'utf8');
      if (text !== files[name] || !check(name, text)) throw new Error('a file read back is not the file written');
    }
    hooks.step?.('read back');
    if (existsSync(s.dir)) throw new Error(exists);
    try {
      renameSync(s.staging, s.dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'ENOTDIR') throw new Error(exists);
      throw err;
    }
    try {
      (hooks.syncDir ?? syncDir)(dirname(s.dir));
    } catch {
      flushed = false;
    }
    return { flushed };
  } catch (err) {
    for (const name of created) {
      try {
        unlinkSync(join(s.staging, name));
      } catch {
        // Already gone.
      }
    }
    discardStage(s);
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

const DEPLOYMENT_EXISTS = 'the deployment directory already exists';
const RUN_EXISTS = 'the run directory already exists';

/**
 * Checks that `<root>/<chainId>-<vault>` is free and makes the staging directory for it; refused if
 * anything is at that path. Run before any transaction.
 */
export function stageDeployment(root: string, manifest: { chainId: number; settlementVault: string }, hooks: PublishHooks = {}): Stage {
  return stage(root, join(root, deploymentName(manifest)), DEPLOYMENT_EXISTS, hooks);
}

/** Stages the deployment directory under `root`, then publishes it (publishDeployment). */
export function writeDeployOutputs(
  root: string,
  manifest: { chainId: number; settlementVault: string },
  manifestJson: unknown,
  readManifest: (text: string) => { chainId: number; settlementVault: string },
  hooks: PublishHooks = {},
): PublishResult & { dir: string } {
  return publishDeployment(stageDeployment(root, manifest, hooks), manifest, manifestJson, readManifest, hooks);
}

/**
 * Publishes the deployment manifest and chain.env through the stage `s`, whose final path must be the
 * one named for `manifest`, and returns that path. `readManifest` parses the manifest read back; it
 * must name the same chain and vault as `manifest`. On failure the staging directory is removed.
 */
export function publishDeployment(
  s: Stage,
  manifest: { chainId: number; settlementVault: string },
  manifestJson: unknown,
  readManifest: (text: string) => { chainId: number; settlementVault: string },
  hooks: PublishHooks = {},
): PublishResult & { dir: string } {
  if (basename(s.dir) !== deploymentName(manifest)) {
    discardStage(s);
    throw new Error('the deployment is not the one its directory was staged for');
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
  return { ...publish(s, files, check, DEPLOYMENT_EXISTS, hooks), dir: s.dir };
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

/** Makes a staging directory under `root` for a run directory not yet named. Run before any transaction. */
export function stageRun(root: string, hooks: PublishHooks = {}): Stage {
  return stage(root, join(root, '.unnamed'), RUN_EXISTS, hooks);
}

/** Refuses unless `dir`, the run directory a stage made under its root will be published as, is free. */
export function nameRun(s: Stage, dir: string): Stage {
  if (dirname(dir) !== dirname(s.staging)) throw new Error('the run directory is not in the staged output root');
  if (existsSync(dir)) throw new Error(RUN_EXISTS);
  return { staging: s.staging, dir };
}

/** Publishes each named file through the stage `s`. `check` is applied to each file read back. */
export function publishRun(
  s: Stage,
  files: Readonly<Record<string, string>>,
  check: (name: string, text: string) => boolean = () => true,
  hooks: PublishHooks = {},
): PublishResult {
  return publish(s, files, check, RUN_EXISTS, hooks);
}

/** Stages under the parent of `dir` and publishes each named file as `dir`; refuses a `dir` that exists. */
export function saveRunFiles(
  dir: string,
  files: Readonly<Record<string, string>>,
  check: (name: string, text: string) => boolean = () => true,
  hooks: PublishHooks = {},
): PublishResult {
  return publishRun(nameRun(stage(dirname(dir), dir, RUN_EXISTS, hooks), dir), files, check, hooks);
}
