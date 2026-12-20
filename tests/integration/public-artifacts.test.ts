import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { scanPublicText } from "../../scripts/check-public-artifacts.mjs";

test("the public-artifact scanner rejects private deployment identifiers", () => {
  const fixtures = [
    ["host", `Connect to ${["server", "private"].join("-")} for the release.`],
    ["domain", `Use https://${["memory", "corp", "local"].join(".")}/healthz.`],
    ["private_endpoint", `https://${[192, 168, 20, 3].join(".")}:8787/mcp`],
    ["deployment_url", `TITEN_MCP_URL=https://${["memory", "tenant", "com"].join(".")}/mcp`],
    ["worker_domain", ["worker", "account", "workers", "dev"].join(".")],
    ["home_path", `/Users/${"operator"}/service`],
    ["network", `The node uses ${["private-tailnet", "ts", "net"].join(".")}.`],
    ["home_path", `Read /home/${["private", "operator"].join("-")}/service/.env.`],
    ["secret_path", `Load /etc/${["private", "service"].join("-")}/dashboard.env before startup.`],
    ["cloud_account_id", `"account_id": "${"a".repeat(32)}"`],
    ["cloud_account_id", `CLOUDFLARE_ACCOUNT_ID=${"b".repeat(32)}`],
    ["cloud_resource_id", `"database_id": "${["aaaaaaaa", "bbbb", "cccc", "dddd", "eeeeeeeeeeee"].join("-")}"`],
  ] as const;
  for (const [rule, value] of fixtures) {
    const matches = scanPublicText("fixture.md", value);
    assert.ok(matches.some((match) => match.rule === rule), `${rule} must reject its fixture`);
  }
});

test("the public-artifact scanner accepts neutral open-source examples", () => {
  const text = [
    "Connect to deployment-host.example.com.",
    "Set TITEN_DB_PATH through the service environment.",
    "Use a private reverse proxy when the deployment requires one.",
    "Read the EARS source at https://alistairmavin.com/ears/.",
    "TITEN_MCP_URL=http://127.0.0.1:8787/mcp",
    "TITEN_API_URL=https://api.example.org",
    "TITEN_DASHBOARD_ORIGIN=https://host.example.ts.net",
    "https://worker.example.workers.dev",
    'TITEN_API_KEY="${TITEN_API_KEY}"',
    "Authorization: Bearer titen_sk_...",
    "-----BEGIN PRIVATE KEY-----",
  ].join("\n");
  assert.deepEqual(scanPublicText("fixture.md", text), []);
});

test("only test sources may use descriptive redaction markers", () => {
  const marker = ["SENSITIVE", "HEADER", "BEARER", "1234"].join("_");
  const text = `Authorization: Bearer ${marker}`;
  assert.deepEqual(scanPublicText("tests/redaction.test.ts", text), []);
  assert.deepEqual(scanPublicText("examples/env", text), [
    { file: "examples/env", line: 1, rule: "bearer_token" },
  ]);
});

test("credential findings expose only the rule and location, including in test sources", () => {
  const payload = "aB03".repeat(10);
  const fixtures = [
    ["titen_api_key", `titen_sk_${payload}A_-`],
    ["signing_key", `TITEN_SECRET_KEYS={"active":"v1","keys":{"v1":"${payload}A_-"}}`],
    ["credential_assignment", `TITEN_EMBED_API_KEY="${payload}"`],
    ["bearer_token", `Authorization: Bearer ${payload}`],
    ["github_token", `ghp_${payload}`],
    ["npm_token", `npm_${payload}`],
    ["provider_key", `sk-proj-${payload}`],
    ["private_key", `-----BEGIN OPENSSH PRIVATE KEY-----\n${payload}`],
    ["url_basic_auth", `https://user:${payload}@example.test`],
  ] as const;
  const file = "tests/fixture.ts";
  for (const [rule, value] of fixtures) {
    assert.deepEqual(scanPublicText(file, `intro\n${value}`), [{ file, line: 2, rule }]);
  }
});

const checker = fileURLToPath(new URL("../../scripts/check-public-artifacts.mjs", import.meta.url));

test("the offline gate checks non-package sources and the bytes actually packed", () => {
  const cwd = mkdtempSync(join(tmpdir(), "titen-public-"));
  const check = (...args: string[]) => spawnSync("node", [checker, ...args], { cwd, encoding: "utf8" });
  const key = `titen_sk_${"aB03".repeat(10)}A_-`;
  try {
    execFileSync("git", ["init", "-q"], { cwd });
    writeFileSync(join(cwd, "notes#1.md"), `first\n${key}\nlast\n${key}`);
    const source = check();
    assert.equal(source.status, 1);
    assert.match(source.stderr, /notes#1\.md:2: forbidden public artifact rule titen_api_key/);
    assert.match(source.stderr, /notes#1\.md:4: forbidden public artifact rule titen_api_key/);
    assert.ok(!(source.stderr + source.stdout).includes(key));

    mkdirSync(join(cwd, "package", "dist"), { recursive: true });
    const bundle = join(cwd, "package", "dist", "bundle.js");
    writeFileSync(bundle, `const key = "${key}";`);
    execFileSync("tar", ["-czf", "candidate.tgz", "package"], { cwd });
    writeFileSync(bundle, "export {};");
    assert.equal(check("--root", "package").status, 0);
    const packed = check("--tarball", "candidate.tgz");
    assert.equal(packed.status, 1);
    assert.match(packed.stderr, /package\/dist\/bundle\.js:1: forbidden public artifact rule titen_api_key/);
    assert.ok(!(packed.stderr + packed.stdout).includes(key));

    writeFileSync(join(cwd, "candidate.tgz"), key);
    const invalid = check("--tarball", "candidate.tgz");
    assert.equal(invalid.status, 1);
    assert.ok(!(invalid.stderr + invalid.stdout).includes(key));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
