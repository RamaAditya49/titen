#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Redaction tests use descriptive upper-case labels with a numeric suffix.
// Only exempt that shape for generic assignments, not provider key formats.
function redactionMarker(match, file) {
  return file.startsWith("tests/") && /^(?:[A-Z]+_){2,}\d{4}$/u.test(match[1]);
}

const RULES = [
  {
    rule: "host",
    pattern: /\b(?:ssh\s+|connect(?:\s+to)?\s+|host\s+)(?:[\w.-]+@)?(?:server|host|node|workstation)-[a-z0-9-]+\b/giu,
  },
  {
    rule: "domain",
    pattern: /https?:\/\/[a-z0-9.-]+\.(?:local|lan)\b(?!\.[a-z0-9-])/giu,
  },
  {
    rule: "private_endpoint",
    pattern: /https?:\/\/((?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){2}|[a-z0-9.-]+\.internal)\b(?!\.[a-z0-9-])/giu,
    example: (match) => match[1].endsWith(".example.internal"),
  },
  {
    rule: "deployment_url",
    pattern: /\bTITEN_(?:API_URL|MCP_URL|(?:MCP|WEBAUTHN|DASHBOARD)_ORIGIN)["']?\s*[:=]\s*["'`]?https?:\/\/([a-z0-9.-]+)/giu,
    example: (match) => /(?:^|\.)(?:localhost|example(?:\.(?:org|net|com|ts\.net|internal))?|test|invalid)$|^127(?:\.\d+){3}$/iu.test(match[1]),
  },
  {
    rule: "worker_domain",
    pattern: /\b[a-z0-9-]+\.(?!example\.)[a-z0-9-]+\.workers\.dev\b/giu,
  },
  {
    rule: "network",
    pattern: /\b(?!example\.)(?!placeholder\.)(?!tailnet\.)[a-z0-9-]+\.ts\.net\b/giu,
  },
  {
    rule: "home_path",
    pattern: /\/home\/[a-z0-9._-]+\//giu,
  },
  {
    rule: "home_path",
    // Case matters: /users/ also appears in public documentation links.
    pattern: /\/Users\/[a-zA-Z0-9._-]+\//gu,
  },
  {
    rule: "secret_path",
    pattern: /\/etc\/[a-z0-9._-]+\/(?!titen\.env\b)[a-z0-9._-]+\.env\b/giu,
  },
  {
    rule: "cloud_account_id",
    pattern: /\b(?:cloudflare_)?account_id["']?\s*[:=]\s*["']?[a-f0-9]{32}\b/giu,
  },
  {
    rule: "cloud_resource_id",
    pattern: /\b(?:d1_)?database_id["']?\s*[:=]\s*["']?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\b/giu,
  },
  // Issued keys contain 32 random bytes in unpadded base64url. Short
  // titen_sk_ examples and the redaction tests' descriptive labels are not keys.
  { rule: "titen_api_key", pattern: /\btiten_sk_[a-zA-Z0-9_-]{40,}/gu },
  {
    rule: "signing_key",
    pattern: /\bkeys["']?\s*:\s*\{[^{}]*:\s*["'][a-zA-Z0-9_+/-]{43}=?["']/gu,
  },
  {
    rule: "credential_assignment",
    pattern: /\b(?:TITEN_(?:\w+_)?(?:API_KEY|TOKEN|PASSWORD)|CLOUDFLARE_API_TOKEN|OPENAI_API_KEY|NPM_TOKEN|NODE_AUTH_TOKEN|_authToken)["']?\s*[:=]\s*["'`]?(?!paste-|replace-|only-if-|your-)([a-z0-9_+/-]{20,}={0,2})/giu,
    example: redactionMarker,
  },
  {
    rule: "bearer_token",
    pattern: /\bBearer[ \t]+(?!titen_sk_)([a-z0-9_+/.~-]{24,})/giu,
    example: redactionMarker,
  },
  { rule: "aws_access_key_id", pattern: /\bAKIA(?!IOSFODNN7EXAMPLE\b)[0-9A-Z]{16}\b/gu },
  { rule: "github_token", pattern: /\b(?:gh[pousr]_[a-zA-Z0-9]{36,}|github_pat_[\w]{40,})/gu },
  { rule: "npm_token", pattern: /\bnpm_[a-zA-Z0-9]{36,}/gu },
  { rule: "provider_key", pattern: /\b(?:sk-[a-zA-Z0-9_-]{20,}|AIza[\w-]{35}|xox[abprs]-[\w-]{10,})/gu },
  { rule: "jwt", pattern: /\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}/gu },
  {
    rule: "private_key",
    pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----\s*[a-zA-Z0-9+/]{24,}/gu,
  },
  {
    rule: "url_basic_auth",
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/([^\s/:@]+:(?!\$\{)[^\s/@<>]+)@/giu,
    example: (match, file) => file.startsWith("tests/") && /^(?:user:(?:token|pass|secret)|synthetic-user:synthetic-password)$/u.test(match[1]),
  },
];

export function scanPublicText(file, text) {
  const matches = [];
  for (const { rule, pattern, example } of RULES) {
    pattern.lastIndex = 0;
    let line = 1;
    let offset = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      if (example?.(match, file)) continue;
      while (offset < match.index) {
        if (text.charCodeAt(offset++) === 10) line++;
      }
      matches.push({ file, line, rule });
    }
  }
  return matches;
}

export function scanTrackedFiles(root = process.cwd()) {
  const output = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: root,
    encoding: "utf8",
    stdio: "pipe",
  });
  const matches = [];
  for (const file of output.split("\0").filter(Boolean)) {
    const path = join(root, file);
    // Deleted tracked files and symlinks have no regular file contents to ship.
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    matches.push(...scanPublicText(file, readFileSync(path, "utf8")));
  }
  return matches;
}

export function scanDirectory(root, bundled = false) {
  const matches = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!bundled && (entry.name === ".git" || entry.name === "node_modules")) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(path);
        continue;
      }
      if (entry.isFile()) {
        matches.push(...scanPublicText(relative(root, path), readFileSync(path, "utf8")));
      } else if (bundled) {
        throw new Error("Unexpected non-regular package entry.");
      }
    }
  };
  visit(root);
  return matches;
}

function scanTarball(path) {
  const root = mkdtempSync(join(tmpdir(), "titen-pack-"));
  try {
    // Inspect npm's actual output, including generated assets and bundled files,
    // before installing it. Never forward tar diagnostics containing member data.
    execFileSync("tar", ["-xzf", resolve(path), "-C", root], { stdio: "ignore" });
    return scanDirectory(root, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function main() {
  const [mode, path, extra] = process.argv.slice(2);
  if (mode !== undefined && (!["--root", "--tarball"].includes(mode) || !path || extra !== undefined)) {
    process.stderr.write("usage: check-public-artifacts.mjs [--root DIR | --tarball FILE]\n");
    process.exitCode = 1;
    return;
  }
  const matches = mode === "--tarball" ? scanTarball(path)
    : mode === "--root" ? scanDirectory(path)
    : scanTrackedFiles();
  for (const match of matches) {
    const file = scanPublicText("", match.file).length || /[\r\n]|::/u.test(match.file)
      ? "[redacted path]" : match.file;
    process.stderr.write(`${file}:${match.line}: forbidden public artifact rule ${match.rule}\n`);
  }
  if (matches.length > 0) {
    process.stderr.write(`public artifact check failed (${matches.length} matches)\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write("public artifacts OK\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch {
    process.stderr.write("public artifact check failed: could not read all input\n");
    process.exitCode = 1;
  }
}
