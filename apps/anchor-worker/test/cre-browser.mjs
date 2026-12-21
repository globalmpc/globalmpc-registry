// Browser CI only. Simulate the CRE gateway and DON on loopback. The production worker,
// lookup authorization, report encoding, proxy and confirmation path all run unchanged.
import { readFileSync } from "node:fs";
import { createWalletClient, encodeFunctionData, encodePacked, http, keccak256, publicActions, stringToHex } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { encodeAnchorCommitment, parseAnchorCommitment, parseAnchorInput } from "../../../packages/cre-workflow/src/protocol.ts";

// The simulated chain shares an ID with BSC testnet. Never inherit a general worker database.
function testDatabase(raw) {
  if (!raw || !URL.canParse(raw)) throw new Error("Missing browser test database");
  const url = new URL(raw);
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
      !["127.0.0.1", "localhost", "[::1]", "postgres"].includes(url.hostname) ||
      url.pathname !== "/mpc_e2e" || url.search || url.hash) {
    throw new Error("Browser fixture requires the local mpc_e2e database");
  }
  return url;
}
const seed = testDatabase(process.env.E2E_DATABASE_URL);
const worker = testDatabase(process.env.WORKER_DATABASE_URL);
if (worker.username !== "mpc_worker_login" || worker.host !== seed.host || worker.pathname !== seed.pathname) {
  throw new Error("Browser worker database must match the E2E seed target");
}
process.env.DATABASE_URL = worker.href;

const rpc = "http://127.0.0.1:8545";
const client = createWalletClient({ transport: http(rpc) }).extend(publicActions);
if (await client.getChainId() !== 97 || !(await client.request({ method: "web3_clientVersion" })).toLowerCase().includes("anvil")) {
  throw new Error("Browser fixture requires local Anvil with chain ID 97");
}
const [account] = await client.getAddresses();
const artifact = name => JSON.parse(readFileSync(new URL(`../../../contracts/out/${name}.json`, import.meta.url), "utf8"));
async function deploy({ abi, bytecode }, args = []) {
  const hash = await client.deployContract({ account, abi, bytecode: bytecode.object, args, chain: null });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (!receipt.contractAddress || receipt.status !== "success") throw new Error("Fixture deployment failed");
  return receipt.contractAddress;
}
const forwarder = artifact("RegistryStatusReceiver.t.sol/LocalStatusForwarder");
const address = await deploy(forwarder);
const workflow = keccak256(stringToHex("browser-test"));
const implementation = artifact("RegistryStatusReceiver.sol/RegistryStatusReceiver");
const setup = encodeFunctionData({
  abi: implementation.abi, functionName: "initialize", args: [address, workflow, account, 300, account, account, account],
});
const receiver = (await deploy(artifact("ERC1967Proxy.sol/ERC1967Proxy"), [await deploy(implementation), setup])).toLowerCase();
const config = { chainId: "97", receiver, workflowEpoch: "1", ttlSeconds: "300" };
const metadata = encodePacked(["bytes32", "bytes10", "address", "bytes2"], [workflow, "0x00000000000000000000", account, "0x0000"]);
const gateway = "https://browser.cre.chain.link";
const api = new URL("http://127.0.0.1:3001");
api.port = process.env.E2E_API_PORT ?? "3001";
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url) !== gateway + "/") return originalFetch(url, init);
  const { id, params } = JSON.parse(init.body);
  if ("0x" + params.workflow.workflowID !== workflow) throw new Error("Unexpected workflow");
  const { batchId, lookupToken } = parseAnchorInput(new TextEncoder().encode(JSON.stringify(params.input)), config);
  const observedAt = (await client.getBlock()).timestamp;
  const response = await originalFetch(`${api.origin}/api/v1/public/cre-batches/${batchId}/${receiver}`, {
    headers: { authorization: `Bearer ${lookupToken}` }, redirect: "error", signal: init.signal,
  });
  if (!response.ok) throw new Error(`Commitment lookup failed (${response.status})`);
  const batch = parseAnchorCommitment(await response.text(), batchId);
  const now = (await client.getBlock()).timestamp;
  if (now < observedAt || now >= observedAt + BigInt(config.ttlSeconds)) throw new Error("Invalid report lifetime");
  const report = encodeAnchorCommitment(batch, config, observedAt);
  const hash = await client.writeContract({
    address, abi: forwarder.abi, functionName: "deliver", args: [receiver, metadata, report], account, chain: null,
  });
  return Response.json({ id, result: { status: "ACCEPTED", workflow_id: workflow, workflow_execution_id: hash } });
};
Object.assign(process.env, {
  CRE_WORKFLOW_BINDING: `${workflow}:${config.workflowEpoch}`,
  CRE_GATEWAY_URL: gateway, CRE_RECEIVER_ADDRESS: receiver, CRE_TRIGGER_SIGNER_PRIVATE_KEY: generatePrivateKey(),
  CRE_CHAIN_RPC_URL: rpc, CRE_CHAIN_ID: config.chainId, CHAIN_ID: config.chainId,
});
await import("../src/main.ts");
