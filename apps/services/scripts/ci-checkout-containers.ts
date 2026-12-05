import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

function command(part: string, executable: string, args: string[], input?: unknown) {
  const result = spawnSync(executable, args, {
    encoding: 'utf8', input: input === undefined ? undefined : JSON.stringify(input),
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(part + ' failed');
  return result.stdout.trim();
}

function response(text: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  throw new Error('invalid container response');
}

export function runCheckoutContainers() {
  const project = process.env.COMPOSE_PROJECT_NAME;
  if (!project?.startsWith('acceptance-') || process.env.EUTHYNA_IMAGE !== 'local-services:' + project) {
    throw new Error('a dedicated acceptance project and image are required');
  }
  command('stack startup', 'pnpm', ['stack:up', '--build']);
  const services = command('service list', 'docker', ['compose', 'ps', '--status', 'running', '--services']).split('\n').sort();
  if (services.join(',') !== 'buyer-agent,provider-alpha,provider-beta,vault-release') throw new Error('four running services required');
  const isolation = command('isolation', 'pnpm', ['check:isolation']);
  if (isolation.split('\n').at(-1) !== 'isolation check: all passed') throw new Error('missing isolation result');

  function exec(service: string, script: string, args: string[], input?: unknown) {
    return command(script, 'docker', ['compose', 'exec', '-T', service, 'node', script, ...args], input);
  }
  const fields = ['vendor_id', 'payee_account_ref'];
  const bank = 'src/vault/bankctl.ts';
  exec('vault-release', bank, ['set-policy'], { allowedFields: fields, maxFee: '5000000', mandateTtlSeconds: 3600 });
  for (const [provider, fee] of [['alpha', '3000000'], ['beta', '4000000']] as const) {
    exec('provider-' + provider, 'src/provider/providerctl.ts', ['set-policy'], { fee, requiredFields: fields, quoteTtlSeconds: 600 });
  }
  const { invoice } = JSON.parse(readFileSync(new URL('../../../packages/shared/fixtures/order-fixture.json', import.meta.url), 'utf8'));
  const { orderId } = response(exec('vault-release', bank, ['create-order'], invoice));
  if (typeof orderId !== 'string' || !/^0x[0-9a-f]{64}$/i.test(orderId)) throw new Error('missing created order');
  const order = response(exec('buyer-agent', 'scripts/smoke-release.ts', [orderId]));
  if (order.orderId !== orderId || order.winner !== 'alpha' || order.fee !== '3000000' || order.bankStatus !== 'CHECK_MATCHED') {
    throw new Error('missing matched order result');
  }
  console.log('Container checks: four services running, isolation passed, buyer order CHECK_MATCHED');
}
