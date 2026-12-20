import type { Db } from "./db";
import { processWebhooks } from "./webhooks";
import {
  claimSemanticIndexWork,
  compensateStaleSemanticIndexWrites,
  completeSemanticIndexWork,
  completeSemanticIndexWrites,
  embedForRetrieval,
  prepareSemanticIndexWrites,
  preserveSemanticIndexReconciliation,
  recordSemanticIndexHashes,
  removeSemanticIndexRecords,
  recordSemanticDependencyFailure,
  type VectorCapability,
} from "./vectors";
import { sha256Hex } from "./ids";
import type { WebhookSecurity } from "./webhook-security";
import type { SecretCipher } from "./secrets";
import { eventAccessSql } from "./events";
import type { ExtractionCapability } from "./extraction";
import { drainEnrichment } from "./enrichment";

/**
 * Background maintenance: the work that must happen for configured features to
 * actually function, rather than waiting for an operator to remember.
 *
 * Neither job can run inside a canonical write. Embedding calls a model and
 * delivery calls someone else's server, so both are pulled from a queue after the
 * fact. Before this existed a deployment with a vector capability searched a
 * permanently empty index, and a registered webhook never received anything,
 * unless something external called the drain endpoints on a schedule.
 * Organizations are selected by their oldest pending work, and every selected
 * organization receives one bounded pass per tick.
 */
export interface MaintenanceResult {
  enriched: number;
  indexed: number;
  delivered: number;
  errors: string[];
}

export type BackgroundRepairState = "enabled" | "stale" | "disabled";

/** Cheap canonical scheduler evidence for readiness; never performs network I/O. */
export async function backgroundRepairState(options: {
  db: Db;
  configured: boolean;
  now: Date;
  staleAfterMs: number;
}): Promise<BackgroundRepairState> {
  if (!options.configured) return "disabled";
  let rows: Array<{
    last_success_at: string | null;
    last_error_at: string | null;
    expected_interval_ms: number;
  }>;
  try {
    rows = await options.db.all(
      `SELECT last_success_at, last_error_at, expected_interval_ms
         FROM maintenance_state WHERE id = 'background'`,
    );
  } catch {
    return "stale";
  }
  const row = rows[0];
  if (!row) return "stale";
  if (!row.last_success_at) return "stale";
  const success = Date.parse(row.last_success_at);
  const error = row.last_error_at ? Date.parse(row.last_error_at) : 0;
  if (
    !Number.isFinite(success) ||
    (row.last_error_at !== null && (!Number.isFinite(error) || error >= success))
  ) return "stale";
  const recorded = Number(row.expected_interval_ms);
  const staleAfter = Math.min(
    86_400_000,
    Math.max(options.staleAfterMs, Number.isFinite(recorded) ? recorded * 3 : 0),
  );
  return options.now.getTime() - success <= staleAfter ? "enabled" : "stale";
}

async function recordMaintenance(
  db: Db,
  result: MaintenanceResult,
  now: Date,
  expectedIntervalMs: number,
): Promise<void> {
  const timestamp = now.toISOString();
  const success = result.errors.length === 0 ? timestamp : null;
  const error = result.errors.length === 0 ? null : timestamp;
  await db.batch([
    {
      sql: `INSERT INTO maintenance_state
              (id, last_attempt_at, last_success_at, last_error_at, indexed, delivered, expected_interval_ms)
            VALUES ('background', ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              last_attempt_at = excluded.last_attempt_at,
              last_success_at = CASE
                WHEN excluded.last_success_at IS NULL THEN maintenance_state.last_success_at
                ELSE excluded.last_success_at
              END,
              last_error_at = excluded.last_error_at,
              indexed = excluded.indexed,
              delivered = excluded.delivered,
              expected_interval_ms = excluded.expected_interval_ms`,
      params: [
        timestamp,
        success,
        error,
        result.indexed,
        result.delivered,
        Math.max(1, Math.floor(expectedIntervalMs)),
      ],
    },
  ]);
}

