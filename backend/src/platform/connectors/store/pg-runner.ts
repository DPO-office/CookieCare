import { pool } from "../../../config/database.js";
import { withTransaction } from "../../../utils/dbUtils.js";
import type { SqlRunner } from "./pg-connector-store.js";

/**
 * The production SqlRunner: owner-scoped work runs through the app's RLS transaction helper (sets
 * app.current_user_id); system work (OAuth state lookups) runs in a plain transaction.
 */
export const pgSqlRunner: SqlRunner = {
  asUser: (userId, fn) => withTransaction(userId, "USER", client => fn(client)),
  async asSystem(fn) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      client.release();
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  },
};
