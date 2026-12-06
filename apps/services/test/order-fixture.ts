import { readFileSync } from 'node:fs';
import { recordTypes, type RecordMessage, type RecordName } from '@euthyna/shared';
import type { Hex } from 'viem';
import { digestOf, messageToWire, parseMessage, signDigest } from '../src/records/wire.ts';

const shared = import.meta.resolve('@euthyna/shared');
export const fixture = JSON.parse(readFileSync(new URL('../fixtures/order-fixture.json', shared), 'utf8'));

/**
 * A signed record in its stored JSON form: the fixture's `key` record with `times` put in, signed by
 * `key` over its digest with no bound below the type's own (2^64 - 1 for uint64), as the issuers at
 * 0594de5 signed. The fixture writes integers as JSON numbers; the wire form writes uint64 and
 * uint256 as decimal strings.
 */
export function signedRecordJson<N extends RecordName>(name: N, fixtureKey: string, times: Record<string, bigint>, key: Hex): string {
  const raw = { ...(fixture.records[fixtureKey] as { message: Record<string, unknown> }).message };
  for (const f of recordTypes[name] as unknown as { name: string; type: string }[]) {
    if ((f.type === 'uint64' || f.type === 'uint256') && typeof raw[f.name] === 'number') raw[f.name] = BigInt(raw[f.name] as number).toString();
  }
  const message = { ...(parseMessage(name, raw) as Record<string, unknown>), ...times } as RecordMessage<N>;
  const domain = { ...fixture.domain, chainId: BigInt(fixture.domain.chainId) };
  return JSON.stringify({ message: messageToWire(name, message), signature: signDigest(key, digestOf(domain, name, message)) });
}
