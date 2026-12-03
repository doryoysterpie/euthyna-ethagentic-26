import type { Bytes, SettlementEnvelope } from '../src/index.js'

type Leaves<T> = T extends Uint8Array ? number :
  T extends object ? { [K in keyof T]: Leaves<T[K]> }[keyof T] : T

type Assert<T extends true> = T
type NoStrings = Assert<Extract<Leaves<SettlementEnvelope>, string> extends never ? true : false>
type AllSignatures = SettlementEnvelope[keyof SettlementEnvelope]['signature']
type SignatureWidth = Assert<AllSignatures extends Bytes<65> ? true : false>
