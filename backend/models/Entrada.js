import { DataTypes } from 'sequelize'
import { sequelize } from '../database.js'

// Una entrada (un QR). La del sábado entra una vez el sábado, la del domingo una
// vez el domingo y el abono una vez cada noche: por eso el ingreso se marca por noche.
const Entrada = sequelize.define('Entrada', {
  id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  orden_id:   { type: DataTypes.STRING, allowNull: false },
  indice:     { type: DataTypes.INTEGER, allowNull: false },   // 1..cantidad
  tipo:       { type: DataTypes.ENUM('sab', 'dom', 'abono'), allowNull: false },
  codigo:     { type: DataTypes.STRING, allowNull: false },    // contenido firmado del QR (base::firma)
  base:       { type: DataTypes.STRING, allowNull: false },    // "ordenId::indice"
  usadoSab:   { type: DataTypes.BOOLEAN, defaultValue: false },
  usadoSabEn: { type: DataTypes.DATE, allowNull: true },
  usadoDom:   { type: DataTypes.BOOLEAN, defaultValue: false },
  usadoDomEn: { type: DataTypes.DATE, allowNull: true },
}, {
  tableName: 'entradas',
  timestamps: true,
  indexes: [{ fields: ['base'], unique: true }, { fields: ['orden_id'] }],
})

export default Entrada
