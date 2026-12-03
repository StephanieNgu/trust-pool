import { useEffect, useRef, useState } from "react";
import { getClaim, type ClaimDetailView, type ClaimJury } from "../api";
import { readChainTimestamp } from "../contracts/jury";
import { cancelStalledClaim, executeClaimPayout, finalizeClaim } from "../contracts/claims";
import { contractErrorMessage } from "../contracts/errors";
import { JuryVotePanel } from "./JuryVotePanel";
import { JuryReasoning, OfferPanel } from "./OfferPanel";
import { ReceiptPanel } from "./ReceiptPanel";
import { EvidenceViewer } from "./EvidenceViewer";
import { DemoRandomnessNote } from "./DemoRandomnessNote";
import { EarlierClaims } from "./EarlierClaims";
import { claimStatusLabel, dateTime, jurorLabel, formatAmount } from "./presentation";

interface ClaimDetailProps {
  claimId: string;
  account: string;
  tokenDecimals: number;
  tokenSymbol: string;
  enableJurorActions?: boolean;
  onAuthenticated?(): void;
  onClaimChanged?(): void;
  onBack(): void;
}

function errorText(error: unknown) {
  const reverted = contractErrorMessage(error);
  if (reverted) return reverted;
  if (error && typeof error === "object" && "shortMessage" in error) return String(error.shortMessage);
  return error instanceof Error ? error.message : "Could not load this claim.";
}

function outcomeCopy(reason: ClaimJury["outcomeReason"]) {
  if (reason === "majorityApproved") return "Majority would pay";
  if (reason === "majorityRejected") return "Majority rejected";
  if (reason === "noQuorum") return "Rejected: quorum not met";
  if (reason === "tie") return "Rejected: tied vote";
  return "Pending";
}

/** The automatic checks on a submitted receipt. */
function ReceiptCheck({ check }: { check: ClaimDetailView["receiptCheck"] }) {
  const badge = (value: boolean | null, yes: string, no: string) =>
    value === null ? null : <span className={value ? "match" : "mismatch"}>{value ? `✓ ${yes}` : `⚠ ${no}`}</span>;
  if (check.totalMatches === null && check.datedAfterClaim === null) return null;
  return <div className="imei-checks" aria-label="Automatic receipt checks">
    {badge(check.totalMatches, "Receipt total matches the amount submitted", "Receipt total differs from the amount submitted")}
    {badge(check.datedAfterClaim, "Dated on or after the claim", "Dated before the claim was filed")}
  </div>;
}

function DeviceCheck({ check }: { check: ClaimDetailView["deviceCheck"] }) {
  const badge = (value: boolean | null, yes: string, no: string, unknown: string) =>
    <span className={value === null ? "" : value ? "match" : "mismatch"}>{value === null ? unknown : value ? `✓ ${yes}` : `⚠ ${no}`}</span>;
  return <div className="imei-checks" aria-label="Automatic device checks">
    {badge(check.enrollmentMatchesPolicy, "Signup details match the policy", "Signup details do not match the policy", "No signup details on record")}
    {badge(check.claimMatchesEnrollment, "Claim IMEI or serial matches signup", "Claim IMEI or serial differs from signup", "No IMEI or serial given with the claim")}
    {check.filedFromDevice === null
      ? <span>No device key on record (signed up from another device)</span>
      : check.filedFromDevice
        ? <span className="match">✓ Filed from the insured device</span>
        : <span>Not filed from the insured device (it may be broken or lost)</span>}
    {check.purchaseProof !== null && <span className={check.purchaseProof ? "match" : ""}>{check.purchaseProof ? "✓ Proof of purchase given at signup" : "No proof of purchase given"}</span>}
  </div>;
}

/** The bond's state: held while the jury decides, then what came back and what the pool kept. */
function bondText(claim: ClaimDetailView, decimals: number, symbol: string) {
  const money = (value: string) => `${formatAmount(value, decimals)} ${symbol}`;
  const { amount, returned, forfeited } = claim.bond;
  if (returned === null || forfeited === null) return `${money(amount)}, held until the jury decides`;
  if (forfeited === "0") return `${money(amount)}, returned in full`;
  if (returned === "0") return `${money(amount)}, kept by the pool`;
  return `${money(returned)} of ${money(amount)} returned, ${money(forfeited)} kept by the pool`;
}

