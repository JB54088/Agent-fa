import * as schema from "./schema.ts";
import { neon, neonConfig, type NeonQueryFunction } from "@neondatabase/serverless";
import { drizzle, type NeonHttpDatabase } from "drizzle-orm/neon-http";

// Local development only: point the HTTP driver at a local PostgreSQL bridge
// (dev-tools/neon-local-proxy.mjs) instead of a hosted Neon endpoint.
if (process.env.NODE_ENV !== "production" && process.env.NEON_LOCAL_ENDPOINT) {
  neonConfig.fetchEndpoint = process.env.NEON_LOCAL_ENDPOINT;
}

/** Database boundary for server-side adapters. Client components must not import this module. */
export { schema };

export type ProductionDb = NeonHttpDatabase<typeof schema>;

/** 项目内统一使用的 SQL 客户端类型：默认返回行数组，不启用 fullResults。 */
export type SqlClient = NeonQueryFunction<false, false>;

/**
 * 创建 Neon HTTP 客户端。
 *
 * 脚本不要直接 import `neon`：本模块在加载时会把 `NEON_LOCAL_ENDPOINT`（本地 PostgreSQL 桥接）
 * 写进 neonConfig，脚本统一走这里才能让本地开发环境连上本地库。
 */
export function createNeonClient(url: string) {
  return neon(url);
}

let cachedDb: ProductionDb | undefined;
let runtimeDatabaseUrl: string | undefined;

/** Allows the Cloudflare Worker adapter to pass its secret binding explicitly. */
export function configureDatabase(url: string | undefined) {
  if (url && url !== runtimeDatabaseUrl) {
    runtimeDatabaseUrl = url;
    cachedDb = undefined;
  }
}

/**
 * The hosted application uses the configured server adapter. Keeping this
 * explicit prevents a request from silently falling back to browser data.
 */
export function getDb(): ProductionDb {
  const url = getDatabaseUrl();
  if (!cachedDb) {
    cachedDb = drizzle(neon(url), { schema });
  }
  return cachedDb;
}

export function getDatabaseUrl() {
  const url = runtimeDatabaseUrl ?? process.env.DATABASE_URL;
  if (!url) throw new Error("database not configured: DATABASE_URL is required for the production database adapter.");
  return url;
}
