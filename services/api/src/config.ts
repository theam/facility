import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import { z } from "zod";
import { registeredSite } from "./origin-isolation.js";
import type { AppConfig } from "./types.js";
import { parsePreviewSites } from "./workspaces/preview-sites.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
loadDotenv({ path: join(repoRoot, ".env"), quiet: true });

const OptionalUrl = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z.string().url().optional(),
);

const OptionalGithubOrganization = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/, "GitHub organization must be a login, not a URL")
    .optional(),
);

// .env templates ship optional keys as blank assignments (KEY=), which dotenv
// delivers as empty strings — those must parse as unset, while a value that is
// actually set must still be non-empty.
const OptionalNonEmpty = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z.string().trim().min(1).optional(),
);

const EnvSchema = z
  .object({
    DATABASE_URL: z.string().url(),
    SECRET_MASTER_KEY: z.string().min(1),
    PORT: z.coerce.number().int().positive().default(4400),
    PUBLIC_URL: z.string().url().default("http://localhost:4400"),
    WEB_URL: z.string().url().optional(),
    FACILITY_RUNNER_API_URL: OptionalUrl,
    FACILITY_PREVIEW_URL: OptionalUrl,
    FACILITY_PREVIEW_SITES: z.string().optional(),
    FACILITY_NATIVE_PREVIEWS: z.enum(["0", "1"]).default("0"),
    FACILITY_PREVIEW_SURFACE_TOKEN: z.preprocess(
      (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
      z.string().min(32).max(128).optional(),
    ),
    FACILITY_WORKSPACE_IMAGE: z.string().default("facility-runner:dev"),
    FACILITY_WORKSPACE_DRIVER: z.enum(["docker", "vercel"]).default("docker"),
    FACILITY_INPUT_PROJECT_MAX_BYTES: z.coerce
      .number()
      .int()
      .min(26214400)
      .max(10737418240)
      .default(262144000),
    AUTH_IDENTITY_PROVIDER: z.enum(["github", "oidc"]).default("github"),
    AUTH_CALLBACK_URL: OptionalUrl,
    GITHUB_OAUTH_CLIENT_ID: z.string().optional(),
    GITHUB_OAUTH_CLIENT_SECRET: z.string().optional(),
    GITHUB_OAUTH_AUTHORIZE_URL: z
      .string()
      .url()
      .default("https://github.com/login/oauth/authorize"),
    GITHUB_OAUTH_TOKEN_URL: z.string().url().default("https://github.com/login/oauth/access_token"),
    GITHUB_OAUTH_API_URL: z.string().url().default("https://api.github.com"),
    GITHUB_OAUTH_ALLOWED_ORGANIZATION: OptionalGithubOrganization,
    OIDC_ISSUER: OptionalUrl,
    OIDC_CLIENT_ID: z.string().optional(),
    OIDC_CLIENT_SECRET: z.string().optional(),
    FACILITY_INSTANCE_ID: z.string().optional(),
    FACILITY_OAUTH_ISSUER: OptionalUrl,
    FACILITY_OAUTH_JWKS: z.string().optional(),
    MCP_PUBLIC_URL: OptionalUrl,
    FACILITY_INSECURE_DEV: z.string().optional(),
    VERCEL_TOKEN: OptionalNonEmpty,
    VERCEL_OIDC_TOKEN: OptionalNonEmpty,
    VERCEL_TEAM_ID: OptionalNonEmpty,
    VERCEL_PROJECT_ID: OptionalNonEmpty,
    GITHUB_APP_ID: z.string().optional(),
    GITHUB_APP_PRIVATE_KEY: z.string().optional(),
    GITHUB_APP_WEBHOOK_SECRET: z.string().optional(),
    GITHUB_APP_SLUG: z.string().optional(),
    // Optional local fallback. Production uses GitHub App installation tokens.
    GITHUB_CLONE_TOKEN: z.string().optional(),
    LOG_LEVEL: z.string().default("info"),
    NODE_ENV: z.string().optional(),
  })
  .superRefine((env, ctx) => {
    if (env.FACILITY_RUNNER_API_URL) {
      const url = new URL(env.FACILITY_RUNNER_API_URL);
      if (
        url.username ||
        url.password ||
        url.hash ||
        url.search ||
        (url.protocol !== "https:" &&
          !(url.protocol === "http:" && env.FACILITY_INSECURE_DEV === "1"))
      )
        ctx.addIssue({
          code: "custom",
          path: ["FACILITY_RUNNER_API_URL"],
          message: "Use an HTTPS API URL reachable from workspaces",
        });
    }
    if (env.FACILITY_NATIVE_PREVIEWS === "1") {
      if (env.FACILITY_WORKSPACE_DRIVER !== "vercel")
        ctx.addIssue({
          code: "custom",
          path: ["FACILITY_NATIVE_PREVIEWS"],
          message: "Native previews require the Vercel workspace driver",
        });
      for (const [field, value] of [
        ["PUBLIC_URL", env.PUBLIC_URL],
        ["WEB_URL", env.WEB_URL ?? env.PUBLIC_URL],
      ] as const) {
        const url = new URL(value);
        if (
          url.protocol !== "https:" ||
          url.origin !== value ||
          url.username ||
          url.password ||
          url.hostname.endsWith(".vercel.run")
        )
          ctx.addIssue({
            code: "custom",
            path: [field],
            message: "Native previews require HTTPS control-plane origins outside vercel.run",
          });
      }
    }
    if (!isExactBase64Key(env.SECRET_MASTER_KEY)) {
      ctx.addIssue({
        code: "custom",
        path: ["SECRET_MASTER_KEY"],
        message: "SECRET_MASTER_KEY must be base64 that decodes to exactly 32 bytes",
      });
    }
    if (env.NODE_ENV === "production" && env.FACILITY_INSECURE_DEV === "1") {
      ctx.addIssue({
        code: "custom",
        path: ["FACILITY_INSECURE_DEV"],
        message: "FACILITY_INSECURE_DEV is refused in production",
      });
    }
    if (
      env.FACILITY_INSECURE_DEV === "1" &&
      ![env.PUBLIC_URL, env.WEB_URL ?? env.PUBLIC_URL].every((value) =>
        isLoopbackHostname(new URL(value).hostname),
      )
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["FACILITY_INSECURE_DEV"],
        message: "FACILITY_INSECURE_DEV requires loopback PUBLIC_URL and WEB_URL",
      });
    }
    if (env.FACILITY_PREVIEW_URL) {
      const preview = new URL(env.FACILITY_PREVIEW_URL);
      if (
        preview.username ||
        preview.password ||
        preview.pathname !== "/" ||
        preview.search ||
        preview.hash
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["FACILITY_PREVIEW_URL"],
          message:
            "FACILITY_PREVIEW_URL must be an origin without credentials, path, query, or fragment",
        });
      }
    }
    if (env.NODE_ENV === "production") {
      if (!env.FACILITY_PREVIEW_URL) {
        ctx.addIssue({
          code: "custom",
          path: ["FACILITY_PREVIEW_URL"],
          message: "FACILITY_PREVIEW_URL is required in production",
        });
      } else {
        const preview = new URL(env.FACILITY_PREVIEW_URL);
        const previewSite = registeredSite(preview.hostname);
        const controlOrigins = [env.PUBLIC_URL, env.WEB_URL ?? env.PUBLIC_URL, env.MCP_PUBLIC_URL]
          .filter((value): value is string => Boolean(value))
          .map((value) => new URL(value));
        const controlSites = controlOrigins.map((url) => registeredSite(url.hostname));
        // The single-host bundle serves the whole instance over loopback, where
        // there is no name to obtain a certificate for and nothing is reachable
        // off the machine. Requiring HTTPS there refuses a configuration that
        // has no transport to protect, so exempt an instance whose every origin
        // — preview included — is loopback HTTP. Any origin that leaves the
        // machine puts the whole set back under the HTTPS requirement. This is
        // the carve-out the interactive OAuth block below already makes.
        const loopbackInstance =
          preview.protocol === "http:" &&
          isLoopbackHostname(preview.hostname) &&
          controlOrigins.every(
            (url) => url.protocol === "http:" && isLoopbackHostname(url.hostname),
          );
        if (preview.protocol !== "https:" && !loopbackInstance) {
          ctx.addIssue({
            code: "custom",
            path: ["FACILITY_PREVIEW_URL"],
            message: "FACILITY_PREVIEW_URL must use HTTPS in production",
          });
        }
        if (!previewSite || controlSites.includes(previewSite)) {
          ctx.addIssue({
            code: "custom",
            path: ["FACILITY_PREVIEW_URL"],
            message:
              "FACILITY_PREVIEW_URL must use a registered site separate from other Facility origins",
          });
        }
      }
    }
    if (
      env.AUTH_IDENTITY_PROVIDER === "github" &&
      Boolean(env.GITHUB_OAUTH_CLIENT_ID) !== Boolean(env.GITHUB_OAUTH_CLIENT_SECRET)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["GITHUB_OAUTH_CLIENT_ID"],
        message: "GitHub OAuth client id and secret must be configured together",
      });
    }
    if (
      env.AUTH_IDENTITY_PROVIDER === "oidc" &&
      (!env.OIDC_ISSUER || !env.OIDC_CLIENT_ID || !env.FACILITY_INSTANCE_ID)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["OIDC_ISSUER"],
        message: "OIDC issuer, client id, and Facility instance id are required in oidc mode",
      });
    }
    if (env.AUTH_IDENTITY_PROVIDER === "oidc" && env.GITHUB_OAUTH_ALLOWED_ORGANIZATION) {
      ctx.addIssue({
        code: "custom",
        path: ["GITHUB_OAUTH_ALLOWED_ORGANIZATION"],
        message: "GitHub organization restriction is only supported in github mode",
      });
    }
    if (env.MCP_PUBLIC_URL) {
      try {
        canonicalMcpResourceUrl(env.MCP_PUBLIC_URL);
      } catch (error) {
        ctx.addIssue({
          code: "custom",
          path: ["MCP_PUBLIC_URL"],
          message: error instanceof Error ? error.message : "MCP_PUBLIC_URL is invalid",
        });
      }
    }
    const interactiveOauthEnabled = Boolean(
      env.FACILITY_OAUTH_ISSUER && env.FACILITY_OAUTH_JWKS?.trim() && env.MCP_PUBLIC_URL,
    );
    if (interactiveOauthEnabled) {
      const webUrl = env.WEB_URL ?? env.PUBLIC_URL;
      const callbackUrl =
        env.AUTH_CALLBACK_URL ?? `${webUrl.replace(/\/+$/, "")}/api/auth/callback`;
      const oauthUrls: Array<[string, URL]> = [
        ["WEB_URL", new URL(webUrl)],
        ["AUTH_CALLBACK_URL", new URL(callbackUrl)],
        ["FACILITY_OAUTH_ISSUER", new URL(env.FACILITY_OAUTH_ISSUER ?? "")],
        ["MCP_PUBLIC_URL", new URL(env.MCP_PUBLIC_URL ?? "")],
      ];
      const allLoopbackHttp = oauthUrls.every(
        ([, url]) => url.protocol === "http:" && isLoopbackHostname(url.hostname),
      );
      if (env.NODE_ENV === "production" && !allLoopbackHttp) {
        for (const [name, url] of oauthUrls) {
          if (url.protocol === "https:") continue;
          ctx.addIssue({
            code: "custom",
            path: [name],
            message: `${name} must use HTTPS in production`,
          });
        }
      }
      const web = new URL(webUrl);
      const issuer = new URL(env.FACILITY_OAUTH_ISSUER ?? "");
      if (!isOriginUrl(web)) {
        ctx.addIssue({
          code: "custom",
          path: ["WEB_URL"],
          message:
            "WEB_URL must be an HTTP(S) origin without credentials, path, query, or fragment when Facility OAuth is enabled",
        });
      }
      if (!isOriginUrl(issuer) || issuer.origin !== web.origin) {
        ctx.addIssue({
          code: "custom",
          path: ["FACILITY_OAUTH_ISSUER"],
          message:
            "FACILITY_OAUTH_ISSUER must be the WEB_URL origin so OAuth browser cookies remain host-only and same-origin",
        });
      }
      const callback = new URL(callbackUrl);
      if (!isExactAuthCallbackUrl(callback, web.origin)) {
        ctx.addIssue({
          code: "custom",
          path: ["AUTH_CALLBACK_URL"],
          message: "AUTH_CALLBACK_URL must be exactly the WEB_URL /api/auth/callback URL",
        });
      }
    }
  });

