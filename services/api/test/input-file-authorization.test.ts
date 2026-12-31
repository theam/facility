import { createHash } from "node:crypto";
import { apiKeys, type FacilityDb, stories, storyInputFiles, workspaces } from "@facility/db";
import { describe, expect, it, vi } from "vitest";
import { StoryInputFileService } from "../src/stories/input-files.js";
import type { WorkspaceRuntime } from "../src/workspaces/runtime.js";

const bytes = Buffer.from("synthetic");
const file = {
  id: "infile_0123456789abcdef",
  orgId: "org_test",
  projectId: "proj_test",
  storyId: "story_test",
  name: "fixture.txt",
  size: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  mediaType: "text/plain",
  authorizer: { type: "key" as const, id: "key_test" },
  state: "uploading",
  uploadAttemptId: "attempt",
  allowResume: false,
  expiresAt: new Date(Date.now() + 60_000),
};
const grant = (permissions: string[]) => ({
  key: { scopeType: "org", projectId: null },
  grants: permissions,
});

/** Answers reads by table; `grants` is the key's authority as that connection sees it. */
function connection(grants: string[] | null) {
  const rows = new Map<unknown, unknown[]>([
    [storyInputFiles, [file]],
    [apiKeys, grants ? [grant(grants)] : []],
    [stories, [{ id: file.storyId, archivedAt: null, deletedAt: null }]],
    [
      workspaces,
      [
        {
          id: "ws_test",
          state: "running",
          externalRef: "compute",
          volumeRef: "volume",
          environment: { image: "fixture" },
        },
      ],
    ],
  ]);
  const query = (table: unknown) => {
    const result = Promise.resolve(rows.get(table) ?? []);
    const step = Object.assign(result, {
      innerJoin: () => step,
      where: () => step,
      orderBy: () => step,
      limit: () => step,
      for: () => step,
      returning: () => step,
    });
    return step;
  };
  return {
    execute: async () => undefined,
    select: vi.fn(() => ({ from: query })),
    update: (table: unknown) => ({ set: () => query(table) }),
  };
}

function upload(lockedGrants: string[] | null) {
  const pool = connection(["workspaces:execute"]);
  const db = {
    ...pool,
    transaction: async (run: (tx: unknown) => Promise<unknown>) => {
      pool.select.mockImplementation(() => {
        throw new Error("The upload read through the pool while holding the lock");
      });
      return run(connection(lockedGrants));
    },
  } as unknown as FacilityDb;
  const writeInputFile = vi.fn(async () => undefined);
  const runtime = {
    inspect: async () => ({ state: "running", computeRef: "compute" }),
    writeInputFile,
  } as unknown as WorkspaceRuntime;
  const service = new StoryInputFileService(db, runtime, "secret");
  const token = (service as unknown as { token(row: typeof file): string }).token(file);
  return {
    writeInputFile,
    result: service.upload(file.projectId, file.storyId, file.id, token, "attempt", bytes),
  };
}

describe("locked upload authorization", () => {
  it("writes the file using only the connection that holds the lock", async () => {
    const { result, writeInputFile } = upload(["workspaces:execute"]);
    await expect(result).resolves.toMatchObject({ file: { id: file.id } });
    expect(writeInputFile).toHaveBeenCalledOnce();
  });

  it.each([
    ["revoked", null],
    ["reduced to read-only", ["workspaces:read"]],
  ])("denies a key %s after the first check", async (_case, grants) => {
    const { result, writeInputFile } = upload(grants);
    await expect(result).rejects.toMatchObject({ code: "execution_authorization_revoked" });
    expect(writeInputFile).not.toHaveBeenCalled();
  });
});
