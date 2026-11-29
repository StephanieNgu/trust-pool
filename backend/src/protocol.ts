// Read-side views of on-chain state, shaped for the frontend. Amounts are returned as decimal
// strings in token base units (mUSDC has 6 decimals) so they survive JSON without losing precision.
import { CLAIM_STATES, JURY_PHASES, OUTCOMES, POLICY_STATUSES, PREMIUM_STATES, type ClaimState, type PremiumState } from "./abis";
import type { ProtocolContracts } from "./chain";

const ZERO_HASH = `0x${"0".repeat(64)}`;

export interface JurorView {
  address: string;
  /** Has submitted a sealed vote. */
  committed: boolean;
  /** Has opened it; only revealed votes count. */
  revealed: boolean;
  /** The amount this juror voted to pay, once revealed ("0" rejects); null while sealed. */
  amount: string | null;
  /** keccak256 of the juror's note once revealed, or null if sealed or the juror left no note. */
  noteHash: string | null;
  /** Once tallied: the fee this juror was paid for agreeing with the outcome ("0" if none). */
  reward: string | null;
  /** Once tallied: what was taken from this juror's stake for not revealing ("0" if nothing). */
  penalty: string | null;
}

/**
 * Why a tallied jury reached its outcome. Anything but "majorityApproved" rejects the claim:
 * a tie is not a majority, and fewer than `quorum` votes counts as no decision. A juror who votes
 * any amount above 0 counts as approving.
 */
export type OutcomeReason = "majorityApproved" | "majorityRejected" | "tie" | "noQuorum";

export interface JuryView {
  phase: (typeof JURY_PHASES)[number];
  /** Sealed votes are accepted until this time. */
  commitDeadline: number | null;
  /** Votes are revealed until this time; voting is over after it. */
  revealDeadline: number | null;
  /** Reveals are accepted now: the commit window ended or every juror committed. */
  revealOpen: boolean;
  commits: number;
  /** Revealed votes only, so both stay 0 while votes are sealed. */
  approvals: number;
  rejections: number;
  /** The most a juror may vote: the amount the claimant asked for. */
  maxAmount: string;
  /** Once tallied: the median juror amount, which becomes the offer (before the pool cap). */
  award: string | null;
  /** The fee agreeing jurors share, before any no-show penalties are added to it. */
  fee: string;
  quorum: number;
  outcome: (typeof OUTCOMES)[number];
  outcomeReason: OutcomeReason | null;
  jurors: JurorView[];
  canTally: boolean;
  /** While waiting for randomness: when the claim may be cancelled if it still has not arrived. */
  cancelAvailableAt: number | null;
}

export interface ClaimView {
  id: string;
  claimant: string;
  policyId: string;
  amount: string;
  coverageLimit: string;
  evidenceHash: string;
  /** The enrollment bundle of the policy the claim was filed on: the device as it was at signup. */
  enrollmentHash: string | null;
  /** The insured device's hash, which ties together every claim ever filed for it. */
  deviceIdHash: string | null;
  state: ClaimState;
  submittedAt: number;
  /** While Offered: when the claimant's time to accept or withdraw ends; silence then accepts. */
  offerDeadline: number | null;
  paidAmount: string;
  /**
   * Fixed when the jury decides: min(jury's median amount, coverage limit, 20% pool cap at that
   * moment). Before that it is what a full approval would fix right now; "0" for Rejected,
   * Cancelled and Withdrawn claims.
   */
  payoutAmount: string;
  /**
   * Posted when the claim was filed. Once the jury decides, `returned` went back to the claimant and
   * `forfeited` (the bond times the share of the ask the jury cut) joined the reserve; both are null
   * while the claim is still being decided.
   */
  bond: { amount: string; returned: string | null; forfeited: string | null };
  /**
   * Once the offer is accepted the claim pays against a receipt. `deadline` is when it must arrive by
   * (null before acceptance); `hash` and `amount` are null until the claimant submits it.
   */
  receipt: { deadline: number | null; hash: string | null; amount: string | null };
  jury: JuryView | null;
}

