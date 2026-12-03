import { join } from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { isAddress, type Provider } from "ethers";
import { CLAIM_STATES, type ClaimState } from "./abis";
import { AUTH_HEADERS, AUTH_MAX_AGE_SECONDS, AuthError, authMessage, authenticate } from "./auth";
import { AccountStore, ProfileError } from "./accounts";
import { CaptureChallenges, CaptureError } from "./capture";
import type { Deployment, ProtocolContracts } from "./chain";
import {
  deviceIdHash,
  encodeBundle,
  sameDevice,
  verifyDeviceSignature,
  EvidenceError,
  LocalEvidenceStore,
  MAX_FILE_BYTES,
  MAX_FILES,
} from "./evidence";
import type { Keeper } from "./keeper";
import { getMemberHistory, LogIndex } from "./history";
import { buildNotifications } from "./notifications";
import { earlierClaimIdsOnDevice, getClaimView, getMemberView, getPoolView, getPremiumView, listClaims, type ClaimView } from "./protocol";

export interface AppDeps {
  deployment: Deployment;
  provider: Provider;
  /** Read-only contract instances. Users sign their own transactions in their wallet. */
  contracts: ProtocolContracts;
  evidence: LocalEvidenceStore;
  /** One-time photo capture codes; a fresh in-memory set by default. */
  captures?: CaptureChallenges;
  keeper?: Keeper | null;
  /** Value for Access-Control-Allow-Origin; omit to disable CORS headers. */
  corsOrigin?: string;
  /** Sign-in sessions and member profiles; in memory by default. */
  accounts?: AccountStore;
  /** Most blocks one eth_getLogs call may cover (free RPC tiers cap it); unlimited by default. */
  logBlockRange?: number | null;
  /**
   * Where the account history reads its logs (eth_getLogs and block times), if not `provider`. Lets a
   * free RPC with a wider eth_getLogs range carry the history while the main RPC answers everything else.
   */
  logsProvider?: Provider;
  /**
   * Read the event history in the background at startup and then every this many ms, so the first
   * history request after a (re)start doesn't wait for it. With a small LOG_BLOCK_RANGE on a public
   * RPC, catching up from the deploy block can take minutes. Omit to read on demand only.
   */
  warmLogsEveryMs?: number | null;
  /** The built web app (dist/frontend) to serve next to the API, so one host serves both. Omit in development. */
  staticDir?: string | null;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function parseAddress(value: unknown, name: string): string {
  if (typeof value !== "string" || !isAddress(value)) throw new HttpError(400, `${name} must be an address.`);
  return value;
}

function parseClaimId(value: unknown): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(400, "Claim id must be a positive integer.");
  return id;
}

function parseHash(value: unknown): string {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new HttpError(400, "Evidence hash must be 0x followed by 64 hex characters.");
  }
  return value.toLowerCase();
}

