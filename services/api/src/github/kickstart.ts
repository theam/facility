import { renderWorkspaceKickstart, sha256Hex } from "@facility/core";
import { type FacilityDb, githubInstallations } from "@facility/db";
import { eq } from "drizzle-orm";
import { ApiError } from "../errors.js";
import type { AppConfig, Principal } from "../types.js";
import { FacilityGithubClient, type GithubClientFactory, type TreeItem } from "./client.js";
import { configurationBranch, repositoryDevelopmentBranch } from "./development-branch.js";
import { githubRateLimitRetryAt } from "./rate-limit.js";
import { readRepoFiles } from "./repo-files.js";

export type KickstartAnswers = {
  defaultBranch?: string;
  provisionCmd?: string;
  startCmd?: string;
  readyCmd?: string;
  servicePort?: number;
  models?: {
    build?: string;
    review?: string;
    plan?: string;
    codexBuild?: string;
    codexPlan?: string;
  };
};

export type GithubRepositoryRow = {
  githubRepositoryId?: number | null;
  id: string;
  orgId: string;
  projectId: string;
  installationId: string | null;
  owner: string;
  name: string;
  defaultBranch: string;
  role?: string;
};

export async function createGithubClientForRepo(
  db: FacilityDb,
  factory: GithubClientFactory,
  repository: GithubRepositoryRow,
  developmentBranch?: string,
): Promise<FacilityGithubClient> {
  if (!repository.installationId) {
    throw new ApiError(
      409,
      "github_installation_missing",
      `${slug(repository)} is not connected to a GitHub App installation. Reconnect the repository before running kickstart.`,
    );
  }
  const installation = (
    await db
      .select()
      .from(githubInstallations)
      .where(eq(githubInstallations.id, repository.installationId))
      .limit(1)
  )[0];
  if (!installation || installation.orgId !== repository.orgId || installation.suspendedAt) {
    throw new ApiError(
      409,
      "github_installation_unavailable",
      `The GitHub App installation for ${slug(repository)} is suspended or belongs to another organization.`,
    );
  }
  return new FacilityGithubClient(
    await factory(installation.installationId, repository.githubRepositoryId),
    {
      githubRepositoryId: repository.githubRepositoryId,
      owner: repository.owner,
      repo: repository.name,
      defaultBranch: repository.defaultBranch,
      developmentBranch: developmentBranch ?? (await repositoryDevelopmentBranch(db, repository)),
    },
  );
}

export async function kickstartPreview(
  db: FacilityDb,
  factory: GithubClientFactory,
  repository: GithubRepositoryRow,
  answers: KickstartAnswers,
) {
  const developmentBranch = await repositoryDevelopmentBranch(db, repository);
  const existing = await (async () => {
    const client = await createGithubClientForRepo(db, factory, repository, developmentBranch);
    const commitSha = await client.getBranchSha(developmentBranch);
    return readRepoFiles(client, commitSha);
  })().catch((error) => {
    throw kickstartFailure(error, repository, developmentBranch, "base");
  });
  const detection = detectWorkspace(existing, developmentBranch);
  const workspaceAnswers = workspaceKickstartAnswers(
    repository,
    answers,
    existing,
    detection.packageManager,
  );
  const rendered = renderWorkspaceKickstart(workspaceAnswers, existing);
  return {
    detection: {
      ...detection,
      setup: workspaceAnswers.setup,
      start: workspaceAnswers.start,
      ready: workspaceAnswers.ready,
      servicePort: workspaceAnswers.servicePort,
    },
    files: rendered.files.map((file) => ({
      path: file.path,
      size: Buffer.byteLength(file.content),
      sha256: sha256Hex(file.content),
      mode: file.mode,
      action: "create" as const,
    })),
    skipped: rendered.skipped,
  };
}

export async function kickstartRepo(args: {
  db: FacilityDb;
  factory: GithubClientFactory;
  config: AppConfig;
  principal: Principal;
  projectId: string;
  repo: GithubRepositoryRow;
  answers: KickstartAnswers;
}) {
  const developmentBranch = await repositoryDevelopmentBranch(args.db, args.repo);
  const client = await createGithubClientForRepo(
    args.db,
    args.factory,
    args.repo,
    developmentBranch,
  );
  try {
    return await applyKickstart(args, client, developmentBranch);
  } catch (error) {
    throw kickstartFailure(error, args.repo, developmentBranch, "base");
  }
}

