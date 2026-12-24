// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BacklogFilters } from "../components/story/backlog-filters";
import type { ProjectBacklog } from "../lib/api";
import { parseStoriesSearch } from "../lib/backlog-presentation";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

const facets: ProjectBacklog["facets"] = {
  labels: [{ name: "bug", count: 2 }],
  assignees: [],
  repositories: [],
  unassigned: 3,
};
let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  push.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

/** Renders the filters as the page does after navigating to this query string. */
async function visit(query: Record<string, string>) {
  await act(async () =>
    root.render(
      <BacklogFilters
        projectId="p"
        search={parseStoriesSearch(query)}
        facets={facets}
        viewer={{ userId: null, githubLogin: null }}
      />,
    ),
  );
}
function field<T extends HTMLElement>(selector: string) {
  const element = container.querySelector<T>(selector);
  if (!element) throw Error(`Missing ${selector}`);
  return element;
}
const searchBox = () => field<HTMLInputElement>('input[name="q"]');
const option = (name: string, value: string) =>
  field<HTMLInputElement>(`input[name="${name}"][value="${value}"]`);

describe("backlog filters follow the URL", () => {
  it("forgets cleared filters, so the next choice does not apply them again", async () => {
    await visit({});
    searchBox().value = "sync";
    await act(async () => option("label", "bug").click());
    expect(push).toHaveBeenLastCalledWith("/projects/p/stories?q=sync&label=bug");
    await visit({ q: "sync", label: "bug" });

    await visit({});
    expect(searchBox().value).toBe("");
    expect(option("label", "bug").checked).toBe(false);

    await act(async () => option("assignee", "unassigned").click());
    expect(push).toHaveBeenLastCalledWith("/projects/p/stories?assignee=unassigned");
  });

  it("shows the current sort after the filters change", async () => {
    await visit({});
    await visit({ sort: "updated" });
    expect(field<HTMLSelectElement>('select[name="sort"]').value).toBe("updated");
    await visit({ sort: "updated", label: "bug" });
    expect(field<HTMLSelectElement>('select[name="sort"]').value).toBe("updated");
  });

  it("keeps half-typed text when a live refresh renders the same filters", async () => {
    await visit({ label: "bug" });
    searchBox().value = "half typed";
    await visit({ label: "bug" });
    expect(searchBox().value).toBe("half typed");
  });
});
