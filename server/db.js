import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config();

const { Pool } = pg;

export const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME || 'brightfuture_hrms',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD,
  // Keep PostgreSQL session conversions deterministic; attendance is stored as timestamptz.
  // Use India local time for timestamp-without-time-zone columns and NOW() defaults.
  // Explicit AT TIME ZONE 'Asia/Kolkata' expressions remain deterministic for timestamptz columns.
  options: '-c timezone=Asia/Kolkata',
});

export async function initDb() {
  await pool.query('SELECT 1');
  console.log('Existing PostgreSQL database connected successfully.');
}
