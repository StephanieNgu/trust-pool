import { parseUnits } from "ethers";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ALLOWED_EVIDENCE_TYPES,
  MAX_AMOUNT_REASON_LENGTH,
  getClaimsForMember,
  uploadEvidence,
  type CaptureCode,
  type ClaimView,
  type DashboardOverview,
} from "../api";
import { CaptureCodePanel, PhotoSlot } from "../capture/CapturePanel";
import { submitClaim } from "../contracts/claims";
import { hasDeviceKey, signWithDeviceKey } from "../member/deviceKey";
import { claimBond } from "./bond";
import { ClaimDetail } from "./ClaimDetail";
import { CLAIM_FILTERS, claimStatusLabel, type ClaimFilter, matchesClaimFilter, dateTime, shortHash, formatAmount } from "./presentation";
import { contractErrorMessage } from "../contracts/errors";
import { COVERED_EVENTS, coveredEvent } from "./coverageTerms";
import { emptyClaimDraft, type ClaimDraft } from "./claimDraft";
import { appendEvidenceFiles, validateEvidenceFile } from "../evidence/fileSelection";

interface ClaimsPageProps {
  account: string | null;
  ready: boolean;
  overview: DashboardOverview | null;
  draft: ClaimDraft;
  onDraftChange(draft: ClaimDraft): void;
  onAuthenticated(): void;
  onSubmitted(): void;
  /** Opens the policy terms page. */
  onOpenTerms?(): void;
  /** A claim to open, e.g. from a notification; a new nonce reopens the same claim. */
  focusClaim?: { id: string; nonce: number } | null;
}

function message(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && (error.code === "ACTION_REJECTED" || error.code === 4001)) {
    return "Request cancelled in your wallet. You can try again.";
  }
  const reverted = contractErrorMessage(error);
  if (reverted) return reverted;
  if (error && typeof error === "object" && "shortMessage" in error) return String(error.shortMessage);
  return error instanceof Error ? error.message : "Something went wrong. Please try again.";
}

