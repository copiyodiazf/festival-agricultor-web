// Agrega los roles 'organizador' y 'socio' a la tabla de usuarios (27/10/2026).
// Solo suma valores a la lista: no toca a los usuarios que ya existen. Se puede correr más de una vez.
//   node migrar-roles.mjs                                   (base local)
//   node ../herramientas/con-env-render.mjs migrar-roles.mjs (base de Render / Aiven)
import { sequelize } from './database.js'

const [antes] = await sequelize.query("SHOW COLUMNS FROM usuarios LIKE 'rol'", { type: 'SELECT' })
console.log('antes:  ', antes.Type)
if (!/organizador/.test(antes.Type)) {
  await sequelize.query("ALTER TABLE usuarios MODIFY COLUMN rol ENUM('admin','control','venta','organizador','socio') NOT NULL")
}
const [despues] = await sequelize.query("SHOW COLUMNS FROM usuarios LIKE 'rol'", { type: 'SELECT' })
console.log('después:', despues.Type)
const n = await sequelize.query('SELECT rol, COUNT(*) n FROM usuarios GROUP BY rol', { type: 'SELECT' })
console.log('usuarios por rol:', n.map(f => `${f.rol} ${f.n}`).join(' · '))
await sequelize.close()