// Look past even a full page of blocked claims. A stored hash is only a
// candidate for skipping; compare it with canonical SQL below. Don't keep
// selecting a known mismatch that has already failed embedding.
const independentIndexCandidate = `(
  o.operation = 'delete' OR o.record_type <> 'claim' OR
  NOT EXISTS (SELECT 1 FROM claims c WHERE c.org_id = o.org_id AND c.id = o.record_id
                AND c.status IN ('active', 'disputed')) OR
  (o.operation <> 'reconcile' AND o.attempts = 0 AND EXISTS (
    SELECT 1 FROM semantic_index_records r
     WHERE r.org_id = o.org_id AND r.record_id = o.record_id
  ))
)`;

/** Only organizations with runnable work count against the per-tick limit. */
async function orgsWithPendingIndex(db: Db, at: string, limit: number) {
  return db.all<{ org_id: string; cooling: number }>(
    `WITH deferred AS (
       SELECT DISTINCT org_id FROM index_outbox
        WHERE state = 'pending' AND lease_token IS NULL AND lease_expires_at > ?
     )
     SELECT o.org_id, d.org_id IS NOT NULL AS cooling
       FROM index_outbox o LEFT JOIN deferred d ON d.org_id = o.org_id
      WHERE o.state = 'pending'
        AND (o.lease_token IS NULL OR o.lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        AND (d.org_id IS NULL OR ${independentIndexCandidate})
      GROUP BY o.org_id ORDER BY MIN(o.created_at), o.org_id LIMIT ?`,
    [at, limit],
  );
}

/**
 * Embeds and indexes queued claims for one organization.
 *
 * A model outage leaves unindexed claims queued for a later retry.
 */
