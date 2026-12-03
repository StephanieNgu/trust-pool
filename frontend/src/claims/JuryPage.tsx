import { useEffect, useRef, useState } from "react";
import { getClaimsForJuror, type ClaimView, type DashboardOverview } from "../api";
import { JuryDuty } from "../member/JuryDuty";
import { ClaimDetail } from "./ClaimDetail";
import { CLAIM_FILTERS, claimStatusLabel, type ClaimFilter, matchesClaimFilter, dateTime, formatAmount } from "./presentation";

interface JuryPageProps {
  account: string | null;
  ready: boolean;
  overview: DashboardOverview | null;
  onAuthenticated(): void;
  onStakeChanged(): void;
  /** A claim to open, e.g. from a notification; a new nonce reopens the same claim. */
  focusClaim?: { id: string; nonce: number } | null;
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : "Could not load the jury queue.";
}

function jurorTask(claim: ClaimView, account: string) {
  const jury = claim.jury;
  const juror = jury?.jurors.find((item) => item.address.toLowerCase() === account.toLowerCase());
  if (!jury || !juror) return "Unavailable";
  if (claim.state !== "Voting") return "Review complete";
  // revealOpen with no commitment means the commit window has closed: this juror missed the vote.
  if (!juror.committed && jury.revealOpen) return "Vote missed";
  if (!juror.committed) return "Commit required";
  if (!juror.revealed && jury.canTally) return "Reveal missed";
  if (!juror.revealed && jury.revealOpen) return "Reveal required";
  if (!juror.revealed) return "Waiting for reveal";
  return "Vote revealed";
}

/** When the juror's next step is due, for the queue card; null when nothing is due. */
function jurorDeadline(claim: ClaimView, account: string): string | null {
  const jury = claim.jury;
  const juror = jury?.jurors.find((item) => item.address.toLowerCase() === account.toLowerCase());
  if (!jury || !juror || claim.state !== "Voting") return null;
  if ((!juror.committed && jury.revealOpen) || (!juror.revealed && jury.canTally)) return "Not counted. The no-show penalty is taken from your stake when the claim is tallied.";
  if (!juror.committed && jury.commitDeadline) return `Vote by ${dateTime(jury.commitDeadline)}`;
  if (!juror.revealed && jury.revealDeadline) return `${jury.revealOpen ? "Reveal" : "Reveals close"} by ${dateTime(jury.revealDeadline)}`;
  return null;
}

export function JuryPage({ account, ready, overview, focusClaim, onAuthenticated, onStakeChanged }: JuryPageProps) {
  const [claims, setClaims] = useState<ClaimView[]>([]);
  const [selectedClaimId, setSelectedClaimId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [stateFilter, setStateFilter] = useState<ClaimFilter>("All");
  const loadInFlight = useRef(false);

  useEffect(() => {
    setClaims([]);
    setSelectedClaimId(null);
    setError("");
  }, [account]);

  useEffect(() => {
    if (focusClaim) setSelectedClaimId(focusClaim.id);
  }, [focusClaim]);

  useEffect(() => {
    let active = true;
    setError("");
    if (!account || !ready) return () => { active = false; };
    setLoading(true);
    loadInFlight.current = true;
    void getClaimsForJuror(account)
      .then((items) => { if (active) setClaims(items.filter((claim) => matchesClaimFilter(claim.state, stateFilter))); })
      .catch((cause) => { if (active) setError(errorText(cause)); })
      .finally(() => { loadInFlight.current = false; if (active) setLoading(false); });
    return () => { active = false; };
  }, [account, ready, refresh, stateFilter]);

  useEffect(() => {
    if (!account || !ready) return;
    const timer = window.setInterval(() => {
      // Refresh only once the last load is done (see ClaimDetail): on a slow RPC a new request would
      // discard the one still running.
      // A hidden tab skips the refresh and catches up on the first tick after it is shown again.
      if (document.hidden) return;
      if (!loadInFlight.current) setRefresh((value) => value + 1);
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [account, ready]);

  if (selectedClaimId && account) {
    return <div className="jury-detail-layout"><ClaimDetail claimId={selectedClaimId} account={account} tokenDecimals={overview?.tokenDecimals ?? 6} tokenSymbol={overview?.tokenSymbol ?? "mUSDC"} enableJurorActions onAuthenticated={onAuthenticated} onClaimChanged={() => setRefresh((value) => value + 1)} onBack={() => setSelectedClaimId(null)} /></div>;
  }

  const activeTasks = account ? claims.filter((claim) => jurorTask(claim, account).includes("required")).length : 0;
  return <section className="claims-panel jury-panel" aria-label="Jury queue">
    <div className="claims-panel-heading"><div><span className="eyebrow">YOUR ASSIGNMENTS</span><h2>Claims you were picked for</h2></div><div className="claims-panel-actions"><label htmlFor="jury-state-filter">Status</label><select id="jury-state-filter" value={stateFilter} disabled={!ready || loading} onChange={(event) => setStateFilter(event.target.value as ClaimFilter)}>{CLAIM_FILTERS.map((filter) => <option key={filter.value} value={filter.value}>{filter.label}</option>)}</select><button className="text-button" type="button" disabled={!ready || loading} onClick={() => setRefresh((value) => value + 1)}>Refresh</button></div></div>
    <JuryDuty account={account} ready={ready} overview={overview} onChanged={onStakeChanged} />
    <div className="jury-summary"><div><strong>{claims.length}</strong><span>Total assignments</span></div><div><strong>{activeTasks}</strong><span>Actions required</span></div></div>
    {error && <p className="notice warning" role="alert">{error}</p>}
    {loading && <p className="muted" role="status">Loading jury assignments from the backend…</p>}
    {!loading && claims.length === 0 && <div className="empty-claims"><strong>{stateFilter === "All" ? "No jury assignments" : `No ${stateFilter.toLowerCase()} assignments`}</strong><p>{stateFilter === "All" ? "When the protocol selects this wallet, the claim will appear here." : "Choose another status to view the rest of your jury history."}</p></div>}
    <div className="jury-queue">{account && claims.map((claim) => {
      const task = jurorTask(claim, account);
      return <article className="jury-card" key={claim.id}>
        <div className="claim-item-heading"><div><span>CLAIM #{claim.id}</span><h3>{formatAmount(claim.amount, overview?.tokenDecimals ?? 6)} {overview?.tokenSymbol ?? "mUSDC"}</h3></div><span className={`claim-status state-${claim.state.toLowerCase()}`}>{claimStatusLabel(claim)}</span></div>
        <p>Submitted {dateTime(claim.submittedAt)}</p>
        <div className={task.includes("required") ? "jury-action required" : "jury-action"}>{task}</div>
        {jurorDeadline(claim, account) && <p className="jury-deadline">{jurorDeadline(claim, account)}</p>}
        <button className="text-button claim-detail-link" type="button" onClick={() => setSelectedClaimId(claim.id)}>Review claim →</button>
      </article>;
    })}</div>
  </section>;
}
