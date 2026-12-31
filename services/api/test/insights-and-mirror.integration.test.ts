import { randomUUID } from "node:crypto";
import { newId, reservationCents } from "@facility/core";
import {
  auditEvents,
  budgetReservations,
  createDb,
  githubBranches,
  githubChecks,
  githubCiEvents,
  githubInstallations,
  githubIssues,
  githubPullRequestReviews,
  githubPullRequests,
  githubWebhookEvents,
  migrate,
  orgs,
  projectBudgets,
  projectRepositories,
  projects,
  stories,
  storyConversations,
  storyDeliveryPullRequests,
  storyDeliveryScopes,
  storyEvidenceEvents,
  turnGitEvidence,
  turns,
  turnUsage,
  workspaces,
} from "@facility/db";
import { and, eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GithubMirrorService, restCiSignal, webhookCiSignal } from "../src/github/mirror.js";
import { BudgetPolicyError, CostBudgetService } from "../src/insights/costs.js";
import { InsightsService } from "../src/insights/overview.js";
import { ProjectBacklogService } from "../src/stories/backlog.js";

const databaseUrl =
  process.env.DATABASE_URL ?? "postgres://facility:facility@localhost:5461/facility_test";

async function canConnect() {
  const client = postgres(databaseUrl, { max: 1, connect_timeout: 10 });
  try {
    await client`select 1`;
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}

describe("cost controls, GitHub mirror, and backlog", async () => {
  const reachable = await canConnect();
  if (!reachable) {
    it.skip("Postgres is unreachable at DATABASE_URL; insights tests skipped", () => undefined);
    return;
  }

  const { db, client } = createDb(databaseUrl);
  const suffix = randomUUID().slice(0, 8);
  const orgId = newId("org");
  const otherOrgId = newId("org");
  const projectId = newId("proj");
  const installationId = newId("ghi");
  const repositoryId = newId("repo");
  const storyId = newId("story");
  const conversationId = newId("sess");
  const turnId = newId("turn");
  const workspaceId = newId("ws");

  beforeAll(async () => {
    await migrate(databaseUrl);
    await db.insert(orgs).values([
      { id: orgId, name: "Insights", slug: `insights-${suffix}`, settings: {} },
      { id: otherOrgId, name: "Other", slug: `other-${suffix}`, settings: {} },
    ]);
    await db.insert(projects).values({
      id: projectId,
      orgId,
      name: "Insights",
      slug: `insights-${suffix}`,
      settings: {},
    });
    await db.insert(githubInstallations).values({
      id: installationId,
      orgId,
      installationId: Math.floor(Math.random() * 1_000_000_000) + 500_000,
      accountId: 1,
      accountLogin: "acme",
      targetType: "Organization",
    });
    await db.insert(projectRepositories).values({
      id: repositoryId,
      orgId,
      projectId,
      installationId,
      owner: "acme",
      name: `app-${suffix}`,
      defaultBranch: "main",
      role: "primary",
    });
    await db.insert(stories).values({
      id: storyId,
      orgId,
      projectId,
      repositoryId,
      provider: "github",
      externalId: "issue:17",
      title: "Mirror the delivery pipeline",
      status: "working",
      branch: "facility/mirror",
      createdBy: { type: "user", id: "maintainer" },
    });
    await db.insert(storyConversations).values({
      id: conversationId,
      orgId,
      projectId,
      storyId,
    });
    await db.insert(workspaces).values({
      id: workspaceId,
      orgId,
      projectId,
      storyId,
      provider: "fake",
      volumeRef: `memory://${workspaceId}`,
      state: "running",
    });
    await db.insert(turns).values({
      id: turnId,
      orgId,
      projectId,
      storyId,
      conversationId,
      agentName: "builder",
      manifestHash: "hash",
      manifest: {},
      engine: "codex",
      model: "gpt-5.6-sol",
      state: "succeeded",
      triggerType: "mcp",
      createdBy: { type: "user", id: "maintainer" },
    });
    await db.insert(turnGitEvidence).values({
      turnId,
      orgId,
      projectId,
      storyId,
      workspaceId,
      engineSessionId: newId("esess"),
      initialBranch: "facility/mirror",
      initialSha: "0".repeat(40),
      finalBranch: "facility/mirror",
      finalSha: "a".repeat(40),
      commits: [
        {
          sha: "a".repeat(40),
          author: "Facility Builder",
          authoredAt: "2026-09-01T11:58:00+00:00",
          subject: "Implement the mirror",
        },
      ],
      startedAt: new Date("2026-09-01T11:55:00Z"),
      completedAt: new Date("2026-09-01T11:59:00Z"),
    });
  });

  afterAll(async () => {
    await client.end();
  });

  function turnFixture(
    id: string,
    scopedProjectId: string,
    scopedStoryId: string,
    scopedConversationId: string,
  ) {
    return {
      id,
      orgId,
      projectId: scopedProjectId,
      storyId: scopedStoryId,
      conversationId: scopedConversationId,
      agentName: "builder",
      manifestHash: "hash",
      manifest: {},
      engine: "claude_code" as const,
      model: "claude-haiku-4-5",
      state: "succeeded" as const,
      triggerType: "manual" as const,
      createdBy: { type: "user", id: "maintainer" },
    };
  }

  it("summarizes large webhook bodies in SQL without transferring their payloads", async () => {
    const otherProjectId = newId("proj");
    await db.insert(projects).values({
      id: otherProjectId,
      orgId,
      name: "Other project",
      slug: `other-project-${suffix}`,
      settings: {},
    });
    await db.insert(githubWebhookEvents).values([
      ...Array.from({ length: 32 }, (_, index) => ({
        id: randomUUID(),
        orgId,
        projectId,
        installationId,
        eventType: "check_run",
        payload: { body: "large-ignored-payload".repeat(8192) },
        error: index === 0 ? "failed delivery" : index === 1 ? "" : null,
      })),
      {
        id: randomUUID(),
        orgId,
        projectId: otherProjectId,
        installationId,
        eventType: "check_run",
        payload: {},
        error: "another project",
      },
    ]);
    const queries: string[] = [];
    const unsafe = client.unsafe.bind(client);
    const spy = vi
      .spyOn(client, "unsafe")
      .mockImplementation((...args: Parameters<typeof client.unsafe>) => {
        queries.push(args[0]);
        return unsafe(...args);
      });
    try {
      const insights = new InsightsService(db, new CostBudgetService(db));
      const overview = await insights.overview(orgId, projectId);
      expect(overview.github.webhookEvents).toBe(32);
      expect(overview.github.failedWebhooks).toBe(1);
      expect(overview.health).toBe("degraded");
      const query = queries.find((text) => text.includes('from "github_webhook_events"'));
      expect(query).toContain("count(*)");
      expect(query).not.toContain('"payload"');
      expect(query).not.toContain("select *");
      expect(JSON.stringify(overview)).not.toContain("large-ignored-payload");
      const foreign = await insights.overview(otherOrgId, projectId);
      expect(foreign.github.webhookEvents).toBe(0);
      expect(foreign.github.failedWebhooks).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("accounts one turn idempotently and blocks later turns after the monthly limit", async () => {
    const costs = new CostBudgetService(db);
    await db.insert(projectBudgets).values({
      id: newId("bud"),
      orgId,
      projectId,
      monthlyLimitCents: 1,
      warningPercent: 50,
      enabled: true,
    });
    // New catalog entries must pass the real budget guard and persist priced
    // usage without a provider-reported cost. Keep each turn below this budget.
    const claudeModels = [
      ["claude-fable-5-1", 0.07275],
      ["claude-opus-5-5", 0.0292],
      ["claude-sonnet-5-5", 0.0147],
      ["claude-opus-5", 0.03675],
    ] as const;
    for (const [model, expectedCents] of claudeModels) {
      await expect(costs.assertTurnAllowed(orgId, projectId, model)).resolves.toMatchObject({
        state: "ok",
      });
      const claudeTurnId = newId("turn");
      await db.insert(turns).values({
        id: claudeTurnId,
        orgId,
        projectId,
        storyId,
        conversationId,
        agentName: "builder",
        manifestHash: "hash",
        manifest: {},
        engine: "claude_code",
        model,
        state: "succeeded",
        triggerType: "mcp",
        createdBy: { type: "user", id: "maintainer" },
      });
      const claudeRecord = {
        orgId,
        projectId,
        storyId,
        turnId: claudeTurnId,
        agentName: "builder",
        engine: "claude_code",
        model,
        usage: {
          inputTokens: 10,
          outputTokens: 10,
          cacheReadTokens: 10,
          cacheWriteTokens: 10,
        },
        durationMs: 10,
        status: "succeeded" as const,
      };
      expect(await costs.record(claudeRecord)).toMatchObject({
        model,
        costCents: expectedCents,
        priced: true,
        source: "price_book",
      });
      expect(await costs.record(claudeRecord)).toBeNull();
    }
    expect((await costs.budgetState(orgId, projectId)).spentCents).toBeCloseTo(0.1534, 6);
    await expect(
      costs.assertTurnAllowed(orgId, projectId, "private-unpriced-model"),
    ).rejects.toMatchObject({ code: "budget_model_unpriced" });
    const record = {
      orgId,
      projectId,
      storyId,
      turnId,
      agentName: "builder",
      engine: "codex",
      model: "gpt-5.6-sol",
      usage: {
        inputTokens: 1_000,
        outputTokens: 1_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      durationMs: 10,
      status: "succeeded" as const,
    };
    await costs.record(record);
    await costs.record(record);
    expect(await db.select().from(turnUsage).where(eq(turnUsage.turnId, turnId))).toHaveLength(1);
    await expect(costs.assertTurnAllowed(orgId, projectId, "gpt-5.6-sol")).rejects.toMatchObject({
      code: "budget_exceeded",
    });
    for (const [model] of claudeModels) {
      await expect(costs.assertTurnAllowed(orgId, projectId, model)).rejects.toMatchObject({
        code: "budget_exceeded",
      });
    }
    await expect(
      costs.assertTurnAllowed(orgId, projectId, "private-unpriced-model"),
    ).rejects.toBeInstanceOf(BudgetPolicyError);
    expect(await costs.budgetState(otherOrgId, projectId)).toMatchObject({
      budget: null,
      spentCents: 0,
    });
  });

  it("reserves only one of two turns when the budget fits a single estimate", async () => {
    const estimate = reservationCents("claude-haiku-4-5", "turn");
    if (estimate === null || estimate <= 0) throw new Error("expected a priced turn reservation");
    const limit = Math.ceil(estimate);
    expect(limit).toBeLessThan(estimate * 2);

    const reserveProjectId = newId("proj");
    const reserveStoryId = newId("story");
    const reserveConversationId = newId("sess");
    const otherReserveStoryId = newId("story");
    const otherReserveConversationId = newId("sess");
    const turnA = newId("turn");
    const turnB = newId("turn");
    await db.insert(projects).values({
      id: reserveProjectId,
      orgId,
      name: "Reservations",
      slug: `reserve-${suffix}`,
      settings: {},
    });
    await db.insert(stories).values([
      {
        id: reserveStoryId,
        orgId,
        projectId: reserveProjectId,
        provider: "manual",
        externalId: `reserve-${suffix}`,
        title: "Reservation race",
        createdBy: { type: "user", id: "maintainer" },
      },
      {
        id: otherReserveStoryId,
        orgId,
        projectId: reserveProjectId,
        provider: "manual",
        externalId: `other-reserve-${suffix}`,
        title: "Concurrent reservation",
        createdBy: { type: "user", id: "maintainer" },
      },
    ]);
    await db.insert(storyConversations).values([
      {
        id: reserveConversationId,
        orgId,
        projectId: reserveProjectId,
        storyId: reserveStoryId,
      },
      {
        id: otherReserveConversationId,
        orgId,
        projectId: reserveProjectId,
        storyId: otherReserveStoryId,
      },
    ]);
    await db.insert(turns).values([
      {
        ...turnFixture(turnA, reserveProjectId, reserveStoryId, reserveConversationId),
        state: "queued",
      },
      {
        ...turnFixture(turnB, reserveProjectId, otherReserveStoryId, otherReserveConversationId),
        state: "queued",
      },
    ]);
    await db.insert(projectBudgets).values({
      id: newId("bud"),
      orgId,
      projectId: reserveProjectId,
      monthlyLimitCents: limit,
      warningPercent: 80,
      enabled: true,
    });

    const costs = new CostBudgetService(db);
    const results = await Promise.allSettled([
      db.transaction(async (tx) =>
        costs.reserveTurn(tx as unknown as typeof db, {
          orgId,
          projectId: reserveProjectId,
          storyId: reserveStoryId,
          turnId: turnA,
          model: "claude-haiku-4-5",
        }),
      ),
      db.transaction(async (tx) =>
        costs.reserveTurn(tx as unknown as typeof db, {
          orgId,
          projectId: reserveProjectId,
          storyId: otherReserveStoryId,
          turnId: turnB,
          model: "claude-haiku-4-5",
        }),
      ),
    ]);
    const admitted = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(admitted).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({ code: "budget_exceeded" }),
    });
    const held = await db
      .select()
      .from(budgetReservations)
      .where(eq(budgetReservations.projectId, reserveProjectId));
    expect(held).toHaveLength(1);
    expect(held[0]?.reservedCents).toBeCloseTo(estimate, 6);
    expect((await costs.budgetState(orgId, reserveProjectId)).spentCents).toBeCloseTo(estimate, 6);
    expect(await costs.budgetState(otherOrgId, reserveProjectId)).toMatchObject({
      budget: null,
      spentCents: 0,
    });

    const winnerId = held[0]?.turnId;
    const winnerStoryId = held[0]?.storyId;
    if (!winnerId || !winnerStoryId) throw new Error("expected the admitted turn");
    await costs.record({
      orgId,
      projectId: reserveProjectId,
      storyId: winnerStoryId,
      turnId: winnerId,
      agentName: "builder",
      engine: "claude_code",
      model: "claude-haiku-4-5",
      usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      durationMs: 5,
      status: "succeeded",
    });
    expect(
      await db
        .select()
        .from(budgetReservations)
        .where(eq(budgetReservations.projectId, reserveProjectId)),
    ).toEqual([]);
    const measured = (await costs.budgetState(orgId, reserveProjectId)).spentCents;
    expect(measured).toBeGreaterThan(0);
    expect(measured).toBeLessThan(estimate);

    const loserId = winnerId === turnA ? turnB : turnA;
    const loserStoryId = winnerId === turnA ? otherReserveStoryId : reserveStoryId;
    const second = await db.transaction(async (tx) =>
      costs.reserveTurn(tx as unknown as typeof db, {
        orgId,
        projectId: reserveProjectId,
        storyId: loserStoryId,
        turnId: loserId,
        model: "claude-haiku-4-5",
      }),
    );
    expect(second).toEqual(expect.any(String));
    await costs.record({
      orgId,
      projectId: reserveProjectId,
      storyId: loserStoryId,
      turnId: loserId,
      agentName: "builder",
      engine: "claude_code",
      model: "claude-haiku-4-5",
      durationMs: 1,
      status: "failed",
    });
    expect(
      await db
        .select()
        .from(budgetReservations)
        .where(eq(budgetReservations.projectId, reserveProjectId)),
    ).toEqual([]);
    expect((await costs.budgetState(orgId, reserveProjectId)).spentCents).toBeCloseTo(measured, 6);
  });

  it("mirrors issue, pull request, and CI webhooks into the story pipeline", async () => {
    const mirror = new GithubMirrorService(db, async () => {
      throw new Error("reconciliation is not used in this test");
    });
    const repository = {
      id: 1,
      full_name: `acme/app-${suffix}`,
      name: `app-${suffix}`,
      owner: { login: "acme" },
    };
    await mirror.handleWebhook({
      id: "delivery-issue",
      orgId,
      eventType: "issues",
      payload: {
        action: "opened",
        repository,
        issue: {
          number: 17,
          title: "Mirror the delivery pipeline",
          body: "Acceptance criteria",
          state: "open",
          html_url: "https://github.com/acme/app/issues/17",
          user: { login: "maintainer" },
          labels: [{ name: "feature" }],
          assignees: [{ login: "maintainer" }],
          comments: 2,
          created_at: "2026-09-01T10:00:00Z",
          updated_at: "2026-09-01T11:00:00Z",
        },
      },
    });
    await mirror.handleWebhook({
      id: "delivery-pr",
      orgId,
      eventType: "pull_request",
      payload: {
        action: "opened",
        repository,
        pull_request: {
          number: 23,
          title: "Implement the mirror",
          body: "Closes #17",
          state: "open",
          draft: false,
          html_url: "https://github.com/acme/app/pull/23",
          user: { login: "maintainer" },
          head: {
            ref: "facility/mirror",
            repo: { full_name: `acme/app-${suffix}` },
            sha: "a".repeat(40),
          },
          base: { ref: "main" },
          created_at: "2026-09-01T12:00:00Z",
          updated_at: "2026-09-01T12:00:00Z",
        },
      },
    });
    await mirror.handleWebhook({
      id: "delivery-branch",
      orgId,
      eventType: "push",
      payload: {
        repository,
        ref: "refs/heads/facility/mirror",
        after: "a".repeat(40),
      },
    });
    await mirror.handleWebhook({
      id: "delivery-review",
      orgId,
      eventType: "pull_request_review",
      payload: {
        repository,
        pull_request: {
          number: 23,
          title: "Implement the mirror",
          state: "open",
          draft: false,
          html_url: "https://github.com/acme/app/pull/23",
          head: {
            ref: "facility/mirror",
            repo: { full_name: `acme/app-${suffix}` },
            sha: "a".repeat(40),
          },
          base: { ref: "main" },
        },
        review: {
          id: 99,
          state: "approved",
          body: "Looks good.",
          html_url: "https://github.com/acme/app/pull/23#pullrequestreview-99",
          commit_id: "a".repeat(40),
          submitted_at: "2026-09-01T12:15:00Z",
          user: { login: "reviewer" },
        },
      },
    });
    await mirror.handleWebhook({
      id: "delivery-ci",
      orgId,
      eventType: "workflow_run",
      payload: {
        action: "completed",
        repository,
        workflow_run: {
          name: "verify",
          status: "completed",
          conclusion: "failure",
          head_sha: "a".repeat(40),
          pull_requests: [{ number: 23 }],
        },
      },
    });
    await mirror.handleWebhook({
      id: "delivery-check",
      orgId,
      eventType: "check_run",
      payload: {
        repository,
        check_run: {
          id: 101,
          name: "verify",
          status: "completed",
          conclusion: "failure",
          head_sha: "a".repeat(40),
          details_url: "https://github.com/acme/app/actions/runs/101",
          started_at: "2026-09-01T12:01:00Z",
          completed_at: "2026-09-01T12:10:00Z",
          pull_requests: [{ number: 23 }],
        },
      },
    });
    const stale = await mirror.handleWebhook({
      id: "delivery-stale-ci",
      orgId,
      eventType: "workflow_run",
      payload: {
        action: "completed",
        repository,
        workflow_run: {
          name: "stale",
          status: "completed",
          conclusion: "success",
          head_sha: "b".repeat(40),
          pull_requests: [{ number: 23 }],
        },
      },
    });
    expect(stale.ciUpdated).toBe(0);
    expect(
      await db.select().from(githubIssues).where(eq(githubIssues.repositoryId, repositoryId)),
    ).toMatchObject([{ number: 17, labels: ["feature"] }]);
    expect(
      await db
        .select()
        .from(githubPullRequests)
        .where(eq(githubPullRequests.repositoryId, repositoryId)),
    ).toMatchObject([
      { number: 23, closingIssues: [17], ciState: "failure", ciFailureNames: ["verify"] },
    ]);
    expect(
      await db.select().from(githubCiEvents).where(eq(githubCiEvents.repositoryId, repositoryId)),
    ).toHaveLength(1);
    expect(
      await db.select().from(githubBranches).where(eq(githubBranches.repositoryId, repositoryId)),
    ).toMatchObject([{ name: "facility/mirror", headSha: "a".repeat(40), deletedAt: null }]);
    expect(
      await db
        .select()
        .from(githubPullRequestReviews)
        .where(eq(githubPullRequestReviews.repositoryId, repositoryId)),
    ).toMatchObject([{ pullNumber: 23, reviewId: "99", state: "approved" }]);
    expect(
      await db.select().from(githubChecks).where(eq(githubChecks.repositoryId, repositoryId)),
    ).toMatchObject([{ pullNumber: 23, checkId: "101", conclusion: "failure" }]);
    expect(
      await db
        .select({ type: storyEvidenceEvents.type, turnId: storyEvidenceEvents.turnId })
        .from(storyEvidenceEvents)
        .where(eq(storyEvidenceEvents.storyId, storyId)),
    ).toEqual(
      expect.arrayContaining([
        { type: "github.pull_request_observed", turnId },
        { type: "github.branch_observed", turnId },
        { type: "github.review_observed", turnId },
        { type: "github.check_observed", turnId },
      ]),
    );
    const backlog = await new ProjectBacklogService(db).list(orgId, projectId, { phase: ["all"] });
    expect(backlog.items).toMatchObject([
      {
        key: `story:${storyId}`,
        phase: "attention",
        reason: "checks_failing",
        issue: { number: 17 },
        pullRequest: { number: 23, ciState: "failure" },
        attention: [{ source: "github", kind: "checks_failing" }],
      },
    ]);
  });

  it("rejects a mirror row that combines another tenant with this project repository", async () => {
    await expect(
      db.insert(githubIssues).values({
        id: newId("iss"),
        orgId: otherOrgId,
        projectId,
        repositoryId,
        number: 99,
        title: "Cross tenant",
        state: "open",
        htmlUrl: "https://example.invalid/99",
      }),
    ).rejects.toMatchObject({ cause: { code: "23503" } });
    expect(
      await db
        .select()
        .from(githubIssues)
        .where(and(eq(githubIssues.repositoryId, repositoryId), eq(githubIssues.number, 99))),
    ).toHaveLength(0);

    await expect(
      db.insert(auditEvents).values({
        id: newId("evt"),
        orgId: otherOrgId,
        projectId,
        actor: { type: "user", id: "cross-tenant" },
        action: "cross_tenant.invalid",
        target: { type: "project", id: projectId },
      }),
    ).rejects.toMatchObject({ cause: { code: "23503" } });
  });

  it("hydrates and refreshes reviews for a delivery-only child without changing source authority", async () => {
    const number = 1245,
      head = "f".repeat(40);
    const pull = {
      number,
      title: "Required child",
      state: "open",
      draft: false,
      head: { ref: "external/child-only", sha: head },
      base: { ref: "main" },
      html_url: "https://github.com/acme/app/pull/1245",
      updated_at: new Date().toISOString(),
    };
    let reviewState = "APPROVED";
    const request = vi.fn(async (route: string) => {
      if (route.endsWith("/branches") || route.endsWith("/issues")) return { data: [] };
      if (route.endsWith("/pulls")) return { data: [pull] };
      if (route.endsWith("/reviews"))
        return {
          data: [
            {
              id: 12450,
              state: reviewState,
              commit_id: head,
              user: { login: "reviewer" },
              submitted_at: new Date().toISOString(),
            },
          ],
        };
      if (route.endsWith("/status")) return { data: { state: "success", statuses: [] } };
      if (route.endsWith("/check-runs")) return { data: { check_runs: [] } };
      throw Error(route);
    });
    const mirror = new GithubMirrorService(db, async () => ({ request, rest: {} as never }));
    await mirror.syncProject(orgId, projectId);
    expect(request.mock.calls.filter(([route]) => route.endsWith("/reviews"))).toHaveLength(0);
    await db.insert(storyDeliveryScopes).values({
      orgId,
      projectId,
      storyId,
      revision: 1,
      declaredComplete: true,
      updatedBy: { type: "user", id: "maintainer" },
    });
    await db.insert(storyDeliveryPullRequests).values({
      orgId,
      projectId,
      storyId,
      repositoryId,
      pullNumber: number,
      required: true,
      isPrimary: true,
    });
    await mirror.syncProject(orgId, projectId);
    expect(request.mock.calls.filter(([route]) => route.endsWith("/reviews"))).toHaveLength(1);
    reviewState = "DISMISSED";
    await mirror.syncProject(orgId, projectId);
    const [review] = await db
      .select()
      .from(githubPullRequestReviews)
      .where(
        and(
          eq(githubPullRequestReviews.repositoryId, repositoryId),
          eq(githubPullRequestReviews.reviewId, "12450"),
        ),
      );
    expect(review?.state).toBe("dismissed");
    const [source] = await db.select().from(stories).where(eq(stories.id, storyId));
    expect(source?.pullRequestNumber).not.toBe(number);
    expect(request.mock.calls.filter(([route]) => route.endsWith("/reviews"))).toHaveLength(2);
  });

  it("periodically reconciles external branch, review, and check changes", async () => {
    const externalSha = "c".repeat(40);
    const mirror = new GithubMirrorService(db, async () => ({
      request: async (route: string) => {
        if (route.endsWith("/branches")) {
          return {
            data: [
              { name: "main", protected: true, commit: { sha: "d".repeat(40) } },
              { name: "facility/mirror", protected: false, commit: { sha: externalSha } },
            ],
          };
        }
        if (route.endsWith("/issues")) return { data: [] };
        if (route.endsWith("/pulls")) {
          return {
            data: [
              {
                number: 23,
                title: "Implement the mirror",
                body: "Closes #17",
                state: "open",
                draft: false,
                html_url: "https://github.com/acme/app/pull/23",
                user: { login: "maintainer" },
                head: {
                  ref: "facility/mirror",
                  repo: { full_name: `acme/app-${suffix}` },
                  sha: externalSha,
                },
                base: { ref: "main" },
                updated_at: "2026-09-03T10:00:00Z",
              },
            ],
          };
        }
        if (route.includes("/reviews")) {
          return {
            data: [
              {
                id: 200,
                state: "changes_requested",
                body: "Please add a regression test.",
                html_url: "https://github.com/acme/app/pull/23#pullrequestreview-200",
                commit_id: externalSha,
                submitted_at: "2026-09-03T10:05:00Z",
                user: { login: "reviewer" },
              },
            ],
          };
        }
        if (route.endsWith("/status")) return { data: { state: "pending", statuses: [] } };
        if (route.endsWith("/check-runs")) {
          return {
            data: {
              check_runs: [
                {
                  id: 201,
                  name: "verify",
                  status: "in_progress",
                  conclusion: null,
                  head_sha: externalSha,
                  details_url: "https://github.com/acme/app/actions/runs/201",
                },
              ],
            },
          };
        }
        throw new Error(`unexpected GitHub route ${route}`);
      },
      rest: {} as never,
    }));

    await expect(mirror.syncProject(orgId, projectId)).resolves.toMatchObject({
      repositories: 1,
      branches: 2,
      reviews: 1,
      checks: 1,
    });
    const externalEvidence = await db
      .select()
      .from(storyEvidenceEvents)
      .where(
        and(
          eq(storyEvidenceEvents.storyId, storyId),
          eq(storyEvidenceEvents.type, "github.branch_observed"),
        ),
      );
    expect(externalEvidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          turnId: null,
          data: expect.objectContaining({ actor: "external", headSha: externalSha }),
        }),
      ]),
    );
  });

  it.each([
    "success",
    "pending",
    null,
  ])("does not repeatedly fetch unchanged closed CI, including absent checks: %s", async (ciState) => {
    await db
      .delete(githubPullRequests)
      .where(
        and(eq(githubPullRequests.repositoryId, repositoryId), eq(githubPullRequests.number, 801)),
      );
    await db
      .delete(githubPullRequests)
      .where(
        and(eq(githubPullRequests.repositoryId, repositoryId), eq(githubPullRequests.number, 802)),
      );
    const pulls = [
      { number: 801, state: "closed", sha: "8".repeat(40) },
      { number: 802, state: "open", sha: "9".repeat(40) },
    ];
    const request = vi.fn(async (route: string) => {
      if (route.endsWith("/branches") || route.endsWith("/issues") || route.endsWith("/reviews"))
        return { data: [] };
      if (route.endsWith("/pulls"))
        return {
          data: pulls.map((pull) => ({
            number: pull.number,
            title: "Reconcile CI",
            state: pull.state,
            html_url: `https://github.com/acme/app/pull/${pull.number}`,
            head: { ref: `work/${pull.number}`, sha: pull.sha },
            base: { ref: "main" },
            updated_at: "2026-09-01T10:00:00Z",
          })),
        };
      if (route.endsWith("/status"))
        return {
          data: {
            state: ciState === "success" ? "pending" : ciState,
            total_count: 0,
            statuses: [],
          },
        };
      if (route.endsWith("/check-runs"))
        return {
          data: {
            check_runs:
              ciState === "success"
                ? [
                    {
                      id: 8011,
                      name: "verify",
                      app: { id: 12 },
                      status: "completed",
                      conclusion: "failure",
                      head_sha: pulls[0]?.sha,
                    },
                    {
                      id: 8012,
                      name: "verify",
                      app: { id: 12 },
                      status: "completed",
                      conclusion: "success",
                      head_sha: pulls[0]?.sha,
                    },
                  ]
                : [],
          },
        };
      throw new Error(`unexpected route ${route}`);
    });
    const mirror = new GithubMirrorService(db, async () => ({ request, rest: {} as never }));
    const ciRequests = () =>
      request.mock.calls.filter(
        ([route]) => route.endsWith("/status") || route.endsWith("/check-runs"),
      ).length;
    await mirror.syncProject(orgId, projectId);
    expect(ciRequests()).toBe(4);
    request.mockClear();
    await mirror.syncProject(orgId, projectId);
    expect(ciRequests()).toBe(2);
    const closed = (
      await db
        .select()
        .from(githubPullRequests)
        .where(
          and(
            eq(githubPullRequests.repositoryId, repositoryId),
            eq(githubPullRequests.number, 801),
          ),
        )
    )[0];
    expect(closed).toMatchObject({ ciState, ciHeadSha: pulls[0]?.sha });
    const closedPull = pulls[0];
    if (!closedPull) throw new Error("expected closed pull fixture");
    closedPull.sha = "7".repeat(40);
    request.mockClear();
    await mirror.syncProject(orgId, projectId);
    expect(ciRequests()).toBe(4);
  });

  it("keeps fork and unknown heads out of local story evidence across mirror reads", async () => {
    const mirror = new GithubMirrorService(db, async () => {
      throw new Error("unexpected GitHub request");
    });
    const repository = { full_name: `acme/app-${suffix}` };
    const number = 863;
    const branch = "local/work";
    const id = newId("story");
    await db.insert(stories).values({
      id,
      orgId,
      projectId,
      repositoryId,
      provider: "github",
      externalId: "issue:863",
      title: "Local work",
      status: "working",
      branch,
      createdBy: { type: "user", id: "maintainer" },
    });
    const pull = {
      number,
      title: "Changes",
      body: "Closes #863",
      html_url: "https://github.com/acme/app/pull/863",
      base: { ref: "main" },
      head: { ref: branch, sha: "a".repeat(40), repo: { id: 99, full_name: "other/app" } },
    };
    await mirror.handleWebhook({
      id: randomUUID(),
      orgId,
      eventType: "pull_request",
      payload: { repository, pull_request: pull },
    });
    const [saved] = await db
      .select()
      .from(githubPullRequests)
      .where(
        and(
          eq(githubPullRequests.repositoryId, repositoryId),
          eq(githubPullRequests.number, number),
        ),
      );
    expect(saved).toMatchObject({ headRepository: "other/app", headRepositoryId: 99 });
    // A check only carries the PR number. Its branch comes from the stored mirror.
    await mirror.handleWebhook({
      id: randomUUID(),
      orgId,
      eventType: "check_run",
      payload: {
        repository,
        check_run: {
          id: 1863,
          name: "build",
          status: "in_progress",
          head_sha: "b".repeat(40),
          pull_requests: [{ number }],
        },
      },
    });
    await mirror.handleWebhook({
      id: randomUUID(),
      orgId,
      eventType: "pull_request",
      payload: {
        repository,
        pull_request: { ...pull, head: { ref: branch, sha: "c".repeat(40), repo: null } },
      },
    });
    expect(
      (await db.select().from(stories).where(eq(stories.id, id)))[0]?.pullRequestNumber,
    ).toBeNull();
    expect(
      await db.select().from(storyEvidenceEvents).where(eq(storyEvidenceEvents.storyId, id)),
    ).toEqual([]);
    expect(
      (await new ProjectBacklogService(db).getStory(orgId, projectId, id))?.pullRequest,
    ).toBeNull();
    expect(
      await db
        .select()
        .from(storyEvidenceEvents)
        .where(
          and(
            eq(storyEvidenceEvents.storyId, storyId),
            eq(
              storyEvidenceEvents.externalKey,
              `pull:${repositoryId}:${number}:open:${pull.head.sha}:unknown`,
            ),
          ),
        ),
    ).toEqual([]);
  });

  it("recognizes reconciled merged pull requests from merged_at without a merged boolean", async () => {
    const mirror = new GithubMirrorService(db, async () => {
      throw new Error("reconciliation is not used in this test");
    });
    await mirror.handleWebhook({
      id: "delivery-rest-shaped-merged-pr",
      orgId,
      eventType: "pull_request",
      payload: {
        repository: {
          full_name: `acme/app-${suffix}`,
          name: `app-${suffix}`,
          owner: { login: "acme" },
        },
        pull_request: {
          number: 23,
          title: "Implement the mirror",
          body: "Closes #17",
          state: "closed",
          draft: false,
          html_url: "https://github.com/acme/app/pull/23",
          user: { login: "maintainer" },
          head: {
            ref: "facility/mirror",
            repo: { full_name: `acme/app-${suffix}` },
            sha: "a".repeat(40),
          },
          base: { ref: "main" },
          created_at: "2026-09-01T12:00:00Z",
          updated_at: "2026-09-02T12:00:00Z",
          closed_at: "2026-09-02T12:00:00Z",
          merged_at: "2026-09-02T12:00:00Z",
        },
      },
    });

    expect(
      await db
        .select({ state: githubPullRequests.state })
        .from(githubPullRequests)
        .where(eq(githubPullRequests.repositoryId, repositoryId)),
    ).toContainEqual({ state: "merged" });
    const backlog = await new ProjectBacklogService(db).list(orgId, projectId, {
      phase: ["in_progress"],
    });
    expect(backlog.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          phase: "in_progress",
          reason: "started",
          issue: expect.objectContaining({ number: 17 }),
          pullRequest: expect.objectContaining({ number: 23, state: "merged" }),
        }),
      ]),
    );
  });

  it.each([
    ["a check after a Reviewer turn", 301, "check", "reviewer"],
    ["a check after a no-commit Builder reply", 302, "check", "reply"],
    ["a check with two producers", 303, "check", "two producers"],
    ["a check with no producer", 304, "check", "no producer"],
    ["a branch head after a Reviewer turn", 305, "branch", "reviewer"],
    ["a PR head after a Reviewer turn", 306, "pull", "reviewer"],
    ["a deleted branch after a Reviewer turn", 307, "deleted", "reviewer"],
    ["a check on a commit the run moved past", 308, "check", "moved past"],
    ["a check after a run moved back to an older commit", 309, "check", "moved back"],
    ["a check after a failed capture", 310, "check", "capture error"],
  ] as const)("uses captured revision producers for %s", async (_name, number, kind, scenario) => {
    const headSha = number.toString(16).padStart(40, "0");
    const baseSha = "0".repeat(40);
    const branch = "facility/mirror";
    const builderTurnId = newId("turn");
    const laterTurnId = newId("turn");
    const engineSessionId = newId("esess");
    const commits = [
      {
        sha: headSha,
        author: "Facility Builder",
        authoredAt: "2026-09-04T10:01:00+00:00",
        subject: "Implement the change",
      },
    ];

    async function recordCapture(
      id: string,
      agentName: string,
      initialSha: string,
      startedAt: string,
      completedAt: string,
      capture: { finalSha?: string; commits?: typeof commits; captureError?: string } = {},
    ) {
      await db
        .insert(turns)
        .values({ ...turnFixture(id, projectId, storyId, conversationId), agentName });
      await db.insert(turnGitEvidence).values({
        turnId: id,
        orgId,
        projectId,
        storyId,
        workspaceId,
        engineSessionId: agentName === "reviewer" ? newId("esess") : engineSessionId,
        initialBranch: branch,
        initialSha,
        finalBranch: branch,
        finalSha: capture.finalSha ?? headSha,
        commits: capture.commits ?? (initialSha === headSha ? [] : commits),
        captureError: capture.captureError ?? null,
        startedAt: new Date(startedAt),
        completedAt: new Date(completedAt),
      });
    }

    const laterSha = "f".repeat(40);
    const builderCapture =
      scenario === "moved past"
        ? {
            finalSha: laterSha,
            commits: [
              ...commits,
              {
                sha: laterSha,
                author: "Facility Builder",
                authoredAt: "2026-09-04T10:01:30+00:00",
                subject: "Follow up",
              },
            ],
          }
        : scenario === "moved back"
          ? { commits: [] }
          : scenario === "capture error"
            ? { captureError: "git log failed" }
            : {};
    if (scenario !== "no producer") {
      await recordCapture(
        builderTurnId,
        "builder",
        scenario === "moved back" ? laterSha : baseSha,
        "2026-09-04T10:00:00Z",
        "2026-09-04T10:02:00Z",
        builderCapture,
      );
    }
    if (scenario !== "moved back") {
      await recordCapture(
        laterTurnId,
        scenario === "reviewer" ? "reviewer" : "builder",
        scenario === "two producers" ? baseSha : headSha,
        "2026-09-04T10:03:00Z",
        "2026-09-04T10:04:00Z",
      );
    }

    const repository = {
      full_name: `acme/app-${suffix}`,
      name: `app-${suffix}`,
      owner: { login: "acme" },
    };
    const observations = {
      check: {
        eventType: "check_run",
        evidenceType: "github.check_observed",
        payload: {
          action: "completed",
          check_run: {
            id: number,
            name: "verify",
            status: "completed",
            conclusion: "success",
            head_sha: headSha,
            started_at: "2026-09-04T10:05:00Z",
            completed_at: "2026-09-04T10:06:00Z",
            details_url: `https://github.com/${repository.full_name}/actions/runs/${number}`,
            pull_requests: [],
          },
        },
      },
      branch: {
        eventType: "push",
        evidenceType: "github.branch_observed",
        payload: { ref: `refs/heads/${branch}`, after: headSha },
      },
      deleted: {
        eventType: "push",
        evidenceType: "github.branch_deleted",
        payload: { ref: `refs/heads/${branch}-${number}`, after: baseSha, deleted: true },
      },
      pull: {
        eventType: "pull_request",
        evidenceType: "github.pull_request_observed",
        payload: {
          action: "opened",
          pull_request: {
            number,
            title: "Implement the change",
            state: "open",
            draft: false,
            html_url: `https://github.com/${repository.full_name}/pull/${number}`,
            head: { ref: branch, sha: headSha },
            base: { ref: "main" },
            updated_at: "2026-09-04T10:06:00Z",
          },
        },
      },
    };
    const { eventType, evidenceType, payload } = observations[kind];
    const mirror = new GithubMirrorService(db, async () => {
      throw new Error("reconciliation is not used in this test");
    });
    if (kind === "deleted") {
      await mirror.handleWebhook({
        id: `delivery-attribution-${number}-created`,
        orgId,
        eventType: "push",
        payload: { repository, ref: `refs/heads/${branch}-${number}`, after: headSha },
      });
    }
    await mirror.handleWebhook({
      id: `delivery-attribution-${number}`,
      orgId,
      eventType,
      payload: { repository, ...payload },
    });

    const observed = await db
      .select()
      .from(storyEvidenceEvents)
      .where(
        and(
          eq(storyEvidenceEvents.projectId, projectId),
          eq(storyEvidenceEvents.type, evidenceType),
          sql`${storyEvidenceEvents.data}->>'headSha' = ${headSha}`,
        ),
      );
    expect(observed).toHaveLength(1);
    const [evidence] = observed;
    expect(evidence).toMatchObject({ storyId });
    const expectedTurnId = scenario === "reviewer" || scenario === "reply" ? builderTurnId : null;
    expect(evidence?.turnId).toBe(expectedTurnId);
    expect(evidence?.data).toMatchObject({
      actor: expectedTurnId ? "facility-turn" : "external",
    });
  });
});

describe("GitHub CI signal parsing", () => {
  it("maps terminal failures and ignores unsupported events", () => {
    expect(
      webhookCiSignal("workflow_run", {
        workflow_run: {
          status: "completed",
          conclusion: "timed_out",
          head_sha: "a".repeat(40),
          pull_requests: [{ number: 4 }],
          name: "test",
        },
      }),
    ).toEqual({
      state: "failure",
      headSha: "a".repeat(40),
      pullNumbers: [4],
      failureNames: ["test"],
    });
    expect(webhookCiSignal("issues", {})).toBeNull();
  });

  it("combines commit statuses and check runs for reconciliation", () => {
    expect(
      restCiSignal(
        { state: "success", statuses: [] },
        {
          check_runs: [
            { name: "unit", status: "completed", conclusion: "success" },
            { name: "browser", status: "completed", conclusion: "failure" },
          ],
        },
      ),
    ).toEqual({ state: "failure", failureNames: ["browser"] });
    expect(
      restCiSignal(
        { state: "success", statuses: [] },
        { check_runs: [{ name: "unit", status: "in_progress", conclusion: null }] },
      ),
    ).toEqual({ state: "pending", failureNames: [] });
  });
});
