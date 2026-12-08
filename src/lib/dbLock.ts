import mariadb, { type Connection, type ConnectionConfig } from 'mariadb';
import { logger } from '../logger.js';

function parseDbConfigFromEnv(): ConnectionConfig {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL belum diatur.');
  }

  const normalized = connectionString.replace(/^mysql:\/\//, 'mariadb://');
  const parsed = new URL(normalized);
  const database = parsed.pathname.replace(/^\//, '');
  const sslParam = parsed.searchParams.get('ssl') ?? parsed.searchParams.get('sslmode');
  const pakaiSsl = sslParam !== null && !['false', '0', 'disable'].includes(sslParam.toLowerCase());

  return {
    host: parsed.hostname || '127.0.0.1',
    port: parsed.port ? Number(parsed.port) : 3306,
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    database,
    connectTimeout: 5000,
    ...(pakaiSsl ? { ssl: { rejectUnauthorized: false } } : {}),
  };
}

export type AdvisoryLockResult<T> =
  | { acquired: true; result: T }
  | { acquired: false };

/**
 * Menjalankan pekerjaan periodik di bawah MariaDB named lock (`GET_LOCK(name, 0)`)
 * pada koneksi terdedikasi agar aman saat container / worker berjalan ganda
 * tanpa mengonsumsi pool transaksi Prisma.
 */
export async function withDbAdvisoryLock<T>(
  lockName: string,
  task: () => Promise<T>,
): Promise<AdvisoryLockResult<T>> {
  let conn: Connection | null = null;
  let acquired = false;
  try {
    conn = await mariadb.createConnection(parseDbConfigFromEnv());
    const rows = (await conn.query('SELECT GET_LOCK(?, 0) AS acquired', [lockName])) as Array<{
      acquired?: number | bigint | null;
    }>;
    acquired = Number(rows?.[0]?.acquired ?? 0) === 1;
  } catch (error) {
    logger.warn({ error, lockName }, 'Gagal memperoleh advisory lock database');
    if (conn) {
      await conn.end().catch(() => undefined);
    }
    return { acquired: false };
  }

  try {
    if (!acquired) {
      return { acquired: false };
    }
    const result = await task();
    return { acquired: true, result };
  } finally {
    if (conn) {
      if (acquired) {
        await conn.query('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => undefined);
      }
      await conn.end().catch(() => undefined);
    }
  }
}
