
import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config();

const { Pool } = pg;

const databaseUrl = process.env.DATABASE_URL;

const config = databaseUrl
  ? {
      connectionString: databaseUrl,
      ssl: { rejectUnauthorized: false },
      options: '-c timezone=Asia/Kolkata',
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000,
    }
  : {
      host: process.env.DB_HOST || 'localhost',
      port: Number(process.env.DB_PORT || 5432),
      database: process.env.DB_NAME || 'brightfuture_hrms',
      user: process.env.DB_USER || 'postgres',
      password: process.env.DB_PASSWORD,
      options: '-c timezone=Asia/Kolkata',
      max: 10,
    };

export const pool = new Pool(config);

pool.on('error', (err) => {
  console.error('Unexpected PostgreSQL pool error:', err);
});

export async function initDb() {
  await pool.query('SELECT 1');
  console.log('Existing PostgreSQL database connected successfully.');
}
