const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

async function migrate() {
  try {
    console.log('Starting migration: roles + departments...');

    // 1. Add role column to users (default 'member' so existing users aren't broken)
    await pool.query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS role VARCHAR(20) NOT NULL DEFAULT 'member'
    `);
    console.log('✔ role column added to users');

    // 2. Create departments table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS departments (
        id SERIAL PRIMARY KEY,
        org_id INTEGER NOT NULL REFERENCES orgs(id),
        name VARCHAR(100) NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
    console.log('✔ departments table created');

    // 3. Add department_id column to users (nullable — not everyone has to have one)
    await pool.query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS department_id INTEGER REFERENCES departments(id)
    `);
    console.log('✔ department_id column added to users');

    console.log('Migration complete.');
  } catch (err) {
    console.error('Migration failed:', err);
  } finally {
    await pool.end();
  }
}

migrate();
