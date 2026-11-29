// Deploys and wires all contracts, then writes their addresses to deployments/<network>.json
// so the frontend (or anything else) can find them.
//
//   npx hardhat node                                   # terminal 1
//   npx hardhat run scripts/deploy.js --network localhost  # terminal 2
//
// Jury randomness comes from Chainlink VRF v2.5. Locally that is Chainlink's coordinator mock,
// deployed alongside. On Sepolia it is Chainlink's real coordinator and your VRF subscription:
//
//   npx hardhat run scripts/deploy.js --network sepolia    # needs .env, see docs/vrf.md
//
// On a public network, if an earlier run from the same wallet stopped partway (usually because the
// wallet ran out of ETH), running the same command again finishes that deployment instead of
// starting over, reusing the contracts already on-chain. Set FRESH_DEPLOY=true to start over.
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");
const { deployContracts, TESTNET_PARAMS, USDC } = require("./lib/deployContracts");
const { findPartialDeployment } = require("./lib/findPartialDeployment");

const LOCAL_NETWORKS = ["hardhat", "localhost"];

/** Chainlink VRF v2.5 on public networks. Override with VRF_COORDINATOR / VRF_KEY_HASH in .env. */
const PUBLIC_VRF = {
  sepolia: {
    coordinator: "0x9DdfaCa8183c41ad55329BdeeD9F6A8d53168B1B",
    keyHash: "0x787d74caea10b2b357790d5b5247c2f63d1d91572a9846f780606e4d953677ae",
  },
};

const COORDINATOR_ABI = [
  "function s_provingKeys(bytes32 keyHash) view returns (bool exists, uint64 maxGas)",
  "function getSubscription(uint256 subId) view returns (uint96 balance, uint96 nativeBalance, uint64 reqCount, address subOwner, address[] consumers)",
  "function addConsumer(uint256 subId, address consumer)",
];

/** Reads and checks the VRF settings for a public network before anything is deployed. */
async function publicVrfSettings(deployer) {
  const env = process.env;
  const known = PUBLIC_VRF[network.name] ?? {};
  const coordinator = env.VRF_COORDINATOR || known.coordinator;
  const keyHash = env.VRF_KEY_HASH || known.keyHash;
  if (!coordinator || !keyHash) {
    throw new Error(`No Chainlink VRF settings for ${network.name}: set VRF_COORDINATOR and VRF_KEY_HASH.`);
  }
  if (!env.VRF_SUBSCRIPTION_ID) {
    throw new Error("Set VRF_SUBSCRIPTION_ID to your subscription from https://vrf.chain.link (see docs/vrf.md).");
  }
  const subscriptionId = BigInt(env.VRF_SUBSCRIPTION_ID);

  const c = new ethers.Contract(coordinator, COORDINATOR_ABI, deployer);
  const key = await c.s_provingKeys(keyHash);
  if (!key.exists) throw new Error(`Key hash ${keyHash} is not registered on the coordinator ${coordinator}.`);
  const sub = await c.getSubscription(subscriptionId).catch(() => {
    throw new Error(`Subscription ${subscriptionId} does not exist on ${coordinator}.`);
  });
  const nativePayment = env.VRF_NATIVE_PAYMENT === "true";
  if ((nativePayment ? sub.nativeBalance : sub.balance) === 0n) {
    console.warn(`Warning: subscription ${subscriptionId} has no ${nativePayment ? "native" : "LINK"} balance; fund it before filing a claim.`);
  }

  const settings = { coordinator, keyHash, subscriptionId, nativePayment };
  if (env.VRF_CALLBACK_GAS_LIMIT) settings.callbackGasLimit = Number(env.VRF_CALLBACK_GAS_LIMIT);
  return { settings, coordinatorContract: c, subOwner: sub.subOwner };
}
/** Gas each step uses (measured on Hardhat, rounded up), for the cost estimate on public networks. */
const GAS = {
  MockStablecoin: 700_000n,
  Pool: 1_400_000n,
  PolicyRegistry: 1_400_000n,
  VRFRandomness: 650_000n,
  JuryModule: 3_150_000n,
  ClaimManager: 1_950_000n,
  // Five one-time links, adding the VRF consumer, and seeding the pool.
  finishing: 600_000n,
};

const FAUCET_AMOUNT = USDC(10_000);
const POOL_SEED = USDC(5_000);

