import { appendFileSync, existsSync, unlinkSync } from 'node:fs';
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

child.spawn = () => ({ kill() {} });
globalThis.fetch = async () => Response.json({ result: '0x7a69' });
child.spawnSync = (cmd, args, opts) => {
  if (cmd === process.execPath && args[0] === 'scripts/deploy-local.ts') {
    const arg = args.indexOf('--out-root');
    if (process.env.STUB_DEPLOYMENTS) appendFileSync(process.env.STUB_DEPLOYMENTS, JSON.stringify(arg < 0 ? null : args[arg + 1]) + '\n');
    return { status: Number(process.env.STUB_DEPLOY_STATUS ?? 0),
      stdout: (process.env.STUB_DEPLOY_PATH ?? process.cwd()) + '\n', stderr: '' };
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
