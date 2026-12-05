import fs, { appendFileSync, existsSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const manifest = fileURLToPath(new URL('../../../deployment-manifest.anvil.json', import.meta.url));
const copyFile = fs.copyFileSync;
let deployed = false;
fs.copyFileSync = (src, dest, mode) => {
  if (src !== manifest) return copyFile(src, dest, mode);
  if (!deployed) throw Error('deployment missing');
  fs.writeFileSync(dest, JSON.stringify({ chainId: 31337, fixture: 'local deployment' }));
};
child.spawn = () => ({ kill() {} });
globalThis.fetch = async () => Response.json({ result: '0x7a69' });
child.spawnSync = (cmd, args, opts) => {
  if (cmd === process.execPath && args[0] === 'scripts/deploy-local.ts') {
    deployed = true;
    return { status: 0, stdout: '', stderr: '' };
  }
  if (cmd !== 'docker') throw Error('unexpected stage command');
  appendFileSync(process.env.STUB_COMMANDS, JSON.stringify({ args, image: opts.env.EUTHYNA_IMAGE }) + '\n');
  const failed = args[0] === 'compose' && args[1] === 'up';
  const prior = process.env.STUB_PRIOR_IMAGE;
  if (prior && args[0] === 'image' && args[1] === 'rm') unlinkSync(prior);
  const exists = args[0] === 'image' && args[1] === 'ls' && (process.env.STUB_BUILT === 'yes' || (prior && existsSync(prior)));
  if (args[0] === 'compose' && args[1] === 'build') process.env.STUB_BUILT = 'yes';
  return { status: failed ? 1 : 0, stdout: exists ? 'image-id\n' : '', stderr: '' };
};
syncBuiltinESMExports();
