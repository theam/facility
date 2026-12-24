import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseAgentManifest } from "@facility/agents";
import { generateApiKey, newId } from "@facility/core";
import {
  apiKeys,
  attentionItems,
  createDb,
  githubInstallations,
  migrate,
  projectRepositories,
  projects,
  seed,
  storyEvidenceEvents,
  turnEvents,
  turns,
} from "@facility/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentCatalogService } from "../src/agents/catalog.js";
import { buildApp, mintSessionCookie } from "../src/app.js";
import { GithubWorkspaceCredentialBroker } from "../src/github/workspace-credentials.js";
import {
  planExecutionStillAuthorized,
  readPlanExecutionReceipt,
} from "../src/stories/workflow-execution.js";
import { createStoryDomain, type StoryDomain } from "../src/story-domain.js";
import { TurnDispatcher } from "../src/turns/dispatcher.js";
import {
  type AgentEngine,
  AgentEngineRegistry,
  type AgentTurnRequest,
  type AgentTurnResult,
} from "../src/turns/engines.js";
import { TurnGitEvidenceService } from "../src/turns/git-evidence.js";
import type { AppConfig } from "../src/types.js";
import { recoverQueuedTurns } from "../src/worker.js";
import { FakeWorkspaceRuntime } from "../src/workspaces/fake.js";
import {
  ProjectEnvironmentService,
  parseProjectManifest,
} from "../src/workspaces/project-environment.js";

const databaseUrl =
  process.env.DATABASE_URL ?? "postgres://facility:facility@127.0.0.1:5461/facility_test";

async function runCmd(executable: string, args: string[], cwd?: string) {
  await new Promise<void>((resolve, reject) => {
    execFile(executable, args, { cwd }, (error, _stdout, stderr) => {
      if (error) reject(new Error(stderr || error.message));
      else resolve();
    });
  });
}

async function createBareRepo(root: string, owner: string, name: string) {
  const bare = join(root, owner, `${name}.git`);
  const work = join(root, "seed", name);
  await mkdir(join(root, owner), { recursive: true });
  await mkdir(work, { recursive: true });
  await runCmd("git", ["init", "--bare", "--initial-branch=main", bare]);
  await runCmd("git", ["init", "--initial-branch=main"], work);
  await writeFile(join(work, "README.md"), "# workflow-deferred\n");
  await runCmd("git", ["add", "README.md"], work);
  await runCmd(
    "git",
    ["-c", "user.name=Facility Test", "-c", "user.email=test@example.com", "commit", "-m", "init"],
    work,
  );
  await runCmd("git", ["remote", "add", "origin", bare], work);
  await runCmd("git", ["push", "origin", "main"], work);
}

const plannerSource = `---
name: planner
description: Plans stories.
engine: codex
model: gpt-5.5
enabled: true
triggers:
  - type: manual
  - type: ui
---
Plan the work.
`;

const builderSource = `---
name: builder
description: Implements approved plans.
engine: codex
model: gpt-5.5
enabled: true
triggers:
  - type: manual
  - type: ui
---
Implement the approved plan.
`;

