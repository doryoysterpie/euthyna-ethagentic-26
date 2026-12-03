import { cpSync } from 'node:fs'

// Compile the linked package sources into the verifier build.
cpSync('node_modules/@euthyna/shared/src', '.build/shared', { recursive: true })