async function main() {
  const local = LOCAL_NETWORKS.includes(network.name);
  const [deployer] = await ethers.getSigners();
  const log = local ? undefined : (msg) => console.log(msg);
  let balance = 0n;
  if (log) {
    // Printed first so a wrong RPC URL or an unfunded wallet shows up straight away.
    log(`Connecting to ${network.name}...`);
    const block = await ethers.provider.getBlockNumber();
    balance = await ethers.provider.getBalance(deployer.address);
    log(`  block ${block}; deployer ${deployer.address} has ${ethers.formatEther(balance)} ETH`);
    if (balance === 0n) throw new Error("The deployer has no Sepolia ETH. Get some from a faucet first.");

    // A transaction from an earlier run that the wallet could not pay for can sit in the node's queue
    // and hold up every later one, so the script would wait forever.
    const [mined, queued] = await Promise.all([
      ethers.provider.getTransactionCount(deployer.address, "latest"),
      ethers.provider.getTransactionCount(deployer.address, "pending"),
    ]);
    if (queued > mined) {
      throw new Error(
        `${queued - mined} transaction(s) from an earlier run are still waiting to be mined. Check ` +
          `https://sepolia.etherscan.io/address/${deployer.address}: once they are mined (adding ETH lets them through) ` +
          "or have disappeared (nodes drop them after a few hours), run this again.",
      );
    }
    log("Checking the VRF key hash and subscription...");
  }
  const vrf = local ? null : await publicVrfSettings(deployer);

  // Keep the production/default rules, but remove the waiting period from local UI testing, and on a
  // testnet also shorten every window so a full claim (jury, votes, offer) fits in a demo.
  // DEMO_JURY_SIZE=3 seats smaller local juries (quorum 2), so a class demo has fewer role switches.
  const demoJury = local && process.env.DEMO_JURY_SIZE ? Number(process.env.DEMO_JURY_SIZE) : null;
  if (demoJury !== null && !(Number.isInteger(demoJury) && demoJury >= 1 && demoJury <= 5)) {
    throw new Error("DEMO_JURY_SIZE must be a whole number from 1 to 5.");
  }
  const overrides = local
    ? { waitingPeriod: 0, ...(demoJury ? { jurySize: demoJury, quorum: Math.floor(demoJury / 2) + 1 } : {}) }
    : network.name === "sepolia" ? TESTNET_PARAMS : {};

  // Finish an earlier run from this wallet that stopped partway, rather than paying for it all again.
  let partial = null;
  if (vrf && process.env.FRESH_DEPLOY !== "true") {
    log("Looking for an unfinished deployment from this wallet...");
    partial = await findPartialDeployment(deployer, { subscriptionId: vrf.settings.subscriptionId });
    if (partial?.existing.jury && overrides.jurySize !== undefined) {
      // Only reuse contracts deployed with the settings this script would use now.
      const jury = await ethers.getContractAt("JuryModule", partial.existing.jury);
      const [size, commit] = [Number(await jury.jurySize()), Number(await jury.commitPeriod())];
      if (size !== overrides.jurySize || commit !== overrides.commitPeriod) {
        log(`  found an unfinished deployment with different settings (jury of ${size}); deploying everything instead`);
        partial = null;
      }
    }
    if (partial) {
      log(`  found one: reusing ${Object.keys(partial.existing).join(", ")}; still to do: ${partial.missing.join(", ")}`);
      log("  (set FRESH_DEPLOY=true to ignore it and deploy everything again)");
    } else {
      log("  none; deploying everything");
    }
  }

  if (log) {
    // A transaction the wallet cannot pay for is accepted by the node but never mined, so check first.
    const reused = new Set(Object.keys(partial?.existing ?? {}));
    const keyOf = { MockStablecoin: "token", Pool: "pool", PolicyRegistry: "registry", VRFRandomness: "randomness", JuryModule: "jury", ClaimManager: "claimManager" };
    let gas = GAS.finishing;
    for (const [name, key] of Object.entries(keyOf)) if (!reused.has(key)) gas += GAS[name];
    const { gasPrice } = await ethers.provider.getFeeData();
    const expected = gas * (gasPrice ?? 0n);
    // Fees can rise between blocks, and each transaction must be covered at its maximum fee.
    const required = (expected * 3n) / 2n;
    log(`  at ${ethers.formatUnits(gasPrice ?? 0n, "gwei")} gwei this should cost about ${ethers.formatEther(expected)} ETH`);
    if (balance < required) {
      throw new Error(
        `The deployer has ${ethers.formatEther(balance)} ETH; to be safe it needs at least ${ethers.formatEther(required)}. ` +
          "Add Sepolia ETH (faucets or a teammate) and run the same command again. Nothing was sent.",
      );
    }
    log("Deploying contracts (each waits for its transaction to be mined, usually 10 to 30 seconds)...");
  }

  // Contract events start after this block, so the backend reads logs from here, not from block 0
  // (public RPCs cap how many blocks one eth_getLogs call may cover).
  const startBlock = await ethers.provider.getBlockNumber();
  const ctx = await deployContracts(overrides, vrf ? vrf.settings : {}, { log, existing: partial?.existing ?? {} });
  const { chainId } = await ethers.provider.getNetwork();

  if (vrf) {
    const consumer = await ctx.randomness.getAddress();
    if (vrf.subOwner.toLowerCase() === deployer.address.toLowerCase()) {
      log("  adding VRFRandomness as a consumer of the subscription...");
      await (await vrf.coordinatorContract.addConsumer(vrf.settings.subscriptionId, consumer)).wait();
      console.log(`Added ${consumer} as a consumer of VRF subscription ${vrf.settings.subscriptionId}.`);
    } else {
      console.warn(
        `The deployer does not own VRF subscription ${vrf.settings.subscriptionId}. Its owner (${vrf.subOwner}) must ` +
          `add ${consumer} as a consumer at https://vrf.chain.link before claims can get a jury.`,
      );
    }
  }

  const addresses = {};
  for (const name of ["token", "pool", "registry", "randomness", "jury", "claimManager"]) {
    addresses[name] = await ctx[name].getAddress();
  }
  // Local chains get Chainlink's VRF coordinator mock, which the backend keeper drives.
  if (ctx.vrfCoordinator) addresses.vrfCoordinatorMock = await ctx.vrfCoordinator.getAddress();

  // On local networks, give every dev account some mock USDC to play with, and seed the pool so a
  // demo claim can be paid: a claim takes at most 20% of the pool, and premiums alone start it small.
  if (LOCAL_NETWORKS.includes(network.name)) {
    for (const s of await ethers.getSigners()) {
      await (await ctx.token.mint(s.address, FAUCET_AMOUNT)).wait();
    }
    // The seed comes from the last dev account, which the demo roles (accounts 0 to 5) never use.
    const signers = await ethers.getSigners();
    const treasury = signers[signers.length - 1];
    await (await ctx.token.mint(treasury.address, POOL_SEED)).wait();
    await (await ctx.token.connect(treasury).approve(await ctx.pool.getAddress(), POOL_SEED)).wait();
    await (await ctx.pool.connect(treasury).contribute(POOL_SEED)).wait();
  } else if (network.name === "sepolia") {
    // Seed the testnet pool from the deployer too, so the first claims can be paid. Members get their
    // own test mUSDC from the token's public faucet in the app.
    log("  seeding the pool...");
    await (await ctx.token.mint(deployer.address, POOL_SEED)).wait();
    await (await ctx.token.approve(await ctx.pool.getAddress(), POOL_SEED)).wait();
    await (await ctx.pool.contribute(POOL_SEED)).wait();
    console.log(`Seeded the pool with ${ethers.formatUnits(POOL_SEED, 6)} mUSDC.`);
  }

  const params = Object.fromEntries(Object.entries(ctx.params).map(([k, v]) => [k, v.toString()]));
  const vrfInfo = {
    coordinator: ctx.vrf.coordinator,
    subscriptionId: ctx.vrf.subscriptionId.toString(),
    keyHash: ctx.vrf.keyHash,
    mock: !vrf,
  };
  const out = { network: network.name, chainId: chainId.toString(), deployer: ctx.deployer.address, startBlock, addresses, vrf: vrfInfo, params };
  const dir = path.join(__dirname, "..", "deployments");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${network.name}.json`);
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + "\n");

  console.log(`Deployed to ${network.name} (chainId ${chainId}):`);
  console.table(addresses);
  console.log(`Addresses written to ${path.relative(process.cwd(), file)}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
