import { comment, nodes, processedMutations, workspaceMembers, type Db, type Tx } from "@sync/db";
import { packHlc, parseHlc, type CommentEntry, type CrudEntry, type NodeEntry, type Role, type UploadResult } from "@sync/shared";
import { and, eq, lt, sql } from "drizzle-orm";
import { mergeNode, type NodeState } from "./merge.ts";

const MAX_CLOCK_DRIFT_MS = 5 * 60_000;
const WRITE_ROLES: Role[] = ["owner", "editor"];

export class Rejection extends Error {}

export async function roleIn(tx: Tx | Db, workspaceId: string, userId: string): Promise<Role | null> {
  const [row] = await tx
    .select({ role: workspaceMembers.role })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)));
  return row?.role ?? null;
}

type Roles = Map<string, Promise<Role | null>>;

/** One membership lookup per workspace per upload transaction. */
function cachedRole(tx: Tx, roles: Roles, workspaceId: string, userId: string): Promise<Role | null> {
  let pending = roles.get(workspaceId);
  if (!pending) roles.set(workspaceId, (pending = roleIn(tx, workspaceId, userId)));
  return pending;
}

async function assertCanWrite(tx: Tx, roles: Roles, workspaceId: string, userId: string) {
  const role = await cachedRole(tx, roles, workspaceId, userId);
  if (!role || !WRITE_ROLES.includes(role)) throw new Rejection(`role ${role ?? "none"} cannot write workspace ${workspaceId}`);
}

/** True when making `newParentId` the parent of `nodeId` would close a loop (walks ancestors of the new parent). */
export async function wouldCreateCycle(tx: Tx | Db, nodeId: string, newParentId: string): Promise<boolean> {
  if (nodeId === newParentId) return true;
  const rows = await tx.execute<{ hit: number }>(sql`
    WITH RECURSIVE ancestors(id, parent_id) AS (
      SELECT id, parent_id FROM nodes WHERE id = ${newParentId}
      UNION
      SELECT n.id, n.parent_id FROM nodes n JOIN ancestors a ON n.id = a.parent_id
    )
    SELECT 1 AS hit FROM ancestors WHERE id = ${nodeId} LIMIT 1`);
  return rows.length > 0;
}

/** Validates a new parent and returns the root_space_id its children inherit. */
async function resolveParent(tx: Tx, nodeId: string, workspaceId: string, parentId: string | null): Promise<string> {
  if (parentId === null) return nodeId;
  const [parent] = await tx
    .select({ workspaceId: nodes.workspaceId, rootSpaceId: nodes.rootSpaceId })
    .from(nodes)
    .where(eq(nodes.id, parentId));
  if (!parent) throw new Rejection(`parent ${parentId} not found`);
  if (parent.workspaceId !== workspaceId) throw new Rejection("parent belongs to another workspace");
  if (await wouldCreateCycle(tx, nodeId, parentId)) throw new Rejection(`moving ${nodeId} under ${parentId} creates a cycle`);
  return parent.rootSpaceId ?? parentId;
}

function subtree(nodeId: string) {
  return sql`WITH RECURSIVE subtree(id) AS (
    SELECT ${nodeId}::uuid UNION SELECT n.id FROM nodes n JOIN subtree s ON n.parent_id = s.id
  )`;
}

function assertClock(hlc: string | undefined, now: number): string {
  if (!hlc) throw new Rejection("hlc_updated_at is required");
  if (parseHlc(hlc).ts - now > MAX_CLOCK_DRIFT_MS) throw new Rejection("hlc_updated_at is too far in the future");
  return hlc;
}

