import { randomUUID } from "node:crypto";
import { generateApiKey, newId } from "@facility/core";
import {
  apiKeys,
  attentionItems,
  createDb,
  migrate,
  orgs,
  projects,
  roles,
  seed,
  stories,
  storyArtifacts,
  storyConversations,
  storyEvidenceEvents,
  storyMessages,
  turnEvents,
  turns,
} from "@facility/db";
import { and, eq, gt } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import type { AppConfig } from "../src/types.js";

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

/**
 * The story reading surfaces the web app pages through: the enriched
 * conversation, per-run activity, raw stored events, and the evidence timeline.
 * Rows are written directly so the shapes match what the dispatcher stores,
 * including an agent message recorded before final-response separation existed.
 */
describe("story reading routes", async () => {
  const reachable = await canConnect();
  if (!reachable) {
    it.skip("Postgres is unreachable at DATABASE_URL; story reading routes skipped", () =>
      undefined);
    return;
  }

  const { db, client } = createDb(databaseUrl);
  const suffix = randomUUID().slice(0, 8);
  const orgId = "org_local";
  const projectId = newId("proj");
  const otherProjectId = newId("proj");
  const otherOrgId = newId("org");
  const storyId = newId("story");
  const conversationId = newId("sess");
  const turnIds = Array.from({ length: 4 }, () => newId("turn"));
  const bigText = "L".repeat(30_000);
  const config: AppConfig = {
    databaseUrl,
    secretMasterKey: Buffer.alloc(32, 9).toString("base64"),
    port: 4400,
    publicUrl: "http://localhost:4400",
    webUrl: "http://localhost:3400",
    workspaceImage: "facility-runner:test",
    workspaceDriver: "docker",
    facilityInsecureDev: true,
    logLevel: "silent",
  };
  const app = await buildApp(config, { rateLimitMax: 10_000 });
  let viewerSecret = "";
  let otherProjectSecret = "";
  let otherOrgSecret = "";
  let noReadSecret = "";

  beforeAll(async () => {
    await migrate(databaseUrl);
    await seed(databaseUrl, { includeDemoData: true });
    await db.insert(orgs).values({
      id: otherOrgId,
      name: "Other tenant",
      slug: `other-tenant-${suffix}`,
      settings: {},
    });
    await db.insert(projects).values([
      { id: projectId, orgId, name: "Reading", slug: `reading-${suffix}`, settings: {} },
      {
        id: otherProjectId,
        orgId,
        name: "Other project",
        slug: `reading-other-${suffix}`,
        settings: {},
      },
    ]);
    const otherOrgRole = newId("role");
    const noReadRole = newId("role");
    await db.insert(roles).values([
      {
        id: otherOrgRole,
        orgId: otherOrgId,
        name: "owner",
        description: "Other tenant owner",
        permissions: ["*"],
      },
      {
        id: noReadRole,
        orgId,
        name: `analytics-only-${suffix}`,
        description: "No project read access",
        permissions: ["analytics:read"],
      },
    ]);
    const keys = await Promise.all(Array.from({ length: 4 }, () => generateApiKey("fak")));
    const [viewer, otherProject, otherOrg, noRead] = keys as [
      (typeof keys)[number],
      (typeof keys)[number],
      (typeof keys)[number],
      (typeof keys)[number],
    ];
    viewerSecret = viewer.secret;
    otherProjectSecret = otherProject.secret;
    otherOrgSecret = otherOrg.secret;
    noReadSecret = noRead.secret;
    await db.insert(apiKeys).values([
      {
        id: viewer.id,
        orgId,
        name: "viewer",
        prefix: viewer.lookup,
        last4: viewer.last4,
        hash: viewer.hash,
        scopeType: "project",
        projectId,
        roleId: "role_bundled_viewer",
      },
      {
        id: otherProject.id,
        orgId,
        name: "other project viewer",
        prefix: otherProject.lookup,
        last4: otherProject.last4,
        hash: otherProject.hash,
        scopeType: "project",
        projectId: otherProjectId,
        roleId: "role_bundled_viewer",
      },
      {
        id: otherOrg.id,
        orgId: otherOrgId,
        name: "other tenant owner",
        prefix: otherOrg.lookup,
        last4: otherOrg.last4,
        hash: otherOrg.hash,
        scopeType: "org",
        projectId: null,
        roleId: otherOrgRole,
      },
      {
        id: noRead.id,
        orgId,
        name: "analytics only",
        prefix: noRead.lookup,
        last4: noRead.last4,
        hash: noRead.hash,
        scopeType: "project",
        projectId,
        roleId: noReadRole,
      },
    ]);

    const at = (minutes: number) => new Date(Date.UTC(2026, 8, 10, 10, minutes));
    await db.insert(stories).values({
      id: storyId,
      orgId,
      projectId,
      provider: "manual",
      externalId: `reading-${suffix}`,
      title: "Reading story",
      status: "review",
      createdBy: { type: "user", id: "user_local_admin" },
      createdAt: at(0),
      updatedAt: at(0),
    });
    await db.insert(storyConversations).values({
      id: conversationId,
      orgId,
      projectId,
      storyId,
      nextSeq: 8,
    });
    const manifest = {
      name: "builder",
      description: "Builds",
      engine: "codex",
      model: "gpt-5.5",
      enabled: true,
      options: {},
      triggers: [{ type: "manual" }],
      file: ".agents/builder.md",
      prompt: "Build.",
      hash: "hash",
    };
    const turnRows = turnIds.map((id, index) => ({
      id,
      orgId,
      projectId,
      storyId,
      conversationId,
      agentName: index === 1 ? "architect" : "builder",
      manifestHash: "hash",
      manifest:
        index === 1 ? { ...manifest, engine: "claude_code", model: "claude-opus-4-8" } : manifest,
      engine: index === 1 ? "claude_code" : "codex",
      model: index === 1 ? "claude-opus-4-8" : "gpt-5.5",
      state: index === 2 ? "failed" : index === 3 ? "running" : "succeeded",
      triggerType: "ui",
      error: index === 2 ? "codex exited with status 1" : null,
      createdBy: { type: "user", id: "user_local_admin" },
      startedAt: at(index * 10 + 1),
      endedAt: index === 3 ? null : at(index * 10 + 5),
      createdAt: at(index * 10),
      updatedAt: at(index * 10 + 5),
    }));
    await db.insert(turns).values(turnRows);
    await db.insert(storyMessages).values([
      message(
        1,
        "user",
        "Please add the feature",
        { type: "user", id: "user_local_admin" },
        turnIds[0],
        "builder",
        at(0),
      ),
      // Recorded before final-response separation: the whole transcript is the body.
      message(
        2,
        "agent",
        "Working on it.\n\nDone, feature added.",
        { type: "system", id: "codex:thread-1" },
        turnIds[0],
        null,
        at(5),
      ),
      message(
        3,
        "user",
        "Review the design",
        { type: "service", id: "github:octocat" },
        turnIds[1],
        "architect",
        at(10),
      ),
      message(
        4,
        "agent",
        "Design reviewed.",
        { type: "system", id: "claude_code:session-1" },
        turnIds[1],
        null,
        at(15),
        {
          content: "final_response",
          engine: "claude_code",
          model: "claude-opus-4-8",
          progressMessages: 2,
        },
      ),
      message(
        5,
        "user",
        "Try again",
        { type: "user", id: "user_local_admin" },
        turnIds[2],
        "builder",
        at(20),
      ),
      message(
        6,
        "user",
        "Keep going",
        { type: "system", id: "schedule:nightly" },
        turnIds[3],
        "builder",
        at(30),
      ),
      message(
        7,
        "user",
        "Queued follow-up",
        { type: "user", id: "user_local_admin" },
        null,
        "builder",
        at(31),
      ),
    ]);
    await db.insert(turnEvents).values([
      turnEvent(turnIds[0], 1, "turn.started", {}, at(1)),
      turnEvent(
        turnIds[0],
        2,
        "engine.item.completed",
        { item: { type: "agent_message", text: "Working on it." } },
        at(2),
      ),
      turnEvent(
        turnIds[0],
        3,
        "engine.item.updated",
        { item: { type: "command_execution", command: "ls" } },
        at(2),
      ),
      turnEvent(
        turnIds[0],
        4,
        "engine.item.completed",
        {
          item: {
            type: "command_execution",
            command: "pnpm test",
            exit_code: 0,
            aggregated_output: bigText,
          },
        },
        at(3),
      ),
      turnEvent(
        turnIds[0],
        5,
        "engine.item.completed",
        { item: { type: "agent_message", text: "Done, feature added." } },
        at(4),
      ),
      turnEvent(turnIds[0], 6, "turn.succeeded", { durationMs: 240_000 }, at(5)),
      turnEvent(turnIds[2], 1, "turn.started", {}, at(21)),
      turnEvent(turnIds[2], 2, "turn.failed", { error: "codex exited with status 1" }, at(25)),
    ]);
    await db.insert(storyEvidenceEvents).values({
      id: newId("evt"),
      orgId,
      projectId,
      storyId,
      turnId: turnIds[0],
      source: "github",
      type: "github.pull_request_observed",
      externalKey: `pr-${suffix}`,
      data: { number: 7, state: "open", title: "Add the feature" },
      occurredAt: at(6),
      observedAt: at(6),
    });
    await db.insert(storyArtifacts).values({
      id: newId("art"),
      orgId,
      projectId,
      storyId,
      turnId: turnIds[0],
      kind: "screenshot",
      label: "Home page",
      uri: "https://example.test/home.png",
      metadata: {},
      createdAt: at(4),
      updatedAt: at(4),
    });
    await db.insert(attentionItems).values({
      id: newId("attn"),
      orgId,
      projectId,
      storyId,
      turnId: turnIds[2],
      kind: "turn_error",
      title: "builder failed",
      detail: "codex exited with status 1",
      status: "open",
      createdAt: at(25),
      updatedAt: at(25),
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await client.end();
  });

  function message(
    seq: number,
    role: "user" | "agent",
    body: string,
    actor: Record<string, string>,
    turnId: string | null | undefined,
    requestedAgentName: string | null,
    createdAt: Date,
    metadata: Record<string, unknown> = {},
  ) {
    return {
      id: newId("msg"),
      orgId,
      projectId,
      storyId,
      conversationId,
      seq,
      role,
      body,
      actor,
      turnId: turnId ?? null,
      requestedAgentName,
      requestedTrigger: { type: "ui" },
      metadata,
      createdAt,
    };
  }

  function turnEvent(
    turnId: string | undefined,
    seq: number,
    type: string,
    data: Record<string, unknown>,
    createdAt: Date,
  ) {
    if (!turnId) throw new Error("turn id missing");
    return { orgId, projectId, storyId, turnId, seq, type, data, createdAt };
  }

  const base = () => `/v1/projects/${projectId}/workspace-stories/${storyId}`;
  const viewer = () => ({ authorization: `Bearer ${viewerSecret}` });

  it("pages the conversation newest first with authors, runs, and content kinds resolved", async () => {
    const first = await app.inject({
      method: "GET",
      url: `${base()}/conversation?order=desc&limit=3`,
      headers: viewer(),
    });
    expect(first.statusCode, first.body).toBe(200);
    const page = first.json();
    // seq 7, 6, 5 fill the page; 5 is the failed run's request and has no response to keep.
    expect(page.messages.map((m: { seq: number }) => m.seq)).toEqual([7, 6, 5]);
    expect(page).toMatchObject({ has_more: true, next_cursor: 5 });
    const [queued, scheduled, retried] = page.messages;
    expect(queued).toMatchObject({
      author: { kind: "user", name: "Local Admin", avatarUrl: null },
      turn: null,
      content: { kind: "text" },
      requestedAgentName: "builder",
    });
    expect(scheduled).toMatchObject({
      author: { kind: "schedule", name: "Schedule nightly" },
      turn: { id: turnIds[3], state: "running", engine: "codex", model: "gpt-5.5" },
    });
    expect(retried.turn).toMatchObject({ state: "failed", error: "codex exited with status 1" });

    expect(page.related).toEqual([]);

    const second = await app.inject({
      method: "GET",
      url: `${base()}/conversation?order=desc&limit=3&before=5`,
      headers: viewer(),
    });
    expect(second.statusCode).toBe(200);
    const older = second.json();
    // The page boundary splits run 1 (seq 1 and 2); its request rides along as related context.
    expect(older.messages.map((m: { seq: number }) => m.seq)).toEqual([4, 3, 2]);
    expect(older.related.map((m: { seq: number }) => m.seq)).toEqual([1]);
    expect(older).toMatchObject({ has_more: true, next_cursor: 2 });
    const [reviewed, review, legacy] = older.messages;
    const [request] = older.related;
    const third = await app.inject({
      method: "GET",
      url: `${base()}/conversation?order=desc&limit=3&before=2`,
      headers: viewer(),
    });
    expect(third.json()).toMatchObject({ has_more: false, next_cursor: null, related: [] });
    expect(third.json().messages.map((m: { seq: number }) => m.seq)).toEqual([1]);
    expect(reviewed).toMatchObject({
      author: { kind: "agent", name: "architect" },
      turn: { engine: "claude_code", model: "claude-opus-4-8", state: "succeeded" },
      content: { kind: "final_response", progressMessages: 2, reportedModel: "claude-opus-4-8" },
    });
    expect(review).toMatchObject({
      author: {
        kind: "github",
        name: "octocat",
        handle: "@octocat",
        avatarUrl: "https://avatars.githubusercontent.com/octocat?s=64",
      },
    });
    expect(legacy).toMatchObject({
      author: { kind: "agent", name: "builder" },
      content: { kind: "combined_transcript", progressMessages: null },
      body: "Working on it.\n\nDone, feature added.",
    });
    expect(request).toMatchObject({ author: { kind: "user", name: "Local Admin" } });

    const ascending = await app.inject({
      method: "GET",
      url: `${base()}/conversation?after=0&limit=2`,
      headers: viewer(),
    });
    expect(ascending.json()).toMatchObject({ has_more: true, next_cursor: 2 });
    expect(ascending.json().messages.map((m: { seq: number }) => m.seq)).toEqual([1, 2]);
  });

  it("finds the exact old source message with its author and earlier context without replaying work", async () => {
    const [target] = await db
      .select()
      .from(storyMessages)
      .where(and(eq(storyMessages.storyId, storyId), eq(storyMessages.seq, 4)));
    if (!target) throw Error("Missing source fixture");
    const url = `${base()}/conversation?messageId=${target.id}&limit=1`;
    const response = await app.inject({ url, headers: viewer() });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      focus: { messageId: target.id, seq: 4 },
      has_more: true,
      next_cursor: 4,
    });
    expect(response.json().messages.map((m: { seq: number }) => m.seq)).toEqual([4]);
    expect(response.json().messages[0].author).toMatchObject({ kind: "agent", name: "architect" });
    expect(response.json().related.map((m: { seq: number }) => m.seq)).toEqual([3]);
    expect(
      (await db.select().from(turns).where(eq(turns.storyId, storyId)))
        .map((turn) => turn.id)
        .sort(),
    ).toEqual([...turnIds].sort());
    for (const query of [
      `messageId=${target.id}&after=2`,
      `messageId=${target.id}&before=5`,
      `messageId=`,
      `messageId=bad%20id`,
    ])
      expect(
        (await app.inject({ url: `${base()}/conversation?${query}`, headers: viewer() }))
          .statusCode,
      ).toBe(400);
    expect(
      (await app.inject({ url: `${base()}/conversation?messageId=missing`, headers: viewer() }))
        .statusCode,
    ).toBe(404);
    for (const headers of [
      { authorization: `Bearer ${otherProjectSecret}` },
      { authorization: `Bearer ${otherOrgSecret}` },
      { authorization: `Bearer ${noReadSecret}` },
    ])
      expect([403, 404]).toContain((await app.inject({ url, headers })).statusCode);
    expect((await app.inject({ url })).statusCode).toBe(401);
    const foreignStory = newId("story");
    await db.insert(stories).values({
      id: foreignStory,
      orgId,
      projectId,
      provider: "manual",
      externalId: foreignStory,
      title: "Other story",
      status: "ready",
      createdBy: { type: "user", id: "user_local_admin" },
    });
    const foreign = await app.inject({
      url: `/v1/projects/${projectId}/workspace-stories/${foreignStory}/conversation?messageId=${target.id}`,
      headers: viewer(),
    });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.body).not.toContain(target.body);
  });

  it("pages run activity newest first, skipping noise and bounding large payloads", async () => {
    const first = await app.inject({
      method: "GET",
      url: `${base()}/turns/${turnIds[0]}/activity?limit=2`,
      headers: viewer(),
    });
    expect(first.statusCode, first.body).toBe(200);
    const page = first.json();
    expect(page.turn).toMatchObject({ id: turnIds[0], agentName: "builder", state: "succeeded" });
    expect(page.items.map((item: { seq: number }) => item.seq)).toEqual([6, 5]);
    expect(page).toMatchObject({ has_more: true, next_cursor: 5 });
    expect(page.items[0]).toMatchObject({ kind: "lifecycle", title: "Run completed" });

    const second = await app.inject({
      method: "GET",
      url: `${base()}/turns/${turnIds[0]}/activity?limit=10&before=5`,
      headers: viewer(),
    });
    const older = second.json();
    // seq 3 is an item.updated event and is not part of readable activity.
    expect(older.items.map((item: { seq: number }) => item.seq)).toEqual([4, 2, 1]);
    expect(older).toMatchObject({ has_more: false, next_cursor: null });
    const command = older.items[0];
    expect(command).toMatchObject({ kind: "command", title: "Command exit 0", truncated: true });
    expect(command.text.length).toBeLessThan(2_100);
    expect(command.size_bytes).toBeGreaterThan(30_000);
    expect(second.body.length).toBeLessThan(6_000);

    const raw = await app.inject({
      method: "GET",
      url: `${base()}/turns/${turnIds[0]}/events/4`,
      headers: viewer(),
    });
    expect(raw.statusCode).toBe(200);
    expect(raw.json().data.item.aggregated_output).toBe(bigText);
    expect(raw.headers["cache-control"]).toBe("no-store");
    const missing = await app.inject({
      method: "GET",
      url: `${base()}/turns/${turnIds[0]}/events/99`,
      headers: viewer(),
    });
    expect(missing.statusCode).toBe(404);
  });

  it("reads new activity in ascending pages without losing a burst or confusing old cursors", async () => {
    const url = `${base()}/turns/${turnIds[0]}/activity`;
    const first = await app.inject({ url: `${url}?after=0&limit=2`, headers: viewer() });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ order: "asc", has_more: true, next_cursor: 2 });
    expect(first.json().items.map((item: { seq: number }) => item.seq)).toEqual([1, 2]);
    const burst = Array.from({ length: 31 }, (_, i) =>
      turnEvent(
        turnIds[0],
        i + 7,
        "engine.item.completed",
        { item: { type: "agent_message", text: `New progress ${i}` } },
        new Date("2026-09-10T11:00:00Z"),
      ),
    );
    await db.insert(turnEvents).values(burst);
    try {
      const seqs: number[] = [1, 2];
      let after = 2;
      for (let page = 0; page < 10; page++) {
        const response = await app.inject({
          url: `${url}?after=${after}&limit=4`,
          headers: viewer(),
        });
        expect(response.statusCode).toBe(200);
        const data = response.json();
        expect(data.order).toBe("asc");
        seqs.push(...data.items.map((item: { seq: number }) => item.seq));
        if (!data.has_more) break;
        after = data.next_cursor;
      }
      expect(seqs).toEqual([1, 2, ...Array.from({ length: 34 }, (_, i) => i + 4)]);
      const empty = await app.inject({ url: `${url}?after=37`, headers: viewer() });
      expect(empty.json()).toMatchObject({
        order: "asc",
        items: [],
        has_more: false,
        next_cursor: null,
      });
      for (const query of ["after=0&before=6", "after=-1", "after=1.5", "after=9007199254740992"]) {
        expect(
          (await app.inject({ url: `${url}?${query}`, headers: viewer() })).statusCode,
          query,
        ).toBe(400);
      }
      const old = await app.inject({ url: `${url}?before=5&limit=2`, headers: viewer() });
      expect(old.json()).toMatchObject({ order: "desc", next_cursor: 2 });
      expect(old.json().items.map((item: { seq: number }) => item.seq)).toEqual([4, 2]);
    } finally {
      await db
        .delete(turnEvents)
        .where(and(eq(turnEvents.turnId, turnIds[0] ?? ""), gt(turnEvents.seq, 6)));
    }
  });

  it("keeps the latest work event visible through maintenance-only updates without loading raw history", async () => {
    const maintenance = Array.from({ length: 30 }, (_, i) =>
      turnEvent(
        turnIds[3],
        i + 1,
        i % 2 ? "workspace.health" : "github.credentials.renewed",
        { probe: "healthy" },
        new Date("2026-09-10T12:00:00Z"),
      ),
    );
    await db.insert(turnEvents).values(maintenance);
    try {
      const response = await app.inject({ url: `${base()}?evidence=none`, headers: viewer() });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).not.toHaveProperty("events");
      expect(body.progress.latest).toMatchObject({
        turn: { id: turnIds[2] },
        activity: { seq: 2, title: "Run failed", text: "codex exited with status 1" },
      });
      expect(new Date(body.progress.observedAt).getTime()).not.toBeNaN();
      const history = await app.inject({
        url: `${base()}/turns/${turnIds[3]}/activity`,
        headers: viewer(),
      });
      expect(history.json().items).toHaveLength(10);
      expect(
        history.json().items.some((item: { type: string }) => item.type === "workspace.health"),
      ).toBe(true);
    } finally {
      await db.delete(turnEvents).where(eq(turnEvents.turnId, turnIds[3] ?? ""));
    }
  });

  it("pages the timeline by occurrence with agent events summarized", async () => {
    const first = await app.inject({
      method: "GET",
      url: `${base()}/timeline?limit=4`,
      headers: viewer(),
    });
    expect(first.statusCode, first.body).toBe(200);
    const page = first.json();
    expect(page.entries).toHaveLength(4);
    expect(page.has_more).toBe(true);
    // The failure and the attention item it opened share an occurrence time; ids break the tie.
    expect(
      page.entries
        .slice(0, 2)
        .map((entry: { type: string }) => entry.type)
        .sort(),
    ).toEqual(["attention.opened", "turn.failed"]);
    const seen = new Set(page.entries.map((entry: { id: string }) => entry.id));
    let cursor = page.next_cursor as string;
    let guard = 0;
    while (cursor && guard < 10) {
      const next = await app.inject({
        method: "GET",
        url: `${base()}/timeline?limit=4&before=${encodeURIComponent(cursor)}`,
        headers: viewer(),
      });
      expect(next.statusCode, next.body).toBe(200);
      for (const entry of next.json().entries as Array<{ id: string }>) {
        expect(seen.has(entry.id)).toBe(false);
        seen.add(entry.id);
      }
      cursor = next.json().next_cursor;
      guard += 1;
    }
    // 1 created + 8 turn events + 1 evidence + 1 artifact + 1 attention
    expect(seen.size).toBe(12);
    expect(seen.has(`story:${storyId}:created`)).toBe(true);
    const all = await app.inject({
      method: "GET",
      url: `${base()}/timeline?limit=50`,
      headers: viewer(),
    });
    const agentEntry = all
      .json()
      .entries.find((entry: { id: string }) => entry.id === `turn:${turnIds[0]}:4`);
    expect(agentEntry.data).toMatchObject({ kind: "command", truncated: true, seq: 4 });
    expect(JSON.stringify(agentEntry).length).toBeLessThan(3_000);
    const invalid = await app.inject({
      method: "GET",
      url: `${base()}/timeline?before=not-a-cursor`,
      headers: viewer(),
    });
    expect(invalid.statusCode).toBe(400);
  });

  it("pages the timeline through events that share a sub-millisecond time", async () => {
    // Agent events saved in one transaction share Postgres now(), which keeps
    // microseconds. A page that ends inside such a batch must not lose the rest.
    const batchStoryId = newId("story");
    const batchConversationId = newId("sess");
    const batchTurnId = newId("turn");
    const created = new Date(Date.UTC(2026, 8, 12, 10, 0));
    await db.insert(stories).values({
      id: batchStoryId,
      orgId,
      projectId,
      provider: "manual",
      externalId: `reading-batch-${suffix}`,
      title: "Batch story",
      status: "review",
      createdBy: { type: "user", id: "user_local_admin" },
      createdAt: created,
      updatedAt: created,
    });
    await db.insert(storyConversations).values({
      id: batchConversationId,
      orgId,
      projectId,
      storyId: batchStoryId,
      nextSeq: 1,
    });
    const [template] = await db
      .select()
      .from(turns)
      .where(eq(turns.id, turnIds[0] as string));
    await db.insert(turns).values({
      ...(template as typeof turns.$inferSelect),
      id: batchTurnId,
      storyId: batchStoryId,
      conversationId: batchConversationId,
      nextEventSeq: 5,
    });
    // Timestamps stay SQL text so no JavaScript Date rounds them in the fixture.
    const times = [
      "2026-09-12 11:00:00.123400+00",
      "2026-09-12 11:00:00.123900+00",
      "2026-09-12 11:00:00.123900+00",
      "2026-09-12 11:01:00.000000+00",
    ];
    for (const [index, time] of times.entries()) {
      await client`
        insert into turn_events (org_id, project_id, story_id, turn_id, seq, type, data, created_at)
        values (${orgId}, ${projectId}, ${batchStoryId}, ${batchTurnId}, ${index + 1},
                'turn.started', '{}'::jsonb, ${time}::timestamptz)
      `;
    }
    const timeline = `/v1/projects/${projectId}/workspace-stories/${batchStoryId}/timeline`;
    const all = await app.inject({
      method: "GET",
      url: `${timeline}?limit=50`,
      headers: viewer(),
    });
    expect(all.statusCode, all.body).toBe(200);
    const expected = all.json().entries.map((entry: { id: string }) => entry.id);
    expect(expected).toEqual([
      `turn:${batchTurnId}:4`,
      `turn:${batchTurnId}:3`,
      `turn:${batchTurnId}:2`,
      `turn:${batchTurnId}:1`,
      `story:${batchStoryId}:created`,
    ]);
    const paged: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 10; guard++) {
      const url: string = cursor
        ? `${timeline}?limit=2&before=${encodeURIComponent(cursor)}`
        : `${timeline}?limit=2`;
      const next = await app.inject({ method: "GET", url, headers: viewer() });
      expect(next.statusCode, next.body).toBe(200);
      paged.push(...next.json().entries.map((entry: { id: string }) => entry.id));
      cursor = next.json().next_cursor;
      if (!cursor) break;
    }
    expect(paged).toEqual(expected);

    // Cursors issued before this change carry three fraction digits and still work.
    const legacy = Buffer.from(
      JSON.stringify({ at: "2026-09-12T11:01:00.000Z", id: `turn:${batchTurnId}:4` }),
    ).toString("base64url");
    const resumed = await app.inject({
      method: "GET",
      url: `${timeline}?limit=50&before=${legacy}`,
      headers: viewer(),
    });
    expect(resumed.statusCode, resumed.body).toBe(200);
    expect(resumed.json().entries.map((entry: { id: string }) => entry.id)).toEqual(
      expected.slice(1),
    );

    // The route refuses these itself, not through a database error.
    for (const at of ["2026-02-30T00:00:00.000000Z", "0000-01-01T00:00:00.000000Z"]) {
      const bad = Buffer.from(JSON.stringify({ at, id: "x" })).toString("base64url");
      const invalid = await app.inject({
        method: "GET",
        url: `${timeline}?before=${bad}`,
        headers: viewer(),
      });
      expect(invalid.statusCode, at).toBe(400);
      expect(invalid.json().error.code, at).toBe("timeline_cursor_invalid");
    }
  });

  it("omits bounded evidence from the bundle only when asked", async () => {
    const full = await app.inject({ method: "GET", url: base(), headers: viewer() });
    expect(full.statusCode).toBe(200);
    expect(Array.isArray(full.json().events)).toBe(true);
    expect(Array.isArray(full.json().timeline)).toBe(true);
    const light = await app.inject({
      method: "GET",
      url: `${base()}?evidence=none`,
      headers: viewer(),
    });
    expect(light.statusCode).toBe(200);
    expect(light.json()).not.toHaveProperty("events");
    expect(light.json()).not.toHaveProperty("timeline");
    expect(light.json().turns).toHaveLength(4);
    expect(light.json().story.id).toBe(storyId);
  });

  it("denies reads without projects:read and hides the story across projects and tenants", async () => {
    const paths = [
      `${base()}/conversation?order=desc`,
      `${base()}/turns/${turnIds[0]}/activity`,
      `${base()}/turns/${turnIds[0]}/activity?after=0`,
      `${base()}/turns/${turnIds[0]}/events/1`,
      `${base()}/timeline`,
      `${base()}?evidence=none`,
    ];
    for (const url of paths) {
      const forbidden = await app.inject({
        method: "GET",
        url,
        headers: { authorization: `Bearer ${noReadSecret}` },
      });
      expect(forbidden.statusCode, url).toBe(403);
      const otherProject = await app.inject({
        method: "GET",
        url,
        headers: { authorization: `Bearer ${otherProjectSecret}` },
      });
      expect([403, 404], url).toContain(otherProject.statusCode);
      expect(otherProject.body).not.toContain("Reading story");
      const otherTenant = await app.inject({
        method: "GET",
        url: url.replace(projectId, projectId),
        headers: { authorization: `Bearer ${otherOrgSecret}` },
      });
      expect([403, 404], url).toContain(otherTenant.statusCode);
      expect(otherTenant.body).not.toContain("Working on it");
      const anonymous = await app.inject({ method: "GET", url });
      expect(anonymous.statusCode, url).toBe(401);
    }
    // A turn from another story in the same project is not reachable through this story.
    const foreignTurn = await app.inject({
      method: "GET",
      url: `/v1/projects/${projectId}/workspace-stories/${newId("story")}/turns/${turnIds[0]}/activity`,
      headers: viewer(),
    });
    expect(foreignTurn.statusCode).toBe(404);
  });
});
