// Run forge build, then node script/v2/deploy-local.mjs <Anvil port> <manifest>.
import { execFileSync } from "node:child_process";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

class DeploymentError extends Error {}

async function deploy(port, manifestPath) {
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535 || !manifestPath) {
    throw new DeploymentError("Expected a local Anvil port and a manifest filename");
  }
  const endpoint = new URL(`http://127.0.0.1:${port}`);
  let id = 0;
  async function rpc(method, params = []) {
    const response = await fetch(endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    if (!response.ok) throw new DeploymentError(`${method} failed`);
    const message = await response.json();
    if (message.error || !Object.hasOwn(message, "result")) throw new DeploymentError(`${method} failed`);
    return message.result;
  }
  if (!await rpc("anvil_nodeInfo") || BigInt(await rpc("eth_chainId")) !== 31337n) {
    throw new DeploymentError("Expected a local Anvil chain with ID 31337");
  }
  const [from, institutionAuthority, releaseAuthority, officer] = await rpc("eth_accounts");
  if (!officer) throw new DeploymentError("Expected four unlocked Anvil accounts");

  async function send(tx) {
    const transaction = { from, ...tx };
    transaction.gas = await rpc("eth_estimateGas", [transaction]);
    const hash = await rpc("eth_sendTransaction", [transaction]);
    for (let attempt = 0; attempt < 100; ++attempt) {
      const receipt = await rpc("eth_getTransactionReceipt", [hash]);
      if (receipt) {
        if (BigInt(receipt.status) !== 1n) throw new DeploymentError("Local transaction reverted");
        return receipt;
      }
      await delay(100);
    }
    throw new DeploymentError("Local transaction was not mined");
  }

  async function create(name, args = "") {
    const artifact = new URL(`../../out/${name}.sol/${name}.json`, import.meta.url);
    const bytecode = JSON.parse(await readFile(artifact, "utf8")).bytecode.object;
    const { contractAddress } = await send({ data: bytecode + args });
    if (!contractAddress) throw new DeploymentError("Missing contract address");
    return contractAddress;
  }

  function encode(command, ...args) {
    return execFileSync("cast", [command, ...args], { encoding: "utf8" }).trim();
  }
  const paymentToken = await create("MockUSDC");
  const args = encode("abi-encode", "f(address,address,address,address)",
    institutionAuthority, releaseAuthority, officer, paymentToken);
  const evidenceVault = await create("EvidenceVault", args.slice(2));
  const amount = 1_000_000_000n;
  await send({ to: paymentToken, data: encode("calldata", "mint(address,uint256)", evidenceVault, amount.toString()) });
  const balance = await rpc("eth_call", [
    { to: paymentToken, data: encode("calldata", "balanceOf(address)", evidenceVault) }, "latest",
  ]);
  if (BigInt(balance) !== amount) throw new DeploymentError("Unexpected vault balance");
  const manifest = { chainId: 31337, evidenceVault, paymentToken, institutionAuthority, releaseAuthority, officer };
  const temporary = `${manifestPath}.${randomUUID()}`;
  try {
    await writeFile(temporary, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
    await rename(temporary, manifestPath);
  } finally {
    await rm(temporary, { force: true });
  }
  console.log("Local vault deployed and funded with 1000000000 base units");
}

deploy(...process.argv.slice(2)).catch((error) => {
  console.error(error instanceof DeploymentError ? error.message : "Local deployment failed");
  process.exitCode = 1;
});
