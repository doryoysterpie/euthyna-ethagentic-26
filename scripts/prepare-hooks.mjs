import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

function git(...args) {
  return spawnSync('git', args, { encoding: 'utf8' });
}

function checkHook() {
  try { accessSync('.githooks/pre-push', constants.X_OK); }
  catch { throw new Error('the pre-push hook is missing or is not executable'); }
}

function prepare() {
  if (process.env.INSTALL_LEAK_HOOKS !== '1' || !existsSync('.git')) return;
  const hooks = git('config', '--get', 'core.hooksPath');
  if (hooks.status === 0 && hooks.stdout.trim() === '.githooks') return checkHook();
  if (hooks.status !== 0 && hooks.status !== 1) throw new Error('could not read core.hooksPath');
  const folder = git('rev-parse', '--git-path', 'hooks');
  if (folder.status !== 0 || !folder.stdout.trim()) throw new Error('could not locate Git hooks');
  const path = folder.stdout.trim();
  const active = existsSync(path) && readdirSync(path, { withFileTypes: true }).some(entry => {
    if (entry.name.endsWith('.sample') || entry.isDirectory()) return false;
    try { accessSync(join(path, entry.name), constants.X_OK); return true; }
    catch (error) { if (error.code === 'EACCES') return false; throw new Error('could not inspect Git hooks'); }
  });
  if (hooks.status === 0 || active) {
    throw new Error('existing Git hooks found; integrate the pre-push check before setting core.hooksPath');
  }
  checkHook();
  if (git('config', '--local', 'core.hooksPath', '.githooks').status !== 0) {
    throw new Error('could not set core.hooksPath');
  }
}
try { prepare(); } catch (error) { console.error(error.syscall ? 'could not inspect Git hooks' : error.message); process.exitCode = 1; }