export async function indexPendingForOrg(
  db: Db,
  orgId: string,
  vectors: VectorCapability,
  limit: number,
  onSemanticLease?: (leaseToken: string) => void,
  now: () => Date = () => new Date(),
  cooling = false,
): Promise<number> {
  const pending = await db.all<{ id: string; record_type: string; record_id: string; operation: string }>(
    `SELECT id, record_type, record_id, operation FROM index_outbox o
      WHERE org_id = ? AND state = 'pending'
        AND (lease_token IS NULL OR lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        ${cooling ? `AND ${independentIndexCandidate}` : ""}
      ORDER BY CASE WHEN operation = 'delete' THEN 0
                    ${cooling ? "WHEN record_type <> 'claim' THEN 1" : ""}
                    ELSE 2 END, created_at, id
      LIMIT ?`,
    [orgId, limit],
  );
  if (pending.length === 0) return 0;

  // Only claims are retrievable, so only claims need an embedding. Anything else
  // is retired so the queue cannot grow without bound.
  const retire: string[] = [];
  const removals: { outboxId: string; recordId: string }[] = [];
  const eligible: {
    outboxId: string;
    claimId: string;
    statement: string;
    subjectId: string;
    projectId: string | null;
    statementHash: string;
  }[] = [];
  for (const row of pending) {
    if (row.record_type !== "claim") {
      retire.push(row.id);
      continue;
    }
    if (row.operation === "delete") {
      removals.push({ outboxId: row.id, recordId: row.record_id });
      continue;
    }
    const claim = await db.all<{
      statement: string;
      status: string;
      subject_id: string;
      project_id: string | null;
      indexed_hash: string | null;
    }>(
      `SELECT c.statement, c.status, c.subject_id, c.project_id,
              r.statement_hash AS indexed_hash
         FROM claims c
         LEFT JOIN semantic_index_records r
           ON r.org_id = c.org_id AND r.record_id = c.id
        WHERE c.id = ? AND c.org_id = ?`,
      [row.record_id, orgId],
    );
    const found = claim[0];
    // A claim superseded or expired since it was queued is no longer retrievable.
    if (!found || (found.status !== "active" && found.status !== "disputed")) {
      removals.push({ outboxId: row.id, recordId: row.record_id });
      continue;
    }
    const statementHash = await sha256Hex(found.statement);
    if (row.operation !== "reconcile" && found.indexed_hash === statementHash) {
      retire.push(row.id);
    } else if (!cooling) {
      eligible.push({
        outboxId: row.id,
        claimId: row.record_id,
        statement: found.statement,
        subjectId: found.subject_id,
        projectId: found.project_id,
        statementHash,
      });
    }
  }

  // No external dependency can prevent completion of already-indexed claims
  // or non-claim rows. Only retire work that this pass actually acquired.
  if (retire.length > 0) {
    const lease = await claimSemanticIndexWork(db, retire);
    if (lease.ids.length > 0) onSemanticLease?.(lease.token);
    await completeSemanticIndexWork(db, lease.ids, false, lease.token);
  }

  const removalLease = await claimSemanticIndexWork(
    db,
    removals.map((entry) => entry.outboxId),
  );
  if (removalLease.ids.length > 0) onSemanticLease?.(removalLease.token);
  const ownedRemovalIds = new Set(removalLease.ids);
  const ownedRemovals = removals.filter((entry) => ownedRemovalIds.has(entry.outboxId));
  const preparedRemovals = await prepareSemanticIndexWrites(
    db,
    ownedRemovals.map((entry) => ({
      outboxId: entry.outboxId,
      recordId: entry.recordId,
    })),
    removalLease.token,
  );
  if (preparedRemovals.length > 0) {
    try {
      await vectors.store.remove([
        ...new Set(preparedRemovals.map((entry) => entry.recordId)),
      ]);
    } catch (error) {
      await recordSemanticDependencyFailure(
        db,
        "vector_store",
        removalLease.acquiredAt,
        preparedRemovals.map((entry) => entry.outboxId),
        removalLease.token,
      );
      await preserveSemanticIndexReconciliation(
        db,
        preparedRemovals,
        orgId,
        removalLease.token,
      );
      throw error;
    }
    const confirmed = new Set(await completeSemanticIndexWrites(
      db,
      preparedRemovals,
      "vector_store",
      removalLease.token,
    ));
    await preserveSemanticIndexReconciliation(
      db,
      preparedRemovals.filter(({ outboxId }) => !confirmed.has(outboxId)),
      orgId,
      removalLease.token,
    );
    await removeSemanticIndexRecords(
      db,
      orgId,
      preparedRemovals
        .filter(({ outboxId }) => confirmed.has(outboxId))
        .map(({ recordId }) => recordId),
    );
  }

  if (eligible.length === 0) return 0;
  let indexed = 0;
  const eligibleLease = await claimSemanticIndexWork(
    db,
    eligible.map((entry) => entry.outboxId),
    now().toISOString(),
  );
  if (eligibleLease.ids.length > 0) onSemanticLease?.(eligibleLease.token);
  const ownedEligibleIds = new Set(eligibleLease.ids);
  const ownedEligible = eligible.filter((entry) => ownedEligibleIds.has(entry.outboxId));
  if (ownedEligible.length > 0) {
    let embeddings: Float32Array[];
    try {
      embeddings = await embedForRetrieval(
        vectors,
        "document",
        ownedEligible.map((entry) => entry.statement),
      );
    } catch (error) {
      await recordSemanticDependencyFailure(
        db,
        "embedder",
        eligibleLease.acquiredAt,
        ownedEligible.map((entry) => entry.outboxId),
        eligibleLease.token,
        now().toISOString(),
      );
      throw error;
    }
    const prepared = await prepareSemanticIndexWrites(
      db,
      ownedEligible.map((entry) => ({
        outboxId: entry.outboxId,
        recordId: entry.claimId,
      })),
      eligibleLease.token,
    );
    const eligibleById = new Map(ownedEligible.map((entry, index) => [
      entry.outboxId,
      { entry, vector: embeddings[index]! },
    ]));
    try {
      if (prepared.length > 0) await vectors.store.upsert(
        prepared.map((write) => ({
          id: write.recordId,
          vector: eligibleById.get(write.sourceOutboxId)!.vector,
          metadata: {
            org_id: orgId,
            subject_id: eligibleById.get(write.sourceOutboxId)!.entry.subjectId,
            project_id: eligibleById.get(write.sourceOutboxId)!.entry.projectId ?? "",
          },
        })),
      );
    } catch (error) {
      await recordSemanticDependencyFailure(
        db,
        "vector_store",
        eligibleLease.acquiredAt,
        prepared.map((write) => write.outboxId),
        eligibleLease.token,
      );
      await preserveSemanticIndexReconciliation(
        db,
        prepared,
        orgId,
        eligibleLease.token,
      );
      throw error;
    }
    const confirmed = new Set(await completeSemanticIndexWrites(
      db,
      prepared,
      "all",
      eligibleLease.token,
    ));
    const stale = prepared.filter(({ outboxId }) => !confirmed.has(outboxId));
    await compensateStaleSemanticIndexWrites(
      db,
      vectors.store,
      stale,
      orgId,
      eligibleLease.token,
    );
    const staleRecords = new Set(stale.map(({ recordId }) => recordId));
    indexed = prepared.filter(
      ({ outboxId, recordId }) => confirmed.has(outboxId) && !staleRecords.has(recordId),
    ).length;
    await recordSemanticIndexHashes(
      db,
      orgId,
      prepared
        .filter(({ outboxId, recordId }) => confirmed.has(outboxId) && !staleRecords.has(recordId))
        .map((write) => ({
          recordId: write.recordId,
          statementHash: eligibleById.get(write.sourceOutboxId)!.entry.statementHash,
        })),
      new Date().toISOString(),
    );
  }

  return indexed;
}

