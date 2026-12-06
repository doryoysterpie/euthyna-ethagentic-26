import { secp256k1 } from '@noble/curves/secp256k1';
import { hashRecord, recordTypes, strictAddress, withinUint, type RecordDomain, type RecordMessage, type RecordName } from '@euthyna/shared';
import { bytesToHex, hexToBytes, keccak256, type Address, type Hex } from 'viem';

// JSON wire form of the shared record types, and synchronous signing and recovery over their
// EIP-712 digests. Digests always come from the shared package's hashRecord. uint64 and uint256
// travel as decimal strings, uint8 as a number, bool as a boolean, as in the shared fixture. Every
// uint64 field is a time, so it is signed and parsed only in 0..MAX_SECONDS, the bound in the shared
// table (packages/shared/src/bounds.ts) that the verifier's input parser reads as well.

export interface Signed<N extends RecordName> {
  readonly message: RecordMessage<N>;
  readonly signature: Hex;
}

export class WireError extends Error {}

/** A record field holds an integer outside its signed type's interval; nothing was signed. */
export class IntegerRangeError extends Error {}

type Field = { readonly name: string; readonly type: string };
const fieldsOf = (name: RecordName): readonly Field[] => recordTypes[name] as unknown as readonly Field[];

const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;
/**
 * True when `value` lies in the closed interval of `type` in the shared bounds table
 * (packages/shared/src/bounds.ts), which the verifier's input parser also reads; for uint64, a time,
 * that is 0..MAX_SECONDS.
 */
export function fitsUint(type: 'uint64' | 'uint256', value: bigint): boolean {
  return withinUint(type, value);
}

/** Throws IntegerRangeError unless every integer field of `message` lies in its type's interval. */
export function checkIntegerFields<N extends RecordName>(name: N, message: RecordMessage<N>): void {
  const msg = message as Record<string, unknown>;
  for (const field of fieldsOf(name)) {
    const v = msg[field.name];
    const ok =
      field.type === 'uint64' || field.type === 'uint256'
        ? typeof v === 'bigint' && fitsUint(field.type, v)
        : field.type === 'uint8'
          ? typeof v === 'number' && Number.isSafeInteger(v) && withinUint('uint8', BigInt(v))
          : true;
    if (!ok) throw new IntegerRangeError(`${name}.${field.name} is outside ${field.type === 'uint64' ? '0..2^63 - 1' : field.type}: ${String(v)}`);
  }
}

function parseField(record: string, field: Field, value: unknown): unknown {
  const where = `${record}.${field.name}`;
  switch (field.type) {
    case 'address':
      // The one strict reader (packages/shared/src/address.ts): a bad mixed-case checksum and zero are refused.
      try {
        return strictAddress(value, `${where}: not an address`);
      } catch {
        throw new WireError(`${where}: not an address`);
      }
    case 'bytes32':
      if (typeof value !== 'string' || !BYTES32.test(value)) throw new WireError(`${where}: not bytes32`);
      return value.toLowerCase();
    case 'uint64':
    case 'uint256': {
      if (typeof value !== 'string' || !DECIMAL.test(value)) throw new WireError(`${where}: not a decimal string`);
      const n = BigInt(value);
      if (!withinUint(field.type, n)) throw new WireError(`${where}: out of range`);
      return n;
    }
    case 'uint8':
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || !withinUint('uint8', BigInt(value))) {
        throw new WireError(`${where}: not a uint8`);
      }
      return value;
    case 'bool':
      if (typeof value !== 'boolean') throw new WireError(`${where}: not a boolean`);
      return value;
    default:
      throw new WireError(`${where}: unsupported type ${field.type}`);
  }
}

/** Parses one record message from its wire form; every field must be present and no other. */
export function parseMessage<N extends RecordName>(name: N, raw: unknown): RecordMessage<N> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new WireError(`${name}: not an object`);
  const obj = raw as Record<string, unknown>;
  const fields = fieldsOf(name);
  // An unknown key's name comes from the input, so the message names only the record type.
  if (Object.keys(obj).some((k) => !fields.some((f) => f.name === k))) throw new WireError(`${name}: unknown field`);
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (!(field.name in obj)) throw new WireError(`${name}.${field.name}: missing`);
    out[field.name] = parseField(name, field, obj[field.name]);
  }
  return out as RecordMessage<N>;
}

export function messageToWire<N extends RecordName>(name: N, message: RecordMessage<N>): Record<string, unknown> {
  const msg = message as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const field of fieldsOf(name)) {
    const v = msg[field.name];
    out[field.name] = typeof v === 'bigint' ? v.toString() : v;
  }
  return out;
}