/** States in which the claim's bond is still held by the pool. */
const BOND_HELD_STATES: readonly ClaimState[] = ["Submitted", "JuryPending", "Voting"];

export interface ClaimFilter {
  claimant?: string;
  juror?: string;
  state?: ClaimState;
  evidenceHash?: string;
}

export async function claimCount(c: ProtocolContracts): Promise<number> {
  return Number(await c.claimManager.claimCount());
}

/**
 * Claim views read at the current block, shared between requests. One page load asks for the same
 * claims several times (the claim, its device's earlier claims, the jury queue, notifications, the
 * evidence access check), and each view takes about 30 eth_calls. On a rate-limited RPC that made a
 * claim page take longer than the app waits. A view can only change in a new block, so a view is
 * reused until the chain moves on; concurrent requests share one read.
 */
const viewCache = new WeakMap<ProtocolContracts, Map<number, { block: number; view: Promise<ClaimView | null> }>>();

async function currentBlock(c: ProtocolContracts): Promise<number | null> {
  const provider = c.claimManager.runner?.provider;
  if (!provider) return null;
  return provider.getBlockNumber();
}

export async function getClaimView(c: ProtocolContracts, claimId: number): Promise<ClaimView | null> {
  const block = await currentBlock(c);
  if (block === null) return readClaimView(c, claimId);
  let cache = viewCache.get(c);
  if (!cache) viewCache.set(c, (cache = new Map()));
  const hit = cache.get(claimId);
  if (hit && hit.block === block) return hit.view;
  const view = readClaimView(c, claimId);
  cache.set(claimId, { block, view });
  // Never keep a failed read: the next request tries again.
  view.catch(() => {
    if (cache.get(claimId)?.view === view) cache.delete(claimId);
  });
  return view;
}

/** Ids of the claims filed before `claimId` on the same device, newest first. One call per claim. */
export async function earlierClaimIdsOnDevice(c: ProtocolContracts, claimId: number, deviceIdHash: string): Promise<number[]> {
  const ids = Array.from({ length: claimId - 1 }, (_, i) => claimId - 1 - i);
  const devices = await Promise.all(ids.map((id) => c.claimManager.deviceOfClaim(id) as Promise<string>));
  return ids.filter((_, i) => devices[i].toLowerCase() === deviceIdHash.toLowerCase());
}

async function readClaimView(c: ProtocolContracts, claimId: number): Promise<ClaimView | null> {
  const claim = await c.claimManager.getClaim(claimId);
  const state = CLAIM_STATES[Number(claim.state)];
  if (state === "None") return null;

  const [jury, payoutAmount, policy, device] = await Promise.all([
    getJuryView(c, claimId),
    c.claimManager.payoutAmount(claimId),
    c.registry.getPolicy(claim.claimant),
    c.claimManager.deviceOfClaim(claimId) as Promise<string>,
  ]);
  // A claim keeps its policy open, so the holder's current policy is the claim's unless it has since
  // been closed and replaced; then the original enrollment is no longer on-chain.
  const enrollmentHash = policy.id === claim.policyId && policy.enrollmentHash !== ZERO_HASH ? policy.enrollmentHash : null;
  return {
    id: claim.id.toString(),
    claimant: claim.claimant,
    policyId: claim.policyId.toString(),
    amount: claim.amount.toString(),
    coverageLimit: claim.coverageLimit.toString(),
    evidenceHash: claim.evidenceHash,
    enrollmentHash,
    deviceIdHash: device === ZERO_HASH ? null : device,
    state,
    submittedAt: Number(claim.submittedAt),
    offerDeadline: state === "Offered" ? Number(claim.offerDeadline) : null,
    paidAmount: claim.paidAmount.toString(),
    payoutAmount: ["Rejected", "Cancelled", "Withdrawn", "Expired"].includes(state) ? "0" : payoutAmount.toString(),
    bond: BOND_HELD_STATES.includes(state)
      ? { amount: claim.bond.toString(), returned: null, forfeited: null }
      : {
          amount: claim.bond.toString(),
          returned: (claim.bond - claim.bondForfeited).toString(),
          forfeited: claim.bondForfeited.toString(),
        },
    receipt: {
      deadline: Number(claim.receiptDeadline) || null,
      hash: claim.receiptHash === ZERO_HASH ? null : claim.receiptHash,
      amount: claim.receiptHash === ZERO_HASH ? null : claim.receiptAmount.toString(),
    },
    jury,
  };
}

