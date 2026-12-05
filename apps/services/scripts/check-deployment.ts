// Checks the deployment directory docker/up.sh is about to give Compose: it must hold manifest.json
// and chain.env, neither empty, and chain.env must be exactly what deploy-local writes for that
// manifest. Exits 0, or 1 with a fixed message on stderr naming the fault; prints nothing else.
//
//   node apps/services/scripts/check-deployment.ts <deployment directory>

import { checkDeploymentDir } from '../src/chain/outputs.ts';
import { parseManifest } from '../src/chain/manifest.ts';

const dir = process.argv[2];
if (process.argv.length !== 3 || dir === undefined || dir === '') {
  console.error('usage: check-deployment.ts <deployment directory>');
  process.exit(2);
}
try {
  checkDeploymentDir(dir, parseManifest);
} catch (err) {
  console.error(`stack:up refused: ${(err as Error).message}. Set EUTHYNA_DEPLOYMENT_DIR to the directory deploy-local printed.`);
  process.exit(1);
}
