import { DataTypes } from 'sequelize'
import { sequelize } from '../database.js'

// Usuarios del panel:
//   admin   → ventas, cupos, recaudación, acreditación, cortesías
//   control → escanea en la puerta y busca compradores
//   venta   → punto de venta físico: carga ventas (efectivo o transferencia) y ve su liquidación
//   organizador → ve todo (resumen, ventas, puerta, calendario de cobro, planilla); no vende, no emite
//                 cortesías ni entradas de prueba y no revisa pendientes
//   socio   → lo mismo que organizador + su parte por entrada (PARTE_SOCIO)
const Usuario = sequelize.define('Usuario', {
  id:      { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  usuario: { type: DataTypes.STRING, allowNull: false, unique: true },
  hash:    { type: DataTypes.STRING, allowNull: false },   // scrypt de la clave
  salt:    { type: DataTypes.STRING, allowNull: false },
  rol:     { type: DataTypes.ENUM('admin', 'control', 'venta', 'organizador', 'socio'), allowNull: false },
  nombre:  { type: DataTypes.STRING, allowNull: true },    // por ejemplo el nombre del punto de venta
  activo:  { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
}, {
  tableName: 'usuarios',
  timestamps: true,
})

export default Usuario
