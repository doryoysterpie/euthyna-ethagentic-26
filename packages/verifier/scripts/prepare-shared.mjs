import { cpSync } from 'node:fs'

// Compile the linked package sources into the verifier build.
cpSync(process.env.SETTLEMENT_SHARED_SRC ?? 'node_modules/@euthyna/shared/src', '.build/shared', { recursive: true })
