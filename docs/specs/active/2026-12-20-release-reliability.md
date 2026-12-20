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
---
# Portable verification and recoverable indexing

**AC-CI — Event-driven:** When a contributor opens a pull request, checks shall exercise the distribution and runtime contracts on standard hosted runners without publishing privileges.

**AC-RELEASE — Ubiquitous:** Publishing shall require explicit maintainer approval and a matching package version. Public checks shall reject deployment secrets without printing them.

**AC-MCP — Ubiquitous:** The distribution shall support offline container startup and document MCP client configuration without operator credentials.

**AC-REPAIR — Unwanted behavior:** If embedding fails, then background maintenance shall defer failed projections without losing independent work or bypassing tenant and lease boundaries.