export function createApp(deps: AppDeps) {
  const { deployment, provider, contracts, evidence, keeper } = deps;
  const captures = deps.captures ?? new CaptureChallenges();
  const accounts = deps.accounts ?? new AccountStore();
  const logs = new LogIndex(deps.logsProvider ?? provider, deployment.addresses, { fromBlock: deployment.startBlock, maxRange: deps.logBlockRange });
  if (deps.warmLogsEveryMs) {
    let first = true;
    const warm = () => {
      const started = Date.now();
      logs.sync().then(
        (all) => {
          if (first) console.log(`[history] indexed ${all.length} events in ${Math.round((Date.now() - started) / 1000)} s`);
          first = false;
        },
        (err: unknown) => console.warn(`[history] could not read events: ${err instanceof Error ? err.message : err}`),
      );
    };
    warm();
    setInterval(warm, deps.warmLogsEveryMs).unref();
  }
  const app = express();
  app.disable("x-powered-by");

  if (deps.corsOrigin) {
    const origin = deps.corsOrigin;
    app.use((req, res, next) => {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", ["Content-Type", "Authorization", ...Object.values(AUTH_HEADERS)].join(", "));
      if (req.method === "OPTIONS") {
        res.sendStatus(204);
        return;
      }
      next();
    });
  }

  // Base64 inflates files by a third; leave headroom for the JSON around them.
  const evidenceLimit = Math.ceil(MAX_FILES * MAX_FILE_BYTES * 1.4);
  app.use("/api/evidence", express.json({ limit: evidenceLimit }), (_req, res, next) => {
    // Evidence is per-wallet; never let a shared cache keep a copy.
    res.setHeader("Cache-Control", "private, no-store");
    next();
  });
  app.use(express.json({ limit: "100kb" }));

  // ---------------------------------------------------------------------------
  // Service and protocol info
  // ---------------------------------------------------------------------------

  /** A session token from `Authorization: Bearer …`, if the request carries one. */
  const bearer = (req: Request) => /^Bearer\s+(\S+)$/i.exec(req.get("authorization") ?? "")?.[1] ?? null;

  /**
   * The wallet behind this request, or a 401: either a session opened with POST /api/auth/session, or a
   * fresh signature in the x-trustpool headers (what opens a session, and what scripts can still use).
   */
  const wallet = async (req: Request): Promise<string> => {
    const token = bearer(req);
    if (token) {
      const session = await accounts.resolveSession(token);
      if (!session) throw new AuthError("Your sign-in has expired; sign in again.");
      return session.address;
    }
    return authenticate((name) => req.get(name), deployment.chainId);
  };

  /**
   * Evidence is private. It is served to whoever uploaded it, and to the jurors of a claim that one of
   * its uploaders filed with it, only while that claim is being voted on. That covers both the claim's
   * own photos and the enrollment photos of the policy it was filed on, which jurors compare against.
   * A claim filed by someone else who copied the hash from the chain grants nothing, so the hash being
   * public does not make the files public. A claim's receipt is also open to that claim's jurors, in
   * any state, so they can see what the payout went to. While voting, a claim's jurors can also open
   * the evidence of earlier claims on the same device, filed by whoever claimed then, so they can tell
   * whether the same damage is being claimed twice. Other members, past jurors and anonymous callers
   * get a 403.
   */
  async function requireEvidenceAccess(req: Request, evidenceHash: string): Promise<void> {
    const reader = (await wallet(req)).toLowerCase();
    if (!(await evidence.has(evidenceHash))) throw new HttpError(404, "Evidence not found.");
    const uploaders = await evidence.getUploaders(evidenceHash);
    if (uploaders.includes(reader)) return;
    const claims = await listClaims(contracts, { juror: reader });
    const isJuror = claims.some(
      (c) =>
        uploaders.includes(c.claimant.toLowerCase()) &&
        (c.receipt.hash?.toLowerCase() === evidenceHash ||
          (c.state === "Voting" &&
            (c.evidenceHash.toLowerCase() === evidenceHash || c.enrollmentHash?.toLowerCase() === evidenceHash))),
    );
    if (isJuror) return;
    const voting = claims.filter((c) => c.state === "Voting" && c.deviceIdHash);
    if (voting.length > 0) {
      const earlier = (await listClaims(contracts, { evidenceHash })).filter((e) => uploaders.includes(e.claimant.toLowerCase()));
      const seesHistory = voting.some((c) =>
        earlier.some((e) => e.deviceIdHash === c.deviceIdHash && Number(e.id) < Number(c.id)),
      );
      if (seesHistory) return;
    }
    throw new HttpError(
      403,
      "Only the claimant, and the claim's selected jurors while voting is open, can view this evidence.",
    );
  }

  app.get("/api/health", async (_req, res) => {
    const [network, blockNumber] = await Promise.all([provider.getNetwork(), provider.getBlockNumber()]);
    res.json({ ok: true, chainId: network.chainId.toString(), blockNumber, keeper: keeper?.status() ?? null });
  });

  app.get("/api/config", async (_req, res) => {
    const [symbol, decimals] = await Promise.all([contracts.token.symbol(), contracts.token.decimals()]);
    res.json({
      network: deployment.network,
      chainId: deployment.chainId,
      addresses: deployment.addresses,
      params: deployment.params,
      token: { symbol, decimals: Number(decimals) },
      claimStates: CLAIM_STATES.slice(1),
    });
  });

  app.get("/api/pool", async (_req, res) => {
    res.json(await getPoolView(contracts));
  });

  app.get("/api/members/:address", async (req, res) => {
    res.json(await getMemberView(contracts, parseAddress(req.params.address, "address")));
  });

  /**
   * Just the member's premium schedule: status, amount, due date and grace deadline. Light enough to
   * poll for reminders. `premium` is null for a wallet that never held a policy.
   */
  app.get("/api/members/:address/premium", async (req, res) => {
    res.json({ premium: await getPremiumView(contracts, parseAddress(req.params.address, "address")) });
  });

  /**
   * In-app notifications for a wallet: jury duty (picked, commit and reveal deadlines, outcome), its
   * own claims' status, and its policy. Built from public chain state, so no signature is needed.
   */
  /**
   * The member's account history from contract events, newest first: premiums, contributions, stakes,
   * bonds, payouts and juror fees. Public chain data, so no signature is needed.
   */
  app.get("/api/members/:address/history", async (req, res) => {
    const address = parseAddress(req.params.address, "address");
    res.json({ history: await getMemberHistory(deps.logsProvider ?? provider, deployment.addresses, address, logs) });
  });

  app.get("/api/members/:address/notifications", async (req, res) => {
    const address = parseAddress(req.params.address, "address");
    const me = address.toLowerCase();
    const [member, claims, block, symbol, decimals, commitPeriod, responsePeriod, receiptPeriod] = await Promise.all([
      getMemberView(contracts, address),
      listClaims(contracts),
      provider.getBlock("latest"),
      contracts.token.symbol() as Promise<string>,
      contracts.token.decimals(),
      contracts.jury.commitPeriod() as Promise<bigint>,
      contracts.claimManager.responsePeriod() as Promise<bigint>,
      contracts.claimManager.receiptPeriod() as Promise<bigint>,
    ]);
    const mine = claims.filter(
      (c) => c.claimant.toLowerCase() === me || (c.jury?.jurors.some((j) => j.address.toLowerCase() === me) ?? false),
    );
    const now = block?.timestamp ?? Math.floor(Date.now() / 1000);
    const notifications = buildNotifications({
      address,
      now,
      token: { symbol, decimals: Number(decimals) },
      claims: mine,
      policy: member.policy,
      juror: member.juror,
      commitPeriod: Number(commitPeriod),
      responsePeriod: Number(responsePeriod),
      receiptPeriod: Number(receiptPeriod),
    });
    res.json({ now, notifications });
  });

  // ---------------------------------------------------------------------------
  // Claims and juries
  // ---------------------------------------------------------------------------

  app.get("/api/claims", async (req, res) => {
    const { claimant, juror, state } = req.query;
    if (state !== undefined && !(CLAIM_STATES as readonly unknown[]).includes(state)) {
      throw new HttpError(400, `state must be one of ${CLAIM_STATES.slice(1).join(", ")}.`);
    }
    const claims = await listClaims(contracts, {
      claimant: claimant === undefined ? undefined : parseAddress(claimant, "claimant"),
      juror: juror === undefined ? undefined : parseAddress(juror, "juror"),
      state: state as ClaimState | undefined,
    });
    res.json({ claims });
  });

  /**
   * Automatic checks shown to jurors next to the photos. Only yes/no answers are public; the IMEIs
   * and serials themselves stay in the private bundles. null means there was nothing to compare.
   */
  async function checkDevice(claimant: string, claimHash: string, enrollmentHash: string | null) {
    const enrollment = enrollmentHash ? await evidence.getSummary(enrollmentHash) : null;
    const claim = (await evidence.has(claimHash)) ? await evidence.getSummary(claimHash) : null;
    const enrolled = enrollment?.device ?? null;
    let enrollmentMatchesPolicy: boolean | null = null;
    if (enrolled) {
      const policy = await contracts.registry.getPolicy(claimant);
      enrollmentMatchesPolicy = deviceIdHash(enrolled) === policy.deviceIdHash;
    }
    // Filed from the insured device: the claim's capture code is signed by the key made at signup.
    // null when signup was not done from the device, so there is nothing to check against.
    let filedFromDevice: boolean | null = null;
    if (enrollment?.deviceKey && claim) {
      filedFromDevice = Boolean(
        claim.deviceSignature &&
          claim.capture &&
          verifyDeviceSignature(enrollment.deviceKey, claimant, claim.capture.code, claim.deviceSignature),
      );
    }
    return {
      enrollmentMatchesPolicy,
      claimMatchesEnrollment: sameDevice(claim?.device ?? null, enrolled),
      filedFromDevice,
      /** Whether signup included proof of purchase; null without signup details. */
      purchaseProof: enrollment ? enrollment.purchaseProof.length > 0 : null,
    };
  }

  /**
   * What can be said about a submitted receipt without showing it: whether the total the claimant
   * entered in the bundle is the one submitted on-chain, and whether the invoice is dated on or after
   * the day the claim was filed. null fields when there is no receipt or it is not stored here.
   */
  async function checkReceipt(claim: ClaimView) {
    const details = claim.receipt.hash ? (await evidence.getSummary(claim.receipt.hash))?.receipt ?? null : null;
    if (!details || details.claimId !== claim.id) return { totalMatches: null, datedAfterClaim: null };
    const filedOn = new Date(claim.submittedAt * 1000).toISOString().slice(0, 10);
    return { totalMatches: details.total === claim.receipt.amount, datedAfterClaim: details.date >= filedOn };
  }

  /**
   * Every earlier claim on the same device, newest first, so jurors can check whether the damage was
   * claimed before. The amounts and outcomes are on-chain anyway; the evidence link only opens for
   * jurors while this claim is in Voting (see requireEvidenceAccess).
   */
  async function earlierClaimsOf(claim: ClaimView) {
    if (!claim.deviceIdHash) return [];
    const ids = await earlierClaimIdsOnDevice(contracts, Number(claim.id), claim.deviceIdHash);
    const earlier = (await Promise.all(ids.map((id) => getClaimView(contracts, id)))).filter((e): e is ClaimView => e !== null);
    return Promise.all(
      earlier.map(async (e) => {
        const available = await evidence.has(e.evidenceHash);
        return {
          id: e.id,
          claimant: e.claimant,
          state: e.state,
          amount: e.amount,
          paidAmount: e.paidAmount,
          submittedAt: e.submittedAt,
          evidenceHash: e.evidenceHash,
          evidence: { available, url: available ? `/api/evidence/${e.evidenceHash}` : null },
        };
      }),
    );
  }

  app.get("/api/claims/:id", async (req, res) => {
    const claim = await getClaimView(contracts, parseClaimId(req.params.id));
    if (!claim) throw new HttpError(404, "Claim not found.");
    const available = await evidence.has(claim.evidenceHash);
    const receiptAvailable = claim.receipt.hash !== null && (await evidence.has(claim.receipt.hash));
    const enrollmentAvailable = claim.enrollmentHash !== null && (await evidence.has(claim.enrollmentHash));
    res.json({
      ...claim,
      evidence: { available, url: available ? `/api/evidence/${claim.evidenceHash}` : null },
      enrollment: {
        available: enrollmentAvailable,
        url: enrollmentAvailable ? `/api/evidence/${claim.enrollmentHash}` : null,
      },
      deviceCheck: await checkDevice(claim.claimant, claim.evidenceHash, enrollmentAvailable ? claim.enrollmentHash : null),
      receiptFile: { available: receiptAvailable, url: receiptAvailable ? `/api/evidence/${claim.receipt.hash}` : null },
      receiptCheck: await checkReceipt(claim),
      earlierClaims: await earlierClaimsOf(claim),
    });
  });

  /**
   * A juror's note, sent before they seal their vote. Returns the hash to seal with the amount
   * (JuryModule.computeCommitment). The text stays private until the juror reveals.
   */
  app.post("/api/claims/:id/notes", async (req, res) => {
    const juror = await wallet(req);
    const claim = await getClaimView(contracts, parseClaimId(req.params.id));
    if (!claim) throw new HttpError(404, "Claim not found.");
    const seat = claim.jury?.jurors.find((j) => j.address.toLowerCase() === juror.toLowerCase());
    if (claim.state !== "Voting" || !seat) {
      throw new HttpError(403, "Only the claim's jurors can add a note, while voting is open.");
    }
    if (seat.committed) throw new HttpError(409, "Your vote is already sealed, and its note with it.");
    const noteHash = await evidence.putNote(Number(claim.id), juror, (req.body as { note?: unknown } | undefined)?.note);
    res.status(201).json({ noteHash });
  });

  /**
   * The notes this juror stored for the claim, so they can reveal without the browser copy of their
   * sealed vote. Only the juror's own notes, and only to them.
   */
  app.get("/api/claims/:id/notes/mine", async (req, res) => {
    const juror = await wallet(req);
    const claim = await getClaimView(contracts, parseClaimId(req.params.id));
    if (!claim) throw new HttpError(404, "Claim not found.");
    const seat = claim.jury?.jurors.find((j) => j.address.toLowerCase() === juror.toLowerCase());
    if (!seat) throw new HttpError(403, "Only the claim's jurors have notes on it.");
    res.json({ notes: await evidence.listNotes(Number(claim.id), juror) });
  });

  /**
   * Revealed votes with each juror's amount and note. The amounts are public on-chain; the notes are
   * shown only to the claimant and the claim's jurors, since they may describe the evidence.
   */
  app.get("/api/claims/:id/votes", async (req, res) => {
    const reader = (await wallet(req)).toLowerCase();
    const claim = await getClaimView(contracts, parseClaimId(req.params.id));
    if (!claim) throw new HttpError(404, "Claim not found.");
    const jurors = claim.jury?.jurors ?? [];
    if (claim.claimant.toLowerCase() !== reader && !jurors.some((j) => j.address.toLowerCase() === reader)) {
      throw new HttpError(403, "Only the claimant and the claim's jurors can read the jurors' notes.");
    }
    const votes = await Promise.all(
      jurors
        .filter((j) => j.revealed)
        .map(async (j) => ({
          juror: j.address,
          amount: j.amount,
          note: j.noteHash ? await evidence.getNote(Number(claim.id), j.address, j.noteHash) : null,
        })),
    );
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ votes });
  });

  // ---------------------------------------------------------------------------
  // Evidence: wallet-authenticated. Upload returns the hash to pass to ClaimManager.submitClaim.
  // ---------------------------------------------------------------------------

  /** The message a wallet signs to use the evidence routes, valid for AUTH_MAX_AGE_SECONDS. */
  app.get("/api/auth/message", (req, res) => {
    const address = parseAddress(req.query.address, "address");
    const issuedAt = Math.floor(Date.now() / 1000);
    res.json({
      message: authMessage(address, deployment.chainId, issuedAt),
      issuedAt,
      expiresAt: issuedAt + AUTH_MAX_AGE_SECONDS,
      headers: AUTH_HEADERS,
    });
  });

  /**
   * Opens a sign-in session: send the signed headers once, get a token to send as
   * `Authorization: Bearer <token>` for SESSION_TTL_SECONDS instead of signing again.
   */
  app.post("/api/auth/session", async (req, res) => {
    const address = authenticate((name) => req.get(name), deployment.chainId);
    res.status(201).json(await accounts.createSession(address));
  });

  /** Signs out: the token stops working everywhere. */
  app.post("/api/auth/session/end", async (req, res) => {
    const token = bearer(req);
    if (token) await accounts.endSession(token);
    res.status(204).end();
  });

  // ---------------------------------------------------------------------------
  // Profile: conveniences that follow the member across browsers. Private to the wallet.
  // ---------------------------------------------------------------------------

  app.get("/api/profile", async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    res.json(await accounts.getProfile(await wallet(req)));
  });

  app.post("/api/profile", async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    res.json(await accounts.updateProfile(await wallet(req), req.body));
  });

  /**
   * A one-time code to show in the photos about to be taken. Upload them with it as `captureCode`
   * within CAPTURE_CODE_TTL_SECONDS.
   */
  app.post("/api/capture/code", async (req, res) => {
    res.status(201).json(captures.issue(await wallet(req)));
  });

  /**
   * Upload a bundle. `kind: "enrollment"` (device details and signup photos) is open to any signed-in
   * wallet, since it comes before buying a policy; its hash is passed to PolicyRegistry.buyPolicy.
   * `kind: "claim"` (the default) needs an active policy; its hash is passed to submitClaim.
   * `kind: "receipt"` is the claimant's invoice for an accepted claim still waiting on one; its hash
   * and total are passed to submitReceipt. A receipt is a document, so it needs no capture code.
   */
  app.post("/api/evidence", async (req, res) => {
    const uploader = await wallet(req);
    const body = req.body as { kind?: unknown; receipt?: { claimId?: unknown } } | undefined;
    const kind = body?.kind ?? "claim";
    if (kind === "claim" && !(await contracts.registry.isActive(uploader))) {
      throw new HttpError(403, "Only wallets with an active policy can upload claim evidence.");
    }
    if (kind === "receipt") {
      encodeBundle(req.body);
      const claim = await getClaimView(contracts, parseClaimId(body?.receipt?.claimId));
      if (!claim || claim.claimant.toLowerCase() !== uploader.toLowerCase()) {
        throw new HttpError(403, "Only the claimant can upload a receipt for their claim.");
      }
      if (claim.state !== "Approved" || claim.receipt.hash) {
        throw new HttpError(409, "This claim is not waiting on a receipt.");
      }
      res.status(201).json(await evidence.put(req.body, uploader));
      return;
    }
    // Validate before using up the capture code, so a mistake in the form does not cost a retake.
    encodeBundle(req.body);
    const capture = captures.consume(uploader, (req.body as { captureCode?: unknown }).captureCode);
    const summary = await evidence.put(req.body, uploader, capture);
    res.status(201).json(summary);
  });

  app.get("/api/evidence/:hash", async (req, res) => {
    const hash = parseHash(req.params.hash);
    await requireEvidenceAccess(req, hash);
    const summary = await evidence.getSummary(hash);
    if (!summary) throw new HttpError(404, "Evidence not found.");
    res.json({
      ...summary,
      rawUrl: `/api/evidence/${summary.evidenceHash}/raw`,
      files: summary.files.map((f) => ({ ...f, url: `/api/evidence/${summary.evidenceHash}/files/${f.index}` })),
    });
  });

  /** Exact stored bytes. keccak256 of this body equals the claim's on-chain evidenceHash. */
  app.get("/api/evidence/:hash/raw", async (req, res) => {
    const hash = parseHash(req.params.hash);
    await requireEvidenceAccess(req, hash);
    const raw = await evidence.getRaw(hash);
    if (!raw) throw new HttpError(404, "Evidence not found.");
    res.type("application/json").send(raw);
  });

  app.get("/api/evidence/:hash/files/:index", async (req, res) => {
    const index = Number(req.params.index);
    if (!Number.isSafeInteger(index) || index < 0) throw new HttpError(400, "File index must be a whole number.");
    const hash = parseHash(req.params.hash);
    await requireEvidenceAccess(req, hash);
    const file = await evidence.getFile(hash, index);
    if (!file) throw new HttpError(404, "Evidence file not found.");
    // User-supplied content: never let the browser sniff it into something executable.
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    res.setHeader("Content-Disposition", `inline; filename="${file.info.name.replace(/[^\w.-]/g, "_")}"`);
    res.type(file.info.contentType).send(file.data);
  });

  // ---------------------------------------------------------------------------
  // Errors
  // ---------------------------------------------------------------------------

  app.use("/api", (_req, _res, next) => next(new HttpError(404, "Not found.")));

  if (deps.staticDir) {
    const dir = deps.staticDir;
    // Vite fingerprints asset names, so they can be cached; index.html must not be, or a deploy is missed.
    app.use(
      express.static(dir, {
        index: false,
        setHeaders: (res, path) => res.setHeader("Cache-Control", path.includes("/assets/") ? "public, max-age=31536000, immutable" : "no-cache"),
      }),
    );
    app.use((req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") return next();
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(join(dir, "index.html"), (err) => err && next(err));
    });
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    void _next;
    if (err instanceof HttpError || err instanceof EvidenceError || err instanceof AuthError || err instanceof CaptureError || err instanceof ProfileError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    const e = err as { type?: string; status?: number; message?: string };
    if (e.type === "entity.too.large" || e.type === "entity.parse.failed") {
      res.status(e.status ?? 400).json({ error: e.message });
      return;
    }
    console.error(err);
    res.status(502).json({ error: "Could not read from the chain or storage." });
  });

  return app;
}
