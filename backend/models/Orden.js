import { DataTypes } from 'sequelize'
import { sequelize } from '../database.js'

// Una orden de compra: siempre de UN tipo de entrada (sábado, domingo o abono) y
// de 1 a MAX_ENTRADAS unidades. Así la compra es corta y el cupo se cuenta fácil.
const Orden = sequelize.define('Orden', {
  id:        { type: DataTypes.STRING, primaryKey: true },   // 'orden_<uuid>'
  tipo:      { type: DataTypes.ENUM('sab', 'dom', 'abono'), allowNull: false },
  nombre:    { type: DataTypes.STRING, allowNull: false },
  email:     { type: DataTypes.STRING, allowNull: false },
  dni:       { type: DataTypes.STRING, allowNull: true },
  // epagos = online con ePagos (QR, débito, crédito) · chytapay = online por transferencia con CVU (desde el 31/12/2026)
  // punto = venta física (la carga un vendedor, al mismo precio final que online)
  // cortesia / prueba = no son venta · certificacion = plan de pruebas de ePagos
  metodo:    { type: DataTypes.STRING, defaultValue: 'epagos' },
  vendedor:  { type: DataTypes.STRING, allowNull: true },    // usuario del punto de venta
  cobro:     { type: DataTypes.STRING, allowNull: true },    // en el punto: efectivo o transferencia
  cantidad:  { type: DataTypes.INTEGER, allowNull: false },
  subtotal:  { type: DataTypes.INTEGER, allowNull: false },  // entradas por su valor (lo del organizador)
  cargo:     { type: DataTypes.INTEGER, allowNull: false },  // costo de servicio
  total:     { type: DataTypes.INTEGER, allowNull: false },
  // 'reversada' = ePagos devolvió o anuló el pago: la entrada deja de servir en la puerta.
  // 'abandonada' = quedó sin pagar y se archivó; la repesca la sigue mirando.
  estado:    { type: DataTypes.ENUM('pendiente', 'pagada', 'reversada', 'abandonada'), defaultValue: 'pendiente' },
  paymentId: { type: DataTypes.STRING, allowNull: true },    // ePagos: id de transacción · Chytapay: paymentRequestId
  medioPago: { type: DataTypes.STRING, allowNull: true },    // transferencia, billetera, debito, credito...
  medioId:   { type: DataTypes.STRING, allowNull: true },
  pagadaEn:  { type: DataTypes.DATE, allowNull: true },
  avisadoEn: { type: DataTypes.DATE, allowNull: true },      // recordatorio por compra a medio camino
  // Chytapay: titular de la cuenta que transfirió (lo informa Chytapay al conciliar).
  pagador:   { type: DataTypes.STRING, allowNull: true },
  // Chytapay: qué pasó con la pantalla de pago en el celular del comprador (navegador, pasos, pedidos a
  // Chytapay con su demora). Sin datos personales. Sirve para saber dónde se traba el que no paga.
  traza:     { type: DataTypes.TEXT, allowNull: true },
}, {
  tableName: 'ordenes',
  timestamps: true,
  indexes: [{ fields: ['estado', 'createdAt'] }, { fields: ['email'] }, { fields: ['dni'] }, { fields: ['vendedor'] }],
})

export default Orden