export function ClaimDetail({ claimId, account, tokenDecimals, tokenSymbol, enableJurorActions = false, onAuthenticated, onClaimChanged, onBack }: ClaimDetailProps) {
  const [claim, setClaim] = useState<ClaimDetailView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [chainTimestamp, setChainTimestamp] = useState<number | null>(null);
  const [chainTimeError, setChainTimeError] = useState("");
  const [evidenceVerified, setEvidenceVerified] = useState(false);
  const [resolutionBusy, setResolutionBusy] = useState(false);
  const [resolutionFeedback, setResolutionFeedback] = useState("");
  const [resolutionError, setResolutionError] = useState("");

  const loadInFlight = useRef(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    loadInFlight.current = true;
    void getClaim(claimId)
      .then((value) => { if (active) setClaim(value); })
      .catch((cause) => { if (active) setError(errorText(cause)); })
      .finally(() => { loadInFlight.current = false; if (active) setLoading(false); });
    setChainTimeError("");
    void readChainTimestamp()
      .then((value) => { if (active) setChainTimestamp(value); })
      .catch((cause) => { if (active) { setChainTimestamp(null); setChainTimeError(errorText(cause)); } });
    return () => { active = false; };
  }, [claimId, refresh]);

  useEffect(() => {
    setEvidenceVerified(false);
  }, [account, claimId]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      // Refresh only once the last load is done. On a slow RPC a load can outlast the 10 s tick, and
      // a new request would discard the one still running, so the page never finished loading.
      // A hidden tab skips the refresh and catches up on the first tick after it is shown again.
      if (document.hidden) return;
      if (!loadInFlight.current) setRefresh((value) => value + 1);
    }, 10_000);
    return () => window.clearInterval(timer);
  }, []);

  if (loading && !claim) return <section className="claims-panel"><p className="muted" role="status">Loading claim #{claimId}…</p></section>;
  if (error && !claim) return <section className="claims-panel"><button className="text-button" type="button" onClick={onBack}>← Back</button><p className="notice warning" role="alert">{error}</p></section>;
  if (!claim) return null;

  const jury = claim.jury;
  const isClaimant = claim.claimant.toLowerCase() === account.toLowerCase();
  const currentJuror = jury?.jurors.find((juror) => juror.address.toLowerCase() === account.toLowerCase());
  const canFinalize = claim.state === "Voting" && Boolean(jury?.canTally);
  // The contract pays only against a receipt (ReceiptRequired otherwise), so offer the fallback once there is one.
  const canExecutePayout = claim.state === "Approved" && Boolean(claim.receipt?.hash);
  const canCancelStalled = claim.state === "JuryPending" && chainTimestamp !== null && Boolean(jury?.cancelAvailableAt && chainTimestamp > jury.cancelAvailableAt);

  async function resolve(action: "finalize" | "payout" | "cancel") {
    setResolutionBusy(true);
    setResolutionError("");
    setResolutionFeedback("");
    try {
      if (action === "finalize") await finalizeClaim(account, claimId, setResolutionFeedback);
      else if (action === "payout") await executeClaimPayout(account, claimId, setResolutionFeedback);
      else await cancelStalledClaim(account, claimId, setResolutionFeedback);
      setResolutionFeedback("Protocol recovery action confirmed.");
      setRefresh((value) => value + 1);
      onClaimChanged?.();
    } catch (cause) {
      setResolutionError(errorText(cause));
      setResolutionFeedback("");
    } finally {
      setResolutionBusy(false);
    }
  }
  return <section className="claims-panel claim-detail" aria-label={`Claim ${claim.id} details`}>
    <div className="claims-panel-heading"><div><button className="text-button detail-back" type="button" onClick={onBack}>← Back to list</button><h2>Claim #{claim.id}</h2></div><button className="text-button" type="button" disabled={loading} onClick={() => setRefresh((value) => value + 1)}>Refresh</button></div>
    {error && <p className="notice warning" role="alert">{error}</p>}
    <div className="detail-hero"><div><span className="eyebrow">REQUESTED PAYOUT</span><strong>{formatAmount(claim.amount, tokenDecimals)} <small>{tokenSymbol}</small></strong></div><span className={`claim-status state-${claim.state.toLowerCase()}`}>{claimStatusLabel(claim)}</span></div>

    <dl className="detail-grid">
      <div><dt>Policy</dt><dd>#{claim.policyId}</dd></div>
      <div><dt>Submitted</dt><dd>{dateTime(claim.submittedAt)}</dd></div>
      <div><dt>Coverage limit</dt><dd>{formatAmount(claim.coverageLimit, tokenDecimals)} {tokenSymbol}</dd></div>
      <div><dt>{claim.state === "Paid" ? "Paid out" : claim.receipt.amount ? "Payout (offer or receipt, if less)" : claim.jury?.phase === "Tallied" ? "Jury's offer" : "Payout if approved in full"}</dt><dd>{formatAmount(claim.payoutAmount, tokenDecimals)} {tokenSymbol}{!claim.receipt.amount && claim.state !== "Paid" && BigInt(claim.payoutAmount) < BigInt(claim.amount) && <small className="cap-note">Limited by the pool cap: one claim can take at most a set share of the pool. {formatAmount(claim.amount, tokenDecimals)} was asked.</small>}</dd></div>
      <div><dt>Claim bond</dt><dd>{bondText(claim, tokenDecimals, tokenSymbol)}</dd></div>
      {claim.offerDeadline && <div><dt>Claimant responds by</dt><dd>{dateTime(claim.offerDeadline)}</dd></div>}
      {claim.state === "Approved" && !claim.receipt.hash && <div><dt>Receipt due by</dt><dd>{dateTime(claim.receipt.deadline)}</dd></div>}
      {claim.receipt.amount && <div><dt>Receipt total</dt><dd>{formatAmount(claim.receipt.amount, tokenDecimals)} {tokenSymbol}</dd></div>}
      <div className="detail-wide"><dt>Evidence hash</dt><dd title={claim.evidenceHash}>{claim.evidenceHash}</dd></div>
      <div><dt>Evidence stored</dt><dd>{claim.evidence.available ? "Available to authorized wallets" : "Not found in backend"}</dd></div>
      <div><dt>Your role</dt><dd>{claim.claimant.toLowerCase() === account.toLowerCase() ? "Claimant" : currentJuror ? "Selected juror" : "Observer"}</dd></div>
    </dl>

    <OfferPanel claim={claim} account={account} chainTimestamp={chainTimestamp} tokenDecimals={tokenDecimals} tokenSymbol={tokenSymbol} onAuthenticated={onAuthenticated} onChanged={() => { setRefresh((value) => value + 1); onClaimChanged?.(); }} />
    <ReceiptPanel key={`${account.toLowerCase()}:${claim.id}`} claim={claim} account={account} chainTimestamp={chainTimestamp} tokenDecimals={tokenDecimals} tokenSymbol={tokenSymbol} onAuthenticated={onAuthenticated} onChanged={() => { setRefresh((value) => value + 1); onClaimChanged?.(); }} />
    {claim.receipt.hash && <>
      <ReceiptCheck check={claim.receiptCheck} />
      <EvidenceViewer account={account} claim={claim} source="receipt" tokenDecimals={tokenDecimals} tokenSymbol={tokenSymbol} onAuthenticated={onAuthenticated} />
    </>}

    <div className="detail-section-heading"><div><span className="eyebrow">{isClaimant ? "YOUR EVIDENCE" : "SAME DEVICE?"}</span><h3>Signup photos and claim photos</h3></div></div>
    <p className="muted">{isClaimant
      ? "This is what your jurors see: the photos you took at signup next to the ones you sent with this claim, and the checks below."
      : "Check that the claim photos show the device registered at signup (same model, colour and marks), that the damage is real, and that the first claim photo shows its capture code."}</p>
    <DeviceCheck check={claim.deviceCheck} />
    <div className="evidence-compare">
      <EvidenceViewer account={account} claim={claim} source="enrollment" onAuthenticated={onAuthenticated} />
      <EvidenceViewer account={account} claim={claim} onAuthenticated={onAuthenticated} onVerificationChange={setEvidenceVerified} />
    </div>
    <EarlierClaims account={account} claim={claim} tokenDecimals={tokenDecimals} tokenSymbol={tokenSymbol} onAuthenticated={onAuthenticated} />

    <div className="detail-section-heading"><div><span className="eyebrow">COMMUNITY REVIEW</span><h3>Jury</h3></div>{jury && <span>{jury.commits} committed · {jury.approvals + jury.rejections} revealed</span>}</div>
    {!jury ? <p className="muted">A jury has not been requested for this claim.</p> : <>
      <DemoRandomnessNote />
      <dl className="detail-grid compact"><div><dt>Phase</dt><dd>{jury.phase}</dd></div><div><dt>Outcome</dt><dd>{outcomeCopy(jury.outcomeReason)}</dd></div><div><dt>Revealed</dt><dd>{jury.approvals + jury.rejections} of {jury.jurors.length} (quorum {jury.quorum})</dd></div><div><dt>Vote tally</dt><dd>{jury.revealOpen || jury.phase === "Tallied" ? `${jury.approvals} would pay · ${jury.rejections} reject` : "Sealed until reveal"}</dd></div><div><dt>Commit deadline</dt><dd>{dateTime(jury.commitDeadline)}</dd></div><div><dt>Reveal deadline</dt><dd>{dateTime(jury.revealDeadline)}</dd></div>{jury.cancelAvailableAt && <div className="detail-wide"><dt>Randomness timeout</dt><dd>{dateTime(jury.cancelAvailableAt)}</dd></div>}</dl>
      {chainTimeError && <p className="notice warning">Could not synchronize blockchain time: {chainTimeError}</p>}
      <div className="juror-list">{jury.jurors.map((juror, index) => <div className={juror.address.toLowerCase() === account.toLowerCase() ? "juror-row current" : "juror-row"} key={juror.address}><span><b>{jurorLabel(index).slice(-1)}</b><span className="juror-name">{jurorLabel(index)}</span>{juror.address.toLowerCase() === account.toLowerCase() && <small>You</small>}</span><span>{juror.revealed ? (juror.amount === "0" ? "Rejects" : `Pays ${formatAmount(juror.amount ?? "0", tokenDecimals)}`) : juror.committed ? "Sealed" : "Waiting"}{juror.reward && juror.reward !== "0" && <small className="juror-reward">+{formatAmount(juror.reward, tokenDecimals)} fee</small>}{juror.penalty && juror.penalty !== "0" && <small className="juror-penalty">−{formatAmount(juror.penalty, tokenDecimals)} no-show</small>}</span></div>)}</div>
      {enableJurorActions && <JuryVotePanel claim={claim} account={account} chainTimestamp={chainTimestamp} evidenceVerified={evidenceVerified} tokenDecimals={tokenDecimals} tokenSymbol={tokenSymbol} onAuthenticated={onAuthenticated} onChanged={() => { setRefresh((value) => value + 1); onClaimChanged?.(); }} />}
      {claim.state !== "Offered" && <JuryReasoning claim={claim} account={account} tokenDecimals={tokenDecimals} tokenSymbol={tokenSymbol} onAuthenticated={onAuthenticated} />}
    </>}
    {(canFinalize || canExecutePayout || canCancelStalled) && <section className="recovery-panel"><span className="eyebrow">PERMISSIONLESS RECOVERY</span><h3>Keeper fallback</h3><p>Anyone may submit this transaction if the automatic keeper has not moved the claim forward.</p>{canFinalize && <button className="primary" type="button" disabled={resolutionBusy} onClick={() => void resolve("finalize")}>Finalize jury result</button>}{canExecutePayout && <button className="primary" type="button" disabled={resolutionBusy} onClick={() => void resolve("payout")}>Execute approved payout</button>}{canCancelStalled && <button className="danger-button" type="button" disabled={resolutionBusy} onClick={() => void resolve("cancel")}>Cancel stalled claim</button>}{resolutionFeedback && <p className="notice" role="status">{resolutionFeedback}</p>}{resolutionError && <p className="notice warning" role="alert">{resolutionError}</p>}</section>}
  </section>;
}