async function getJuryView(c: ProtocolContracts, claimId: number): Promise<JuryView | null> {
  const [phase, , commitDeadline, revealDeadline, commits, approvals, rejections, outcome, jurors] =
    await c.jury.getJury(claimId);
  if (JURY_PHASES[Number(phase)] === "None") return null;

  const addresses = [...(jurors as string[])];
  const tallied = JURY_PHASES[Number(phase)] === "Tallied";
  const [committed, revealed, amounts, noteHashes, rewards, penalties, canTally, revealOpen, quorum, cancelAt, [award, maxAmount], fee] = await Promise.all([
    Promise.all(addresses.map(async (a) => (await c.jury.commitmentOf(claimId, a)) !== ZERO_HASH)),
    Promise.all(addresses.map((a) => c.jury.hasRevealed(claimId, a) as Promise<boolean>)),
    Promise.all(addresses.map((a) => c.jury.amountOf(claimId, a) as Promise<bigint>)),
    Promise.all(addresses.map((a) => c.jury.noteHashOf(claimId, a) as Promise<string>)),
    Promise.all(addresses.map((a) => (tallied ? (c.jury.rewardOf(claimId, a) as Promise<bigint>) : null))),
    Promise.all(addresses.map((a) => (tallied ? (c.jury.penaltyOf(claimId, a) as Promise<bigint>) : null))),
    c.jury.canTally(claimId) as Promise<boolean>,
    c.jury.revealOpen(claimId) as Promise<boolean>,
    c.jury.quorum(),
    c.jury.cancelAvailableAt(claimId),
    c.jury.getAward(claimId) as Promise<[bigint, bigint]>,
    c.jury.feeFor(claimId) as Promise<bigint>,
  ]);
  const yes = Number(approvals);
  const no = Number(rejections);
  return {
    phase: JURY_PHASES[Number(phase)],
    commitDeadline: Number(commitDeadline) || null,
    revealDeadline: Number(revealDeadline) || null,
    revealOpen,
    commits: Number(commits),
    approvals: yes,
    rejections: no,
    maxAmount: maxAmount.toString(),
    award: tallied ? award.toString() : null,
    fee: fee.toString(),
    quorum: Number(quorum),
    outcome: OUTCOMES[Number(outcome)],
    outcomeReason: tallied ? outcomeReason(yes, no, Number(quorum)) : null,
    jurors: addresses.map((address, i) => ({
      address,
      committed: committed[i],
      revealed: revealed[i],
      amount: revealed[i] ? amounts[i].toString() : null,
      noteHash: revealed[i] && noteHashes[i] !== ZERO_HASH ? noteHashes[i] : null,
      reward: rewards[i]?.toString() ?? null,
      penalty: penalties[i]?.toString() ?? null,
    })),
    canTally,
    cancelAvailableAt: Number(cancelAt) || null,
  };
}

/**
 * Mirrors JuryModule.tally: approved only with quorum and a median amount above 0, which is the same
 * as strictly more jurors voting to pay than to reject.
 */
export function outcomeReason(approvals: number, rejections: number, quorum: number): OutcomeReason {
  if (approvals + rejections < quorum) return "noQuorum";
  if (approvals === rejections) return "tie";
  return approvals > rejections ? "majorityApproved" : "majorityRejected";
}

/** All claims matching `filter`, newest first. Scans every claim, which is fine for a demo pool. */
export async function listClaims(c: ProtocolContracts, filter: ClaimFilter = {}): Promise<ClaimView[]> {
  const count = await claimCount(c);
  const ids = Array.from({ length: count }, (_, i) => count - i);
  const views = await Promise.all(ids.map((id) => getClaimView(c, id)));
  const claimant = filter.claimant?.toLowerCase();
  const juror = filter.juror?.toLowerCase();
  return views.filter(
    (v): v is ClaimView =>
      v !== null &&
      (!claimant || v.claimant.toLowerCase() === claimant) &&
      (!juror || (v.jury?.jurors.some((j) => j.address.toLowerCase() === juror) ?? false)) &&
      (!filter.state || v.state === filter.state) &&
      (!filter.evidenceHash || v.evidenceHash.toLowerCase() === filter.evidenceHash.toLowerCase()),
  );
}