function isExactBase64Key(value: string) {
  const decoded = Buffer.from(value, "base64");
  return decoded.length === 32 && decoded.toString("base64") === value;
}

export function readConfig(env = process.env): AppConfig {
  const parsed = EnvSchema.parse(env);
  const webUrl = parsed.WEB_URL ?? parsed.PUBLIC_URL;
  return {
    databaseUrl: parsed.DATABASE_URL,
    storyInputProjectMaxBytes: parsed.FACILITY_INPUT_PROJECT_MAX_BYTES,
    secretMasterKey: parsed.SECRET_MASTER_KEY,
    port: parsed.PORT,
    publicUrl: parsed.PUBLIC_URL,
    runnerApiUrl: parsed.FACILITY_RUNNER_API_URL,
    webUrl,
    previewUrl: parsed.FACILITY_PREVIEW_URL?.replace(/\/$/, ""),
    nativePreviews: parsed.FACILITY_NATIVE_PREVIEWS === "1",
    previewSurfaceToken: parsed.FACILITY_PREVIEW_SURFACE_TOKEN,
    previewSites: parsePreviewSites(parsed.FACILITY_PREVIEW_SITES, {
      publicUrl: parsed.PUBLIC_URL,
      webUrl,
      mcpPublicUrl: parsed.MCP_PUBLIC_URL,
      previewUrl: parsed.FACILITY_PREVIEW_URL,
      facilityInsecureDev: parsed.FACILITY_INSECURE_DEV === "1",
    }),
    workspaceImage: parsed.FACILITY_WORKSPACE_IMAGE,
    workspaceDriver: parsed.FACILITY_WORKSPACE_DRIVER,
    authIdentityProvider: parsed.AUTH_IDENTITY_PROVIDER,
    authCallbackUrl: parsed.AUTH_CALLBACK_URL ?? `${webUrl.replace(/\/$/, "")}/api/auth/callback`,
    githubOauthClientId: parsed.GITHUB_OAUTH_CLIENT_ID,
    githubOauthClientSecret: parsed.GITHUB_OAUTH_CLIENT_SECRET,
    githubOauthAuthorizeUrl: parsed.GITHUB_OAUTH_AUTHORIZE_URL,
    githubOauthTokenUrl: parsed.GITHUB_OAUTH_TOKEN_URL,
    githubOauthApiUrl: parsed.GITHUB_OAUTH_API_URL,
    githubOauthAllowedOrganization: parsed.GITHUB_OAUTH_ALLOWED_ORGANIZATION,
    oidcIssuer: parsed.OIDC_ISSUER?.replace(/\/$/, ""),
    oidcClientId: parsed.OIDC_CLIENT_ID,
    oidcClientSecret: parsed.OIDC_CLIENT_SECRET,
    facilityInstanceId: parsed.FACILITY_INSTANCE_ID,
    oauthIssuer: parsed.FACILITY_OAUTH_ISSUER?.replace(/\/$/, ""),
    oauthJwks: parseJwks(parsed.FACILITY_OAUTH_JWKS),
    mcpPublicUrl: parsed.MCP_PUBLIC_URL
      ? canonicalMcpResourceUrl(parsed.MCP_PUBLIC_URL)
      : undefined,
    facilityInsecureDev: parsed.FACILITY_INSECURE_DEV === "1",
    vercelToken: parsed.VERCEL_OIDC_TOKEN ?? parsed.VERCEL_TOKEN,
    vercelTeamId: parsed.VERCEL_TEAM_ID,
    vercelProjectId: parsed.VERCEL_PROJECT_ID,
    githubAppId: parsed.GITHUB_APP_ID,
    githubAppPrivateKey: parsed.GITHUB_APP_PRIVATE_KEY?.replace(/\\n/g, "\n"),
    githubAppWebhookSecret: parsed.GITHUB_APP_WEBHOOK_SECRET,
    githubAppSlug: parsed.GITHUB_APP_SLUG,
    githubCloneToken: parsed.GITHUB_CLONE_TOKEN,
    logLevel: parsed.LOG_LEVEL,
  };
}

