import { spawn, execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createPublicClient, createWalletClient, http } from 'viem'
import { foundry } from 'viem/chains'
import { fixture, manifest } from './fixture.mjs'

function compileContracts() {
  const project = resolve('.build/contracts')
  mkdirSync(project, { recursive: true })
  for (const path of ['src','foundry.toml','soldeer.lock']) cpSync('../../contracts/' + path, project + '/' + path, { recursive: true })
  execFileSync('forge', ['soldeer','install'], { cwd: project, stdio: 'pipe' })
  execFileSync('forge', ['build'], { cwd: project, stdio: 'pipe' })
  return name => JSON.parse(readFileSync(project + '/out/' + name + '.sol/' + name + '.json'))
}
async function loopbackPort() {
  const s = createServer()
  await new Promise((resolve,reject) => s.once('error', reject).listen(0,'127.0.0.1',resolve))
  const port = s.address().port
  await new Promise(resolve => s.close(resolve))
  return port
}
export async function startEmptyAnvil() {
  const port = await loopbackPort(), url = 'http://127.0.0.1:' + port
  const node = spawn('anvil', ['--host','127.0.0.1','--port',String(port),'--chain-id',String(manifest.chainId),
    '--timestamp',String(fixture.records.result.message.completedAt)], { stdio: 'ignore' })
  const closed = new Promise(resolve => node.once('close',resolve))
  let spawnError
  node.on('error', e => { spawnError = e })
  const stop = async () => { node.kill(); await closed }
  try {
    const client = createPublicClient({ transport: http(url, { retryCount: 0 }) })
    let ready = false
    for (let i = 0; i < 100; i++) {
      if (spawnError) throw spawnError
      try { await client.getChainId(); ready = true; break } catch { await delay(50) }
    }
    if (!ready) throw Error('Anvil did not start')
    return { url, client, stop }
  } catch (error) { await stop(); throw error }
}
export async function settleFixture() {
  const artifact = compileContracts()
  const { url, client, stop } = await startEmptyAnvil()
  try {
    const wallet = createWalletClient({ chain: foundry, account: manifest.bankAuthority, transport: http(url) })
    const vault = artifact('SettlementVault'), token = artifact('MockUSDC')
    const mine = async action => {
      const receipt = await client.waitForTransactionReceipt({ hash: await action })
      if (receipt.status !== 'success') throw Error('Local fixture transaction failed')
      return receipt
    }
    const v = await mine(wallet.deployContract({ abi: vault.abi, bytecode: vault.bytecode.object,
      args: [manifest.bankAuthority, manifest.releaseAuthority, manifest.mockUSDC] }))
    const t = await mine(wallet.deployContract({ abi: token.abi, bytecode: token.bytecode.object }))
    if (v.contractAddress.toLowerCase() !== manifest.settlementVault.toLowerCase() || t.contractAddress.toLowerCase() !== manifest.mockUSDC.toLowerCase())
      throw Error('Local deployment addresses differ from fixture')
    await mine(wallet.writeContract({ address: manifest.mockUSDC, abi: token.abi, functionName: 'mint', args: [manifest.settlementVault, 1000000000n] }))
    const { mandate, beta: winningQuote, acceptance, releaseReceipt, result } = fixture.records
    const receipt = await mine(wallet.writeContract({ address: manifest.settlementVault, abi: vault.abi, functionName: 'settleOrder',
      args: [{ mandate, winningQuote, acceptance, releaseReceipt, result }] }))
    return { url, tx: receipt.transactionHash, stop }
  } catch (error) { await stop(); throw error }
}