export async function getPoolView(c: ProtocolContracts) {
  const [balance, maxPayout, maxPayoutBps, totalContributed, totalPaidOut, policyCount, holderCount, claims, totalStaked, totalJurorFees, totalPenalties, totalBonded, totalBondsForfeited, claimBondBps, minClaimBond, totalReserved] =
    await Promise.all([
      c.pool.balance(),
      c.pool.maxPayout(),
      c.pool.maxPayoutBps(),
      c.pool.totalContributed(),
      c.pool.totalPaidOut(),
      c.registry.policyCount(),
      c.registry.holderCount(),
      c.claimManager.claimCount(),
      c.pool.totalStaked(),
      c.pool.totalJurorFees(),
      c.pool.totalPenalties(),
      c.pool.totalBonded(),
      c.pool.totalBondsForfeited(),
      c.claimManager.bondBps(),
      c.claimManager.minBond(),
      c.pool.totalReserved(),
    ]);
  return {
    /** Jurors' stakes are held by the pool but are not part of `balance`, the reserve that pays claims. */
    totalStaked: totalStaked.toString(),
    totalJurorFees: totalJurorFees.toString(),
    totalPenalties: totalPenalties.toString(),
    /** Claimants' bonds, likewise held outside the reserve until their claims are decided. */
    totalBonded: totalBonded.toString(),
    totalBondsForfeited: totalBondsForfeited.toString(),
    /** Set aside for claims the jury has made an offer on but that are not paid yet; not part of `balance`. */
    totalReserved: totalReserved.toString(),
    /** A claim's bond is `claimBondBps` of the amount asked, but at least `minClaimBond`. */
    claimBondBps: Number(claimBondBps),
    minClaimBond: minClaimBond.toString(),
    balance: balance.toString(),
    maxPayout: maxPayout.toString(),
    maxPayoutBps: Number(maxPayoutBps),
    totalContributed: totalContributed.toString(),
    totalPaidOut: totalPaidOut.toString(),
    policyCount: Number(policyCount),
    holderCount: Number(holderCount),
    claimCount: Number(claims),
  };
}

/** Premiums due within this long (or already missed) are flagged `dueSoon` for reminders. */
export const PREMIUM_REMINDER_SECONDS = 7 * 24 * 60 * 60;

export interface PremiumView {
  /**
   * Paid: covered by a paid premium. Grace: the due date passed unpaid, coverage continues until
   * `graceEndsAt`. Overdue: the grace period ended; the policy no longer covers anything and the keeper
   * will close it. Lapsed: the policy is closed.
   */
  status: PremiumState;
  /** Premium for one period, in token base units. */
  amount: string;
  /** Length of one premium period, in seconds. */
  period: number;
  /** End of the paid coverage, which is also when the next premium is due. */
  paidThrough: number;
  /** When the next premium is due; null once the policy is overdue or lapsed and cannot be paid. */
  dueAt: number | null;
  /** When an unpaid policy stops counting as active. */
  graceEndsAt: number;
  /** Seconds from `asOf` until `dueAt` (negative once missed); null when nothing can be paid. */
  secondsUntilDue: number | null;
  /** The next premium is due within PREMIUM_REMINDER_SECONDS, or was missed and is in grace. */
  dueSoon: boolean;
  /** PolicyRegistry.payPremium would accept a payment now (it allows at most one period ahead). */
  canPay: boolean;
  /** Chain time the view was computed at. */
  asOf: number;
}

async function chainTime(c: ProtocolContracts): Promise<number> {
  const block = await c.registry.runner?.provider?.getBlock("latest");
  return block?.timestamp ?? Math.floor(Date.now() / 1000);
}