/**
 * Delivers events recorded since the last delivery for each organization with an
 * active webhook. Uses the webhook's own last_delivery_at as the watermark so a
 * restart does not replay history.
 */
async function deliverPending(
  db: Db,
  limit: number,
  now: () => Date,
  security?: WebhookSecurity,
  cipher?: SecretCipher,
): Promise<{ delivered: number; errors: string[] }> {
  const nowString = now().toISOString();
  const orgs = await db.all<{ org_id: string }>(
    `SELECT org_id FROM (
       SELECT w.org_id, COALESCE(d.next_retry_at, d.created_at) AS due_at
         FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id
        WHERE w.status = 'active' AND w.principal_id IS NOT NULL
          AND d.status = 'pending'
          AND (d.next_retry_at IS NULL OR d.next_retry_at <= ?)
          AND (d.lease_expires_at IS NULL OR d.lease_expires_at <= ?)
       UNION ALL
       SELECT w.org_id, e.created_at AS due_at
         FROM webhooks w
         -- With statistics SQLite prefers the global rowid range over this
         -- index (#396); INDEXED BY pins the per-organization seek and fails
         -- loudly if the index is ever renamed.
         JOIN event_order eo INDEXED BY event_order_org_seq ON eo.org_id = w.org_id AND eo.seq > w.scanned_seq
         JOIN events e ON e.id = eo.event_id AND e.org_id = w.org_id
        WHERE w.status = 'active' AND w.principal_id IS NOT NULL
          AND ${eventAccessSql("e", "w.principal_id")}
          AND ((',' || w.events || ',') LIKE '%,*,%' OR (',' || w.events || ',') LIKE '%,' || e.kind || ',%')
          AND NOT EXISTS (
            SELECT 1 FROM webhook_deliveries d
             WHERE d.webhook_id = w.id AND d.event_id = e.id
          )
     ) work GROUP BY org_id ORDER BY MIN(due_at), org_id LIMIT 20`,
    [nowString, nowString],
  );
  let delivered = 0;
  const errors: string[] = [];
  for (const { org_id: orgId } of orgs) {
    try {
      const result = await processWebhooks({ db, orgId, now, limit, security, cipher });
      delivered += result.delivered;
    } catch {
      errors.push(`deliver:${orgId.slice(0, 12)}`);
    }
  }
  return { delivered, errors };
}

