import type pg from 'pg';

/**
 * Removes rows that nobody can use any more, because a free database is small and these grow with every
 * visit. Used confirmations stay: they are what stops an order from being placed twice.
 */
export async function tidy(pool: pg.Pool): Promise<void> {
  await pool.query(
    `DELETE FROM order_confirmations WHERE consumed_at IS NULL AND expires_at < now() - interval '1 day'`,
  );
  await pool.query(`DELETE FROM sessions WHERE expires_at < now() - interval '30 days'`);
  await pool.query(`DELETE FROM tool_call_logs WHERE created_at < now() - interval '30 days'`);
}