function parseJwks(value: string | undefined): { keys: Record<string, unknown>[] } | undefined {
  if (!value) return undefined;
  const parsed = JSON.parse(value) as { keys?: unknown } | unknown[];
  const keys = Array.isArray(parsed) ? parsed : parsed.keys;
  if (
    !Array.isArray(keys) ||
    keys.length === 0 ||
    keys.some((key) => !key || typeof key !== "object")
  ) {
    throw new Error("FACILITY_OAUTH_JWKS must contain a non-empty JWK key array");
  }
  for (const key of keys as Record<string, unknown>[]) {
    if (
      key.kty !== "EC" ||
      key.crv !== "P-256" ||
      typeof key.x !== "string" ||
      typeof key.y !== "string" ||
      typeof key.d !== "string" ||
      typeof key.kid !== "string" ||
      key.kid.length === 0
    ) {
      throw new Error("FACILITY_OAUTH_JWKS keys must be private ES256 JWKs with unique kid values");
    }
    // `key_ops` states the operations a key may be used for (RFC 7517 section
    // 4.3). This variable holds the keys the instance signs its own MCP tokens
    // with, so a set that forbids signing is a contradiction rather than a
    // policy. Name it at startup: left alone it surfaces later as an unexplained
    // "no signing key" at token issuance, and stripped it would silently grant
    // an operation the operator wrote down as not permitted.
    if (key.key_ops !== undefined && !asSigningOps(key.key_ops)) {
      throw new Error('FACILITY_OAUTH_JWKS keys with key_ops must permit "sign"');
    }
  }
  if (new Set((keys as Record<string, unknown>[]).map((key) => key.kid)).size !== keys.length) {
    throw new Error("FACILITY_OAUTH_JWKS key ids must be unique");
  }
  // Past that check `key_ops` only repeats what this variable already means,
  // and it cannot survive: `oauthConfigFromApp` derives the verification keys
  // from these objects, and a set carrying "sign" makes jose skip the derived
  // key as a verification candidate. `ext` is a WebCrypto export artifact with
  // no meaning in a stored JWK. Drop both here, where the published JWKS and
  // the local verifier read one shape, so an operator can paste the output of
  // `crypto.subtle.exportKey("jwk", ...)` verbatim.
  return {
    keys: (keys as Record<string, unknown>[]).map(({ key_ops: _keyOps, ext: _ext, ...key }) => key),
  };
}