/** Delete only bounded, expired execution bookkeeping; canonical history stays append-only. */
async function sweepEphemeral(db: Db, now: Date, limit: number): Promise<void> {
  const at = now.toISOString();
  await db.batch([
    {
      sql: `DELETE FROM idempotency_v3
             WHERE (org_id, principal_id, key_hash) IN (
               SELECT org_id, principal_id, key_hash FROM idempotency_v3
                WHERE expires_at <= ?
                ORDER BY expires_at, org_id, principal_id, key_hash LIMIT ?
             )`,
      params: [at, limit],
    },
    {
      sql: `UPDATE handoffs SET checkpoint_id = NULL
             WHERE checkpoint_id IN (
               SELECT id FROM checkpoints WHERE expires_at <= ?
                ORDER BY expires_at, id LIMIT ?
             )`,
      params: [at, limit],
    },
    {
      sql: `DELETE FROM checkpoints WHERE id IN (
              SELECT id FROM checkpoints WHERE expires_at <= ?
               ORDER BY expires_at, id LIMIT ?
            )`,
      params: [at, limit],
    },
    {
      sql: `DELETE FROM leases WHERE id IN (
              SELECT id FROM leases
               WHERE released_at IS NOT NULL OR expires_at <= ?
               ORDER BY COALESCE(released_at, expires_at), id LIMIT ?
            )`,
      params: [at, limit],
    },
  ]);
}

/** One maintenance pass. Never throws: a bad tenant must not stop the others. */
export async function runMaintenance(options: {
  db: Db;
  vectors?: VectorCapability;
  extraction?: ExtractionCapability;
  limit?: number;
  now?: Date | (() => Date);
  webhookSecurity?: WebhookSecurity;
  secretCipher?: SecretCipher;
  deliverWebhooks?: boolean;
  expectedIntervalMs?: number;
  onSemanticLease?: (leaseToken: string) => void;
}): Promise<MaintenanceResult> {
  const limit = options.limit ?? 50;
  // Bound to a local so the narrowing survives into the deferred arrow; the
  // arrow still defers `new Date()` to call time.
  const now = options.now;
  const sourceNow = typeof now === "function" ? now : () => now ?? new Date();
  const result: MaintenanceResult = { enriched: 0, indexed: 0, delivered: 0, errors: [] };

  if (options.extraction) {
    try {
      const enrichment = await drainEnrichment({
        db: options.db,
        capability: options.extraction,
        // Five provider calls per automatic pass is the cost ceiling. Operators
        // may explicitly request a larger bounded batch through the drain route.
        limit: Math.min(limit, 5),
        now: sourceNow,
        vectors: options.vectors,
      });
      result.enriched = enrichment.completed;
      result.errors.push(...enrichment.errors);
    } catch {
      result.errors.push("enrichment:scan");
    }
  }

  // A slow provider must not make subsequent leases and readiness evidence stale.
  const maintenanceNow = sourceNow();

  if (options.vectors) {
    try {
      const orgs = await orgsWithPendingIndex(options.db, maintenanceNow.toISOString(), 20);
      for (const { org_id: orgId, cooling } of orgs) {
        try {
          result.indexed += await indexPendingForOrg(
            options.db,
            orgId,
            options.vectors,
            limit,
            options.onSemanticLease,
            sourceNow,
            Boolean(cooling),
          );
        } catch {
          // Named by organization, without the message, which can carry content.
          result.errors.push(`index:${orgId.slice(0, 12)}`);
        }
      }
    } catch {
      result.errors.push("index:scan");
    }
  }

  if (options.deliverWebhooks !== false) {
    try {
      const delivery = await deliverPending(
        options.db,
        limit,
        // Delivery reads the clock per attempt; a pass can outlast one dispatch timeout.
        sourceNow,
        options.webhookSecurity,
        options.secretCipher,
      );
      result.delivered = delivery.delivered;
      result.errors.push(...delivery.errors);
    } catch {
      result.errors.push("deliver:scan");
    }
  }

  try {
    await sweepEphemeral(options.db, maintenanceNow, limit);
  } catch {
    result.errors.push("cleanup");
  }

  try {
    await recordMaintenance(
      options.db,
      result,
      maintenanceNow,
      options.expectedIntervalMs ?? 60_000,
    );
  } catch {
    result.errors.push("state");
  }

  return result;
}
