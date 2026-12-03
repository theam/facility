// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceVariables } from "../components/story/workspace-variables";

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const dotenvDraft = "H3_URL=http://localhost:9000\nH3_MODE=dev";
const variables = (revision: string, names: string[]) =>
  Response.json({
    revision,
    variables: names.map((name) => ({ name, configured: true })),
    updated_at: null,
    inherited_variables: [],
  });
const button = (label: string) => {
  const match = [...container.querySelectorAll("button")].find(
    (node) => node.textContent === label,
  );
  if (!match) throw new Error(`no button "${label}"`);
  return match;
};
const nameInput = () => container.querySelector("input[placeholder]") as HTMLInputElement;
const valueInput = () => container.querySelector("input[type=password]") as HTMLInputElement;
const textarea = () => container.querySelector("textarea") as HTMLTextAreaElement;
async function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function open(fetch: ReturnType<typeof vi.fn>, storyId?: string) {
  vi.stubGlobal("fetch", fetch);
  await act(async () =>
    root.render(<WorkspaceVariables projectId="p" storyId={storyId} canExecute={true} />),
  );
  await act(async () =>
    button(storyId ? "Environment variables" : "Project environment variables").click(),
  );
  await type(nameInput(), "H3_PENDING");
  await type(valueInput(), "dummy");
  await type(textarea(), dotenvDraft);
}
const patchBody = (fetch: ReturnType<typeof vi.fn>, call: number) =>
  JSON.parse(fetch.mock.calls[call]?.[1].body);
const status = () => container.querySelector("[role=status]")?.textContent ?? "";

describe("unsaved drafts", () => {
  it.each([
    ["project defaults", undefined, "remove variable", "/api/v1/projects/p/environment/variables"],
    [
      "workspace overrides",
      "s",
      "remove override",
      "/api/v1/projects/p/workspace-stories/s/environment/variables",
    ],
  ])("survive removing a saved variable in %s", async (_, storyId, remove, path) => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(variables("r1", ["H3_STALE"]))
      .mockResolvedValueOnce(variables("r2", []));
    await open(fetch, storyId);
    expect(button("Import variables").disabled).toBe(false);

    await act(async () => button(remove).click());

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1]?.[0]).toBe(path);
    expect(patchBody(fetch, 1)).toEqual({ revision: "r1", variables: { H3_STALE: null } });
    expect(container.textContent).not.toContain("H3_STALE");
    expect(status()).toContain("Saved.");
    expect(nameInput().value).toBe("H3_PENDING");
    expect(valueInput().value).toBe("dummy");
    expect(textarea().value).toBe(dotenvDraft);
  });

  it("keep the .env draft when a single variable is saved", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(variables("r1", []))
      .mockResolvedValueOnce(variables("r2", ["H3_PENDING"]))
      .mockResolvedValueOnce(variables("r3", ["H3_MODE", "H3_PENDING", "H3_URL"]));
    await open(fetch);

    await act(async () => button("Save variable").click());

    expect(patchBody(fetch, 1)).toEqual({ revision: "r1", variables: { H3_PENDING: "dummy" } });
    expect(nameInput().value).toBe("");
    expect(valueInput().value).toBe("");
    expect(textarea().value).toBe(dotenvDraft);

    await act(async () => button("Import variables").click());

    expect(patchBody(fetch, 2)).toEqual({ revision: "r2", dotenv: dotenvDraft });
    expect(textarea().value).toBe("");
  });

  it("keep the single variable draft when a .env file is imported", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(variables("r1", []))
      .mockResolvedValueOnce(variables("r2", ["H3_MODE", "H3_URL"]));
    await open(fetch);

    await act(async () => button("Import variables").click());

    expect(patchBody(fetch, 1)).toEqual({ revision: "r1", dotenv: dotenvDraft });
    expect(textarea().value).toBe("");
    expect(nameInput().value).toBe("H3_PENDING");
    expect(valueInput().value).toBe("dummy");
  });

  it("stay in both forms when a save is rejected", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(variables("r1", []))
      .mockResolvedValueOnce(
        Response.json(
          {
            error: {
              code: "environment_revision_conflict",
              message: "Variables changed. Reload before saving your changes.",
            },
          },
          { status: 409 },
        ),
      );
    await open(fetch);

    await act(async () => button("Import variables").click());

    expect(container.querySelector("[role=alert]")?.textContent).toBe(
      "Variables changed. Reload before saving your changes.",
    );
    expect(status()).toBe("");
    expect(nameInput().value).toBe("H3_PENDING");
    expect(valueInput().value).toBe("dummy");
    expect(textarea().value).toBe(dotenvDraft);
  });
});
