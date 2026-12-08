import { and, desc, eq, gte, lt } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { auditEvents } from '../../db/schema.js';
import type { Actor, Ctx } from '../../context.js';
import { newId } from '../../lib/ids.js';
import { addDays, istInstant, toIstIso } from '../../lib/time.js';
import type { AuditEvent } from '../../types/api.js';

export interface AuditInput {
  action: string;
  entity: { type: string; id: string; label: string };
  summary: string;
  changes?: { field: string; from: unknown; to: unknown }[];
}

/** Write one audit row. Call inside the same transaction as the change it describes. */
export async function writeAudit(tx: Db, at: Date, actor: Actor, input: AuditInput) {
  await tx.insert(auditEvents).values({
    id: newId(),
    at,
    actorType: actor.type,
    actorId: actor.id,
    actorName: actor.name,
    action: input.action,
    entityType: input.entity.type,
    entityId: input.entity.id,
    entityLabel: input.entity.label,
    summary: input.summary,
    changes: input.changes && input.changes.length ? input.changes : null,
  });
}

/** Field-by-field diff of the keys present in `patch` */
export function diff(before: Record<string, unknown>, patch: Record<string, unknown>) {
  const out: { field: string; from: unknown; to: unknown }[] = [];
  for (const [field, to] of Object.entries(patch)) {
    if (to === undefined) continue;
    const from = before[field];
    if (JSON.stringify(from) !== JSON.stringify(to)) out.push({ field, from: from ?? null, to });
  }
  return out;
}

export async function listAudit(
  ctx: Ctx,
  q: { actorType?: string; entityType?: string; entityId?: string; from?: string; to?: string },
): Promise<AuditEvent[]> {
  const where = [];
  if (q.actorType) where.push(eq(auditEvents.actorType, q.actorType));
  if (q.entityType) where.push(eq(auditEvents.entityType, q.entityType));
  if (q.entityId) where.push(eq(auditEvents.entityId, q.entityId));
  if (q.from) where.push(gte(auditEvents.at, istInstant(q.from, '00:00')));
  if (q.to) where.push(lt(auditEvents.at, istInstant(addDays(q.to, 1), '00:00')));
  const rows = await ctx.db
    .select()
    .from(auditEvents)
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(auditEvents.at))
    .limit(500);
  return rows.map((r) => ({
    id: r.id,
    at: toIstIso(r.at),
    actor: { type: r.actorType as AuditEvent['actor']['type'], id: r.actorId, name: r.actorName },
    action: r.action,
    entity: { type: r.entityType, id: r.entityId, label: r.entityLabel },
    summary: r.summary,
    ...(r.changes ? { changes: r.changes } : {}),
  }));
}