/** Where a member's premiums stand, or null if they never held a policy. */
export async function getPremiumView(c: ProtocolContracts, address: string): Promise<PremiumView | null> {
  const [[state, paidUntil, graceEndsAt, amount], period, now] = await Promise.all([
    c.registry.premiumStatus(address) as Promise<[bigint, bigint, bigint, bigint]>,
    c.registry.premiumPeriod() as Promise<bigint>,
    chainTime(c),
  ]);
  const status = PREMIUM_STATES[Number(state)];
  if (status === "None") return null;
  const paidThrough = Number(paidUntil);
  const payable = status === "Paid" || status === "Grace";
  const dueAt = payable ? paidThrough : null;
  const secondsUntilDue = dueAt === null ? null : dueAt - now;
  return {
    status,
    amount: amount.toString(),
    period: Number(period),
    paidThrough,
    dueAt,
    graceEndsAt: Number(graceEndsAt),
    secondsUntilDue,
    dueSoon: secondsUntilDue !== null && secondsUntilDue <= PREMIUM_REMINDER_SECONDS,
    canPay: payable && paidThrough <= now + Number(period),
    asOf: now,
  };
}

export async function getMemberView(c: ProtocolContracts, address: string) {
  const [policy, pastWaitingPeriod, waitingPeriod, balance, contributed, stake, activeJuries, minStake, premium, active, otherJurors, jurySize] = await Promise.all([
    c.registry.getPolicy(address),
    c.registry.isPastWaitingPeriod(address),
    c.registry.waitingPeriod(),
    c.token.balanceOf(address),
    c.pool.contributionsOf(address),
    c.pool.stakeOf(address) as Promise<bigint>,
    c.pool.activeJuriesOf(address) as Promise<bigint>,
    c.jury.minStake() as Promise<bigint>,
    getPremiumView(c, address),
    c.registry.isActive(address) as Promise<boolean>,
    c.jury.eligibleJurors(address) as Promise<string[]>,
    c.jury.jurySize() as Promise<bigint>,
  ]);
  const status = POLICY_STATUSES[Number(policy.status)];
  const [openClaimId, remainingCoverage, paidOnDevice] =
    status === "None"
      ? [0n, 0n, 0n]
      : await Promise.all([
          c.claimManager.openClaimOfPolicy(policy.id) as Promise<bigint>,
          c.claimManager.remainingCoverage(address) as Promise<bigint>,
          c.claimManager.paidOnDevice(policy.deviceIdHash) as Promise<bigint>,
        ]);
  return {
    address,
    balance: balance.toString(),
    contributed: contributed.toString(),
    juror: {
      stake: stake.toString(),
      minStake: minStake.toString(),
      /** Juries this member sits on now; the stake cannot be withdrawn while above 0. */
      activeJuries: Number(activeJuries),
      /** Has enough staked to be picked (they also need an active policy past its waiting period). */
      staked: stake >= minStake,
    },
    /**
     * Could a claim from this wallet get a jury right now? `available` counts the other members who
     * are covered, past their waiting period and staked; a claim reverts below `required`.
     */
    jury: { available: otherJurors.length, required: Number(jurySize) },
    policy:
      status === "None"
        ? null
        : {
            id: policy.id.toString(),
            deviceIdHash: policy.deviceIdHash,
            enrollmentHash: policy.enrollmentHash,
            coverageLimit: policy.coverageLimit.toString(),
            /**
             * Coverage is a lifetime limit per device: `paidOnDevice` is everything paid on claims for
             * this device so far, under this or an earlier policy, and `remainingCoverage` is what a
             * new claim may still ask for (the limit minus that).
             */
            paidOnDevice: paidOnDevice.toString(),
            remainingCoverage: remainingCoverage.toString(),
            startTime: Number(policy.startTime),
            status,
            /**
             * Covered right now: the policy is open and its premiums are paid or in grace. A policy
             * can be "Active" on-chain but not covered once its grace period ends, until it is closed.
             */
            covered: active,
            premium,
            claimEligibleAt: Number(policy.startTime + waitingPeriod),
            pastWaitingPeriod: pastWaitingPeriod as boolean,
            openClaimId: openClaimId === 0n ? null : openClaimId.toString(),
          },
  };
}