async function applyKickstart(
  args: Parameters<typeof kickstartRepo>[0],
  client: FacilityGithubClient,
  developmentBranch: string,
) {
  const baseSha = await client.getBranchSha(developmentBranch);
  const existing = await readRepoFiles(client, baseSha);
  const detection = detectWorkspace(existing, developmentBranch);
  const rendered = renderWorkspaceKickstart(
    workspaceKickstartAnswers(args.repo, args.answers, existing, detection.packageManager),
    existing,
  );
  if (rendered.files.length === 0) {
    throw new ApiError(
      409,
      "kickstart_already_applied",
      `${slug(args.repo)} already contains the Facility 0.12 kickstart files. Remove or update them in a normal pull request instead.`,
    );
  }

  const branch = configurationBranch(
    "facility/kickstart-0.12",
    developmentBranch,
    args.repo.defaultBranch,
  );
  const baseCommit = await client.getCommit(baseSha);
  const treeSha = await client.createTree(
    baseCommit.treeSha,
    await renderTree(client, rendered.files),
  );
  const commitSha = await client.createCommit(
    "feat!: configure Facility 0.12 story workspaces",
    treeSha,
    [baseSha],
  );
  // Everything above resolves the base commit; everything below writes refs.
  // The split is what separates the two conditions GitHub reports with the
  // same 409: a repository with no commits is observed while resolving the
  // base, whereas a ref that stopped being a fast-forward is another writer
  // moving the branch after the commit was built. Only the first is fixed by
  // pushing, so the segment that failed picks the remedy.
  try {
    try {
      await client.createBranch(branch, commitSha);
    } catch (error) {
      if ((error as { status?: number }).status !== 422) throw error;
      await client.updateBranch(branch, commitSha);
    }
    const existingPullRequest = (
      await client.listOpenPullRequestsForHead(branch, developmentBranch)
    )[0];
    const pr =
      existingPullRequest ??
      (await client.createPullRequest({
        title: "feat!: configure Facility 0.12 story workspaces",
        head: branch,
        base: developmentBranch,
        body: kickstartPrBody(rendered.files.map((file) => file.path)),
      }));
    return {
      branch,
      commitSha,
      pr: { number: pr.number, url: pr.url },
      files: rendered.files,
      manifest: rendered.manifest,
    };
  } catch (error) {
    throw kickstartFailure(error, args.repo, developmentBranch, "branch");
  }
}

function slug(repository: GithubRepositoryRow) {
  return `${repository.owner}/${repository.name}`;
}

/**
 * Octokit reports HTTP failures on `status`, while the API error handler reads
 * `statusCode`. Every refusal GitHub returned therefore reached the operator as
 * "Internal server error", which is the least useful answer possible for the
 * first flow a new installation runs. Name the condition and the remedy.
 *
 * Statuses that are genuinely ours — or that we have no advice for — are passed
 * through untouched so they keep being masked and logged as server errors.
 */
function kickstartFailure(
  error: unknown,
  repository: GithubRepositoryRow,
  ref: string,
  phase: "base" | "branch",
): unknown {
  if (error instanceof ApiError) return error;
  const status = (error as { status?: unknown }).status;
  if (typeof status !== "number") return error;

  // GitHub answers 403 for throttling as well as for refusal, so the status on
  // its own cannot tell an operator whether to fix an installation permission
  // or simply wait. `githubRateLimitRetryAt` is the same decision the mirror
  // and trigger paths already make, headers and all; reuse it rather than
  // reading `x-ratelimit-remaining` a second time here. It also answers for
  // every 429, so throttling never reaches the permission branch below.
  const retryAt = githubRateLimitRetryAt(error);
  if (retryAt) {
    return new ApiError(
      429,
      "kickstart_github_rate_limited",
      `GitHub is rate limiting Facility's installation for ${slug(repository)}. Retry after ${retryAt.toISOString()}.`,
    );
  }

  switch (status) {
    case 404:
      return new ApiError(
        404,
        "kickstart_repository_unreachable",
        `Facility cannot read ${slug(repository)} at ${ref}. The repository may have no commits yet, the branch may not exist, or the GitHub App installation may no longer include this repository.`,
      );
    case 409:
      // Empty repository while the base is resolved; a ref that is no longer a
      // fast-forward once the kickstart branch is being written. See the split
      // in `applyKickstart`.
      return phase === "base"
        ? new ApiError(
            409,
            "kickstart_repository_empty",
            `${slug(repository)} has no commits on ${ref}. Push an initial commit before running kickstart.`,
          )
        : new ApiError(
            409,
            "kickstart_branch_conflict",
            `${slug(repository)} changed while kickstart was preparing its branch. Run kickstart again to rebuild it on the current ${ref}.`,
          );
    case 403:
      return new ApiError(
        403,
        "kickstart_repository_forbidden",
        `The GitHub App installation for ${slug(repository)} refused the request. Confirm it still grants contents and pull request write access, and that no organization policy blocks it.`,
      );
    default:
      return error;
  }
}

