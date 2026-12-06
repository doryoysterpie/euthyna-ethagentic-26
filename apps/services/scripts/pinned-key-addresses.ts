// The key addresses one service must hold, for docker/check-isolation.sh:
//   node apps/services/scripts/pinned-key-addresses.ts <addresses.json> <service>
// Reads the pinned addresses file with loadPinned (src/config.ts), which reads the text with
// parseStrictJson and refuses a member held twice, a number that does not read back exactly, a
// malformed address and the zero address. Prints one line: each private-key variable the service
// holds and the pinned address its key belongs to, as NAME=address, sorted by name and separated by
// spaces, in the form check-isolation compares with what the container's keys derive to. A file
// loadPinned refuses exits 1 with a fixed message; a bad argument list or an unknown service exits 2
// with the usage line. Neither quotes the file.

import { loadPinned } from '../src/config.ts';

const USAGE = 'usage: pinned-key-addresses.ts <addresses.json> <vault-release|buyer-agent|provider-alpha|provider-beta>';
const [path, service] = process.argv.slice(2);
if (process.argv.length !== 4 || path === undefined || service === undefined) {
  console.error(USAGE);
  process.exit(2);
}
let pinned;
try {
  pinned = loadPinned(path);
} catch {
  console.error('pinned-key-addresses: the addresses file does not hold the pinned addresses');
  process.exit(1);
}
const want: Record<string, [string, string][]> = {
  'vault-release': [['BANK_AUTHORITY_PRIVATE_KEY', pinned.bankAuthority], ['RELEASE_AUTHORITY_PRIVATE_KEY', pinned.releaseAuthority]],
  'buyer-agent': [['BUYER_AGENT_PRIVATE_KEY', pinned.buyerAgent]],
  'provider-alpha': [['PROVIDER_SIGNER_PRIVATE_KEY', pinned.providers.alpha.signer]],
  'provider-beta': [['PROVIDER_SIGNER_PRIVATE_KEY', pinned.providers.beta.signer]],
};
const keys = Object.hasOwn(want, service) ? want[service] : undefined;
if (keys === undefined) {
  console.error(USAGE);
  process.exit(2);
}
console.log([...keys].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join(' '));
