import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { loadConfig } from "../src/config.js";
import {
  idempotencyKey,
  issueTestSession,
  newAccount,
  setupFixture,
  syncSubjectAssurance,
  signIn,
  testEnv,
  type TestFixture,
} from "./helpers/db.js";
import { addGovernanceAccount } from "./helpers/governance-accounts.js";
import { bindWalletByProof } from "./helpers/wallets.js";

const describeDb = process.env["DATABASE_URL"] ? describe : describe.skip;

/**
 * Governance — 04 §4.5, OD-06.
 *
 * This file centers on two points: **a vote does not create off-chain facts** (invariant 12)
 * and **an outcome cannot be declared while ignoring the votes**.
 */
describeDb("Governance", () => {
  let fx: TestFixture;
  let app: FastifyInstance;
  let proposerToken: string;
  let voterToken: string;
  let stewardToken: string;

  beforeAll(async () => {
    fx = await setupFixture();
    app = await buildServer(loadConfig(testEnv()), fx.appSql);
    proposerToken = await signIn(app, fx.proposerA);
    voterToken = await signIn(app, fx.voterA);
    stewardToken = await signIn(app, fx.stewardA);
  });

  afterAll(async () => {
    await app.close();
    await fx.close();
  });

  function propose(token: string, body: Record<string, unknown>) {
    return app.inject({
      method: "POST",
      url: "/api/v1/governance/proposals",
      headers: { authorization: `Bearer ${token}`, "idempotency-key": idempotencyKey() },
      payload: {
        space: "protocol",
        proposalType: "attestation_schema_approval",
        title: "schema change",
        rationale: "the current schema cannot express limitations",
        conflictDisclosure: "No conflict known to the proposer",
        executionMode: "record_only",
        ...body,
      },
    });
  }

  function transition(id: string, version: number, toState: string, reason = "next step") {
    return app.inject({
      method: "POST",
      url: `/api/v1/governance/proposals/${id}/transitions`,
      headers: {
        authorization: `Bearer ${proposerToken}`,
        "idempotency-key": idempotencyKey(),
        "if-match": `"${version}"`,
      },
      payload: { toState, reason },
    });
  }

  function vote(token: string, id: string, choice: string, weight: string) {
    return app.inject({
      method: "POST",
      url: `/api/v1/governance/proposals/${id}/votes`,
      headers: { authorization: `Bearer ${token}`, "idempotency-key": idempotencyKey() },
      payload: { choice, weight },
    });
  }

  /**
   * Advances draft → voting. Avoids rewriting the state machine each time.
   *
   * Sets `eligibleWeight` by default: a proposal without an on-chain token can open voting
   * only after a person sets the quorum denominator.
   */
  async function openVoting(body: Record<string, unknown> = {}) {
    const created = (await propose(proposerToken, { eligibleWeight: "100", ...body })).json();
    let version = created.version;
    for (const state of ["review", "announced", "voting"]) {
      version = (await transition(created.id, version, state)).json().version;
    }
    return { id: created.id as string, version: version as number };
  }

  it("a proposal requires a rationale", async () => {
    const response = await propose(proposerToken, { rationale: "" });
    expect(response.statusCode).toBe(400);
  });

  it("an administrator cannot propose", async () => {
    const response = await propose(await signIn(app, fx.operatorA), {});
    expect(response.statusCode).toBe(403);
    expect(response.json().details.requiredRoles).toContain("project_member");
  });

  it("cannot propose a target outside the space", async () => {
    // Protocol governance cannot decide a specific project's disposition.
    const response = await propose(proposerToken, {
      proposalType: "project_data_room_publication",
    });
    expect(response.statusCode).toBe(422);
  });

  it("rejects targets that a vote cannot decide", async () => {
    // Legal facts, personal eligibility, and review outcomes are not created by a vote.
    const response = await propose(proposerToken, {
      proposalType: "readiness_override",
    });
    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe("GOVERNANCE_TARGET_FORBIDDEN");
  });

  it("every response states what it does not create", async () => {
    const response = await propose(proposerToken, {});
    const limitations = response.json().limitations as string[];

    // Reading a governance outcome as legal approval is the most dangerous misreading.
    expect(limitations.join(" ")).toContain("legal facts");
    expect(limitations.join(" ")).toContain("does not happen automatically");
  });

  it("does not accept votes outside the voting period", async () => {
    const created = (await propose(proposerToken, {})).json();
    const response = await vote(voterToken, created.id, "for", "100");

    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe("VOTING_NOT_OPEN");
  });

  it("tallies votes during the voting period", async () => {
    const { id } = await openVoting();

    const response = await vote(voterToken, id, "for", "100");
    expect(response.statusCode).toBe(200);
    expect(response.json().tally.forWeight).toBe("100");
  });

  it("a repeat vote from the same voter updates it", async () => {
    const { id } = await openVoting();

    await vote(voterToken, id, "for", "100");
    const changed = await vote(voterToken, id, "against", "100");

    // Keeping two votes would require deciding which one is valid.
    expect(changed.json().tally.forWeight).toBe("0");
    expect(changed.json().tally.againstWeight).toBe("100");
  });

  it("large weights keep full precision", async () => {
    // Token weight has 18 decimals. Handling it as a JSON number changes the value.
    const { id } = await openVoting();
    const huge = "1000000000000000000000000";

    const response = await vote(voterToken, id, "for", huge);
    expect(response.json().tally.forWeight).toBe(huge);
  });

  it("cannot close with an outcome that contradicts the tally", async () => {
    const { id, version } = await openVoting();
    await vote(voterToken, id, "against", "100");

    // Only "against" votes exist, yet it tries to close as succeeded.
    const response = await transition(id, version, "succeeded", "mark as passed");
    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe("TALLY_MISMATCH");
    expect(response.json().details.computed).toBe("defeated");
  });

  it("closes with an outcome matching the tally", async () => {
    const { id, version } = await openVoting();
    await vote(voterToken, id, "against", "100");

    const response = await transition(id, version, "defeated", "more votes against");
    expect(response.statusCode).toBe(200);
    expect(response.json().state).toBe("defeated");
  });

  it("keeps the path taken", async () => {
    const { id, version } = await openVoting();
    await vote(voterToken, id, "for", "100");
    await transition(id, version, "succeeded", "more votes for");

    const detail = await app.inject({
      method: "GET",
      url: `/api/v1/governance/proposals/${id}`,
      headers: { authorization: `Bearer ${proposerToken}` },
    });

    // A quorum failure and a cancellation cannot be told apart from the current state alone.
    const transitions = detail.json().transitions as { toState: string }[];
    expect(transitions.map((item) => item.toState)).toEqual([
      "review",
      "announced",
      "voting",
      "succeeded",
    ]);
  });

  it("state transitions require If-Match", async () => {
    const created = (await propose(proposerToken, {})).json();

    const response = await app.inject({
      method: "POST",
      url: `/api/v1/governance/proposals/${created.id}/transitions`,
      headers: {
        authorization: `Bearer ${proposerToken}`,
        "idempotency-key": idempotencyKey(),
      },
      payload: { toState: "review", reason: "start review" },
    });
    expect(response.statusCode).toBe(428);
  });

  it("a disallowed transition tells what can be done next", async () => {
    const created = (await propose(proposerToken, {})).json();

    // draft cannot go directly to voting.
    const response = await transition(created.id, created.version, "voting");
    expect(response.statusCode).toBe(409);
    expect(response.json().details.allowedTransitions).toContain("review");
  });

  it("cannot change a vote after voting closes", async () => {
    const { id, version } = await openVoting();
    await vote(voterToken, id, "for", "100");
    await transition(id, version, "succeeded", "more votes for");

    // A DB trigger blocks it. Changing one vote after the tally contradicts the recorded outcome.
    const response = await vote(voterToken, id, "against", "100");
    expect(response.statusCode).toBe(409);
  });

  it("cannot vote without governance permission", async () => {
    const { id } = await openVoting();
    const response = await vote(stewardToken, id, "for", "100");
    expect(response.statusCode).toBe(403);
  });

  it("protocol proposals are Registry-wide: another company's administrator sees them too", async () => {
    const created = (await propose(proposerToken, {})).json();

    const response = await app.inject({
      method: "GET",
      url: "/api/v1/governance/proposals",
      headers: { authorization: `Bearer ${await signIn(app, fx.operatorB)}` },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().items.map((item: { id: string }) => item.id)).toContain(created.id);
  });

  /**
   * Quorum denominator — 09 §9.6.
   *
   * Using the sum of cast votes as the denominator makes `turnout × D >= turnout × N` always
   * true, so quorum always passes. `no_quorum` then becomes structurally unreachable and a
   * single vote closes it. "Too little turnout" and "too many against" need different next steps.
   */
  it("cannot open voting without a quorum basis", async () => {
    const created = (await propose(proposerToken, {})).json();
    let version = created.version;
    for (const state of ["review", "announced"]) {
      version = (await transition(created.id, version, state)).json().version;
    }

    const response = await transition(created.id, version, "voting");
    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe("ELIGIBLE_WEIGHT_REQUIRED");
  });

  it("quorum uses total voting power, not cast votes, as the denominator", async () => {
    const { id } = await openVoting({
      eligibleWeight: "1000",
      quorumNumerator: 1,
      quorumDenominator: 4,
    });

    // 1/4 of 1000 = 250 is needed, but only 100 was cast.
    const response = await vote(voterToken, id, "for", "100");
    expect(response.json().tally.quorumMet).toBe(false);
    expect(response.json().tally.provisionalOutcome).toBe("no_quorum");
  });

  it("meeting quorum yields a passing outcome", async () => {
    const { id } = await openVoting({
      eligibleWeight: "1000",
      quorumNumerator: 1,
      quorumDenominator: 4,
    });

    const response = await vote(voterToken, id, "for", "250");
    expect(response.json().tally.quorumMet).toBe(true);
    expect(response.json().tally.provisionalOutcome).toBe("succeeded");
  });

  it("the response states the source of the quorum basis", async () => {
    const { id } = await openVoting({ eligibleWeight: "1000" });

    const detail = await app.inject({
      method: "GET",
      url: `/api/v1/governance/proposals/${id}`,
      headers: { authorization: `Bearer ${proposerToken}` },
    });

    // A quorum computed from a manually entered value must not be read as on-chain evidence.
    expect(detail.json().eligibleWeight).toBe("1000");
    expect(detail.json().eligibleWeightSource).toBe("manual");
  });

  it("cannot change the quorum basis after voting opens", async () => {
    const { id } = await openVoting({ eligibleWeight: "1000" });

    // Whoever can edit the denominator can edit the outcome.
    await expect(
      fx.sql`UPDATE core.governance_proposals SET eligible_weight = 1 WHERE id = ${id}`,
    ).rejects.toThrow(/cannot be changed/);
  });

  it("the audit record for opening a vote keeps the denominator source", async () => {
    const { id } = await openVoting({ eligibleWeight: "1000" });

    const [event] = await fx.sql<{ detail: Record<string, unknown> }[]>`
      SELECT detail FROM audit.events
      WHERE resource_id = ${id} AND command = 'governance.proposal.transitioned'
      ORDER BY occurred_at DESC LIMIT 1
    `;

    // Must be able to answer "where did the denominator come from at the time" later.
    expect(event!.detail).toMatchObject({
      toState: "voting",
      eligibleWeight: "1000",
      eligibleWeightSource: "manual",
    });
  });

  it("can close as no quorum", async () => {
    // While the denominator was the sum of cast votes, `no_quorum` was structurally
    // unreachable. No quorum and defeat need different next steps (09 §9.6).
    const { id, version } = await openVoting({
      eligibleWeight: "1000",
      quorumNumerator: 1,
      quorumDenominator: 4,
    });
    await vote(voterToken, id, "for", "100");

    const response = await transition(id, version, "no_quorum", "turnout too low");
    expect(response.statusCode).toBe(200);
    expect(response.json().state).toBe("no_quorum");
  });

  it("cannot create a proposal with a zero quorum denominator", async () => {
    // Not a division by zero: `turnout × D >= 0 × N` is always true, which reverts to
    // quorum always passing despite having a denominator.
    const response = await propose(proposerToken, { eligibleWeight: "0" });
    expect(response.statusCode).toBe(400);
  });
});

/**
 * On-chain snapshot — 09 §9.1, 04 §4.5.
 *
 * Pins **which space reads which token** once a token is linked. Protocol-space voters are
 * MPC holders; project-space voters are holders of that project's AT (09 §9.1). Using one
 * token address for both gives MPC holders weight over another project's disposition —
 * what 02 §2.4 rules 7 and 8 forbid.
 */
describeDb("Governance — on-chain snapshot", () => {
  let fx: TestFixture;
  let app: FastifyInstance;
  let proposerToken: string;
  let projectProposerToken: string;

  /** Reproduces a total-supply lookup failure. Failure means "unknown", not 0. */
  let totalSupplyFails = false;

  const TOTAL_SUPPLY = 1_000_000n * 10n ** 18n;

  /** Reading a wrong address returns 0. 0 cannot be a denominator. */
  let totalSupplyValue = TOTAL_SUPPLY;

  /** Snapshot balances by address (5 when unset), and every address the API read one for. */
  const balances = new Map<string, bigint>();
  const reads: string[] = [];

  const chain = {
    tokenAddress: `0x${"ab".repeat(20)}`,
    chainId: 31337,
    confirmationDepth: 12,
    headBlockNumber: async () => 1000,
    finalizedBlockNumber: async () => 995,
    readBalance: async ({ walletAddress }: { walletAddress: string }) => {
      reads.push(walletAddress);
      return balances.get(walletAddress) ?? 5n;
    },
    readTotalSupply: async () => {
      if (totalSupplyFails) throw new Error("archive node required");
      return totalSupplyValue;
    },
  };

  beforeAll(async () => {
    fx = await setupFixture();
    app = await buildServer(loadConfig(testEnv()), fx.appSql, { governanceChain: chain });
    proposerToken = await signIn(app, fx.proposerA);
    projectProposerToken = await signIn(app, await addGovernanceAccount(fx, "project_member"));
  });

  afterAll(async () => {
    await app.close();
    await fx.close();
  });

  async function openVoting(body: Record<string, unknown>, token = proposerToken) {
    const created = (
      await app.inject({
        method: "POST",
        url: "/api/v1/governance/proposals",
        headers: { authorization: `Bearer ${token}`, "idempotency-key": idempotencyKey() },
        payload: {
          space: "protocol",
          proposalType: "attestation_schema_approval",
          title: "schema change",
          rationale: "the current schema cannot express limitations",
          conflictDisclosure: "No conflict known to the proposer",
          executionMode: "record_only",
          ...body,
        },
      })
    ).json();

    let version = created.version;
    let last;
    for (const state of ["review", "announced", "voting"]) {
      last = await app.inject({
        method: "POST",
        url: `/api/v1/governance/proposals/${created.id}/transitions`,
        headers: {
          authorization: `Bearer ${token}`,
          "idempotency-key": idempotencyKey(),
          "if-match": `"${version}"`,
        },
        payload: { toState: state, reason: "next step" },
      });
      if (last.statusCode !== 200) break;
      version = last.json().version;
    }
    return last!;
  }

  it("a protocol proposal pins the snapshot block and total supply", () => {
    return openVoting({}).then((response) => {
      expect(response.statusCode).toBe(200);
      const body = response.json();

      // Uses a finalized block, not head (1000 - 12).
      expect(body.snapshotBlock).toBe("988");
      expect(body.weightSource).toBe("onchain_snapshot");
      expect(body.eligibleWeight).toBe(TOTAL_SUPPLY.toString());
      expect(body.eligibleWeightSource).toBe("onchain_total_supply");
    });
  });

  it("a project proposal does not read weight from the MPC token", async () => {
    // A project proposal is created and administered by a project proposer (02 §2.2).
    const response = await openVoting(
      {
        space: "project",
        projectId: fx.projectA,
        proposalType: "independent_valuation_request",
        eligibleWeight: "100",
      },
      projectProposerToken,
    );

    expect(response.statusCode).toBe(200);
    const body = response.json();

    // Project-space voters are holders of that project's AT. No AT contract exists yet, so
    // the on-chain snapshot path must stay closed.
    expect(body.snapshotBlock).toBeNull();
    expect(body.weightSource).toBe("manual");
    expect(body.eligibleWeightSource).toBe("manual");
  });

  /**
   * D9 with one wallet per account (0130): the voter's active wallet is the governance wallet. A
   * snapshot vote pins the wallet and weight it was first cast with, so a replace cannot vote the
   * same proposal again with another wallet's balance, and the old wallet's next holder cannot
   * vote its balance a second time.
   */
  describe("snapshot weight from the active wallet, across a replace", () => {
    const subjectOf = async (address: string) => {
      const [row] = await fx.sql<{ subject_id: string }[]>`
        SELECT subject_id FROM core.wallet_identities WHERE wallet_address = ${address} AND disabled_at IS NULL
      `;
      return row!.subject_id;
    };
    const vote = (proposalId: string, token: string, choice: "for" | "against") =>
      app.inject({
        method: "POST",
        url: `/api/v1/governance/proposals/${proposalId}/votes`,
        headers: { authorization: `Bearer ${token}`, "idempotency-key": idempotencyKey() },
        payload: { choice },
      });
    const stored = async (proposalId: string, subjectId: string) => {
      const [row] = await fx.sql<{ choice: string; weight: string; weight_wallet_address: string | null }[]>`
        SELECT choice, weight::text AS weight, weight_wallet_address FROM core.governance_votes
        WHERE proposal_id = ${proposalId} AND voter_subject_id = ${subjectId}
      `;
      return row;
    };

    it("requires the original chain for new weights and preserves a pinned vote across failover", async () => {
      const id = (await openVoting({})).json().id;
      const token = await signIn(app, await addGovernanceAccount(fx, "project_member"));
      const count = reads.length;
      try {
        chain.chainId = 56;
        const refused = await vote(id, token, "for");
        expect(refused.json().code).toBe("VOTE_WEIGHT_UNAVAILABLE");
        expect(reads).toHaveLength(count);
        chain.chainId = 31337;
        expect((await vote(id, token, "for")).statusCode).toBe(200);
        chain.chainId = 56;
        expect((await vote(id, token, "against")).statusCode).toBe(200);
        expect(reads).toHaveLength(count + 1);
      } finally {
        chain.chainId = 31337;
      }
    });

    it("refuses manual weight against an on-chain denominator missing its snapshot", async () => {
      const source = (await openVoting({})).json().id;
      const token = await signIn(app, await addGovernanceAccount(fx, "project_member"));
      const [copy] = await fx.sql`
        INSERT INTO core.governance_proposals (
          id, space, proposal_type, title, rationale, proposer_subject_id, quorum_numerator, quorum_denominator,
          threshold_numerator, threshold_denominator, eligible_weight, eligible_weight_source, state, voting_opens_at, conflict_disclosure, execution_mode
        )
        SELECT gen_random_uuid(), space, proposal_type, title, rationale, proposer_subject_id, quorum_numerator, quorum_denominator,
          threshold_numerator, threshold_denominator, eligible_weight, eligible_weight_source, state, voting_opens_at, conflict_disclosure, execution_mode
        FROM core.governance_proposals WHERE id = ${source} RETURNING id
      `;
      const response = await app.inject({
        method: "POST", url: `/api/v1/governance/proposals/${copy!.id}/votes`,
        headers: { authorization: `Bearer ${token}`, "idempotency-key": idempotencyKey() },
        payload: { choice: "for", weight: "1000000" },
      });
      expect(response.json().code).toBe("VOTE_WEIGHT_UNAVAILABLE");
    });

    it("cannot consume snapshot weight with an active wallet on a different chain", async () => {
      const account = await addGovernanceAccount(fx, "project_member");
      const token = await signIn(app, account);
      const id = (await openVoting({})).json().id;
      await fx.sql`UPDATE core.wallet_identities SET chain_id = 97 WHERE wallet_address = ${account.address}`;
      const count = reads.length;
      expect((await vote(id, token, "for")).json().code).toBe("GOVERNANCE_WALLET_REQUIRED");
      expect(reads).toHaveLength(count);
    });

    it("refuses a voter with no signing wallet rather than counting zero", async () => {
      const opened = await openVoting({});
      const walletless = await addGovernanceAccount(fx, "project_member");
      const subjectId = await subjectOf(walletless.address);
      await fx.sql`UPDATE core.wallet_identities SET disabled_at = now() WHERE wallet_address = ${walletless.address}`;
      const token = await issueTestSession(fx.appSql, subjectId, {
        firstFactor: "email_code",
        secondFactor: "passkey",
      });
      const refused = await vote(opened.json().id, token, "for");
      expect(refused.statusCode).toBe(422);
      expect(refused.json().code).toBe("GOVERNANCE_WALLET_REQUIRED");
    });

    it("pins the first vote's wallet and weight: a replace changes the choice, never the weight", async () => {
      const opened = await openVoting({});
      expect(opened.statusCode).toBe(200);
      const id = opened.json().id as string;
      const voter = await addGovernanceAccount(fx, "project_member");
      const voterSubject = await subjectOf(voter.address);
      const token = await signIn(app, voter);
      balances.set(voter.address, 5n);

      expect((await vote(id, token, "for")).statusCode).toBe(200);
      expect(await stored(id, voterSubject)).toEqual({ choice: "for", weight: "5", weight_wallet_address: voter.address });

      // The voter replaces their wallet with one holding more at the snapshot block.
      const passkey = await issueTestSession(fx.appSql, voterSubject, {
        firstFactor: "email_code",
        secondFactor: "passkey",
      });
      const richer = newAccount();
      balances.set(richer.address, 70n);
      const replaced = await bindWalletByProof(app, passkey, richer.account, "rotation", voter.account);
      expect(replaced.statusCode, replaced.body).toBe(200);
      // Rebinding a wallet does not confer identity assurance on its new address.
      await fx.sql`UPDATE core.wallet_identities SET assurance_level = 'identity_bound' WHERE subject_id = ${voterSubject} AND disabled_at IS NULL`;
      await syncSubjectAssurance(fx.sql);
      reads.length = 0;

      const again = await vote(id, token, "against");
      expect(again.statusCode, again.body).toBe(200);
      // Same subject, same weight, same weight wallet: the new wallet's balance is never read.
      expect(await stored(id, voterSubject)).toEqual({ choice: "against", weight: "5", weight_wallet_address: voter.address });
      expect(reads).not.toContain(richer.address);
      const [count] = await fx.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM core.governance_votes WHERE proposal_id = ${id}
      `;
      expect(count!.n).toBe(1);

      // The old wallet's next holder binds it by proof and tries to vote its balance again.
      const holder = await addGovernanceAccount(fx, "project_member");
      const holderSubject = await subjectOf(holder.address);
      const holderToken = await signIn(app, holder);
      const holderPasskey = await issueTestSession(fx.appSql, holderSubject, {
        firstFactor: "email_code",
        secondFactor: "passkey",
      });
      const rebound = await bindWalletByProof(app, holderPasskey, voter.account, "rotation", holder.account);
      expect(rebound.statusCode, rebound.body).toBe(200);
      await fx.sql`UPDATE core.wallet_identities SET assurance_level = 'identity_bound' WHERE subject_id = ${holderSubject} AND disabled_at IS NULL`;
      await syncSubjectAssurance(fx.sql);
      const twice = await vote(id, holderToken, "for");
      expect(twice.statusCode).toBe(409);
      expect(twice.json().code).toBe("GOVERNANCE_WALLET_ALREADY_VOTED");
      expect(await stored(id, holderSubject)).toBeUndefined();

      // On a new proposal, the replacement wallet is the weight source.
      const next = await openVoting({});
      expect((await vote(next.json().id, token, "for")).statusCode).toBe(200);
      expect(await stored(next.json().id, voterSubject)).toEqual({
        choice: "for",
        weight: "70",
        weight_wallet_address: richer.address,
      });
    });

    it("the database pins a snapshot vote's weight wallet and weight, even for the owner", async () => {
      const opened = await openVoting({});
      const voter = await addGovernanceAccount(fx, "project_member");
      const voterSubject = await subjectOf(voter.address);
      expect((await vote(opened.json().id, await signIn(app, voter), "for")).statusCode).toBe(200);
      await expect(
        fx.sql`UPDATE core.governance_votes SET weight = 999 WHERE voter_subject_id = ${voterSubject}`,
      ).rejects.toThrow(/GOVERNANCE_VOTE_WEIGHT_PINNED/);
      await expect(
        fx.sql`UPDATE core.governance_votes SET weight_wallet_address = ${newAccount().address} WHERE voter_subject_id = ${voterSubject}`,
      ).rejects.toThrow(/GOVERNANCE_VOTE_WEIGHT_PINNED/);
    });

    it("pins a snapshot vote's weight even with no recorded weight wallet (a vote from before 0130)", async () => {
      const opened = await openVoting({});
      const proposalId = opened.json().id as string;
      const voter = await addGovernanceAccount(fx, "project_member");
      const voterSubject = await subjectOf(voter.address);
      await fx.sql`
        INSERT INTO core.governance_votes (id, proposal_id, voter_subject_id, choice, weight)
        VALUES (${randomUUID()}, ${proposalId}, ${voterSubject}, 'for', 5)
      `;
      await expect(
        fx.sql`UPDATE core.governance_votes SET weight = 999 WHERE voter_subject_id = ${voterSubject}`,
      ).rejects.toThrow(/GOVERNANCE_VOTE_WEIGHT_PINNED/);
      // The voter may still change their choice; the weight stays the recorded one.
      const again = await vote(proposalId, await signIn(app, voter), "against");
      expect(again.statusCode, again.body).toBe(200);
      expect(await stored(proposalId, voterSubject)).toEqual({ choice: "against", weight: "5", weight_wallet_address: null });
    });
  });

  it("caps voting at finality and refuses unavailable finality without a manual fallback", async () => {
    const previous = chain.finalizedBlockNumber;
    try {
      chain.finalizedBlockNumber = async () => 980;
      expect((await openVoting({})).json().snapshotBlock).toBe("980");
      chain.finalizedBlockNumber = async () => { throw new Error("private provider"); };
      const refused = await openVoting({ eligibleWeight: "42" });
      expect(refused.json().code).toBe("ELIGIBLE_WEIGHT_UNAVAILABLE");
      expect(refused.body).not.toContain("private provider");
    } finally {
      chain.finalizedBlockNumber = previous;
    }
  });

  it("cannot open a manual vote when the token snapshot would be block zero", async () => {
    try {
      chain.confirmationDepth = 1000;
      const response = await openVoting({ eligibleWeight: "42" });
      expect(response.json().code).toBe("ELIGIBLE_WEIGHT_UNAVAILABLE");
    } finally {
      chain.confirmationDepth = 12;
    }
  });

  it("cannot open voting when total supply cannot be read", async () => {
    totalSupplyFails = true;
    try {
      const response = await openVoting({});

      expect(response.body).not.toContain("archive node required");
      // Reading a lookup failure as 0 makes quorum always pass.
      expect(response.statusCode).toBe(422);
      expect(response.json().code).toBe("ELIGIBLE_WEIGHT_UNAVAILABLE");
    } finally {
      totalSupplyFails = false;
    }
  });

  it("cannot open voting when total supply reads as 0", async () => {
    totalSupplyValue = 0n;
    try {
      const response = await openVoting({});

      // The lookup succeeded but cannot serve as a denominator: 0 makes quorum always pass.
      // A wrong address also reads as 0, so it must not pass silently.
      expect(response.statusCode).toBe(422);
      expect(response.json().code).toBe("ELIGIBLE_WEIGHT_ZERO");
    } finally {
      totalSupplyValue = TOTAL_SUPPLY;
    }
  });
});
