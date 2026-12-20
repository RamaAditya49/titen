# Official MCP registry listing

**Publication status: pending verification.** [`server.json`](../../server.json)
describes the release candidate in this checkout, not what the public MCP
registry currently serves. Titen was first listed on 2026-08-07. The recorded
refresh to 0.7.2 on 2026-08-08 is historical evidence, not a claim about
`latest`. Updating the file, passing CI or publishing to npm does not update
the registry. Registry publication is a separate maintainer operation.

The registry hosts metadata only. Clients can install the **exact npm version**
in that metadata, so a stale listing can launch an older Titen even when npm
`latest` is newer. Check the [running package via `initialize`](../reference/api.md#verify-a-connection)
when debugging a client.

## Prepare the release

Bump `package.json` `version`, `server.json` `version` and its npm
`packages[0].version` together, including any prerelease suffix. Keep the npm
identifier equal to `package.json` `name` and the manifest name equal to
`package.json` `mcpName`, including case. From the checkout with the locked
dependencies, Node and Bun installed, run:

```bash
node scripts/check-mcp-release.mjs
```

Stop on failure. This offline gate checks the metadata, negotiates MCP against
an in-memory instance, checks authorization and tool errors, and compares the
actual `tools/list` names and counts with the [API inventory](../reference/api.md#mcp-surface).
If the tool surface changed intentionally, review and copy the reported
inventory into the marked section, then rerun. Use the same inventory for the
website MCP catalog and verification instructions. This gate cannot attest to
the npm or registry publication state.

The manifest launches `npx -y titen-memory@<version> mcp` over stdio. Bun must
be on `PATH`. With neither `TITEN_MCP_URL` nor `TITEN_API_KEY`, this must work
[locally](../reference/api.md#local-mode); both variables opt into a shared
service and setting only one is an error. Do not mark either as required or
put endpoint credentials in the manifest.

## Refreshing the listing

1. Complete the [npm release](../engineering/release.md) first. Use its exact
   checkout, not a moving branch. Rerun the offline gate. The registry verifies
   ownership from the published npm manifest, not this repository. In Bash
   with `jq`, check the exact version, **not** npm's default dist-tag:

   ```bash
   set -eo pipefail
   node scripts/check-mcp-release.mjs
   version=$(jq -er .version package.json)
   name=$(jq -er .name server.json)
   curl -fsS "https://registry.npmjs.org/titen-memory/$version" |
     jq -e --arg version "$version" --arg name "$name" \
       '.version == $version and .mcpName == $name'
   ```

   A missing or mismatched `mcpName` on an immutable npm version requires a
   corrected npm release. Do not publish a different manifest to work around it.

2. Validate the public metadata before authenticating. Validation is not an
   ownership check.

   ```bash
   curl -fsS -H 'content-type: application/json' --data-binary @server.json \
     https://registry.modelcontextprotocol.io/v0/validate | jq -e '.valid == true'
   ```

3. Install [`mcp-publisher`](https://modelcontextprotocol.io/registry/quickstart)
   following the official instructions. Do not run `mcp-publisher init` over
   the tracked manifest. The `io.github.RamaAditya49/` namespace requires a
   [GitHub device login](https://modelcontextprotocol.io/registry/authentication)
   as the matching account. A `403` can indicate the wrong account or incorrect
   namespace capitalization. Authenticate again if the registry token expired.

   ```bash
   mcp-publisher login github
   mcp-publisher publish
   ```

   Publish only once per version. If the outcome is uncertain, check the exact
   entry before doing anything else. Published versions cannot be edited;
   corrections need a new version.

4. **Verify the exact entry** before recording it as published. The slash in
   the server name must be encoded. Check `latest` separately when promoting
   a stable release; a prerelease or an older version need not be latest.

   ```bash
   registry=https://registry.modelcontextprotocol.io/v0.1/servers
   entry="$registry/$(jq -r '.name | @uri' server.json)/versions"
   curl -fsS "$entry/$version" |
     jq -e --arg name "$name" --arg version "$version" '
       .server.name == $name and .server.version == $version and
       any(.server.packages[]; .registryType == "npm" and
         .identifier == "titen-memory" and .version == $version)'
   curl -fsS "$entry/latest" | jq -r '.server.version'
   ```

   Never assume the first search result is current. Third-party directories and
   hosts cache entries independently; check the official API before diagnosing
   propagation. If publication is deferred, report the npm release and registry
   status separately and keep the checked-in manifest aligned with the package.

## Reference

- [Package types and ownership verification](https://modelcontextprotocol.io/registry/package-types)
- [Pinned manifest schema](https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json)
