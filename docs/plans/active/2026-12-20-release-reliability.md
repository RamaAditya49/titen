---
work_id: release-reliability
status: active
stage: implement
outcome: pending
complexity: complex
created: 2026-12-20
updated: 2026-12-20
review_after: 2026-12-30
owner: maintainers
spec: docs/specs/active/2026-12-20-release-reliability.md
---
# Verification and rollout

- AC-CI: Run workflow validation, API contracts, integration tests and browser checks on an unprivileged checkout. Verify required checks on a pull request before enforcing merge protection.
- AC-RELEASE: Inspect the packed archive, test redaction using synthetic fixtures and check registry versions. Configure reviewed deployment environments and trusted publishing before dispatch. Keep manual recovery available.
- AC-MCP: Build a clean image, smoke-test startup, authentication and persistence without external network access. Exercise local MCP discovery against an empty temporary store.
- AC-REPAIR: Exercise unavailable and recovered embedders with mixed jobs. Check retry timing, independent work, deletion priority and tenant isolation. Do not run against a live database.
