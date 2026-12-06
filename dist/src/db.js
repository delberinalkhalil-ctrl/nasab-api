import pg from 'pg';
import { config } from './config.js';
// Return DATE columns as 'YYYY-MM-DD' strings (no timezone shifting of birth dates).
pg.types.setTypeParser(1082, (v) => v);
// bigint (audit ids, sizes) as number — safe for our ranges.
pg.types.setTypeParser(20, (v) => Number(v));
export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 20 });
export async function withTx(fn) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const out = await fn(client);
        await client.query('COMMIT');
        return out;
    }
    catch (e) {
        await client.query('ROLLBACK');
        throw e;
    }
    finally {
        client.release();
    }
}