describe("rate-limit-deferred turn plan-execution receipts", () => {
  const { db, client } = createDb(databaseUrl);
  const orgId = "org_local";
  const userId = "user_local_admin";
  const projectId = newId("proj");
  const repoId = newId("repo");
  const installationRowId = newId("ghi");
  const owner = projectId;
  const repoName = "app";
  const planner = parseAgentManifest(plannerSource, ".agents/planner.md");

  let root: string;
  let remotes: string;
  let runtime: FakeWorkspaceRuntime;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let domain: StoryDomain;
  let dispatcher: TurnDispatcher;
  let cookie: string;
  let apiKey: string;
  let credentialFailure: unknown;

  const config: AppConfig = {
    databaseUrl,
    secretMasterKey: Buffer.alloc(32, 7).toString("base64"),
    port: 0,
    publicUrl: "http://127.0.0.1:4400",
    webUrl: "https://facility.test",
    workspaceImage: "facility-runner:test",
    workspaceDriver: "docker",
    facilityInsecureDev: true,
    logLevel: "silent",
  };

  class HeartbeatObservingEngine implements AgentEngine {
    readonly name = "codex" as const;
    startedTurnIds: string[] = [];
    waitForHeartbeatMs = 0;

    async run(request: AgentTurnRequest): Promise<AgentTurnResult> {
      this.startedTurnIds.push(request.turnId);
      if (this.waitForHeartbeatMs > 0) {
        await new Promise<void>((resolve, reject) => {
          if (request.signal?.aborted) {
            reject(new Error("Turn aborted before work completed (lease lost)"));
            return;
          }
          const onAbort = () => {
            clearTimeout(timer);
            reject(new Error("Turn aborted by TurnLeaseHeartbeat (lease lost)"));
          };
          const timer = setTimeout(() => {
            request.signal?.removeEventListener("abort", onAbort);
            resolve();
          }, this.waitForHeartbeatMs);
          request.signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
      return {
        nativeSessionId: `codex-${request.manifest.name}-${request.turnId}`,
        output: "Completed approved work.",
        progress: [],
        events: [],
        exitCode: 0,
        stderr: "",
        durationMs: this.waitForHeartbeatMs || 10,
      };
    }
  }

  const engine = new HeartbeatObservingEngine();
  const policyPath = `/v1/projects/${projectId}/workflow-policy`;
  const storyPath = (storyId: string) => `/v1/projects/${projectId}/workspace-stories/${storyId}`;
  const post = (
    url: string,
    payload: Record<string, unknown> & { idempotency_key: string },
    auth: Record<string, string> = { cookie },
  ) =>
    app.inject({
      method: "POST",
      url,
      headers: { ...auth, "idempotency-key": payload.idempotency_key },
      payload,
    });

  async function saveWorkflowPolicy(planApprovalAgents: string[], holdAfterFailure = false) {
    const current = (
      await app.inject({ url: policyPath, headers: { authorization: `Bearer ${apiKey}` } })
    ).json();
    const review = await post(`${policyPath}/review`, {
      expected_revision: current.revision,
      policy: {
        planApprovalAgents,
        holdAfterFailure,
        requireDeliveryAcceptance: false,
        requirePreviewForAcceptance: false,
      },
      idempotency_key: randomUUID(),
    });
    expect(review.statusCode, review.body).toBe(200);
    const body = review.json();
    const confirmed = await post(`${policyPath}/confirm`, {
      expected_revision: body.expectedRevision,
      policy: body.policy,
      nonce: body.nonce,
      expires_at: body.expiresAt,
      proof: body.proof,
      idempotency_key: randomUUID(),
    });
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    return confirmed.json() as { revision: number };
  }

  async function proposeAndApprovePlan(
    storyId: string,
    expectedRevision: number,
    expectedDecisionRevision: number,
    markdown: string,
  ) {
    const proposed = await post(
      `${storyPath(storyId)}/plan`,
      {
        expected_revision: expectedRevision,
        markdown,
        repositories: [`${owner}/${repoName}`],
        agents: ["builder"],
        idempotency_key: randomUUID(),
      },
      { authorization: `Bearer ${apiKey}` },
    );
    expect(proposed.statusCode, proposed.body).toBe(200);
    const req = await post(
      `${storyPath(storyId)}/plan/decisions`,
      {
        expected_revision: expectedRevision + 1,
        expected_decision_revision: expectedDecisionRevision,
        intent: "approve",
        idempotency_key: randomUUID(),
      },
      { authorization: `Bearer ${apiKey}` },
    );
    expect(req.statusCode, req.body).toBe(200);
    const decisionUrl = `${storyPath(storyId)}/plan/decisions/${req.json().request.id}`;
    const reviewed = await app.inject({ url: decisionUrl, headers: { cookie } });
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    const confirmed = await post(`${decisionUrl}/confirm`, {
      proof: reviewed.json().proof,
      idempotency_key: randomUUID(),
    });
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    return confirmed.json().decision as {
      id: string;
      planRevision: number;
      decisionRevision: number;
    };
  }

  async function setupDeferredBuilderTurn(label: string) {
    const initialPolicy = await saveWorkflowPolicy(["builder"], false);
    const started = await domain.stories.start({
      orgId,
      projectId,
      provider: "manual",
      externalId: `${label}-${randomUUID()}`,
      title: `Deferred receipt (${label})`,
      agent: planner,
      message: "Create workspace with ungated planner first",
      messageDedupeKey: randomUUID(),
      actor: { type: "user", id: userId },
      workspace: { image: "facility-runner:test", ports: [] },
    });
    const plannerTurn = started.queued.turn;
    if (!plannerTurn) throw new Error("expected initial planner turn");
    engine.waitForHeartbeatMs = 0;
    const plannerResult = await dispatcher.dispatch({ orgId, projectId, turnId: plannerTurn.id });
    expect(plannerResult, JSON.stringify(plannerResult)).toMatchObject({ state: "succeeded" });

    const d1 = await proposeAndApprovePlan(started.story.id, 0, 0, "Plan r1: initial approach");
    const msgRes = await post(
      `${storyPath(started.story.id)}/messages`,
      {
        agent: "builder",
        message: "Implement the approved plan",
        idempotency_key: randomUUID(),
      },
      { cookie, "x-facility-surface": "ui" },
    );
    expect(msgRes.statusCode, msgRes.body).toBe(202);
    const turnId = msgRes.json().queued.turn.id as string;

    await deferForRateLimit(turnId);
    return { storyId: started.story.id, turnId, d1, policyRevision: initialPolicy.revision };
  }

  async function deferForRateLimit(turnId: string) {
    credentialFailure = Object.assign(new Error("API rate limit exceeded"), {
      status: 403,
      response: {
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 900),
        },
      },
    });
    try {
      const deferred = await dispatcher.dispatch({ orgId, projectId, turnId });
      expect(deferred).toMatchObject({
        claimed: true,
        state: "queued",
        retryAfter: expect.any(Date),
      });
    } finally {
      credentialFailure = undefined;
    }

    const [deferredTurn] = await db.select().from(turns).where(eq(turns.id, turnId));
    expect(deferredTurn).toMatchObject({ state: "queued", startedAt: null });
    const events = await db.select().from(turnEvents).where(eq(turnEvents.turnId, turnId));
    expect(events.some((event) => event.type === "turn.deferred")).toBe(true);
  }

  async function expireRetryAndRecover(turnId: string) {
    await db
      .update(turns)
      .set({ retryAfter: new Date(Date.now() - 1_000) })
      .where(eq(turns.id, turnId));
    const recovered: string[] = [];
    await recoverQueuedTurns(db, async (_queue, data) => {
      if (data.turnId === turnId) recovered.push(String(data.turnId));
    });
    expect(recovered).toEqual([turnId]);
  }

  beforeAll(async () => {
    await migrate(databaseUrl);
    await seed(databaseUrl, { includeDemoData: true });
    root = await mkdtemp(join(tmpdir(), "facility-deferred-receipt-"));
    remotes = join(root, "remotes");
    await createBareRepo(remotes, owner, repoName);

    runtime = new FakeWorkspaceRuntime(join(root, "workspaces"));

    await db
      .insert(projects)
      .values({ id: projectId, orgId, name: "Deferred Receipt", slug: projectId });
    await db.insert(githubInstallations).values({
      id: installationRowId,
      orgId,
      installationId: Math.floor(Math.random() * 1_000_000_000) + 50_000,
      accountId: 456,
      accountLogin: owner,
      targetType: "Organization",
    });
    await db.insert(projectRepositories).values({
      id: repoId,
      orgId,
      projectId,
      installationId: installationRowId,
      owner,
      name: repoName,
      role: "primary",
      defaultBranch: "main",
    });
    const generated = await generateApiKey("fak");
    apiKey = generated.secret;
    await db.insert(apiKeys).values({
      id: generated.id,
      orgId,
      name: "Deferred Receipt Key",
      prefix: generated.lookup,
      last4: generated.last4,
      hash: generated.hash,
      scopeType: "project",
      projectId,
      roleId: "role_bundled_owner",
    });
    cookie = `facility_session=${await mintSessionCookie(config, userId, orgId)}`;

    const catalog = new AgentCatalogService(db, {
      load: async () => ({
        repositoryId: repoId,
        commitSha: "a".repeat(40),
        sources: [
          { file: ".agents/planner.md", source: plannerSource },
          { file: ".agents/builder.md", source: builderSource },
        ],
      }),
    });
    await catalog.sync(orgId, projectId);

    const manifestSource = {
      load: async () =>
        parseProjectManifest(`
version: 1
repositories:
  primary: github.com/${owner}/${repoName}
  related: []
environment:
  setup: printf setup > .setup-complete
  start: mkdir -p .dev && printf running > .dev/status
  ready: test -f .dev/status
`),
    };

    const credentials = new GithubWorkspaceCredentialBroker(db, async () => {
      if (credentialFailure) throw credentialFailure;
      return {
        gitIdentity: { name: "facility[bot]", email: "123+facility[bot]@users.noreply.github.com" },
        token: "ghs_test_token",
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      };
    });
    const environment = new ProjectEnvironmentService(db, runtime, pathToFileURL(remotes).href);

    domain = createStoryDomain({
      db,
      config,
      runtime,
      enqueue: async () => null,
      githubFactory: async () => {
        throw new Error("No live GitHub calls allowed");
      },
    });
    domain.catalog = catalog;
    dispatcher = new TurnDispatcher(
      db,
      domain.stories,
      catalog,
      credentials,
      manifestSource,
      environment,
      new AgentEngineRegistry([engine]),
      new TurnGitEvidenceService(db, runtime),
      domain.costs,
      runtime,
    );
    domain.dispatcher = dispatcher;
    app = await buildApp(config, { rateLimitMax: 10000, storyDomain: domain });
    vi.spyOn(app, "enqueue").mockResolvedValue(null);
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await client.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("succeeds across credential setup and heartbeat when plan and policy stay unchanged during deferral", async () => {
    const { storyId, turnId, d1 } = await setupDeferredBuilderTurn("control");
    await expireRetryAndRecover(turnId);

    engine.waitForHeartbeatMs = 2_400;
    const result = await dispatcher.dispatch({ orgId, projectId, turnId });

    expect(result, JSON.stringify(result)).toMatchObject({ claimed: true, state: "succeeded" });
    expect(engine.startedTurnIds.filter((id) => id === turnId)).toHaveLength(1);
    const workflow = (
      await app.inject({ url: `${storyPath(storyId)}/workflow`, headers: { cookie } })
    ).json();
    expect(workflow.execution.decision.id).toBe(d1.id);
    expect(workflow.execution.turns).toEqual([
      expect.objectContaining({ turnId, state: "succeeded" }),
    ]);
  }, 20_000);

  it("retains immutable evidence but only shows the new approval when re-admitted after a plan update", async () => {
    const { storyId, turnId, d1 } = await setupDeferredBuilderTurn("new-plan");
    const receipts = () =>
      db
        .select()
        .from(storyEvidenceEvents)
        .where(
          and(
            eq(storyEvidenceEvents.turnId, turnId),
            eq(storyEvidenceEvents.type, "workflow.execution_authorized"),
          ),
        );
    const [original] = await receipts();
    expect(original?.data).toMatchObject({ decisionId: d1.id });
    const scope = { orgId, projectId, storyId };

    expect(await readPlanExecutionReceipt(db, scope, turnId)).toBeNull();
    const workflowWhileDeferred = (
      await app.inject({ url: `${storyPath(storyId)}/workflow`, headers: { cookie } })
    ).json();
    expect(workflowWhileDeferred.execution.turns).toEqual([]);

    await expireRetryAndRecover(turnId);
    await deferForRateLimit(turnId);
    expect(engine.startedTurnIds).not.toContain(turnId);
    const d2 = await proposeAndApprovePlan(storyId, 1, 1, "Plan r2: refined approach");
    await expireRetryAndRecover(turnId);

    engine.waitForHeartbeatMs = 2_400;
    const result = await dispatcher.dispatch({ orgId, projectId, turnId });

    expect(result, JSON.stringify(result)).toMatchObject({ claimed: true, state: "succeeded" });
    expect(engine.startedTurnIds.filter((id) => id === turnId)).toHaveLength(1);
    expect(await readPlanExecutionReceipt(db, scope, turnId)).toMatchObject({
      decisionId: d2.id,
      planRevision: 2,
      decisionRevision: 2,
    });
    const [turnRow] = await db.select().from(turns).where(eq(turns.id, turnId));
    expect(turnRow && (await planExecutionStillAuthorized(db, scope, turnRow))).toBe(true);
    const workflowAfter = (
      await app.inject({ url: `${storyPath(storyId)}/workflow`, headers: { cookie } })
    ).json();
    expect(workflowAfter.execution.decision.id).toBe(d2.id);
    expect(workflowAfter.execution.turns).toEqual([
      expect.objectContaining({ turnId, state: "succeeded" }),
    ]);
    const openAttention = await db
      .select()
      .from(attentionItems)
      .where(and(eq(attentionItems.storyId, storyId), eq(attentionItems.status, "open")));
    expect(openAttention).toEqual([]);
    const history = await receipts();
    expect(history).toHaveLength(3);
    expect(history).toContainEqual(original);
  }, 20_000);

  it("keeps the turn on hold when the replacement plan has no approval", async () => {
    const { storyId, turnId } = await setupDeferredBuilderTurn("held");
    const replacement = await post(
      `${storyPath(storyId)}/plan`,
      {
        expected_revision: 1,
        markdown: "Plan r2 requires a new decision",
        repositories: [`${owner}/${repoName}`],
        agents: ["builder"],
        idempotency_key: randomUUID(),
      },
      { authorization: `Bearer ${apiKey}` },
    );
    expect(replacement.statusCode, replacement.body).toBe(200);
    await expireRetryAndRecover(turnId);
    const result = await dispatcher.dispatch({ orgId, projectId, turnId });
    expect(result).toMatchObject({ claimed: false, state: "held" });
    expect(engine.startedTurnIds).not.toContain(turnId);
    expect(await readPlanExecutionReceipt(db, { orgId, projectId, storyId }, turnId)).toBeNull();
  }, 20_000);

  it("succeeds ungated when plan approval is disabled while the turn is deferred", async () => {
    const { storyId, turnId } = await setupDeferredBuilderTurn("disable-gate");

    await saveWorkflowPolicy([], false);
    await expireRetryAndRecover(turnId);

    const result = await dispatcher.dispatch({ orgId, projectId, turnId });

    expect(result, JSON.stringify(result)).toMatchObject({ claimed: true, state: "succeeded" });
    expect(engine.startedTurnIds.filter((id) => id === turnId)).toHaveLength(1);
    expect(await readPlanExecutionReceipt(db, { orgId, projectId, storyId }, turnId)).toBeNull();
  }, 20_000);

  it("re-records the updated policy revision when workflow policy changes during deferral", async () => {
    const { storyId, turnId, policyRevision } = await setupDeferredBuilderTurn("policy-bump");

    const nextPolicy = await saveWorkflowPolicy(["builder"], true);
    expect(nextPolicy.revision).toBe(policyRevision + 1);
    await expireRetryAndRecover(turnId);

    const result = await dispatcher.dispatch({ orgId, projectId, turnId });

    expect(result, JSON.stringify(result)).toMatchObject({ claimed: true, state: "succeeded" });
    expect(engine.startedTurnIds.filter((id) => id === turnId)).toHaveLength(1);
    expect(await readPlanExecutionReceipt(db, { orgId, projectId, storyId }, turnId)).toMatchObject(
      { policyRevision: nextPolicy.revision },
    );
  }, 20_000);
});