export function parseSigned<N extends RecordName>(name: N, raw: unknown): Signed<N> {
  if (typeof raw !== 'object' || raw === null) throw new WireError(`${name}: not a signed record`);
  const { message, signature } = raw as { message?: unknown; signature?: unknown };
  if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    throw new WireError(`${name}: signature must be 65 bytes of hex`);
  }
  return { message: parseMessage(name, message), signature: signature.toLowerCase() as Hex };
}

export function signedToWire<N extends RecordName>(name: N, signed: Signed<N>): { message: Record<string, unknown>; signature: Hex } {
  return { message: messageToWire(name, signed.message), signature: signed.signature };
}

export function digestOf<N extends RecordName>(domain: RecordDomain, name: N, message: RecordMessage<N>): Hex {
  return hashRecord(domain, name, message as RecordMessage<NoInfer<N>>);
}

/** Signs a 32-byte digest; returns r || s || v with v = 27 + recovery bit. */
export function signDigest(privateKey: Hex, digest: Hex): Hex {
  const sig = secp256k1.sign(hexToBytes(digest), hexToBytes(privateKey), { lowS: true });
  return `0x${sig.toCompactHex()}${(27 + sig.recovery).toString(16)}` as Hex;
}

/** Half the secp256k1 group order: a canonical signature's s is at most this. */
const HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/**
 * Recovers the signing address of a digest; throws on a signature that is not canonical: 65 bytes,
 * s at most half the group order, and v 27 or 28. The repository verifier accepts only these.
 */
export function recoverSigner(digest: Hex, signature: Hex): Address {
  const bytes = hexToBytes(signature);
  if (bytes.length !== 65) throw new WireError('signature must be 65 bytes');
  if (BigInt(bytesToHex(bytes.subarray(32, 64))) > HALF_N) throw new WireError('s is above half the group order');
  const v = bytes[64] ?? 0;
  if (v !== 27 && v !== 28) throw new WireError('v must be 27 or 28');
  const recovery = v - 27;
  const point = secp256k1.Signature.fromCompact(bytes.subarray(0, 64))
    .addRecoveryBit(recovery)
    .recoverPublicKey(hexToBytes(digest));
  const uncompressed = point.toRawBytes(false).subarray(1);
  return strictAddress(`0x${keccak256(bytesToHex(uncompressed)).slice(-40)}`, 'the recovered signer is not an address');
}

/**
 * The message with every address field read by the one strict reader, in checksummed form; a bad
 * mixed-case checksum, zero or a value that is not an address throws WireError naming the field only.
 */
function readAddressFields<N extends RecordName>(name: N, message: RecordMessage<N>): RecordMessage<N> {
  const out: Record<string, unknown> = { ...message };
  for (const field of fieldsOf(name)) if (field.type === 'address') out[field.name] = parseField(name, field, out[field.name]);
  return out as RecordMessage<N>;
}

/** The domain with its verifying contract read by the one strict reader; otherwise WireError. */
function readDomain(domain: RecordDomain): RecordDomain {
  try {
    return { ...domain, verifyingContract: strictAddress(domain.verifyingContract, 'domain') };
  } catch {
    throw new WireError('domain.verifyingContract: not an address');
  }
}

/**
 * Signs a record. Every integer field, every address field and the domain's verifying contract are
 * checked first, so a record or domain holding a malformed or zero address is never signed. The
 * message returned is the one signed, its addresses in checksummed form.
 */
export function signRecord<N extends RecordName>(
  domain: RecordDomain,
  name: N,
  message: RecordMessage<N>,
  privateKey: Hex,
): Signed<N> {
  checkIntegerFields(name, message);
  const read = readAddressFields(name, message);
  return { message: read, signature: signDigest(privateKey, digestOf(readDomain(domain), name, read)) };
}

/**
 * True when `signed` was signed by `expected`, false on any failure. It reads its own inputs: the
 * record goes through parseSigned (every message address through the one strict reader), and the
 * domain's verifying contract and `expected` through strictAddress, so a bad mixed-case checksum, zero
 * or a value that is not an address is false, and any single case is accepted. The recovered signer
 * and `expected` are compared in their checksummed forms.
 */
export function signedBy<N extends RecordName>(domain: RecordDomain, name: N, signed: Signed<N>, expected: string): boolean {
  try {
    const record = parseSigned(name, signedToWire(name, signed));
    const contract = strictAddress(domain.verifyingContract, 'domain.verifyingContract: not an address');
    const signer = strictAddress(expected, 'the expected signer is not an address');
    return recoverSigner(digestOf({ ...domain, verifyingContract: contract }, name, record.message), record.signature) === signer;
  } catch {
    return false;
  }
}
