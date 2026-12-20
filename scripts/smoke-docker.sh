#!/usr/bin/env bash
# With --image, test the exact local release candidate without rebuilding it.
set +x
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ $# == 0 ]]; then
  image=
elif [[ $# == 2 && $1 == --image && -n $2 && $2 != -* ]]; then
  image=$2
else
  echo "Usage: bash scripts/smoke-docker.sh [--image LOCAL_IMAGE]" >&2
  exit 2
fi

volume=$(docker volume create)
container=
built=
cleanup() {
  local status=$?
  if [[ -n $container ]]; then docker rm -f "$container" >/dev/null || status=1; fi
  docker volume rm "$volume" >/dev/null || status=1
  if [[ -n $built ]]; then docker image rm "$built" >/dev/null || status=1; fi
  exit "$status"
}
trap cleanup EXIT

if [[ -z $image ]]; then
  image="titen-smoke:$volume"
  docker build --platform linux/amd64 --tag "$image" .
  built=$image
fi
image=$(docker image inspect --format '{{.Id}}' "$image")
run=(--pull=never --platform linux/amd64 --network=none --read-only --log-driver=none
     --tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777
     --cap-drop=ALL --security-opt=no-new-privileges
     --mount "type=volume,src=$volume,dst=/var/lib/titen")

echo '==> bootstrapping an isolated store offline'
# Do not send the one-time credentials to Docker logs, argv, files or the CI log.
key=$(docker run --rm "${run[@]}" "$image" bootstrap --db /var/lib/titen/titen.db --org 'Image Smoke' |
  awk '$1 == "api_key:" { print $2 }')
[[ -n $key ]] || { echo 'FAIL: bootstrap returned no key' >&2; exit 1; }

# Exercise the shipped CMD, healthcheck and native vector extension. Readiness
# is local: there is intentionally no embedding provider on this loopback.
container=$(docker run -d "${run[@]}" --health-interval=1s --health-start-period=1s \
  -e TITEN_EMBED_BASE_URL=http://127.0.0.1:11434/v1 -e TITEN_EMBED_MODEL=embeddinggemma \
  -e TITEN_EMBED_DIMS=768 -e TITEN_EMBED_REVISION=image-smoke \
  -e TITEN_EMBED_PROFILE=embeddinggemma-retrieval-v1 -e TITEN_EMBED_MIN_COSINE=0.7 \
  "$image")

wait_ready() {
  local status attempt
  for ((attempt=0; attempt<60; attempt++)); do
    status=$(docker inspect --format '{{if .State.Running}}{{.State.Health.Status}}{{else}}stopped{{end}}' "$container")
    case $status in
      healthy) return 0 ;;
      starting) sleep 0.25 ;;
      *) break ;;
    esac
  done
  echo "FAIL: image did not reach readiness ($status)" >&2
  return 1
}

# Use the image's Bun on its own loopback, with no host port or client install.
probe=$(cat <<'JS'
import assert from "node:assert/strict";
assert.notEqual(process.getuid(), 0, "image runs as root");
const base = "http://127.0.0.1:8787";
const timeout = () => AbortSignal.timeout(5000);
const ready = await fetch(`${base}/readyz`, { signal: timeout() });
assert.equal(ready.status, 200);
const { data } = await ready.json();
assert.equal(data.ready, true);
assert.equal(data.capabilities.vector, "enabled");
const protocolVersion = "2025-11-25";
const headers = {
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
  authorization: `Bearer ${(await Bun.stdin.text()).trim()}`,
};
async function rpc(id, method, params) {
  const response = await fetch(`${base}/mcp`, {
    method: "POST", headers, signal: timeout(),
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  if (id === undefined) {
    assert.equal(response.status, 202, method);
    assert.ok(!(await response.text()), "notification must have no body");
    return;
  }
  assert.equal(response.status, 200, method);
  const message = await response.json();
  assert.ok(message.jsonrpc === "2.0" && message.id === id && !message.error &&
    message.result && !message.result.isError, `${method} failed`);
  return message.result;
}
const init = await rpc(1, "initialize", {
  protocolVersion, capabilities: {}, clientInfo: { name: "image-smoke", version: "1" },
});
assert.equal(init.protocolVersion, protocolVersion);
assert.equal(init.serverInfo.name, "titen");
assert.equal(init.serverInfo.version, require("./package.json").version);
headers["mcp-protocol-version"] = protocolVersion;
await rpc(undefined, "notifications/initialized");
const name = "titen_project_resolve";
const { tools } = await rpc(2, "tools/list");
assert.ok(tools.some(tool => tool.name === name), "project tool missing");
const create = process.env.SMOKE_PHASE === "create";
const reference = "example/image-smoke";
const result = await rpc(3, "tools/call", { name, arguments: { reference, create } });
const project = JSON.parse(result.content[0].text).data;
assert.equal(project.created, create);
assert.equal(project.reference, reference);
assert.ok(project.project_id, "project missing");
console.log(project.project_id);
JS
)

project_id() {
  printf '%s' "$key" | docker exec -i -e "SMOKE_PHASE=$1" "$container" bun --no-install -e "$probe"
}

echo '==> checking readiness and creating a synthetic project over MCP'
wait_ready
before=$(project_id create)
echo '==> restarting and resolving the same project without creating it'
docker restart -t 2 "$container" >/dev/null
wait_ready
after=$(project_id resolve)
[[ -n $before && $before == "$after" ]] || { echo 'FAIL: project did not persist' >&2; exit 1; }
echo 'OK: non-root offline startup, vector readiness, MCP and persistence'
