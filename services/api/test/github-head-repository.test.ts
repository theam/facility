import { describe, expect, it } from "vitest";
import { githubHeadRepository, isLocalHead } from "../src/github/head-repository.js";

describe("GitHub head repository identity", () => {
  const repository = { owner: "Acme", name: "App", githubRepositoryId: 17 };

  it("matches the connected name case-insensitively and checks a bound repository ID", () => {
    const head = githubHeadRepository({ id: 17, full_name: "acme/app" });
    expect(isLocalHead(repository, head)).toBe(true);
    expect(isLocalHead({ ...repository, githubRepositoryId: 18 }, head)).toBe(false);
    expect(isLocalHead(repository, githubHeadRepository({ full_name: "acme/app" }))).toBe(false);
  });

  it("accepts a matching full name on connections without a stored ID", () => {
    expect(
      isLocalHead(
        { ...repository, githubRepositoryId: null },
        githubHeadRepository({ full_name: "acme/app" }),
      ),
    ).toBe(true);
  });

  it.each([
    undefined,
    null,
    {},
    { id: 17 },
    { id: 17, full_name: "other/app" },
    { id: "17", full_name: "acme/app" },
    { id: -1, full_name: "acme/app" },
    { full_name: ["acme/app"] },
  ])("rejects foreign or malformed origins (%j)", (value) => {
    const head = githubHeadRepository(value);
    expect(isLocalHead(repository, head)).toBe(false);
    expect(isLocalHead({ ...repository, githubRepositoryId: null }, head)).toBe(false);
  });
});
