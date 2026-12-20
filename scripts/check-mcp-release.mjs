#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Run the real /mcp handler against ephemeral SQLite, not a configured service or a user's local store.
if (!process.versions.bun) {
  const child = spawnSync("bun", ["--no-install", "--no-env-file", fileURLToPath(import.meta.url)], {
    stdio: "inherit",
  });
  if (child.error) throw child.error;
  process.exit(child.status ?? 1);
}

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const pkg = JSON.parse(read("package.json"));
const server = JSON.parse(read("server.json"));
const npm = server.packages.filter((entry) => entry.registryType === "npm");
assert.ok(pkg.mcpName, "package.json must declare mcpName");
assert.equal(server.name, pkg.mcpName, "Registry name must match package.json mcpName exactly");
assert.equal(server.version, pkg.version, "Update server.json version to match package.json");
assert.equal(npm.length, 1, "Expected one npm package in server.json");
assert.equal(npm[0].identifier, pkg.name, "Registry npm identifier must match package.json name");
assert.equal(npm[0].version, pkg.version, "Update server.json npm package version to match package.json");

const { createApp } = await import("../src/core/app.ts");
const { migrate } = await import("../src/core/migrations.ts");
const { createSqliteDb, openDatabase } = await import("../src/runtime/bun/sqlite.ts");
const { clientVia, provisionWith } = await import("../tests/contract/harness.ts");

async function checkProtocol(db) {
  await migrate(db);
  const agent = await provisionWith(db, { scopes: ["mcp:call"] });
  const reader = await provisionWith(db, { orgId: agent.orgId, scopes: ["checkpoints:read"] });
  const client = clientVia(createApp({ db, runtime: "bun-sqlite" }), "http://titen.test");
  const protocolVersion = "2025-11-25";
  const post = (body, key) => client.call("POST", "/mcp", {
    key, body, headers: { accept: "application/json, text/event-stream", "mcp-protocol-version": protocolVersion },
  });
  const rpc = async (id, method, params = {}) => {
    const { status, body } = await post({ jsonrpc: "2.0", id, method, params }, agent.key);
    assert.equal(status, 200, method);
    assert.equal(body.jsonrpc, "2.0", method);
    assert.equal(body.id, id, method);
    assert.ok(body.result && !body.error, method);
    return body.result;
  };

  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  assert.equal((await post(list)).status, 401, "Missing credential");
  assert.equal((await post(list, reader.key)).status, 403, "Missing mcp:call");
  const init = await rpc(1, "initialize", {
    protocolVersion, capabilities: {}, clientInfo: { name: "release-check", version: pkg.version },
  });
  assert.equal(init.protocolVersion, protocolVersion);
  assert.equal(init.serverInfo.name, "titen");
  assert.equal(init.serverInfo.version, pkg.version);
  const notification = await post({ jsonrpc: "2.0", method: "notifications/initialized" }, agent.key);
  assert.equal(notification.status, 202);
  assert.equal(notification.body, "");
  const { tools } = await rpc(2, "tools/list");
  const who = await rpc(3, "tools/call", { name: "titen_whoami", arguments: {} });
  assert.ok(!who.isError);
  const { data } = JSON.parse(who.content[0].text);
  assert.equal(data.organization_id, agent.orgId);
  assert.equal(data.principal_id, agent.principalId);
  const invalid = await rpc(4, "tools/call", { name: "titen_project_resolve", arguments: {} });
  assert.equal(invalid.isError, true, "A missing project reference is a tool error, not a transport error");
  assert.equal(JSON.parse(invalid.content[0].text).code, "VALIDATION_ERROR");
  return tools.map(({ name }) => name);
}

const handle = openDatabase(":memory:");
try {
  const names = (await checkProtocol(createSqliteDb(handle))).sort();
  assert.equal(new Set(names).size, names.length, "Duplicate tool name in tools/list");
  const native = names.filter((name) => name.startsWith("titen_"));
  const compat = names.filter((name) => !name.startsWith("titen_"));
  const bullets = (group) => group.map((name) => `- \`${name}\``).join("\n");
  const inventory = `<!-- MCP_INVENTORY_START -->
\`tools/list\` returns **${names.length} tools**: **${native.length} native** and **${compat.length} compatibility**.

Native Titen tools:

${bullets(native)}

Reference memory-server compatibility tools:

${bullets(compat)}
<!-- MCP_INVENTORY_END -->`;
  if (!read("docs/reference/api.md").replaceAll("\r\n", "\n").includes(inventory)) {
    console.error(`MCP catalog drift in docs/reference/api.md. Expected:\n${inventory}`);
    process.exitCode = 1;
  } else {
    console.log(`MCP release OK (${pkg.version}, ${native.length} native + ${compat.length} compatibility = ${names.length} tools)`);
  }
} finally {
  handle.close();
}
