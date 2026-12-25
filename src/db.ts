import pg from "pg";
import { config } from "./config.js";

const { Pool } = pg;

const isLocalDb =
  config.databaseUrl.includes("localhost") ||
  config.databaseUrl.includes("127.0.0.1");

export const pool = new Pool({
  connectionString: config.databaseUrl,
  ssl: isLocalDb ? false : { rejectUnauthorized: false },
  max: 30,
  idleTimeoutMillis: 30_000,
});

export async function withTx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