function workspaceKickstartAnswers(
  repository: GithubRepositoryRow,
  answers: KickstartAnswers,
  existing: Map<string, string>,
  detectedPackageManager: string,
) {
  return {
    repository: `${repository.owner}/${repository.name}`,
    setup: answers.provisionCmd?.trim() || undefined,
    start: answers.startCmd?.trim() || inferStartCommand(existing, detectedPackageManager),
    ready: answers.readyCmd?.trim() || undefined,
    servicePort: answers.servicePort ?? 3000,
    models: answers.models,
  };
}

function inferStartCommand(existing: Map<string, string>, packageManager: string) {
  if (
    ["compose.yml", "compose.yaml", "docker-compose.yml", "docker-compose.yaml"].some((path) =>
      existing.has(path),
    )
  ) {
    return "docker compose up -d";
  }
  const source = existing.get("package.json");
  if (source) {
    try {
      const scripts = (JSON.parse(source) as { scripts?: Record<string, string> }).scripts ?? {};
      const script = scripts.dev ? "dev" : scripts.start ? "start" : undefined;
      if (script) {
        const manager =
          packageManager !== "none"
            ? packageManager
            : existing.has("pnpm-lock.yaml")
              ? "pnpm"
              : existing.has("yarn.lock")
                ? "yarn"
                : "npm";
        return manager === "npm" ? `npm run ${script}` : `${manager} ${script}`;
      }
    } catch {
      // The explicit failing command below keeps an incomplete kickstart honest.
    }
  }
  return "echo 'Configure environment.start in .facility.yml' >&2; exit 1";
}

function detectWorkspace(existing: Map<string, string>, defaultBranch: string) {
  const packageManager = existing.has("pnpm-lock.yaml")
    ? "pnpm"
    : existing.has("yarn.lock")
      ? "yarn"
      : existing.has("package-lock.json")
        ? "npm"
        : "none";
  const scripts = packageScripts(existing.get("package.json"));
  const command = (script: string) =>
    packageManager === "npm" ? `npm run ${script}` : `${packageManager} ${script}`;
  const checks = ["lint", "typecheck", "test"].filter((script) => scripts.has(script)).map(command);
  return {
    defaultBranch,
    packageManager,
    checks,
    setup:
      packageManager === "pnpm"
        ? "pnpm install --frozen-lockfile"
        : packageManager === "yarn"
          ? "yarn install --immutable"
          : packageManager === "npm"
            ? "npm ci"
            : undefined,
  } as const;
}

function packageScripts(source: string | undefined) {
  if (!source) return new Set<string>();
  try {
    return new Set(
      Object.keys((JSON.parse(source) as { scripts?: Record<string, string> }).scripts ?? {}),
    );
  } catch {
    return new Set<string>();
  }
}

async function renderTree(
  client: FacilityGithubClient,
  files: Array<{ path: string; content: string; mode: "100644" }>,
): Promise<TreeItem[]> {
  return Promise.all(
    files.map(async (file) => ({
      path: file.path,
      mode: file.mode,
      type: "blob" as const,
      sha: await client.createBlob(file.content),
    })),
  );
}

function kickstartPrBody(paths: string[]) {
  return [
    "Configures the persistent development environment and repository-defined agents for Facility 0.12.",
    "",
    "Before merging:",
    "1. Review the commands and ports in `.facility.yml`.",
    "2. Review each prompt, engine, model, and trigger under `.agents/`.",
    "3. Keep the default branch protected by pull-request review. Facility does not merge this PR.",
    "",
    "Files:",
    ...paths.map((path) => `- \`${path}\``),
  ].join("\n");
}