function asSigningOps(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((entry) => typeof entry === "string") &&
    value.includes("sign")
  );
}

function canonicalMcpResourceUrl(value: string) {
  const resource = new URL(value);
  if (
    !["http:", "https:"].includes(resource.protocol) ||
    resource.username ||
    resource.password ||
    resource.search ||
    resource.hash
  ) {
    throw new Error(
      "MCP_PUBLIC_URL must be an HTTP(S) URL without credentials, query, or fragment",
    );
  }
  if (resource.protocol !== "https:" && !isLoopbackHostname(resource.hostname)) {
    throw new Error("MCP_PUBLIC_URL must use HTTPS unless it is a loopback URL");
  }
  const path = resource.pathname.replace(/\/+$/, "");
  if (path && path !== "/mcp") throw new Error("MCP_PUBLIC_URL path must be /mcp");
  resource.pathname = "/mcp";
  return resource.toString();
}

function isOriginUrl(url: URL) {
  return (
    ["http:", "https:"].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    url.pathname === "/" &&
    !url.search &&
    !url.hash
  );
}

function isExactAuthCallbackUrl(url: URL, webOrigin: string) {
  return (
    ["http:", "https:"].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    url.toString() === `${webOrigin}/api/auth/callback`
  );
}

// RFC 6761 section 6.3 reserves `localhost` and every name under `.localhost`
// for the loopback interface. Facility needs more than the bare name because
// the preview origin must stay a registered site of its own; `preview.localhost`
// satisfies both, and resolvers are required not to send it to the network.
function isLoopbackHostname(hostname: string) {
  const normalized = hostname.toLowerCase();
  return (
    ["localhost", "127.0.0.1", "[::1]"].includes(normalized) || normalized.endsWith(".localhost")
  );
}
