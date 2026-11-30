// Crea la base "fernandez" en el servidor de Aiven (una sola vez). Usa los DB_* del .env.
//   node crear-base.mjs
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'

const aqui = dirname(fileURLToPath(import.meta.url))
dotenv.config({ path: join(aqui, '.env') })
const c = await mysql.createConnection({
  host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER, password: process.env.DB_PASSWORD,
  ...(process.env.DB_SSL === 'false' ? {} : { ssl: { ca: readFileSync(join(aqui, 'aiven-ca.crt')) } }),
})
await c.query(`CREATE DATABASE IF NOT EXISTS \`${process.env.DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
const [bases] = await c.query('SHOW DATABASES')
console.log('bases en el servidor:', bases.map(b => Object.values(b)[0]).join(', '))
await c.end()