async function applyNode(tx: Tx, roles: Roles, userId: string, entry: NodeEntry, now: number) {
  const [current] = await tx.select().from(nodes).where(eq(nodes.id, entry.id)).for("update");
  const data = entry.data ?? {};

  if (entry.op === "DELETE") {
    if (!current) return;
    await assertCanWrite(tx, roles, current.workspaceId, userId);
    const hlc = packHlc({ ts: now, counter: 0, node: "server" });
    await tx.execute(sql`${subtree(entry.id)}
      UPDATE nodes SET deleted_at = now(), hlc_updated_at = ${hlc}, updated_at = now()
      WHERE id IN (SELECT id FROM subtree) AND deleted_at IS NULL`);
    return;
  }

  const hlc = assertClock(data.hlc_updated_at, now);

  if (!current) {
    if (entry.op === "PATCH") throw new Rejection(`node ${entry.id} not found`);
    if (!data.workspace_id || !data.rank) throw new Rejection("workspace_id and rank are required");
    await assertCanWrite(tx, roles, data.workspace_id, userId);
    const parentId = data.parent_id ?? null;
    const rootSpaceId = await resolveParent(tx, entry.id, data.workspace_id, parentId);
    await tx.insert(nodes).values({
      id: entry.id,
      workspaceId: data.workspace_id,
      parentId,
      rootSpaceId,
      kind: data.kind ?? "page",
      rank: data.rank,
      title: data.title ?? "",
      icon: data.icon ?? null,
      props: data.props ?? {},
      hlcUpdatedAt: hlc,
      deletedAt: data.deleted_at ?? null,
    });
    return;
  }

  await assertCanWrite(tx, roles, current.workspaceId, userId);
  if (data.workspace_id && data.workspace_id !== current.workspaceId) throw new Rejection("workspace_id is immutable");

  const state: NodeState = {
    parent_id: current.parentId,
    kind: current.kind,
    rank: current.rank,
    title: current.title,
    icon: current.icon,
    props: current.props,
    deleted_at: current.deletedAt,
    hlc_updated_at: current.hlcUpdatedAt,
  };
  const { changes, hlc: mergedHlc } = mergeNode(state, data, entry.old);
  if (Object.keys(changes).length === 0) return;

  if (changes.parent_id !== undefined) {
    const rootSpaceId = await resolveParent(tx, entry.id, current.workspaceId, changes.parent_id);
    await tx.execute(sql`${subtree(entry.id)}
      UPDATE nodes SET root_space_id = ${rootSpaceId} WHERE id IN (SELECT id FROM subtree)`);
  }

  await tx
    .update(nodes)
    .set({
      ...(changes.parent_id !== undefined && { parentId: changes.parent_id }),
      ...(changes.kind !== undefined && { kind: changes.kind }),
      ...(changes.rank !== undefined && { rank: changes.rank }),
      ...(changes.title !== undefined && { title: changes.title }),
      ...(changes.icon !== undefined && { icon: changes.icon }),
      ...(changes.props !== undefined && { props: changes.props }),
      ...(changes.deleted_at !== undefined && { deletedAt: changes.deleted_at }),
      hlcUpdatedAt: mergedHlc,
      updatedAt: new Date(now),
    })
    .where(eq(nodes.id, entry.id));

  if (changes.deleted_at) {
    await tx.execute(sql`${subtree(entry.id)}
      UPDATE nodes SET deleted_at = ${changes.deleted_at}, hlc_updated_at = ${mergedHlc}, updated_at = now()
      WHERE id IN (SELECT id FROM subtree) AND deleted_at IS NULL`);
  }
}

/**
 * Any member (viewers included) may comment. Only the author or a workspace owner may delete, and only
 * the author or a writer may resolve. Body and node are immutable once created.
 */
