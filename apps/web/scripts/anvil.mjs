import { execFileSync, spawn } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { once } from 'node:events'
import { createPublicClient, createWalletClient, getContractAddress, http } from 'viem'
import { foundry } from 'viem/chains'

const genesis = 1800000080
function artifacts() {
  const project = resolve('.build/contracts')
  mkdirSync(project, { recursive: true })
  for (const file of ['src', 'soldeer.lock', 'foundry.toml'])
    cpSync('../../contracts/' + file, project + '/' + file, { recursive: true })
  execFileSync('forge', ['soldeer', 'install'], { cwd: project, stdio: 'pipe' })
  execFileSync('forge', ['build'], { cwd: project, stdio: 'pipe' })
  return (name) => JSON.parse(readFileSync(project + '/out/' + name + '.sol/' + name + '.json'))
}

export async function startAnvil(manifest) {
  const artifact = artifacts()
  const child = spawn(
    'anvil',
    [
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--chain-id',
      String(manifest.chainId),
      '--hardfork',
      'cancun',
      '--timestamp',
      String(genesis),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const closed = once(child, 'close')
  const stop = async () => {
    child.kill()
    await closed
  }
  try {
    const localRpc = await new Promise((ready, reject) => {
      const timer = setTimeout(() => reject(Error('Timed out starting Anvil')), 12000)
      let tail = ''
      child.stdout.on('data', (chunk) => {
        tail = (tail + chunk).slice(-512)
        const address = tail.match(/Listening on (127\.0\.0\.1:\d+)\r?\n/)
        if (address) {
          clearTimeout(timer)
          ready('http://' + address[1])
        }
      })
      child.once('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      child.once('exit', () => {
        clearTimeout(timer)
        reject(Error('Could not start Anvil'))
      })
    })
    const transport = http(localRpc, { retryCount: 0 })
    const client = createPublicClient({ transport })
    const wallet = createWalletClient({
      transport,
      chain: { ...foundry, id: manifest.chainId },
      account: manifest.bankAuthority,
    })
    const options = { gas: 8000000n, gasPrice: 10000000000n }
    let nextTimestamp = genesis
    async function mine(send) {
      await client.request({ method: 'evm_setNextBlockTimestamp', params: [++nextTimestamp] })
      const hash = await send()
      const receipt = await client.waitForTransactionReceipt({ hash, pollingInterval: 100, timeout: 30000 })
      if (receipt.status !== 'success') throw Error('Local transaction failed: ' + hash)
      return receipt
    }
    if (
      ![31337, 11155111].includes(manifest.chainId) ||
      manifest.mockUSDC !== getContractAddress({ from: manifest.bankAuthority, nonce: 1n })
    )
      throw Error('Expected the local fixture deployment')
    const vault = artifact('SettlementVault'),
      token = artifact('MockUSDC')
    const v = await mine(() =>
      wallet.deployContract({
        ...options,
        abi: vault.abi,
        bytecode: vault.bytecode.object,
        args: [manifest.bankAuthority, manifest.releaseAuthority, manifest.mockUSDC],
      }),
    )
    const t = await mine(() =>
      wallet.deployContract({ ...options, abi: token.abi, bytecode: token.bytecode.object }),
    )
    if (
      v.contractAddress.toLowerCase() !== manifest.settlementVault.toLowerCase() ||
      t.contractAddress.toLowerCase() !== manifest.mockUSDC.toLowerCase()
    )
      throw Error('Unexpected deployment addresses')
    await mine(() =>
      wallet.writeContract({
        ...options,
        address: manifest.mockUSDC,
        abi: token.abi,
        functionName: 'mint',
        args: [manifest.settlementVault, 1000000000n],
      }),
    )
    async function settle(bundle) {
      const { mandate, beta: winningQuote, acceptance, releaseReceipt, result } = bundle.records
      return (
        await mine(() =>
          wallet.writeContract({
            ...options,
            address: manifest.settlementVault,
            abi: vault.abi,
            functionName: 'settleOrder',
            args: [{ mandate, winningQuote, acceptance, releaseReceipt, result }],
          }),
        )
      ).transactionHash
    }
    return { url: localRpc, wallet, settle, stop }
  } catch (err) {
    await stop()
    throw err
  }
}
