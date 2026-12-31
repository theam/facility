import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { assertPatchedVersion, UNDICI_6_SECURITY_FLOOR } from "../runner/verify-package-security.mjs";

const apiRequire = createRequire(new URL("../services/api/package.json", import.meta.url));
const root = resolve(import.meta.dirname, "..");
test("shipped containers pin a consistent Node 24 image above the October security floor", () => {
  const images = [];
  for (const path of ["Dockerfile", "apps/web/Dockerfile", "runner/Dockerfile"]) {
    const source = readFileSync(resolve(root, path), "utf8");
    const image = source.match(/^FROM (node:(\d+\.\d+\.\d+)-trixie-slim@sha256:[a-f0-9]{64}) AS /m);
    assert.ok(image, `${path}: pin the reviewed Node patch and immutable digest`);
    // CVE-2026-111497 and the October TLS/DNS fixes first shipped in 24.22.1.
    assertPatchedVersion(image[2], "24.22.1", `${path} Node`);
    images.push(image[1]);
  }
  assert.equal(new Set(images).size, 1, "API, web and workspace must use the same reviewed Node base");
});

const lock = apiRequire("yaml").parse(readFileSync(resolve(root, "pnpm-lock.yaml"), "utf8"));
const floors = {
  "@grpc/grpc-js": { 1: "1.14.6" },
  "cron-parser": { 5: "5.10.1" },
  "cross-spawn": { 7: "7.1.1" },
  "css-what": { 8: "8.1.0" },
  dompurify: { 3: "3.5.0" },
  domutils: { 4: "4.1.0" },
  glob: { 15: "15.0.14" },
  hono: { 4: "4.13.26" },
  "html-minifier": { 5: "5.6.4" },
  "http-proxy-middleware": { 2: "2.0.12" },
  "js-yaml": { 3: "3.15.3", 4: "4.3.3" },
  koa: { 3: "3.3.1" },
  minimatch: { 3: "3.1.5", 5: "5.1.9", 11: "11.0.8" },
  parse5: { 8: "8.1.1" },
  "postcss-selector-parser": { 7: "7.1.8" },
  protobufjs: { 7: "7.6.6" },
  semver: { 6: "6.3.2", 7: "7.8.6" },
  terser: { 5: "5.51.3" },
  vite: { 8: "8.1.7" },
  "webpack-dev-middleware": { 7: "7.4.6" },
  "websocket-driver": { 0: "0.8.3" },
  ws: { 7: "7.5.16", 8: "8.23.4" },
  "@hono/node-server": { 2: "2.1.3" },
  qs: { 6: "6.16.1" },
  zod: { 4: "4.6.6" },
  "body-parser": { 1: "1.20.9", 2: "2.4.0" },
  undici: { 6: UNDICI_6_SECURITY_FLOOR, 7: "7.30.1", 8: "8.12.2" },
  "serialize-javascript": { 7: "7.1.3" },
  "fast-uri": { 3: "3.1.9", 4: "4.2.3" },
  "follow-redirects": { 1: "1.16.2" },
  joi: { 17: "17.13.9" },
};
for (const [name, majors] of Object.entries(floors)) {
  test(`every locked ${name} copy meets its reviewed major-specific security floor`, () => {
    const versions = Object.keys(lock.packages).filter(key => key.startsWith(`${name}@`)).map(key => key.slice(name.length + 1));
    assert.ok(versions.length);
    for (const version of versions) {
      // zod 3 has independent advisory/version semantics and is not overridden to v4.
      if (name === "zod" && version.startsWith("3.")) continue;
      const minimum = majors[version.split(".")[0]];
      assert.ok(minimum, `Unreviewed ${name} major ${version}`);
      assertPatchedVersion(version, minimum, name);
    }
  });
}

test("only the reviewed docs and SDK consumers use the legacy minimatch API", () => {
  const found = new Set();
  for (const [key, entry] of Object.entries({ ...lock.importers, ...lock.snapshots })) {
    for (const dependencies of [entry.dependencies, entry.devDependencies, entry.optionalDependencies]) {
      const locked = dependencies?.minimatch;
      if (/^[35]\./.test(locked?.version ?? locked)) found.add(key.replace(/\(.*$/, ""));
    }
  }
  assert.deepEqual([...found].sort(), ["@redocly/openapi-core@1.34.17", "serve-handler@6.1.7"]);
});

test("both docs consumers load the maintained HTML minifier and preserve rendered content", async () => {
  assert.ok(!Object.keys(lock.packages).some(key => /^html-minifier-(terser|next)@/.test(key)));
  const docs = createRequire(resolve(root, "apps/docs/package.json"));
  const core = createRequire(docs.resolve("@docusaurus/core/package.json"));
  const html = '<!doctype html><html><body><p>A &amp; B</p><script>const x = 1 + 1;</script></body></html>';
  const bundler = await core("@docusaurus/bundler").getHtmlMinifier({ type: "terser" });
  const plugin = createRequire(core.resolve("html-webpack-plugin"));
  for (const result of [
    (await bundler.minify(html)).code,
    await plugin("html-minifier-terser").minify(html, { minifyJS: true }),
  ]) {
    assert.match(result, /<p>A &amp; B<\/p>/);
    assert.match(result, /<script>const x=2;?<\/script>/);
  }
});

test("pg-boss validates and evaluates schedules with the installed cron parser", async () => {
  const Timekeeper = apiRequire("pg-boss/src/timekeeper");
  const writes = [];
  const db = { executeSql: async (_query, args) => writes.push(args) };
  const timekeeper = new Timekeeper(db, { schema: "pgboss" });
  await timekeeper.schedule("example", "0 9 * * 1-5", {}, { tz: "Europe/Madrid" });
  await assert.rejects(timekeeper.schedule("invalid", "not a schedule"));
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].slice(0, 3), ["example", "0 9 * * 1-5", "Europe/Madrid"]);
  assert.equal(typeof timekeeper.shouldSendIt("* * * * *", "UTC"), "boolean");
});
