import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cp, mkdir, mkdtemp, readFile, readdir, rename, stat, rm, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { parse, stringify } from 'lossless-json'

const cli = fileURLToPath(new URL('../scripts/import-evidence.mjs', import.meta.url))
const seed = process.env.AUDITOR_TEST_EVIDENCE_DIR ?? fileURLToPath(new URL('../public/evidence/', import.meta.url))
const run = promisify(execFile)
async function tree(path) {
  const entries = await readdir(path, { withFileTypes: true })
  return Object.fromEntries(
    await Promise.all(
      entries.map(async (entry) => {
        const child = join(path, entry.name)
        return [entry.name, entry.isDirectory() ? await tree(child) : await readFile(child, 'utf8')]
      }),
    ),
  )
}
async function withSet(fn) {
  const cwd = await mkdtemp(join(tmpdir(), 'evidence-import-'))
  try {
    const src = join(cwd, 'input'),
      dest = join(cwd, 'public/evidence')
    await cp(seed, src, { recursive: true })
    await mkdir(dest, { recursive: true })
    await writeFile(join(dest, 'previous.json'), 'previous evidence')
    await writeFile(join(src, 'rpc.json'), JSON.stringify(['https://rpc.example.test']))
    const edit = async (file, f) => {
      const path = join(src, file)
      const value = parse(await readFile(path, 'utf8'), null, BigInt)
      f(value)
      await writeFile(path, stringify(value))
    }
    await fn({ src, dest, edit, invoke: (...flags) => run(process.execPath, [cli, src, ...flags], { cwd }) })
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}
test('a valid evidence set replaces the directory and prints every written file', () =>
  withSet(async ({ src, dest, invoke }) => {
    const { stdout } = await invoke('--local')
    assert.deepEqual(await tree(dest), await tree(src), 'installed evidence equals input')
    const files = (await readdir(src, { recursive: true, withFileTypes: true }))
      .filter((e) => e.isFile())
      .map((e) => resolve(e.parentPath, e.name).slice(src.length + 1))
      .sort()
    assert.deepEqual(stdout.trim().split('\n').sort(), files)
  }))
for (const [title, setup, error, flags = ['--local']] of [
  ['missing file', ({ src }) => rm(join(src, 'order4.json')), /order4\.json/],
  [
    'extra bundle key',
    ({ edit }) =>
      edit('order1.json', (b) => {
        b.extra = 1
      }),
    /order1\.json.*unknown key/,
  ],
  [
    'HTTP endpoint',
    ({ src }) => writeFile(join(src, 'rpc.json'), '["http://rpc.example.test"]'),
    /rpc\.json.*HTTPS/,
  ],
  [
    'four RPC endpoints',
    ({ src }) => writeFile(join(src, 'rpc.json'), JSON.stringify(Array(4).fill('https://rpc.test'))),
    /rpc\.json.*one to three/,
  ],
  [
    'local chain without the flag',
    ({ edit }) =>
      edit('manifest.json', (m) => {
        m.chainId = 31337
      }),
    /manifest\.json.*11155111/,
    [],
  ],
  [
    'malformed transaction hash',
    ({ edit }) =>
      edit('settlements.json', (v) => {
        v['order4.json'] = '0x01'
      }),
    /settlements\.json.*order4\.json.*bytes32/,
  ],
  [
    'unusable cached receipt',
    ({ edit }) =>
      edit('cache/order4.json', (v) => {
        v.receipt.transactionHash = '0x00'
      }),
    /cache\/order4\.json.*TX_FAILED/,
  ],
]) {
  test('rejects ' + title + ' and preserves installed evidence', () =>
    withSet(async (args) => {
      const prior = await tree(args.dest)
      await setup(args)
      await assert.rejects(args.invoke(...flags), (e) => {
        assert.match(e.stderr, error)
        return true
      })
      assert.deepEqual(await tree(args.dest), prior)
    }),
  )
}

test('a held import lock reports how to clear it and preserves the installed set', () =>
  withSet(async ({ dest, invoke }) => {
    const lock = join(dest, '../.evidence-import')
    await mkdir(lock)
    await writeFile(join(lock, 'owner'), String(process.pid))
    const prior = await tree(dest)
    await assert.rejects(invoke('--local'), (error) => {
      assert.match(error.stderr, /Import lock held.*public\/\.evidence-import/)
      assert.match(error.stderr, /remove public\/\.evidence-import/)
      return true
    })
    assert.deepEqual(await tree(dest), prior)
  }))

test('a stopped import restores the previous set before reporting the lock', () =>
  withSet(async ({ dest, invoke }) => {
    const lock = join(dest, '../.evidence-import')
    await mkdir(lock)
    const prior = await tree(dest)
    await rename(dest, join(lock, 'previous'))
    await assert.rejects(invoke('--local'))
    assert.deepEqual(await tree(dest), prior)
    await rm(lock, { recursive: true })
    await invoke('--local')
  }))

test('an active import keeps previous under its lock until the owner installs the new set', () =>
  withSet(async ({ dest, invoke }) => {
    const lock = join(dest, '../.evidence-import')
    const previous = join(lock, 'previous')
    const prior = await tree(dest)
    await mkdir(lock)
    await writeFile(join(lock, 'owner'), String(process.pid))
    await rename(dest, previous)
    await assert.rejects(invoke('--local'), /Import lock held/)
    await assert.rejects(stat(dest), { code: 'ENOENT' }, 'destination must stay absent while owner is alive')
    assert.deepEqual(await tree(previous), prior)
  }))

test('generated Anvil evidence contains the fixed RPC placeholder', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'anvil-evidence-'))
  try {
    await run(process.execPath, ['scripts/evidence.mjs'], {
      env: { ...process.env, AUDITOR_TEST_SEPOLIA_DIR: '', AUDITOR_TEST_ANVIL_DIR: dir },
    })
    const urls = JSON.parse(await readFile(join(dir, 'rpc.json'), 'utf8'))
    assert.deepEqual(urls, ['http://127.0.0.1:18549'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