async function applyComment(tx: Tx, roles: Roles, userId: string, entry: CommentEntry, now: number) {
  const [current] = await tx
    .select({ authorId: comment.authorId, nodeId: comment.nodeId, body: comment.body, workspaceId: nodes.workspaceId })
    .from(comment)
    .innerJoin(nodes, eq(nodes.id, comment.nodeId))
    .where(eq(comment.id, entry.id))
    .for("update", { of: comment });
  const data = entry.data ?? {};

  if (entry.op === "DELETE") {
    if (!current) return;
    const role = await cachedRole(tx, roles, current.workspaceId, userId);
    if (current.authorId !== userId && role !== "owner") throw new Rejection("only the author or an owner can delete a comment");
    await tx.delete(comment).where(eq(comment.id, entry.id));
    return;
  }

  const resolvedAt = data.resolved_at ? new Date(now).toISOString() : null;

  if (!current) {
    if (entry.op === "PATCH") throw new Rejection(`comment ${entry.id} not found`);
    if (!data.node_id || !data.body) throw new Rejection("node_id and body are required");
    if (data.author_id && data.author_id !== userId) throw new Rejection("author_id must be the uploader");
    const [node] = await tx.select({ workspaceId: nodes.workspaceId }).from(nodes).where(eq(nodes.id, data.node_id));
    if (!node) throw new Rejection(`node ${data.node_id} not found`);
    if (!(await cachedRole(tx, roles, node.workspaceId, userId))) throw new Rejection("not a member of this workspace");
    await tx.insert(comment).values({ id: entry.id, nodeId: data.node_id, authorId: userId, body: data.body, resolvedAt });
    return;
  }

  const role = await cachedRole(tx, roles, current.workspaceId, userId);
  if (!role) throw new Rejection("not a member of this workspace");
  if ((data.node_id && data.node_id !== current.nodeId) || (data.body !== undefined && data.body !== current.body)) {
    throw new Rejection("comment node and body are immutable");
  }
  if (data.resolved_at === undefined) return;
  if (current.authorId !== userId && !WRITE_ROLES.includes(role)) throw new Rejection(`role ${role} cannot resolve others' comments`);
  await tx.update(comment).set({ resolvedAt }).where(eq(comment.id, entry.id));
}

function applyEntry(tx: Tx, roles: Roles, userId: string, entry: CrudEntry, now: number) {
  return entry.table === "nodes" ? applyNode(tx, roles, userId, entry, now) : applyComment(tx, roles, userId, entry, now);
}

/** Locks every row a batch touches in id order, so overlapping concurrent batches cannot deadlock. */
async function lockRows(tx: Tx, entries: CrudEntry[]) {
  const ids = new Set<string>();
  for (const e of entries) {
    if (e.table !== "nodes") continue;
    ids.add(e.id);
    if (e.data?.parent_id) ids.add(e.data.parent_id);
  }
  if (ids.size === 0) return;
  await tx.execute(sql`SELECT id FROM nodes WHERE id IN (${sql.join([...ids].map((id) => sql`${id}::uuid`), sql`, `)}) ORDER BY id FOR UPDATE`);
}

/** Claims all mutation ids in one statement; returns the ones not processed before. */
async function claim(tx: Tx, userId: string, entries: CrudEntry[]): Promise<Set<string>> {
  if (entries.length === 0) return new Set();
  const rows = await tx
    .insert(processedMutations)
    .values(entries.map((e) => ({ mutationId: e.mutationId, userId })))
    .onConflictDoNothing()
    .returning({ id: processedMutations.mutationId });
  return new Set(rows.map((r) => r.id));
}

/**
 * Applies a PowerSync upload batch in one transaction. Each entry runs in a savepoint: a rejected
 * entry (permissions, cycle, validation) is rolled back and reported, but still recorded in
 * processed_mutations so retries stay idempotent. PowerSync then syncs the authoritative row back.
 */
export async function applyUpload(db: Db, userId: string, entries: CrudEntry[], now = Date.now()): Promise<UploadResult> {
  const result: UploadResult = { applied: [], skipped: [], rejected: [] };
  await db.transaction(async (tx) => {
    await lockRows(tx, entries);
    const claimed = await claim(tx, userId, entries);
    const roles: Roles = new Map();
    for (const entry of entries) {
      if (!claimed.delete(entry.mutationId)) {
        result.skipped.push(entry.mutationId);
        continue;
      }
      try {
        await tx.transaction((sp) => applyEntry(sp, roles, userId, entry, now));
        result.applied.push(entry.mutationId);
      } catch (error) {
        if (!(error instanceof Rejection)) throw error;
        result.rejected.push({ mutationId: entry.mutationId, reason: error.message });
      }
    }
  });
  return result;
}

/** Deletes idempotency records older than `olderThanMs`; PowerSync never retries that far back. */
export async function pruneProcessedMutations(db: Db, olderThanMs: number): Promise<number> {
  const rows = await db
    .delete(processedMutations)
    .where(lt(processedMutations.processedAt, new Date(Date.now() - olderThanMs)))
    .returning({ id: processedMutations.mutationId });
  return rows.length;
}
