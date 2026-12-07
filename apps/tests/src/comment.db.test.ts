import { afterAll, describe, expect, test } from "bun:test";
import { applyUpload } from "@sync/api/upload";
import { comment, nodes, processedMutations, workspaceMembers, workspaces } from "@sync/db";
import { packHlc, type CommentEntry } from "@sync/shared";
import { eq, inArray } from "drizzle-orm";
import { connectTestDb } from "./db.ts";

const db = await connectTestDb();
const workspaceId = crypto.randomUUID();
const outsiderWs = crypto.randomUUID();
const pageId = crypto.randomUUID();
const run = crypto.randomUUID().slice(0, 8);
let n = 0;
const entry = (op: CommentEntry["op"], id: string, data?: CommentEntry["data"]): CommentEntry => ({
  mutationId: `${run}:${n++}`,
  op,
  table: "comment",
  id,
  data,
});
const get = async (id: string) => (await db!.select().from(comment).where(eq(comment.id, id)))[0];

describe.skipIf(!db)("comment uploads", async () => {
  if (!db) return;
  await db.insert(workspaces).values([
    { id: workspaceId, name: "comments" },
    { id: outsiderWs, name: "elsewhere" },
  ]);
  await db.insert(workspaceMembers).values([
    { workspaceId, userId: "alice", role: "owner" },
    { workspaceId, userId: "bob", role: "editor" },
    { workspaceId, userId: "charlie", role: "viewer" },
    { workspaceId: outsiderWs, userId: "dave", role: "owner" },
  ]);
  await db.insert(nodes).values({ id: pageId, workspaceId, rank: "a0", hlcUpdatedAt: packHlc({ ts: 1, counter: 0, node: "t" }) });
  afterAll(async () => {
    await db.delete(processedMutations).where(inArray(processedMutations.userId, ["alice", "bob", "charlie", "dave"]));
    await db.delete(workspaces).where(inArray(workspaces.id, [workspaceId, outsiderWs]));
    await db.$close();
  });

  test("a viewer can comment and the server stamps the author", async () => {
    const id = crypto.randomUUID();
    const res = await applyUpload(db, "charlie", [entry("PUT", id, { node_id: pageId, body: "looks good @bob" })]);
    expect(res.applied).toHaveLength(1);
    expect(await get(id)).toMatchObject({ authorId: "charlie", body: "looks good @bob", resolvedAt: null });
  });

  test.each([
    ["non-member", "dave", { node_id: pageId, body: "hi" }, "not a member"],
    ["spoofed author", "bob", { node_id: pageId, body: "hi", author_id: "alice" }, "author_id"],
    ["missing node", "bob", { node_id: crypto.randomUUID(), body: "hi" }, "not found"],
  ])("rejects %s", async (_, user, data, reason) => {
    const res = await applyUpload(db, user, [entry("PUT", crypto.randomUUID(), data)]);
    expect(res.rejected[0]?.reason).toContain(reason);
  });

  test("viewers cannot resolve others' comments; writers can, with server time", async () => {
    const id = crypto.randomUUID();
    await applyUpload(db, "bob", [entry("PUT", id, { node_id: pageId, body: "todo" })]);
    const denied = await applyUpload(db, "charlie", [entry("PATCH", id, { resolved_at: "2000-01-01T00:00:00Z" })]);
    expect(denied.rejected).toHaveLength(1);
    const now = Date.now();
    await applyUpload(db, "alice", [entry("PATCH", id, { resolved_at: "2000-01-01T00:00:00Z" })], now);
    expect(new Date((await get(id))!.resolvedAt!).getTime()).toBe(now);
    await applyUpload(db, "bob", [entry("PATCH", id, { resolved_at: null })]);
    expect((await get(id))!.resolvedAt).toBeNull();
  });

  test("body is immutable", async () => {
    const id = crypto.randomUUID();
    await applyUpload(db, "bob", [entry("PUT", id, { node_id: pageId, body: "v1" })]);
    const res = await applyUpload(db, "bob", [entry("PATCH", id, { body: "v2" })]);
    expect(res.rejected[0]?.reason).toContain("immutable");
  });

  test("only the author or an owner can delete", async () => {
    const id = crypto.randomUUID();
    await applyUpload(db, "charlie", [entry("PUT", id, { node_id: pageId, body: "mine" })]);
    expect((await applyUpload(db, "bob", [entry("DELETE", id)])).rejected).toHaveLength(1);
    expect((await applyUpload(db, "alice", [entry("DELETE", id)])).applied).toHaveLength(1);
    expect(await get(id)).toBeUndefined();
  });

  test("a page and its first comment can upload in one offline batch", async () => {
    const [page, id] = [crypto.randomUUID(), crypto.randomUUID()];
    const res = await applyUpload(db, "bob", [
      {
        mutationId: `${run}:${n++}`,
        op: "PUT",
        table: "nodes",
        id: page,
        data: { workspace_id: workspaceId, rank: "a1", hlc_updated_at: packHlc({ ts: Date.now(), counter: 0, node: "t" }) },
      },
      entry("PUT", id, { node_id: page, body: "first" }),
    ]);
    expect(res.applied).toHaveLength(2);
  });
});
