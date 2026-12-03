// TrustPool off-chain service: evidence storage, protocol read API, and the claim keeper.
//
//   npm run chain         # terminal 1
//   npm run deploy:local  # terminal 2
//   npm run dev:backend   # terminal 3, http://localhost:3000/api/health
import { JsonRpcProvider, Wallet, type Provider, type Signer } from "ethers";
import { AccountStore } from "./accounts";
import { createApp } from "./app";
import { connectContracts, loadDeployment } from "./chain";
import { HttpAiDetector, MetadataAiDetector, type AiImageDetector } from "./aiDetection";
import { loadConfig } from "./config";
import { BatchingRunner, hasMulticall3 } from "./multicall";
import { RateLimitedProvider } from "./rpc";
import { LocalEvidenceStore, loadOrCreateKeyFile, parseEvidenceKey } from "./evidence";
import { Keeper } from "./keeper";

const LOCAL_CHAIN_ID = 31337n;

async function main() {
  const config = loadConfig();
  const deployment = await loadDeployment(config.deploymentFile);
  const provider = new RateLimitedProvider(config.rpcUrl, {
    maxConcurrency: config.rpcMaxConcurrency,
    fallbackUrl: config.rpcFallbackUrl,
  });

  const { chainId } = await provider.getNetwork();
  if (chainId.toString() !== deployment.chainId) {
    throw new Error(
      `${config.rpcUrl} is chain ${chainId}, but ${config.deploymentFile} is for chain ${deployment.chainId}.`,
    );
  }
  // A fallback or logs RPC on another chain would answer with the wrong contracts' data.
  for (const [name, url] of [["RPC_FALLBACK_URL", config.rpcFallbackUrl], ["LOGS_RPC_URL", config.logsRpcUrl]] as const) {
    if (!url) continue;
    const probe = new JsonRpcProvider(url);
    try {
      const other = (await probe.getNetwork()).chainId;
      if (other !== chainId) throw new Error(`${name} is chain ${other}, but RPC_URL is chain ${chainId}.`);
    } finally {
      probe.destroy();
    }
  }
  let logsProvider: Provider = provider;
  if (config.logsRpcUrl) {
    logsProvider = new RateLimitedProvider(config.logsRpcUrl, { maxConcurrency: config.rpcMaxConcurrency });
    console.log(`Reading the account history's logs from ${new URL(config.logsRpcUrl).host}`);
  }
  // View calls go out in Multicall3 batches where it is deployed (Sepolia); a local chain reads as before.
  const batching = config.multicall && (await hasMulticall3(provider));
  if (batching) console.log("Batching contract reads through Multicall3");
  const contracts = connectContracts(deployment.addresses, batching ? new BatchingRunner(provider) : provider);
  if ((await provider.getCode(deployment.addresses.claimManager)) === "0x") {
    throw new Error(`No ClaimManager at ${deployment.addresses.claimManager}. Was the chain restarted? Redeploy.`);
  }

  let keeper: Keeper | null = null;
  if (config.keeper.enabled) {
    let signer: Signer | null = null;
    if (config.keeper.privateKey) {
      signer = new Wallet(config.keeper.privateKey, provider);
    } else if (chainId === LOCAL_CHAIN_ID) {
      // Hardhat node accounts are unlocked; any of them can drive the local VRF coordinator mock.
      signer = await provider.getSigner(deployment.deployer);
    } else {
      console.warn("Keeper disabled: set KEEPER_PRIVATE_KEY to run it on a non-local chain.");
    }
    if (signer) {
      keeper = await Keeper.create(contracts, signer, {
        fulfillRandomness: config.keeper.fulfillRandomness,
        autoResolve: config.keeper.autoResolve,
        logger: { info: (m) => console.log(`[keeper] ${m}`), warn: (m) => console.warn(`[keeper] ${m}`) },
      });
      keeper.start(config.keeper.intervalMs);
    }
  }

  let evidenceKey: Buffer;
  if (config.evidenceKey) {
    evidenceKey = parseEvidenceKey(config.evidenceKey);
  } else if (chainId === LOCAL_CHAIN_ID) {
    const { key, created } = await loadOrCreateKeyFile(config.evidenceKeyFile);
    if (created) console.warn(`Created a local evidence encryption key at ${config.evidenceKeyFile}.`);
    evidenceKey = key;
  } else {
    throw new Error("Set EVIDENCE_ENCRYPTION_KEY (32 bytes, hex or base64) to store evidence on a non-local chain.");
  }
  const aiDetectors: AiImageDetector[] = [new MetadataAiDetector()];
  if (config.aiDetector) {
    aiDetectors.push(new HttpAiDetector(config.aiDetector));
    console.log(`Screening evidence images with the AI-image classifier at ${config.aiDetector.url}`);
  }
  const evidence = new LocalEvidenceStore(config.evidenceDir, evidenceKey, { aiDetectors });
  const accounts = new AccountStore(config.accountsDir);
  const app = createApp({ deployment, provider, contracts, evidence, keeper, accounts, corsOrigin: config.corsOrigin, logBlockRange: config.logBlockRange, logsProvider, warmLogsEveryMs: chainId === LOCAL_CHAIN_ID ? null : 5 * 60_000, staticDir: config.staticDir });

  const server = app.listen(config.port, () => {
    console.log(`TrustPool backend on http://localhost:${config.port} (chain ${chainId}, ${config.rpcUrl})`);
    console.log(`Evidence stored encrypted in ${config.evidenceDir}`);
    if (config.staticDir) console.log(`Serving the web app from ${config.staticDir}`);
    if (keeper) {
      const s = keeper.status();
      console.log(
        `Keeper ${s.address}: randomness ${s.fulfillRandomness ? "on" : "off"}, auto-resolve ${s.autoResolve ? "on" : "off"}`,
      );
    }
  });

  const shutdown = async () => {
    await keeper?.stop();
    server.close();
    provider.destroy();
    if (logsProvider !== provider) logsProvider.destroy();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
