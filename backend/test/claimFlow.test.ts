// End to end through the backend: upload evidence, file the claim on-chain with the returned hash,
// let the keeper select the jury, vote amounts with notes, accept the offer, and let the keeper pay.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { keccak256, ZeroHash, type TransactionRequest } from "ethers";
import { connectContracts } from "../src/chain";
import { BatchingRunner, MULTICALL3_ADDRESS, multicall3 } from "../src/multicall";
import { getMemberView, getPoolView, listClaims } from "../src/protocol";
import { Keeper } from "../src/keeper";
import { PHOTO, ethers, photo, USDC, commit, increaseTime, payPremiums, reveal, setup, signerFor, testImei } from "./helpers";

describe("claim flow through the backend", () => {
  let t: Awaited<ReturnType<typeof setup>>;
  before(async () => {
    t = await setup();
  });
  after(async () => {
    await t.close();
  });

  it("offers the median juror amount and pays it once the claimant accepts", async () => {
    const { claimant, claimManager, token, api, post, getAs, keeper, signers, jury } = t;

    // 1. Claimant uploads photos and gets the hash to put on-chain.
    //    The phone still turns on, so they include its IMEI from Settings > About, and file from it:
    //    the browser signs the capture code with the key it made at signup.
    const code = await t.captureCode(claimant);
    const upload = await post("/api/evidence", {
      captureCode: code,
      deviceSignature: t.deviceSign(claimant.address, code),
      description: "Cracked screen after a drop",
      event: "screen",
      amountReason: "The shop quoted 300 for a new screen and battery.",
      device: { imei: testImei(0) },
      files: [{ name: "front.jpg", contentType: "image/jpeg", data: photo() }],
    }, claimant);
    assert.equal(upload.status, 201);
    const { evidenceHash } = upload.body;

    // 2. Claimant files the claim from their wallet.
    await (await claimManager.connect(claimant).submitClaim(USDC(300), evidenceHash)).wait();
    let claim = (await api("/api/claims/1")).body;
    assert.equal(claim.state, "JuryPending");
    assert.equal(claim.jury.phase, "AwaitingRandomness");
    // The bond is 5% of the 300 asked, held until the jury decides.
    assert.deepEqual(claim.bond, { amount: USDC(15).toString(), returned: null, forfeited: null });
    assert.deepEqual(claim.evidence, { available: true, url: `/api/evidence/${evidenceHash}` });
    const { enrollmentHash } = claim;
    assert.equal(enrollmentHash, (await t.registry.getPolicy(claimant.address)).enrollmentHash);
    assert.deepEqual(claim.enrollment, { available: true, url: `/api/evidence/${enrollmentHash}` });
    assert.deepEqual(claim.deviceCheck, {
      enrollmentMatchesPolicy: true,
      claimMatchesEnrollment: true,
      filedFromDevice: true,
      purchaseProof: true,
    });

    // 3. Keeper fulfils the randomness request, then seats the jury from the stored seed; five
    //    jurors are selected, claimant excluded.
    const actions = await keeper.tick();
    assert.deepEqual(
      actions.map((a) => [a.claimId, a.action, a.error]),
      [
        [1, "fulfillRandomness", undefined],
        [1, "seatJury", undefined],
      ],
    );
    claim = (await api("/api/claims/1")).body;
    assert.equal(claim.state, "Voting");
    assert.equal(claim.jury.jurors.length, 5);
    assert.ok(!claim.jury.jurors.some((j: { address: string }) => j.address === claimant.address));
    assert.ok(claim.jury.revealDeadline > claim.jury.commitDeadline && claim.jury.commitDeadline > claim.submittedAt);

    // 4. Each juror finds the claim in their queue and checks the evidence against the chain.
    const jurorAddrs: string[] = claim.jury.jurors.map((j: { address: string }) => j.address);
    for (const addr of jurorAddrs) {
      const queue = (await api(`/api/claims?juror=${addr}&state=Voting`)).body.claims;
      assert.deepEqual(
        queue.map((c: { id: string }) => c.id),
        ["1"],
      );
    }
    for (const addr of jurorAddrs) {
      const raw = await getAs(`/api/evidence/${evidenceHash}/raw`, signerFor(signers, addr));
      assert.equal(raw.status, 200);
      assert.equal(keccak256(Buffer.from(raw.text)), (await claimManager.getClaim(1)).evidenceHash);
    }
    // Jurors also see the photos taken at signup, to check it is the same phone.
    for (const addr of jurorAddrs) {
      const enrollment = await getAs(`/api/evidence/${enrollmentHash}`, signerFor(signers, addr));
      assert.equal(enrollment.status, 200);
      assert.equal(enrollment.body.kind, "enrollment");
    }
    // A policyholder who is not on this jury cannot see either.
    const outsider = t.holders.find((h) => h !== claimant && !jurorAddrs.includes(h.address));
    assert.ok(outsider);
    assert.equal((await getAs(`/api/evidence/${evidenceHash}/raw`, outsider)).status, 403);
    assert.equal((await getAs(`/api/evidence/${enrollmentHash}`, outsider)).status, 403);

    // Only the jurors can leave notes, before sealing, and a note must say something.
    assert.equal((await post("/api/claims/1/notes", { note: "Looks fine" }, outsider)).status, 403);
    assert.equal((await post("/api/claims/1/notes", { note: "   " }, signerFor(signers, jurorAddrs[0]))).status, 400);

    // Each juror seals an amount. Two think the screen alone (150 or 200) is what the drop broke,
    // two give the full 300 and one rejects. Jurors who pay less explain why.
    const amounts = [USDC(150), USDC(200), USDC(300), USDC(300), 0n];
    const notes = ["Only the screen is damaged; the battery is wear.", "Screen plus labour is about 200.", "", "", "These photos do not match the signup ones."];
    const noteHashes: string[] = [];
    for (const [i, addr] of jurorAddrs.entries()) {
      const juror = signerFor(signers, addr);
      let noteHash = ZeroHash;
      if (notes[i]) {
        const res = await post("/api/claims/1/notes", { note: notes[i] }, juror);
        assert.equal(res.status, 201);
        noteHash = res.body.noteHash;
      }
      noteHashes.push(noteHash);
      await commit(jury, juror, 1, amounts[i], noteHash);
    }
    // A juror can read back their own saved notes (to reveal from another browser); nobody else can.
    const firstJuror = signerFor(signers, jurorAddrs[0]);
    const mine = await getAs("/api/claims/1/notes/mine", firstJuror);
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.body.notes, [{ noteHash: noteHashes[0], note: notes[0] }]);
    assert.deepEqual((await getAs("/api/claims/1/notes/mine", signerFor(signers, jurorAddrs[2]))).body.notes, []);
    assert.equal((await getAs("/api/claims/1/notes/mine", outsider)).status, 403);
    assert.equal((await getAs("/api/claims/1/notes/mine", claimant)).status, 403);
    // The note is sealed with the vote, so it cannot be changed afterwards.
    assert.equal((await post("/api/claims/1/notes", { note: "changed my mind" }, signerFor(signers, jurorAddrs[0]))).status, 409);
    // While sealed, the API shows who committed but no tally and no notes.
    assert.deepEqual((await getAs("/api/claims/1/votes", claimant)).body.votes, []);
    claim = (await api("/api/claims/1")).body;
    assert.equal(claim.jury.commits, 5);
    assert.equal(claim.jury.approvals + claim.jury.rejections, 0);
    assert.equal(claim.jury.revealOpen, true, "everyone committed, so reveals open early");
    assert.ok(claim.jury.jurors.every((j: { committed: boolean; revealed: boolean }) => j.committed && !j.revealed));

    for (const [i, addr] of jurorAddrs.entries()) {
      await reveal(jury, signerFor(signers, addr), 1, amounts[i], noteHashes[i]);
      if (i < jurorAddrs.length - 1) assert.deepEqual(await keeper.tick(), []);
    }
    claim = (await api("/api/claims/1")).body;
    assert.equal(claim.jury.approvals, 4);
    assert.equal(claim.jury.rejections, 1);
    assert.deepEqual(
      claim.jury.jurors.map((j: { amount: string }) => j.amount),
      amounts.map(String),
    );
    assert.equal(claim.jury.maxAmount, USDC(300).toString());
    assert.equal(claim.jury.canTally, true);

    // 5. Keeper finalizes. The offer is the median, 200, and waits for the claimant.
    let resolved = await keeper.tick();
    assert.deepEqual(resolved.map((a) => [a.action, a.error]), [["finalize", undefined]]);
    claim = (await api("/api/claims/1")).body;
    assert.equal(claim.state, "Offered");
    assert.equal(claim.jury.outcomeReason, "majorityApproved");
    assert.equal(claim.jury.award, USDC(200).toString());
    // Only the juror who voted 200 is within 30 (10% of 300) of the median, so they get the whole
    // 6 fee (2% of 300). Everyone revealed, so nobody is penalized.
    assert.equal(claim.jury.fee, USDC(6).toString());
    assert.deepEqual(
      claim.jury.jurors.map((j: { reward: string; penalty: string }) => [j.reward, j.penalty]),
      amounts.map((a) => [a === USDC(200) ? USDC(6).toString() : "0", "0"]),
    );
    assert.equal(claim.payoutAmount, USDC(200).toString());
    // The jury cut a third of the ask, so a third of the 15 bond is kept and 10 goes back.
    assert.deepEqual(claim.bond, { amount: USDC(15).toString(), returned: USDC(10).toString(), forfeited: USDC(5).toString() });
    assert.ok(claim.offerDeadline > claim.submittedAt);
    assert.deepEqual(await keeper.tick(), [], "the keeper does not accept for the claimant early");

    // The claimant reads every juror's amount and reasoning; so do the jurors. Nobody else can.
    const votes = (await getAs("/api/claims/1/votes", claimant)).body.votes;
    assert.deepEqual(
      votes.map((v: { juror: string; amount: string; note: string | null }) => [v.juror, v.amount, v.note]),
      jurorAddrs.map((addr, i) => [addr, amounts[i].toString(), notes[i] || null]),
    );
    assert.equal((await getAs("/api/claims/1/votes", signerFor(signers, jurorAddrs[2]))).status, 200);
    assert.equal((await getAs("/api/claims/1/votes", outsider)).status, 403);

    // 6. The claimant accepts. Nothing is paid until the receipt is in.
    await (await claimManager.connect(claimant).acceptOffer(1)).wait();
    assert.deepEqual(await keeper.tick(), [], "no payout without a receipt");
    claim = (await api("/api/claims/1")).body;
    assert.equal(claim.state, "Approved");
    assert.ok(claim.receipt.deadline > claim.submittedAt);
    assert.equal(claim.receipt.hash, null);

    // 7. The repair cost 180. The claimant uploads the invoice, then submits its hash and total.
    const today = new Date((await claimManager.runner!.provider!.getBlock("latest"))!.timestamp * 1000).toISOString().slice(0, 10);
    const receiptBody = (claimId: string, data = PHOTO) => ({
      kind: "receipt",
      description: "New screen and labour",
      receipt: { claimId, shop: "Fix-It Phones", total: USDC(180).toString(), date: today },
      files: [{ name: "invoice.pdf", contentType: "application/pdf", data }],
    });
    assert.equal((await post("/api/evidence", receiptBody("1"), outsider)).status, 403, "only the claimant");
    assert.equal((await post("/api/evidence", { ...receiptBody("1"), receipt: { claimId: "1" } }, claimant)).status, 400);
    const receiptUpload = await post("/api/evidence", receiptBody("1"), claimant);
    assert.equal(receiptUpload.status, 201);
    assert.equal(receiptUpload.body.kind, "receipt");
    const receiptHash = receiptUpload.body.evidenceHash;
    await (await claimManager.connect(claimant).submitReceipt(1, receiptHash, USDC(180))).wait();

    claim = (await api("/api/claims/1")).body;
    assert.deepEqual(claim.receipt, { deadline: claim.receipt.deadline, hash: receiptHash, amount: USDC(180).toString() });
    assert.equal(claim.payoutAmount, USDC(180).toString(), "the smaller of the offer and the receipt");
    assert.deepEqual(claim.receiptCheck, { totalMatches: true, datedAfterClaim: true });
    assert.deepEqual(claim.receiptFile, { available: true, url: `/api/evidence/${receiptHash}` });
    assert.equal((await post("/api/evidence", receiptBody("1"), claimant)).status, 409, "the claim has its receipt");

    // 8. The keeper pays the receipt's 180.
    const before = await token.balanceOf(claimant.address);
    resolved = await keeper.tick();
    assert.deepEqual(resolved.map((a) => [a.action, a.error]), [["executePayout", undefined]]);
    assert.equal((await token.balanceOf(claimant.address)) - before, USDC(180));

    claim = (await api("/api/claims/1")).body;
    assert.equal(claim.state, "Paid");
    assert.equal(claim.jury.outcome, "Approved");
    assert.equal(claim.paidAmount, USDC(180).toString());
    assert.deepEqual(await keeper.tick(), []);

    // The claim's jurors can see what the payout went to; nobody else can.
    assert.equal((await getAs(`/api/evidence/${receiptHash}`, signerFor(signers, jurorAddrs[0]))).status, 200);
    assert.equal((await getAs(`/api/evidence/${receiptHash}`, outsider)).status, 403);

    // Jurors only see evidence while voting is open.
    assert.equal((await getAs(`/api/evidence/${evidenceHash}/raw`, signerFor(signers, jurorAddrs[0]))).status, 403);
    assert.equal((await getAs(`/api/evidence/${enrollmentHash}`, signerFor(signers, jurorAddrs[0]))).status, 403);
    assert.equal((await getAs(`/api/evidence/${evidenceHash}/raw`, claimant)).status, 200);

    const member = (await api(`/api/members/${claimant.address}`)).body;
    assert.equal(member.policy.status, "Active");
    assert.equal(member.policy.openClaimId, null);

    const pool = (await api("/api/pool")).body;
    assert.equal(pool.totalPaidOut, USDC(180).toString());
    assert.equal(pool.claimCount, 1);

    // The claimant's account history, read from events: newest first. The first month's premium
    // is shown once, on the coverage entry, not again as a separate premium.
    type Entry = { kind: string; amount: string | null; direction: string | null; claimId: string | null; at: number };
    const history: Entry[] = (await api(`/api/members/${claimant.address}/history`)).body.history;
    assert.equal(history[0].kind, "payout");
    assert.deepEqual(
      history.map((e) => [e.kind, e.amount, e.direction]).sort(),
      [
        ["bond", USDC(15).toString(), "out"],
        ["bondReturn", USDC(10).toString(), "in"],
        ["claim", null, null],
        ["coverage", USDC(50).toString(), "out"],
        ["payout", USDC(180).toString(), "in"],
        ["stake", USDC(40).toString(), "out"],
      ].sort(),
    );
    assert.ok(history.every((e, i) => i === 0 || history[i - 1].at >= e.at));
    const filed = history.find((e) => e.kind === "claim") as Entry & { title: string };
    assert.equal(filed.title, "Claim #1 filed");
    assert.equal(filed.claimId, "1");
    // A juror whose amount agreed with the offer sees the fee they earned.
    const agreeing: Entry[] = (await api(`/api/members/${jurorAddrs[1]}/history`)).body.history;
    assert.ok(agreeing.some((e) => e.kind === "fee" && e.direction === "in" && BigInt(e.amount!) > 0n));
    assert.equal((await api("/api/members/0x123/history")).status, 400);
  });

  it("rejects a claim when too few jurors vote before the deadline", async () => {
    const { holders, claimManager, api, post, keeper, signers, jury, params } = t;
    const claimant = holders[1];
    const { evidenceHash } = (
      await post(
        "/api/evidence",
        { files: [{ name: "receipt.pdf", contentType: "application/pdf", data: photo() }] },
        claimant,
      )
    ).body;
    await (await claimManager.connect(claimant).submitClaim(USDC(200), evidenceHash)).wait();
    const id = Number(await claimManager.claimCount());
    await keeper.tick();

    // Three approvals are committed but only two revealed: below the quorum of three.
    const jurors: string[] = (await api(`/api/claims/${id}`)).body.jury.jurors.map((j: { address: string }) => j.address);
    for (const addr of jurors.slice(0, 3)) await commit(jury, signerFor(signers, addr), id, true);
    await increaseTime(Number(params.commitPeriod) + 1);
    for (const addr of jurors.slice(0, 2)) await reveal(jury, signerFor(signers, addr), id, true);
    assert.deepEqual(await keeper.tick(), [], "reveal window still open");

    await increaseTime(Number(params.revealPeriod) + 1);
    const actions = await keeper.tick();
    assert.deepEqual(
      actions.map((a) => a.action),
      ["finalize"],
    );
    const claim = (await api(`/api/claims/${id}`)).body;
    assert.equal(claim.state, "Rejected");
    assert.equal(claim.jury.outcomeReason, "noQuorum");
    // This holder signed up from another device and gave no proof of purchase.
    assert.equal(claim.deviceCheck.filedFromDevice, null);
    assert.equal(claim.deviceCheck.purchaseProof, false);
    // No fee without quorum; the three jurors who never revealed lose 5 of their stake each.
    assert.deepEqual(
      claim.jury.jurors.map((j: { reward: string; penalty: string }) => [j.reward, j.penalty]),
      jurors.map((_, i) => ["0", i < 2 ? "0" : USDC(5).toString()]),
    );
    assert.equal((await api(`/api/members/${jurors[2]}`)).body.juror.stake, USDC(35).toString());
    // Nobody judged the claim, so the whole bond goes back.
    assert.equal(claim.bond.forfeited, "0");
    assert.equal(claim.paidAmount, "0");
    assert.equal(claim.payoutAmount, "0");

    const mine = (await api(`/api/claims?claimant=${claimant.address}`)).body.claims;
    assert.deepEqual(
      mine.map((c: { id: string; state: string }) => [c.id, c.state]),
      [[String(id), "Rejected"]],
    );
    const rejected = (await api("/api/claims?state=Rejected")).body.claims;
    assert.equal(rejected.length, 1);
  });

  it("accepts an unanswered offer after the deadline, and lets a claimant withdraw instead", async () => {
    const { holders, claimManager, api, post, keeper, signers, jury, params, token } = t;
    const file = (owner: (typeof holders)[number]) =>
      post("/api/evidence", { files: [{ name: "a.png", contentType: "image/png", data: photo() }] }, owner);

    const fileAndApprove = async (owner: (typeof holders)[number]) => {
      const { evidenceHash } = (await file(owner)).body;
      await (await claimManager.connect(owner).submitClaim(USDC(100), evidenceHash)).wait();
      const id = Number(await claimManager.claimCount());
      await keeper.tick();
      const jurors: string[] = (await api(`/api/claims/${id}`)).body.jury.jurors.map((j: { address: string }) => j.address);
      for (const addr of jurors) await commit(jury, signerFor(signers, addr), id, true);
      for (const addr of jurors) await reveal(jury, signerFor(signers, addr), id, true);
      await keeper.tick();
      assert.equal((await api(`/api/claims/${id}`)).body.state, "Offered");
      return id;
    };

    // Withdrawn: nothing is paid and the policy is free for a new claim.
    const withdrawn = await fileAndApprove(holders[3]);
    await (await claimManager.connect(holders[3]).withdrawClaim(withdrawn)).wait();
    let claim = (await api(`/api/claims/${withdrawn}`)).body;
    assert.equal(claim.state, "Withdrawn");
    assert.equal(claim.payoutAmount, "0");
    assert.equal((await api(`/api/members/${holders[3].address}`)).body.policy.openClaimId, null);

    // Silence: once the response window passes, the keeper accepts. With no receipt in the 30 days
    // after that, it expires the claim: nothing is paid and the policy is free again.
    const silent = await fileAndApprove(holders[4]);
    await increaseTime(Number(params.responsePeriod) + 1);
    // A month passes below waiting for the receipt; members keep paying their premiums meanwhile.
    await payPremiums(t.registry, holders);
    const before = await token.balanceOf(holders[4].address);
    let actions = await keeper.tick();
    assert.deepEqual(
      actions.map((a) => [a.claimId, a.action, a.error]),
      [[silent, "acceptOffer", undefined]],
    );
    assert.equal((await api(`/api/claims/${silent}`)).body.state, "Approved");
    await increaseTime(Number(params.receiptPeriod) + 1);
    actions = await keeper.tick();
    assert.deepEqual(
      actions.map((a) => [a.claimId, a.action, a.error]),
      [[silent, "expireClaim", undefined]],
    );
    assert.equal(await token.balanceOf(holders[4].address), before);
    claim = (await api(`/api/claims/${silent}`)).body;
    assert.equal(claim.state, "Expired");
    assert.equal(claim.payoutAmount, "0");
    assert.equal((await api(`/api/members/${holders[4].address}`)).body.policy.openClaimId, null);
  });

  it("cancels a claim whose randomness never arrives", async () => {
    const { holders, claimManager, api, post, params } = t;
    const claimant = holders[2];
    // A keeper that does not answer VRF requests stands in for a Chainlink VRF that never responds.
    const stalledKeeper = await Keeper.create(t.contracts, t.signers[9], { fulfillRandomness: false, autoResolve: true });
    const { evidenceHash } = (
      await post("/api/evidence", { files: [{ name: "a.png", contentType: "image/png", data: photo() }] }, claimant)
    ).body;
    await (await claimManager.connect(claimant).submitClaim(USDC(100), evidenceHash)).wait();
    const id = Number(await claimManager.claimCount());

    assert.deepEqual(await stalledKeeper.tick(), []);
    let claim = (await api(`/api/claims/${id}`)).body;
    assert.equal(claim.state, "JuryPending");
    assert.ok(claim.jury.cancelAvailableAt > claim.submittedAt);

    await increaseTime(Number(params.randomnessTimeout) + 1);
    const actions = await stalledKeeper.tick();
    assert.deepEqual(
      actions.map((a) => [a.claimId, a.action, a.error]),
      [[id, "cancelStalledClaim", undefined]],
    );
    claim = (await api(`/api/claims/${id}`)).body;
    assert.equal(claim.state, "Cancelled");
    assert.equal(claim.jury.phase, "Cancelled");
    assert.equal(claim.payoutAmount, "0");
    assert.equal(claim.bond.returned, claim.bond.amount);
    assert.equal((await api(`/api/members/${claimant.address}`)).body.policy.openClaimId, null);

    // The VRF request was never answered; a late answer now cannot seat a jury, and the main keeper
    // leaves the cancelled claim alone.
    assert.deepEqual(await t.keeper.tick(), []);
  });
  it("keeps a refiled claim's evidence from the earlier jury, and shows the new jury the earlier claim", async () => {
    // Juries are never reassigned on-chain: a claim gets one jury, and a claim cancelled before its
    // randomness arrives never had one. So the case to guard is a claimant who refiles after a
    // decided claim: the first jury must not be able to read the second claim's evidence unless it
    // is drawn again.
    const { holders, claimManager, registry, pool, api, post, getAs, keeper, signers, jury, params } = t;
    await payPremiums(registry, holders);
    const claimant = holders[5];
    const upload = async (name: string) =>
      (await post("/api/evidence", { files: [{ name, contentType: "image/png", data: photo() }] }, claimant)).body
        .evidenceHash as string;

    // First claim: the jury rejects it.
    const firstEvidence = await upload("first.png");
    await (await claimManager.connect(claimant).submitClaim(USDC(100), firstEvidence)).wait();
    const first = Number(await claimManager.claimCount());
    await keeper.tick();
    const firstJurors: string[] = (await api(`/api/claims/${first}`)).body.jury.jurors.map((j: { address: string }) => j.address);
    for (const addr of firstJurors) await commit(jury, signerFor(signers, addr), first, false);
    for (const addr of firstJurors) await reveal(jury, signerFor(signers, addr), first, false);
    await keeper.tick();
    assert.equal((await api(`/api/claims/${first}`)).body.state, "Rejected");

    // One of those jurors stops jury duty, so the next draw cannot pick them again.
    const leaver = signerFor(signers, firstJurors[0]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (await (pool.connect(leaver) as any).unstake(await pool.stakeOf(firstJurors[0]))).wait();

    // The claimant refiles with new evidence and a new jury is drawn.
    const secondEvidence = await upload("second.png");
    await (await claimManager.connect(claimant).submitClaim(USDC(100), secondEvidence)).wait();
    const second = Number(await claimManager.claimCount());
    await keeper.tick();
    const secondClaim = (await api(`/api/claims/${second}`)).body;
    assert.equal(secondClaim.state, "Voting");
    const secondJurors: string[] = secondClaim.jury.jurors.map((j: { address: string }) => j.address);
    assert.ok(!secondJurors.includes(firstJurors[0]));

    // The juror who left can read neither claim's evidence: the first because its vote is over, the
    // second because they are not on its jury. The new jurors can read the second claim's.
    assert.equal((await getAs(`/api/evidence/${secondEvidence}`, leaver)).status, 403);
    assert.equal((await getAs(`/api/evidence/${secondEvidence}/raw`, leaver)).status, 403);
    assert.equal((await getAs(`/api/evidence/${firstEvidence}`, leaver)).status, 403);
    for (const addr of secondJurors) {
      assert.equal((await getAs(`/api/evidence/${secondEvidence}`, signerFor(signers, addr))).status, 200, addr);
    }
    // While the second claim is in Voting its jurors also see the device's earlier claim, and can open
    // that claim's evidence to check whether the same damage is being claimed twice. Evidence of
    // other devices' claims stays closed to them.
    const detail = (await api(`/api/claims/${second}`)).body;
    assert.deepEqual(
      detail.earlierClaims.map((e: { id: string; state: string }) => [e.id, e.state]),
      [[String(first), "Rejected"]],
    );
    assert.equal(detail.earlierClaims[0].evidence.url, `/api/evidence/${firstEvidence}`);
    const otherClaim = (await api("/api/claims/1")).body;
    for (const addr of secondJurors) {
      assert.equal((await getAs(`/api/evidence/${firstEvidence}`, signerFor(signers, addr))).status, 200, addr);
      if (addr.toLowerCase() === otherClaim.claimant.toLowerCase()) continue; // they uploaded it
      assert.equal((await getAs(`/api/evidence/${otherClaim.evidenceHash}`, signerFor(signers, addr))).status, 403, addr);
    }
    // Both close again when the vote does.
    await increaseTime(Number(params.commitPeriod) + Number(params.revealPeriod) + 1);
    await keeper.tick();
    for (const addr of secondJurors) {
      assert.equal((await getAs(`/api/evidence/${secondEvidence}`, signerFor(signers, addr))).status, 403, addr);
      assert.equal((await getAs(`/api/evidence/${firstEvidence}`, signerFor(signers, addr))).status, 403, addr);
    }
    // The claimant can always read their own evidence.
    assert.equal((await getAs(`/api/evidence/${firstEvidence}`, claimant)).status, 200);
    assert.equal((await getAs(`/api/evidence/${secondEvidence}`, claimant)).status, 200);
  });

  // On Sepolia the backend reads through Multicall3 (see src/multicall.ts). The local chain has no
  // Multicall3, so this provider plays its part, and the views read in batches must equal the direct ones.
  it("reads the same claims, pool and members when reads are batched through Multicall3", async () => {
    let multicalls = 0;
    const real = ethers.provider;
    const withMulticall = new Proxy(real, {
      get(target, prop) {
        if (prop === "call") {
          return async (tx: TransactionRequest) => {
            if (tx.to !== MULTICALL3_ADDRESS) return target.call(tx);
            multicalls++;
            const [calls] = multicall3.decodeFunctionData("aggregate3", tx.data as string);
            const results = await Promise.all(
              calls.map((c: { target: string; callData: string }) =>
                target.call({ to: c.target, data: c.callData }).then(
                  (returnData) => ({ success: true, returnData }),
                  (err: { data?: string }) => ({ success: false, returnData: err?.data ?? "0x" }),
                ),
              ),
            );
            return multicall3.encodeFunctionResult("aggregate3", [results]);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const batched = connectContracts(t.deployment.addresses, new BatchingRunner(withMulticall));

    const direct = await listClaims(t.contracts);
    assert.ok(direct.length >= 3, "the earlier tests filed claims");
    assert.deepEqual(await listClaims(batched), direct);
    assert.deepEqual(await getPoolView(batched), await getPoolView(t.contracts));
    for (const holder of t.holders.slice(0, 5)) {
      const address = await holder.getAddress();
      assert.deepEqual(await getMemberView(batched, address), await getMemberView(t.contracts, address), address);
    }
    assert.ok(multicalls > 0, "reads went through Multicall3");
  });
});