function fileSize(bytes: number) {
  return bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The bond for the amount typed, formatted, or null while the amount is not a valid number. */
function bondPreview(amount: string, overview: DashboardOverview | null): string | null {
  if (!overview || !amount) return null;
  try {
    const units = parseUnits(amount, overview.tokenDecimals);
    if (units <= 0n) return null;
    return formatAmount(claimBond(units, overview.claimBondBps, parseUnits(overview.minClaimBond, overview.tokenDecimals)), overview.tokenDecimals);
  } catch {
    return null;
  }
}

export function ClaimsPage({ account, ready, overview, draft, onDraftChange, focusClaim, onAuthenticated, onSubmitted, onOpenTerms }: ClaimsPageProps) {
  const { amount, description, files, captureCode, capturePhoto, deviceId, amountReason, claimEvent } = draft;
  const updateDraft = (update: Partial<ClaimDraft>) => onDraftChange({ ...draft, ...update });
  const [onInsuredDevice, setOnInsuredDevice] = useState(false);

  useEffect(() => {
    let active = true;
    setOnInsuredDevice(false);
    if (account) void hasDeviceKey(account).then((has) => { if (active) setOnInsuredDevice(has); });
    return () => { active = false; };
  }, [account]);
  const [claims, setClaims] = useState<ClaimView[]>([]);
  const [loadingClaims, setLoadingClaims] = useState(false);
  const claimsInFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  const [fileError, setFileError] = useState("");
  const [claimsError, setClaimsError] = useState("");
  const [claimRefresh, setClaimRefresh] = useState(0);
  const [selectedClaimId, setSelectedClaimId] = useState<string | null>(null);
  const [stateFilter, setStateFilter] = useState<ClaimFilter>("All");
  const fileInput = useRef<HTMLInputElement>(null);
  const cameraInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (focusClaim) setSelectedClaimId(focusClaim.id);
  }, [focusClaim]);

  // With a claim open, start on it rather than on the list, unless the member went back to the list.
  const userClosedDetail = useRef(false);
  const openClaimId = overview?.openClaimId ?? null;
  useEffect(() => {
    if (openClaimId && !userClosedDetail.current) setSelectedClaimId((current) => current ?? openClaimId);
  }, [openClaimId]);

  useEffect(() => {
    let active = true;
    setClaimsError("");
    if (!account || !ready) return () => { active = false; };
    setLoadingClaims(true);
    claimsInFlight.current = true;
    void getClaimsForMember(account)
      .then((items) => { if (active) setClaims(items.filter((claim) => matchesClaimFilter(claim.state, stateFilter))); })
      .catch((cause) => { if (active) setClaimsError(message(cause)); })
      .finally(() => { claimsInFlight.current = false; if (active) setLoadingClaims(false); });
    return () => { active = false; };
  }, [account, ready, claimRefresh, stateFilter]);

  useEffect(() => {
    if (!account || !ready) return;
    const timer = window.setInterval(() => {
      // Refresh only once the last load is done (see ClaimDetail): on a slow RPC a new request would
      // discard the one still running.
      // A hidden tab skips the refresh and catches up on the first tick after it is shown again.
      if (document.hidden) return;
      if (!claimsInFlight.current) setClaimRefresh((value) => value + 1);
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [account, ready]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!account || !overview || !ready) return;
    if (!overview.active) { setError("Buy device coverage before submitting a claim."); return; }
    if (!overview.pastWaitingPeriod) { setError("Your policy waiting period has not ended yet."); return; }
    if (overview.openClaimId) { setError(`Policy already has open claim #${overview.openClaimId}.`); return; }
    if (overview.jurorsAvailable < overview.jurySize) { setError(`A jury needs ${overview.jurySize} other members with active coverage and a juror stake; only ${overview.jurorsAvailable} are available right now.`); return; }
    if (!claimEvent) { setError("Choose what happened to the device."); return; }
    if (!amountReason.trim()) { setError("Explain how you arrived at the amount, so jurors can judge it."); return; }
    if (!captureCode || Math.floor(Date.now() / 1_000) > captureCode.expiresAt) { setError("Get a current capture code and retake the required photo."); return; }
    if (!capturePhoto) { setError("Take a fresh evidence photo with the capture code visible."); return; }
    try {
      const requested = parseUnits(amount, overview.tokenDecimals);
      const coverage = parseUnits(overview.remainingCoverage, overview.tokenDecimals);
      if (requested <= 0n || requested > coverage) {
        setError(coverage === 0n
          ? "This device's coverage is used up by earlier payouts, so no new claim can be paid."
          : `Enter an amount between 0 and ${overview.remainingCoverage} ${overview.tokenSymbol}, the coverage left on this device.`);
        return;
      }
    } catch {
      setError(`Enter a valid amount with no more than ${overview.tokenDecimals} decimal places.`);
      return;
    }

    setBusy(true);
    setError("");
    setFeedback("Preparing evidence for secure upload…");
    try {
      // Filing from the insured device: sign the capture code with the key made at signup, if any.
      const deviceSignature = (await signWithDeviceKey(account, captureCode.code)) ?? undefined;
      const evidence = await uploadEvidence(account, description.trim(), [capturePhoto, ...files], captureCode.code, deviceId, amountReason, deviceSignature, claimEvent);
      onAuthenticated();
      setFeedback(`Evidence uploaded (${shortHash(evidence.evidenceHash)}).`);
      await submitClaim(account, amount, overview.tokenDecimals, evidence.evidenceHash, setFeedback);
      setFeedback("Claim submitted successfully. The keeper will select a jury next.");
      onDraftChange(emptyClaimDraft());
      setFileError("");
      if (fileInput.current) fileInput.current.value = "";
      if (cameraInput.current) cameraInput.current.value = "";
      setClaimRefresh((value) => value + 1);
      onSubmitted();
    } catch (cause) {
      setError(message(cause));
      // The code is used up once the upload succeeds or expires; ask for a new one if it was rejected.
      if (cause instanceof Error && /capture code/i.test(cause.message)) updateCaptureCode(null);
    } finally {
      setBusy(false);
    }
  }

  function updateCaptureCode(next: CaptureCode | null) {
    const changed = captureCode?.code !== next?.code;
    if (!changed) { updateDraft({ captureCode: next }); return; }
    updateDraft({ captureCode: next, capturePhoto: null, files: [] });
    setFileError("");
    if (fileInput.current) fileInput.current.value = "";
    if (cameraInput.current) cameraInput.current.value = "";
  }

  async function addFiles(picked: File[]) {
    if (!picked.length) return;
    setFileError("");
    try {
      const existing = capturePhoto ? [capturePhoto, ...files] : files;
      const combined = await appendEvidenceFiles(existing, picked);
      updateDraft({ files: combined.slice(capturePhoto ? 1 : 0) });
    } catch (cause) {
      setFileError(message(cause));
    }
  }

  async function changeCapturePhoto(file: File | null) {
    setFileError("");
    if (!file) { updateDraft({ capturePhoto: null }); return; }
    try {
      await validateEvidenceFile(file, files);
      updateDraft({ capturePhoto: file });
    } catch (cause) {
      setFileError(message(cause));
    }
  }

  const bond = bondPreview(amount, overview);
  const selectedEvent = coveredEvent(claimEvent);
  const capturePhotoHint = claimEvent === "theft"
    ? "Photograph the police report, reference number or other theft evidence with the current capture code visible."
    : "Show the device, the damage or fault, and the current capture code in the same photo.";
  const tooFewJurors = overview ? overview.jurorsAvailable < overview.jurySize : false;
  const capBelowAsk = (() => {
    if (!overview || !amount) return false;
    try { return parseUnits(amount, overview.tokenDecimals) > parseUnits(overview.cap, overview.tokenDecimals); } catch { return false; }
  })();
  const canSubmit = Boolean(
    ready && overview?.active && overview.pastWaitingPeriod && !overview.openClaimId && !tooFewJurors && claimEvent && amount && amountReason.trim() && capturePhoto && captureCode && Math.floor(Date.now() / 1_000) <= captureCode.expiresAt,
  );
  const draftStarted = Boolean(amount || description || deviceId || amountReason || claimEvent || capturePhoto || files.length);
  const accepted = ALLOWED_EVIDENCE_TYPES.join(",");

  if (selectedClaimId && account) {
    // A claim gets the whole page: its offer, receipt and evidence are what matter while it is open.
    return <div className="claim-detail-layout"><ClaimDetail claimId={selectedClaimId} account={account} tokenDecimals={overview?.tokenDecimals ?? 6} tokenSymbol={overview?.tokenSymbol ?? "mUSDC"} onAuthenticated={onAuthenticated} onClaimChanged={() => setClaimRefresh((value) => value + 1)} onBack={() => { userClosedDetail.current = true; setSelectedClaimId(null); }} /></div>;
  }

  const claimList = <section className="claims-panel" aria-label="My claims">
      <div className="claims-panel-heading"><div><span className="eyebrow">ON-CHAIN HISTORY</span><h2>My claims</h2></div><div className="claims-panel-actions"><label htmlFor="claim-state-filter">Status</label><select id="claim-state-filter" value={stateFilter} disabled={!ready || loadingClaims} onChange={(event) => setStateFilter(event.target.value as ClaimFilter)}>{CLAIM_FILTERS.map((filter) => <option key={filter.value} value={filter.value}>{filter.label}</option>)}</select><button className="text-button" type="button" disabled={!ready || loadingClaims} onClick={() => setClaimRefresh((value) => value + 1)}>Refresh</button></div></div>
      {claimsError && <p className="notice warning" role="alert">{claimsError}</p>}
      {loadingClaims && <p className="muted" role="status">Loading claims from the backend…</p>}
      {!loadingClaims && claims.length === 0 && <div className="empty-claims"><strong>{stateFilter === "All" ? "No claims yet" : `No ${stateFilter.toLowerCase()} claims`}</strong><p>{stateFilter === "All" ? "Your submitted claims and their jury status will appear here." : "Choose another status to view the rest of your claim history."}</p></div>}
      <div className="claim-list">{claims.map((claim) => <article className="claim-item" key={claim.id}>
        <div className="claim-item-heading"><div><span>CLAIM #{claim.id}</span><h3>{formatAmount(claim.amount, overview?.tokenDecimals ?? 6)} {overview?.tokenSymbol ?? "mUSDC"}</h3></div><span className={`claim-status state-${claim.state.toLowerCase()}`}>{claimStatusLabel(claim)}</span></div>
        <dl><div><dt>Submitted</dt><dd>{dateTime(claim.submittedAt)}</dd></div><div><dt>Evidence</dt><dd title={claim.evidenceHash}>{shortHash(claim.evidenceHash)}</dd></div>{claim.state === "Offered" || claim.state === "Approved" || claim.state === "Paid" ? <div><dt>{claim.state === "Offered" ? "Jury's offer" : "Payout"}</dt><dd>{formatAmount(claim.payoutAmount, overview?.tokenDecimals ?? 6)} {overview?.tokenSymbol ?? "mUSDC"}</dd></div> : null}{claim.jury && <div><dt>Jury progress</dt><dd>{claim.jury.commits} committed · {claim.jury.approvals + claim.jury.rejections} revealed</dd></div>}</dl>
        {claim.state === "Offered" && <p className="notice">The jury made an offer. Open the claim to accept it or withdraw.</p>}
        <button className="text-button claim-detail-link" type="button" onClick={() => setSelectedClaimId(claim.id)}>{claim.state === "Offered" ? "Review offer →" : "View details →"}</button>
      </article>)}</div>
    </section>;

  // The form only shows when this wallet can file; otherwise say why, and give the list the page.
  const blocked = !overview?.active
    ? { title: "You need active coverage to file a claim", body: "Get device coverage first. Claims open once its waiting period ends." }
    : !overview.pastWaitingPeriod
      ? { title: "Your coverage is in its waiting period", body: `You can file claims from ${overview.claimEligibleAt ? new Date(overview.claimEligibleAt * 1000).toLocaleString() : "the end of the waiting period"}.` }
      : overview.openClaimId
        ? { title: `Claim #${overview.openClaimId} is open`, body: "A policy has one claim at a time. You can file another once this one is decided." }
        : null;
  if (blocked) {
    return <div className="claims-layout single">
      <section className="claim-blocked" aria-label="Filing a claim">
        <div><span className="eyebrow">SUBMIT A CLAIM</span><h2>{blocked.title}</h2><p className="muted">{blocked.body}</p></div>
        {overview?.openClaimId && <button className="primary" type="button" onClick={() => setSelectedClaimId(overview.openClaimId)}>Open claim #{overview.openClaimId}</button>}
      </section>
      {claimList}
    </div>;
  }

  return <div className="claims-layout">
    <form className="purchase-card claim-form" onSubmit={(event) => void submit(event)}>
      <span className="eyebrow">SUBMIT A CLAIM</span>
      <h2>Tell the pool what happened.</h2>
      <p className="muted">Your evidence is encrypted by the backend. Only you and selected jurors can access it.</p>
      {draftStarted && <p className="notice">Draft text is saved for this wallet in this tab. Selected files stay while you use the app, but refreshing or closing the tab requires selecting them again.</p>}

      {overview?.active && overview.pastWaitingPeriod && !overview.openClaimId && tooFewJurors && <p className="notice warning">Claims are paused: a jury needs {overview.jurySize} other members with active coverage and a juror stake, and only {overview.jurorsAvailable} {overview.jurorsAvailable === 1 ? "is" : "are"} available right now.</p>}

      <label htmlFor="claim-event">What happened to the device?</label>
      <select id="claim-event" className="claim-event-select" value={claimEvent} onChange={(event) => updateDraft({ claimEvent: event.target.value as ClaimDraft["claimEvent"] })} required disabled={busy}>
        <option value="">Choose a covered event…</option>
        {COVERED_EVENTS.map((covered) => <option key={covered.id} value={covered.id}>{covered.label}</option>)}
      </select>
      <small>{selectedEvent ? <>{selectedEvent.covers} <strong>Include:</strong> {selectedEvent.evidence}</> : "Loss, wear and tear, and deliberate damage aren't covered."} {onOpenTerms && <button className="text-button inline-link" type="button" onClick={onOpenTerms}>What's covered?</button>}</small>

      <label htmlFor="claim-amount">Requested payout</label>
      <div className="amount-input"><input id="claim-amount" type="number" min="0.000001" step="0.000001" max={overview?.remainingCoverage} value={amount} onChange={(event) => updateDraft({ amount: event.target.value })} placeholder="0.00" required disabled={busy} /><span>{overview?.tokenSymbol ?? "mUSDC"}</span></div>
      <small>Maximum: {overview?.active ? `${Number(overview.remainingCoverage).toLocaleString()} ${overview.tokenSymbol}` : "—"}{overview?.active && Number(overview.paidOnDevice) > 0 ? ` (${Number(overview.coverage).toLocaleString()} cover, ${Number(overview.paidOnDevice).toLocaleString()} already paid on this device)` : ""}</small>
      {overview?.active && capBelowAsk && <p className="notice warning">The pool can pay at most {Number(overview.cap).toLocaleString("en-US", { maximumFractionDigits: 2 })} {overview.tokenSymbol} on one claim right now ({overview.maxPayoutBps / 100}% of its balance). Jurors can agree to more, but the payout stops at the cap when they decide.</p>}
      {overview && <p className="claim-bond-note">
        <strong>Claim bond: {bond ?? `${overview.claimBondBps / 100}% of your claim, at least ${Number(overview.minClaimBond).toLocaleString()}`} {overview.tokenSymbol}</strong>
        You get it back when the jury decides, less the share of your ask they cut. Paid in full, you get it all back; paid half, half; rejected, none.
      </p>}

      <label htmlFor="claim-amount-reason">How did you arrive at this amount?</label>
      <textarea id="claim-amount-reason" value={amountReason} onChange={(event) => updateDraft({ amountReason: event.target.value })} placeholder="e.g. The repair shop quoted 280 for a new screen. Add the quote below if you have one." maxLength={MAX_AMOUNT_REASON_LENGTH} rows={3} required disabled={busy} />
      <small>Jurors vote how much to pay, from nothing up to what you ask. A repair quote or price for a replacement helps them agree with your amount.</small>

      <label htmlFor="claim-description">Tell jurors what happened</label>
      <textarea id="claim-description" value={description} onChange={(event) => updateDraft({ description: event.target.value })} placeholder="Describe the damage, loss, and when it occurred." maxLength={2000} rows={5} disabled={busy} />
      <small>{description.length}/2,000 characters</small>

      <label htmlFor="claim-device-id">IMEI or serial number <span className="muted">(optional)</span></label>
      <input id="claim-device-id" value={deviceId} placeholder="As shown on the device or its label" maxLength={64} disabled={busy} onChange={(event) => updateDraft({ deviceId: event.target.value })} />
      <small>Checked against the device you registered. If it no longer turns on, photograph its serial label or SIM tray instead.</small>

      <label>Fresh evidence photo</label>
      <CaptureCodePanel account={account} code={captureCode} disabled={busy || !ready} onCode={updateCaptureCode} onAuthenticated={onAuthenticated} />
      {onInsuredDevice && <small className="device-proof-note">✓ This browser holds the key made when you signed up, so jurors will see this claim was filed from the insured device.</small>}
      {captureCode && <>
        <PhotoSlot key={captureCode.code} id="claim-capture-photo" label="Required photo with capture code" hint={capturePhotoHint} file={capturePhoto} disabled={busy} onChange={(file) => void changeCapturePhoto(file)} />
        <small>Jurors compare this required photo with the photos you took at signup. You can add more damage photos or documents below.</small>
        <div className="capture-buttons">
          <button className="text-button" type="button" disabled={busy} onClick={() => cameraInput.current?.click()}>Add another damage photo</button>
          <button className="text-button" type="button" disabled={busy} onClick={() => fileInput.current?.click()}>Add a repair quote or receipt</button>
        </div>
        <input ref={cameraInput} className="visually-hidden" type="file" accept="image/jpeg,image/png,image/webp,image/heic" capture="environment" disabled={busy} onChange={(event) => { const picked = Array.from(event.target.files ?? []); event.target.value = ""; void addFiles(picked); }} />
        <input ref={fileInput} id="claim-files" className="visually-hidden" type="file" accept={accepted} multiple disabled={busy} onChange={(event) => { const picked = Array.from(event.target.files ?? []); event.target.value = ""; void addFiles(picked); }} />
        <small>The required photo plus up to 9 additional JPEG, PNG, WebP, GIF, HEIC or PDF files. Maximum 5 MB each.</small>
      </>}
      {files.length > 0 && <ul className="file-list">{files.map((file, index) => <li key={`${file.name}-${file.lastModified}-${index}`}><span><strong>{file.name}</strong><small>{fileSize(file.size)}</small></span><button type="button" disabled={busy} onClick={() => { setFileError(""); updateDraft({ files: files.filter((_, i) => i !== index) }); }}>Remove</button></li>)}</ul>}
      {fileError && <p className="notice warning" role="alert">{fileError}</p>}

      <button className="primary full" type="submit" disabled={!canSubmit || busy}>{busy ? "Submitting claim…" : "Upload evidence & submit claim"}</button>
      {feedback && <p className="notice" role="status">{feedback}</p>}
      {error && <p className="notice warning" role="alert">{error}</p>}
    </form>
    {claimList}
  </div>;
}
