#!/usr/bin/env node
import { runCli } from '../dist/src/cli.js'

try {
  process.exitCode = await runCli(process.argv.slice(2))
} catch (error) {
  console.error(error.message)
  process.exitCode = 2
}
