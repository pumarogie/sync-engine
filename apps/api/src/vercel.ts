import { createApp } from "./app.ts";
import { loadOrCreateKeys } from "./auth.ts";
import { pruneProcessedMutations } from "./upload.ts";
import { createDb } from "@sync/db";
import { RedisClient } from "bun";

if (!process.env.JWT_PRIVATE_JWK) throw new Error("JWT_PRIVATE_JWK is required on Vercel");

const keys = await loadOrCreateKeys("");
const db = createDb();
const redis = process.env.REDIS_URL ? new RedisClient(process.env.REDIS_URL) : null;

// ponytail: prune once per cold start instead of hourly; move to a Vercel Schedule if the table grows
void pruneProcessedMutations(db, 7 * 24 * 60 * 60_000).catch((error) => console.error("[api] prune failed", error));

export default createApp({
  db,
  keys,
  publish: async (channel, message) => redis?.publish(channel, message),
});
