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
import { strictAddress } from '@euthyna/shared';
import { smallUint } from '../../../../packages/verifier/dist/src/input.js';
import { requireManifest, type Manifest } from './verifier.ts';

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

/**
 * The deployment directory's name: the chain ID and the vault address, lower case. Both fields are
 * read here, before the name is built: the chain ID by the verifier's chain-ID reader (smallUint) and
 * the vault by the one strict reader (a bad mixed-case checksum, zero and anything that is not an
 * address, a path included, are refused).
 */
export function deploymentName(deployment: { chainId: unknown; settlementVault: unknown }): string {
  const chainId = smallUint(deployment.chainId, 'chainId', 'deploymentName: chainId');
  const vault = strictAddress(deployment.settlementVault, 'deploymentName: the vault is not an address');
  return `${chainId}-${vault.toLowerCase()}`;
}

/** The chain.env text Compose loads for a deployment, from the parsed manifest: the vault is checksummed. */
export function chainEnvText(manifest: unknown): string {
  const m = requireManifest(manifest, 'chainEnvText');
  return `# Generated by scripts/deploy-local.ts; matches the deployment manifest beside it\nRECORD_CHAIN_ID=${m.chainId}\nRECORD_VERIFYING_CONTRACT=${m.settlementVault}\n`;
}

const DEPLOYMENT_EXISTS = 'the deployment directory already exists';
const RUN_EXISTS = 'the run directory already exists';

/**
 * Checks that `<root>/<chainId>-<vault>` is free and makes the staging directory for it; refused if
 * anything is at that path. Run before any transaction.
 */
export function stageDeployment(root: string, deployment: { chainId: unknown; settlementVault: unknown }, hooks: PublishHooks = {}): Stage {
  return stage(root, join(root, deploymentName(deployment)), DEPLOYMENT_EXISTS, hooks);
}

/**
 * Stages the deployment directory under `root`, then publishes it (publishDeployment). The full
 * manifest, `manifestJson`, is run through requireManifest before anything is staged.
 */
export function writeDeployOutputs(
  root: string,
  manifest: { chainId: unknown; settlementVault: unknown },
  manifestJson: unknown,
  readManifest: (text: string) => unknown,
  hooks: PublishHooks = {},
): PublishResult & { dir: string } {
  requireManifest(manifestJson, 'writeDeployOutputs');
  return publishDeployment(stageDeployment(root, manifest, hooks), manifest, manifestJson, readManifest, hooks);
}

/**
 * Publishes the deployment manifest and chain.env through the stage `s`, whose final path must be the
 * one named for `manifest` and for the full manifest `manifestJson`, and returns that path. The full
 * manifest is run through requireManifest first and only the parsed value is used for chain.env and
 * the checks. `readManifest` parses the manifest read back; its result is run through requireManifest
 * too and must name the same chain and vault, compared in checksummed form. On failure the staging
 * directory is removed.
 */
export function publishDeployment(
  s: Stage,
  manifest: { chainId: unknown; settlementVault: unknown },
  manifestJson: unknown,
  readManifest: (text: string) => unknown,
  hooks: PublishHooks = {},
): PublishResult & { dir: string } {
  let m: Manifest;
  try {
    m = requireManifest(manifestJson, 'publishDeployment');
    if (basename(s.dir) !== deploymentName(manifest) || basename(s.dir) !== deploymentName(m)) {
      throw new Error('the deployment is not the one its directory was staged for');
    }
  } catch (err) {
    discardStage(s);
    throw err;
  }
  const envText = chainEnvText(m);
  const files = { 'manifest.json': `${JSON.stringify(manifestJson, null, 2)}\n`, 'chain.env': envText };
  const check = (name: string, text: string): boolean => {
    if (name === 'chain.env') return text === envText;
    let read: Manifest;
    try {
      read = requireManifest(readManifest(text), 'publishDeployment read-back');
    } catch {
      return false;
    }
    return read.chainId === m.chainId && read.settlementVault === m.settlementVault;
  };
  return { ...publish(s, files, check, DEPLOYMENT_EXISTS, hooks), dir: s.dir };
}

/**
 * Reads a deployment directory back before the stack starts: it must hold manifest.json and chain.env,
 * neither empty; the manifest must parse with `readManifest`; and chain.env must be exactly the text
 * chainEnvText writes for that manifest. Throws a fixed message naming the fault.
 */
export function checkDeploymentDir(dir: string, readManifest: (text: string) => unknown): void {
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
  let manifest: Manifest;
  try {
    // Whatever the reader returns is run through requireManifest; only the parsed value is used.
    manifest = requireManifest(readManifest(manifestText), 'checkDeploymentDir');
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
