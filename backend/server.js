// ───────────────────────────────────────────────────────────────
//  Backend - Venta de entradas del 1er Festival del Agricultor
//  (Fernández, Santiago del Estero · sábado 9 y domingo 10 de enero de 2027)
//
//  Sale del sistema de Bellatrix (ePagos + QR + mail + panel), con lo propio
//  del festival:
//   · tres tipos de entrada: sábado, domingo y abono de las 2 noches;
//   · cupo por noche (el abono ocupa lugar en las dos), con bloqueo en la base
//     para que dos compras simultáneas no se pasen del cupo;
//   · ingreso por noche: el abono entra una vez el sábado y otra el domingo;
//   · venta en puntos físicos (efectivo o transferencia), al mismo precio final que online.
//  El reparto entre el organizador y José lo hace ePagos por convenio: acá no
//  se calcula, solo se usa para mostrarle al organizador cuándo cobra.
//  Desde el 31/12/2026 conviven dos cobros online: ePagos (QR, débito, crédito) y
//  Chytapay (transferencia con CVU, el motor de las galas). Chytapay aparece en la
//  compra recién cuando la cuenta del organizador está conectada; su reparto lo hace
//  Chytapay en cada pago (Portal → Distribución).
// ───────────────────────────────────────────────────────────────

import express from 'express'
import cors from 'cors'
import dotenv from 'dotenv'
import { randomUUID, createHmac, timingSafeEqual, scryptSync, randomBytes } from 'crypto'
import { construirCheckout, pagoAcreditado, epagosConfigurado, epagosEsProduccion, urlLogosPago, EPAGOS_URLS,
  obtenerTokenCheckout, consultarPago, consultarPagosPorFecha, consultarPagosAdicionales } from './epagos.js'
import { chytapayConfigurado, chytapayEsProduccion, clavePublicable, crearCobroCheckout, cobroPagado, firmaValida,
  urlAutorizar, canjearCode, guardarVinculo, vinculoActual, asignarSede, sedeConfigurada } from './chytapay.js'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'
import { existsSync } from 'fs'
import QRCode from 'qrcode'
import nodemailer from 'nodemailer'
import { Op, QueryTypes, fn, col } from 'sequelize'
import { sequelize, Orden, Entrada, Usuario, Visita, SinImputar } from './models/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
dotenv.config({ path: join(__dirname, '.env') })
const FRONT = join(__dirname, '..', 'frontend')

const app = express()
app.set('trust proxy', true)
app.disable('x-powered-by')
// Encabezados de seguridad: sin incrustar el sitio en otras páginas (el panel no se puede "disfrazar"),
// sin adivinar tipos de archivo, https obligatorio y la cámara solo para el escáner de la puerta.
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff')
  res.set('X-Frame-Options', 'SAMEORIGIN')
  res.set('Content-Security-Policy', "frame-ancestors 'self'")
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin')
  res.set('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()')
  if (req.headers['x-forwarded-proto'] === 'https') res.set('Strict-Transport-Security', 'max-age=15552000')
  next()
})
// La API la usan solo las páginas del propio sitio. Los avisos de ePagos y Mercado Pago no mandan
// "Origin" (son de servidor a servidor) y la vuelta del pago es una navegación: no les afecta.
const ORIGENES = [process.env.PUBLIC_URL, process.env.FRONTEND_URL, 'https://festivaldelagricultor.com.ar',
  'https://www.festivaldelagricultor.com.ar', 'https://festival-agricultor-2027.onrender.com']
  .filter(Boolean).map(u => u.replace(/\/$/, ''))
app.use(cors({ origin: (origen, cb) => cb(null, !origen || ORIGENES.includes(origen) || /^http:\/\/localhost(:\d+)?$/.test(origen)) }))
// Los avisos de Chytapay vienen firmados sobre el cuerpo TAL CUAL llegó: se guarda el crudo para verificarlo.
app.use(express.json({ limit: '50kb', verify: (req, _res, buf) => { if (req.originalUrl.startsWith('/api/webhooks/')) req.cuerpoCrudo = Buffer.from(buf) } }))
// ePagos vuelve al sitio y avisa por webhook con POST de formulario, no JSON.
app.use(express.urlencoded({ extended: true }))

// La página y sus archivos. Las fotos y videos casi no cambian: caché de un día.
// El HTML, siempre fresco, para que un cambio de precios o de grilla se vea enseguida.
app.use(express.static(FRONT, {
  setHeaders(res, ruta) {
    if (/\.(webp|jpg|jpeg|png|mp4|woff2|svg|ico)$/i.test(ruta)) res.set('Cache-Control', 'public, max-age=86400')
    else res.set('Cache-Control', 'no-cache')
  },
}))

// ───── Configuración ─────
const PORT = process.env.PORT || 3020
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, '')
const FRONTEND_URL = (process.env.FRONTEND_URL || PUBLIC_URL).replace(/\/$/, '')
// OJO: no usar `Number(x) || def`: un 0 explícito (por ejemplo CARGO_PCT=0) caería en el default.
function numEnv(clave, porDefecto) {
  const v = process.env[clave]
  if (v === undefined || String(v).trim() === '') return porDefecto
  const n = Number(v)
  return Number.isFinite(n) ? n : porDefecto
}
const PRECIO_NOCHE = numEnv('PRECIO_NOCHE', 30000)
const PRECIO_ABONO = numEnv('PRECIO_ABONO', 50000)
const CARGO_PCT = numEnv('CARGO_PCT', 10)              // costo de servicio online (lo paga el comprador)
// En los puntos de venta el precio es el mismo que online: $33.000 y $55.000 (José, 27/10).
const CARGO_PUNTO_PCT = numEnv('CARGO_PUNTO_PCT', 10)  // costo de servicio en los puntos de venta
const CUPO_NOCHE = numEnv('CUPO_NOCHE', 12000)
const MAX_ENTRADAS = numEnv('MAX_ENTRADAS', 10)
const RESERVA_MINUTOS = numEnv('RESERVA_MINUTOS', 60)  // una compra sin pagar guarda su lugar este tiempo
const POCAS = numEnv('AVISO_POCAS', 300)               // desde cuántas libres se avisa "quedan pocas"
const VENTA_ABIERTA = String(process.env.VENTA_ABIERTA || 'true') !== 'false'
// Solo para el calendario de cobro que ve el organizador (el reparto real lo hace ePagos).
// 92,5 % según la adenda firmada; confirmado en la rendición de producción del 27/10 (7,5 % a 23497 = José).
const REPARTO_ORGANIZADOR = numEnv('REPARTO_ORGANIZADOR', 0.925)
// Chytapay (José, 31/12/2026): deposita los $33.000 enteros en la cuenta del organizador y le descuenta la comisión
// de José (Portal → Comisión, sobre el total); tienen que quedarle ~$30.400. José la cargó en 7,88 % (organizador
// $30.399,60, José $2.600,40). El 0,8 % + IVA de Chytapay lo paga cada uno sobre lo suyo AL RETIRAR, así que el
// calendario de cobro muestra lo que queda en la cuenta del organizador, sin ese descuento. Solo sirve para ese calendario.
const CHYTAPAY_DISTRIBUCION_PCT = numEnv('CHYTAPAY_DISTRIBUCION_PCT', 7.88)
const REPARTO_ORGANIZADOR_CHYTAPAY = 1 - CHYTAPAY_DISTRIBUCION_PCT / 100
// CHYTAPAY_VENTA=false lo saca de la compra aunque la cuenta esté conectada (llave para apagarlo sin deploy de código).
const CHYTAPAY_APAGADO = String(process.env.CHYTAPAY_VENTA || '').trim().toLowerCase() === 'false'
// Lo que le corresponde al socio de José (Walter) por cada entrada vendida. Solo lo ven él y el admin.
const PARTE_SOCIO = numEnv('PARTE_SOCIO', 550)
// Quiénes ven el panel de la organización (resumen, ventas, calendario, planilla)
const ORGANIZACION = ['admin', 'organizador', 'socio']
const veParteSocio = rol => rol === 'socio' || rol === 'admin'
// Las cortesías salen por un solo canal: SOLO el usuario de José las emite y las ve (José, 19/11/2026; y el 31/12:
// "solo pueden verse y hacer mención en mi usuario y contraseña y en ninguna más"). No alcanza con ser admin:
// cualquier otro usuario, admin incluido, no las ve en ningún lado (resumen, ventas, buscador, detalle de una compra,
// planilla) ni las puede emitir. Igual ocupan lugar y su QR pasa en la puerta como cualquier entrada.
// USUARIO_JOSE (en Render, no en el código: el código se publica): sin esa variable nadie ve cortesías.
const USUARIO_JOSE = String(process.env.USUARIO_JOSE || '').trim().toLowerCase()
const esJose = u => Boolean(USUARIO_JOSE) && u?.rol === 'admin' && String(u.usuario || '').toLowerCase() === USUARIO_JOSE
const veCortesias = u => esJose(u)
const sinCortesias = u => veCortesias(u) ? {} : { metodo: { [Op.notIn]: [...NO_VENTA, 'cortesia'] } }

// ───── Datos del evento (mails, ePagos y /health) ─────
const EVENTO_NOMBRE = process.env.EVENTO_NOMBRE || '1er Festival del Agricultor'
const EVENTO_CUANDO = process.env.EVENTO_CUANDO || 'Sábado 9 y domingo 10 de enero de 2027'
const EVENTO_LUGAR = process.env.EVENTO_LUGAR || 'Club Independiente de Fernández · Estadio Luis Adolfo Galván'
const EVENTO_DIRECCION = process.env.EVENTO_DIRECCION || 'Independencia y 20 de Junio, Fernández, Santiago del Estero'
const EVENTO_PUERTAS = process.env.EVENTO_PUERTAS || ''          // por ejemplo "20 h"; vacío = no se menciona
const EVENTO_MAIL_FROM = process.env.EVENTO_MAIL_FROM || 'entradas@festivaldelagricultor.com.ar'
const AYUDA_WHATSAPP = process.env.AYUDA_WHATSAPP || ''          // número con código de país, sin espacios
const IS_PROD = process.env.NODE_ENV === 'production'
const QR_SECRET = process.env.QR_SECRET || 'CAMBIAR_ESTE_SECRETO_EN_PRODUCCION'
if (IS_PROD && (QR_SECRET.startsWith('CAMBIAR') || QR_SECRET.length < 24)) {
  console.error('❌ Falta QR_SECRET (o es muy corto): sin eso los QR y las sesiones se podrían falsificar. No arranco.')
  process.exit(1)
}
const SCAN_TOKEN = process.env.SCAN_TOKEN || ''

// Noches del festival. La fecha decide qué noche se controla en la puerta.
const NOCHES = {
  sab: { nombre: 'Sábado 9 de enero', corto: 'Sábado 9', fecha: process.env.FECHA_SAB || '2027-01-09' },
  dom: { nombre: 'Domingo 10 de enero', corto: 'Domingo 10', fecha: process.env.FECHA_DOM || '2027-01-10' },
}
const TIPOS = {
  sab:   { nombre: 'Sábado 9 de enero', corto: 'Sábado 9', noches: ['sab'] },
  dom:   { nombre: 'Domingo 10 de enero', corto: 'Domingo 10', noches: ['dom'] },
  abono: { nombre: 'Abono 2 noches', corto: 'Abono', noches: ['sab', 'dom'] },
}
const precioDe = tipo => tipo === 'abono' ? PRECIO_ABONO : PRECIO_NOCHE
const NO_VENTA = ['prueba', 'certificacion']            // no ocupan lugar ni son plata
const NO_PLATA = ['prueba', 'certificacion', 'cortesia'] // ocupan lugar pero no son venta
const ONLINE = ['epagos', 'chytapay']                   // las compras online (las demás las carga el staff)

// ───── Seguridad ─────
// Firma HMAC del contenido del QR: no se puede falsificar sin el secreto.
function firmarQR(base) {
  const sig = createHmac('sha256', QR_SECRET).update(base).digest('hex').slice(0, 16)
  return `${base}::${sig}`
}
function verificarQR(codigo) {
  const parts = String(codigo).split('::')
  if (parts.length < 3) return null
  const sig = parts.pop()
  const base = parts.join('::')
  const esperado = createHmac('sha256', QR_SECRET).update(base).digest('hex').slice(0, 16)
  const a = Buffer.from(sig), b = Buffer.from(esperado)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  return base // "ordenId::indice"
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}
function ipDe(req) {
  const cf = String(req.headers['cf-connecting-ip'] || '').trim()
  if (cf) return cf
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean)
  return xff[xff.length - 1] || req.socket.remoteAddress || 'x'   // el último lo agrega el proxy, no el cliente
}
// Límite simple por IP, en memoria.
function rateLimit({ windowMs, max, msg }) {
  const hits = new Map()
  return (req, res, next) => {
    const ip = ipDe(req), now = Date.now()
    let rec = hits.get(ip)
    if (!rec || now > rec.reset) { rec = { count: 0, reset: now + windowMs }; hits.set(ip, rec) }
    rec.count++
    if (rec.count > max) return res.status(429).json({ error: msg || 'Demasiadas solicitudes. Probá en un momento.' })
    next()
  }
}

// ───── Sesiones del panel ─────
function hashPassword(password, salt) { return scryptSync(String(password), salt, 64).toString('hex') }
function verifyPassword(password, salt, hash) {
  const a = Buffer.from(hashPassword(password, salt), 'hex'), b = Buffer.from(hash, 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}
// Token firmado (mini-JWT con HMAC), válido 12 h
function firmarToken(payload) {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + 12 * 3600 * 1000 })).toString('base64url')
  const sig = createHmac('sha256', QR_SECRET).update(body).digest('base64url').slice(0, 32)
  return `${body}.${sig}`
}
function verificarToken(token) {
  const [body, sig] = String(token || '').split('.')
  if (!body || !sig) return null
  const esperado = createHmac('sha256', QR_SECRET).update(body).digest('base64url').slice(0, 32)
  const a = Buffer.from(sig), b = Buffer.from(esperado)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString())
    if (p.exp && Date.now() > p.exp) return null
    return p
  } catch { return null }
}
const tokenDeReq = req => verificarToken((req.headers.authorization || '').replace(/^Bearer /, ''))
const _activos = new Map()   // usuario → { activo, rol, t }: se consulta la base como mucho una vez por minuto
async function sigueActivo(p) {
  const c = _activos.get(p.usuario)
  if (c && Date.now() - c.t < 60000) return c.activo && c.rol === p.rol
  const u = await Usuario.findOne({ where: { usuario: p.usuario }, attributes: ['activo', 'rol'], raw: true }).catch(() => null)
  const v = { activo: Boolean(u) && Number(u.activo) !== 0, rol: u?.rol, t: Date.now() }   // MySQL lo devuelve como 0/1
  _activos.set(p.usuario, v)
  return v.activo && v.rol === p.rol
}
function requireAuth(roles) {
  return async (req, res, next) => {
    const p = tokenDeReq(req)
    if (!p) return res.status(401).json({ error: 'No autorizado' })
    if (roles && !roles.includes(p.rol)) return res.status(403).json({ error: 'Sin permiso' })
    if (!(await sigueActivo(p))) return res.status(401).json({ error: 'Este acceso está deshabilitado' })
    req.usuario = p
    next()
  }
}

// ───── QR ─────
const QR_COLOR = { dark: '#1b1306', light: '#ffffff' }   // casi negro: lo leen bien hasta las cámaras malas
const urlQR = codigo => `/qr?c=${encodeURIComponent(codigo)}`
// La imagen se arma al vuelo desde el código firmado: el disco de Render se borra en cada deploy.
app.get('/qr', async (req, res) => {
  try {
    const codigo = String(req.query.c || '')
    if (!verificarQR(codigo)) return res.status(400).send('QR inválido')
    const png = await QRCode.toBuffer(codigo, { width: 440, margin: 2, color: QR_COLOR })
    res.set('Content-Type', 'image/png')
    res.set('Cache-Control', 'public, max-age=86400')
    res.send(png)
  } catch (e) {
    console.error('❌ Error generando QR al vuelo:', e?.message || e)
    res.status(500).send('Error generando QR')
  }
})

// ───── Hora argentina ─────
// Argentina es UTC-3 todo el año y Render corre en UTC.
const HORAS_AR = 3
const aISO = d => d.toISOString().slice(0, 10)
const fechaAR = (d = new Date()) => aISO(new Date(d.getTime() - HORAS_AR * 3600 * 1000))
function comienzoDelDiaArgentino() {
  const aca = new Date(Date.now() - HORAS_AR * 3600 * 1000)
  return new Date(Date.UTC(aca.getUTCFullYear(), aca.getUTCMonth(), aca.getUTCDate(), HORAS_AR, 0, 0))
}
// Qué noche se está controlando: desde el mediodía de ese día hasta el mediodía siguiente
// (así el ingreso de la madrugada sigue contando como la misma noche).
function nocheActual(ahora = new Date()) {
  const aca = new Date(ahora.getTime() - HORAS_AR * 3600 * 1000 - 12 * 3600 * 1000)
  const dia = aISO(aca)
  return Object.keys(NOCHES).find(k => NOCHES[k].fecha === dia) || null
}
const num2 = n => Math.round(Number(n) * 100) / 100
const pesos = n => '$' + Number(n).toLocaleString('es-AR')

// ═══════════════════════════════════════════════════════════════
//  CUPO
//  Ocupan lugar las entradas pagadas (también las cortesías) y las compras
//  empezadas hace menos de RESERVA_MINUTOS, que todavía pueden pagarse.
//  El abono ocupa lugar en las dos noches.
// ═══════════════════════════════════════════════════════════════
async function ocupacion(transaction) {
  const corte = new Date(Date.now() - RESERVA_MINUTOS * 60 * 1000)
  const filas = await Orden.findAll({
    attributes: ['tipo', 'estado', 'metodo', [fn('SUM', col('cantidad')), 'cant']],
    where: {
      metodo: { [Op.notIn]: NO_VENTA },
      [Op.or]: [{ estado: 'pagada' }, { estado: 'pendiente', createdAt: { [Op.gte]: corte } }],
    },
    group: ['tipo', 'estado', 'metodo'], raw: true, transaction,
  })
  // Las cortesías ocupan lugar pero NO son venta (José, 19/11/2026): van aparte de las vendidas.
  const vendidas = { sab: 0, dom: 0, abono: 0 }, cortesias = { sab: 0, dom: 0, abono: 0 }, reservadas = { sab: 0, dom: 0, abono: 0 }
  for (const f of filas) (f.estado !== 'pagada' ? reservadas : f.metodo === 'cortesia' ? cortesias : vendidas)[f.tipo] += Number(f.cant)
  const noche = k => ({
    vendidas: vendidas[k] + vendidas.abono,
    cortesias: cortesias[k] + cortesias.abono,
    reservadas: reservadas[k] + reservadas.abono,
    cupo: CUPO_NOCHE,
    libres: Math.max(0, CUPO_NOCHE - vendidas[k] - vendidas.abono - cortesias[k] - cortesias.abono - reservadas[k] - reservadas.abono),
  })
  return { porTipo: vendidas, cortesiasPorTipo: cortesias, reservadasPorTipo: reservadas, sab: noche('sab'), dom: noche('dom') }
}
const libresPara = (oc, tipo) => Math.min(...TIPOS[tipo].noches.map(n => oc[n].libres))

// Un solo proceso a la vez cuenta el cupo y crea la orden (bloqueo con nombre de MySQL).
async function conCupo(trabajo) {
  return sequelize.transaction(async transaction => {
    const [r] = await sequelize.query("SELECT GET_LOCK('fernandez_cupo', 15) AS ok", { type: QueryTypes.SELECT, transaction })
    if (!r || Number(r.ok) !== 1) throw new Error('No se pudo reservar el cupo, probá de nuevo')
    try { return await trabajo(transaction) }
    finally { await sequelize.query("SELECT RELEASE_LOCK('fernandez_cupo')", { type: QueryTypes.SELECT, transaction }) }
  })
}
// Valida tipo y cantidad, y crea la orden si hay lugar. Devuelve { orden } o { error, status }.
async function crearOrdenConCupo(datos) {
  return conCupo(async transaction => {
    const oc = await ocupacion(transaction)
    const libres = libresPara(oc, datos.tipo)
    if (libres < datos.cantidad) {
      const que = datos.tipo === 'abono' ? 'abonos' : `entradas para el ${TIPOS[datos.tipo].corto.toLowerCase()}`
      return { status: 409, error: libres > 0 ? `Quedan ${libres} ${que}.` : `Se agotaron las ${que}.` }
    }
    const orden = await Orden.create(datos, { transaction })
    return { orden }
  })
}
function validarCompra(body, { maximo = MAX_ENTRADAS } = {}) {
  const tipo = String(body.tipo || '')
  if (!TIPOS[tipo]) return { error: 'Elegí la noche o el abono.' }
  const cantidad = parseInt(body.cantidad, 10)
  if (!Number.isInteger(cantidad) || cantidad < 1 || cantidad > maximo) return { error: `La cantidad va de 1 a ${maximo}.` }
  const nombre = String(body.nombre || '').trim().replace(/\s+/g, ' ')
  const email = String(body.email || '').trim().toLowerCase()
  const dni = String(body.dni || '').replace(/\D/g, '')
  if (nombre.length < 3) return { error: 'Falta tu nombre y apellido.' }
  if (nombre.length > 80 || !/^[\p{L}][\p{L}\p{M} '’.-]*$/u.test(nombre)) return { error: 'Revisá el nombre: solo letras y espacios.' }
  if (email.length > 120 || !/^[^\s@<>"'`]+@[^\s@<>"'`]+\.[^\s@<>"'`]{2,}$/.test(email)) return { error: 'Revisá el email: ahí te llegan las entradas.' }
  if (dni.length < 7 || dni.length > 9) return { error: 'Revisá el DNI (solo números).' }
  return { tipo, cantidad, nombre, email, dni }
}

// ═══════════════════════════════════════════════════════════════
//  EMAIL
// ═══════════════════════════════════════════════════════════════
let _transporter = null
async function getTransporter() {
  if (_transporter) return _transporter
  if (process.env.EMAIL_USER && process.env.EMAIL_PASS) {
    _transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS },
      tls: { rejectUnauthorized: false },
    })
    console.log(`📮 Email: Gmail (${process.env.EMAIL_USER})`)
  } else {
    // Sin credenciales: Ethereal (solo vista previa, no llega a ninguna bandeja)
    const cuenta = await nodemailer.createTestAccount()
    _transporter = nodemailer.createTransport({ host: 'smtp.ethereal.email', port: 587, secure: false, auth: { user: cuenta.user, pass: cuenta.pass } })
    console.log('📮 Email: Ethereal (vista previa)')
  }
  return _transporter
}
const remitente = () => `"${EVENTO_NOMBRE}" <${process.env.EMAIL_USER || EVENTO_MAIL_FROM}>`
const LOGO_MAIL = join(FRONT, 'assets', 'mail-logo.png')
const primerNombre = n => escapeHtml(String(n || '').split(' ')[0])
const cuantasEntradas = (orden) => orden.tipo === 'abono'
  ? (orden.cantidad === 1 ? '1 abono' : `${orden.cantidad} abonos`)
  : (orden.cantidad === 1 ? '1 entrada' : `${orden.cantidad} entradas`)

function encabezadoMail() {
  return `
      <tr><td align="center" style="background:#070a1c;padding:26px 20px 22px;">
        <img src="cid:logo" width="120" height="120" alt="Festival del Agricultor" style="display:block;margin:0 auto 10px;">
        <div style="font:800 13px/1.4 Arial,sans-serif;letter-spacing:.3em;text-transform:uppercase;color:#f4c25b;">Fernández · Santiago del Estero</div>
        <div style="font:400 14px/1.5 Arial,sans-serif;color:#e9dfc8;margin-top:4px;">${escapeHtml(EVENTO_CUANDO)}</div>
      </td></tr>`
}

// Mail para el que quedó a mitad de camino. Se manda UNA sola vez por persona.
async function enviarMailPendiente(orden) {
  const t = await getTransporter()
  const ayuda = AYUDA_WHATSAPP ? `
        <div style="background:#f6f0e2;border-radius:12px;padding:16px;text-align:center;margin-top:18px;">
          <p style="margin:0 0 10px;font-size:14px;">¿Preferís que te demos una mano?</p>
          <a href="https://wa.me/${AYUDA_WHATSAPP}?text=${encodeURIComponent('Hola, quise comprar entradas para el Festival del Agricultor y no pude completar el pago.')}"
             style="background:#25D366;color:#fff;text-decoration:none;font-weight:700;padding:11px 26px;border-radius:24px;display:inline-block;font-size:14px;">Escribinos por WhatsApp</a>
        </div>` : ''
  const attachments = existsSync(LOGO_MAIL) ? [{ filename: 'festival.png', path: LOGO_MAIL, cid: 'logo' }] : []
  // Por transferencia (Chytapay) el banco puede demorar: nunca decir "no se te cobró nada" (como en las galas, 10/11/2026).
  const cuerpo = orden.metodo === 'chytapay' ? `
        <p style="font-size:15px;line-height:1.6;margin:0 0 12px;">Empezaste a comprar <b>${cuantasEntradas(orden)}</b> y todavía no nos llegó la transferencia.</p>
        <p style="font-size:15px;line-height:1.6;margin:0;"><b>¿Ya transferiste?</b> No lo hagas de nuevo: a veces el banco tarda en acreditarla. Apenas llegue, te mandamos las entradas a este correo.
          Si no llegaste a transferir, podés retomar la compra.</p>` : `
        <p style="font-size:15px;line-height:1.6;margin:0 0 12px;">Empezaste a comprar <b>${cuantasEntradas(orden)}</b> y el pago quedó sin completar. <b>No se te cobró nada.</b></p>
        <p style="font-size:15px;line-height:1.6;margin:0;">Si querés pagar con QR, cuando se abra la pantalla de pago elegí <b>Billetera</b> y después <b>Otras billeteras</b>: ahí aparece el código para escanear con Mercado Pago, MODO, Ualá o la app de tu banco.</p>`
  await t.sendMail({
    from: remitente(), to: orden.email,
    subject: orden.metodo === 'chytapay' ? 'Tus entradas del Festival del Agricultor: todavía no nos llegó la transferencia'
      : '¿Tuviste problemas para pagar tus entradas del Festival del Agricultor?',
    attachments,
    html: `
  <div style="background:#f3efe6;padding:22px 12px;font-family:Arial,sans-serif;color:#2a1f10;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:580px;margin:auto;background:#ffffff;border-radius:16px;overflow:hidden;">
      ${encabezadoMail()}
      <tr><td style="padding:26px;">
        <p style="font-size:16px;margin:0 0 12px;">Hola ${primerNombre(orden.nombre)}:</p>${cuerpo}
        <div style="text-align:center;margin:24px 0 4px;">
          <a href="${FRONTEND_URL}/comprar" style="background:#e9a92c;color:#1b1306;text-decoration:none;font-weight:800;padding:14px 32px;border-radius:30px;display:inline-block;">Retomar mi compra</a>
        </div>${ayuda}
        <p style="font-size:12px;color:#8a7f6a;margin:22px 0 0;text-align:center;">Si ya compraste, ignorá este mensaje.</p>
      </td></tr>
    </table>
  </div>`,
  })
  console.log(`✉️ Recordatorio enviado a ${orden.email} (${cuantasEntradas(orden)})`)
}

// Mail con las entradas. Los QR van adjuntos (cid): muchos correos bloquean imágenes externas.
async function enviarMailEntradas(orden, entradas) {
  const t = await getTransporter()
  const tipo = TIPOS[orden.tipo]
  const attachments = []
  for (const [i, e] of entradas.entries()) {
    attachments.push({ filename: `entrada-${i + 1}.png`, content: await QRCode.toBuffer(e.codigo, { width: 480, margin: 2, color: QR_COLOR }), cid: `qr${i}` })
  }
  if (existsSync(LOGO_MAIL)) attachments.push({ filename: 'festival.png', path: LOGO_MAIL, cid: 'logo' })

  const valeTexto = orden.tipo === 'abono' ? 'Sirve para entrar <b>una vez el sábado y una vez el domingo</b>.' : `Sirve para entrar <b>una vez</b>, el <b>${tipo.nombre.toLowerCase()}</b>.`
  const qrsHtml = entradas.map((e, i) => `
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px;">
          <tr><td align="center" style="background:#ffffff;border:3px solid #1b1306;border-radius:14px;padding:18px 14px;">
            <div style="font:800 13px/1.3 Arial,sans-serif;letter-spacing:.14em;text-transform:uppercase;color:#a8662a;">${escapeHtml(tipo.nombre)} · ${i + 1} de ${orden.cantidad}</div>
            <img src="cid:qr${i}" width="240" height="240" alt="Código QR de la entrada ${i + 1}" style="display:block;margin:12px auto 8px;">
            <div style="font:400 10px/1.4 Consolas,monospace;color:#9a9a9a;word-break:break-all;max-width:320px;margin:auto;">${escapeHtml(e.codigo)}</div>
          </td></tr>
        </table>`).join('')
  const puertas = EVENTO_PUERTAS ? `<br>Apertura de puertas: <b>${escapeHtml(EVENTO_PUERTAS)}</b>` : ''

  const html = `
  <div style="background:#f3efe6;padding:22px 12px;font-family:Arial,sans-serif;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:580px;margin:auto;background:#ffffff;border-radius:16px;overflow:hidden;">
      ${encabezadoMail()}
      <tr><td style="padding:26px 26px 6px;">
        <div style="font:800 20px/1.3 Arial,sans-serif;color:#1b1306;">¡Listo, ${primerNombre(orden.nombre)}!</div>
        <p style="font:400 15px/1.6 Arial,sans-serif;color:#3a3020;margin:10px 0 0;">Tu compra se confirmó. Abajo ${orden.cantidad > 1 ? `están tus <b>${cuantasEntradas(orden)}</b>, cada uno con su QR` : `está tu <b>${cuantasEntradas(orden)}</b> con su QR`}. ${valeTexto}</p>
      </td></tr>
      <tr><td style="padding:16px 26px 0;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f0e2;border-radius:12px;">
          <tr><td style="padding:14px 18px;font:400 14px/1.8 Arial,sans-serif;color:#3a3020;">
            <b>${escapeHtml(tipo.nombre)}</b>${orden.tipo === 'abono' ? ' (sábado 9 y domingo 10 de enero)' : ''}<br>
            ${escapeHtml(EVENTO_LUGAR)}<br>${escapeHtml(EVENTO_DIRECCION)}${puertas}
          </td></tr>
        </table>
      </td></tr>
      <tr><td style="padding:22px 26px 0;">${qrsHtml}</td></tr>
      <tr><td style="padding:4px 26px 0;">
        <div style="font:800 12px/1.2 Arial,sans-serif;letter-spacing:.14em;text-transform:uppercase;color:#a8662a;margin-bottom:8px;">Cómo entrar</div>
        <ul style="font:400 14px/1.7 Arial,sans-serif;color:#3a3020;margin:0;padding-left:20px;">
          <li>Mostrá el QR en la puerta, desde el celular o impreso. <b>Hacele una captura</b>: en la cancha puede no haber señal.</li>
          <li>Cada persona necesita su propio QR.</li>
          <li>Si se te pierde este mail, entrá a <b>Mis entradas</b> con tu email y tu DNI.</li>
        </ul>
      </td></tr>
      <tr><td align="center" style="padding:22px 26px 6px;">
        <a href="${FRONTEND_URL}/mis-entradas" style="display:inline-block;background:#e9a92c;color:#1b1306;text-decoration:none;font:800 15px/1 Arial,sans-serif;padding:14px 30px;border-radius:999px;">Ver mis entradas</a>
      </td></tr>
      <tr><td align="center" style="padding:18px 26px 26px;">
        <div style="font:400 12px/1.6 Arial,sans-serif;color:#8a7f6a;">${escapeHtml(EVENTO_NOMBRE)} · Cultura de Nuestra Tierra<br>N° de compra: ${escapeHtml(orden.id)}</div>
      </td></tr>
    </table>
  </div>`

  const texto = `¡Listo, ${String(orden.nombre || '').split(' ')[0]}!

Tu compra se confirmó: ${cuantasEntradas(orden)} · ${tipo.nombre}.
${EVENTO_LUGAR} · ${EVENTO_DIRECCION}

Los QR van adjuntos a este mail. Mostralos en la puerta desde el celular o impresos.
${orden.tipo === 'abono' ? 'Cada abono sirve una vez el sábado y una vez el domingo.' : 'Cada QR sirve una sola vez.'}
Si no ves las imágenes, entrá a ${FRONTEND_URL}/mis-entradas con tu email y tu DNI.

N° de compra: ${orden.id}`

  const info = await t.sendMail({
    from: remitente(), to: orden.email,
    subject: orden.cantidad > 1 ? `Tus ${cuantasEntradas(orden)} para el Festival del Agricultor` : `Tu ${orden.tipo === 'abono' ? 'abono' : 'entrada'} para el Festival del Agricultor`,
    text: texto, html, attachments,
  })
  const vista = nodemailer.getTestMessageUrl(info)
  console.log(vista ? `📧 Mail (vista previa): ${vista}` : `📧 Mail enviado a ${orden.email}`)
  return vista || null
}

// ═══════════════════════════════════════════════════════════════
//  EMITIR LAS ENTRADAS de una orden ya pagada (un QR por entrada)
// ═══════════════════════════════════════════════════════════════
async function emitirEntradas(orden, { mandarMail = true } = {}) {
  const filas = []
  for (let i = 1; i <= orden.cantidad; i++) {
    const base = `${orden.id}::${i}`
    filas.push({ orden_id: orden.id, indice: i, tipo: orden.tipo, codigo: firmarQR(base), base })
  }
  await Entrada.bulkCreate(filas, { ignoreDuplicates: true })
  const entradas = await Entrada.findAll({ where: { orden_id: orden.id }, order: [['indice', 'ASC']] })
  let vista = null
  if (mandarMail) {
    try { vista = await enviarMailEntradas(orden, entradas) }
    catch (e) { console.error(`⚠️ Orden ${orden.id}: se emitió pero falló el mail:`, e?.message || e) }
  }
  return { entradas, vista }
}

// Idempotencia ATÓMICA: solo el primero que pasa la orden a "pagada" emite las entradas
// (si llegan el retorno y el webhook juntos, no se emite dos veces).
async function confirmarYEmitir(orden, paymentId = null, pago = null) {
  const campos = { estado: 'pagada', pagadaEn: new Date() }
  if (paymentId) campos.paymentId = paymentId
  if (pago?.tipo) campos.medioPago = pago.tipo
  if (pago?.medioId) campos.medioId = pago.medioId
  if (pago?.pagador) campos.pagador = String(pago.pagador).slice(0, 250)
  const [afectadas] = await Orden.update(campos, { where: { id: orden.id, estado: { [Op.in]: ['pendiente', 'abandonada'] } } })
  if (!afectadas) return false
  Object.assign(orden, campos)
  const { entradas } = await emitirEntradas(orden)
  console.log(`✅ Orden ${orden.id} PAGADA → ${entradas.length} QR (${orden.tipo}) + mail a ${orden.email}`)
  return true
}

// ═══════════════════════════════════════════════════════════════
//  1) COMPRA ONLINE: crear la orden y armar el checkout de ePagos
// ═══════════════════════════════════════════════════════════════
// Compras sin pagar que todavía guardan lugar: como mucho MAX_PENDIENTES por DNI o email y
// MAX_PENDIENTES_IP por conexión (en los celulares muchos comparten IP: el tope por IP es más alto).
const MAX_PENDIENTES = numEnv('MAX_PENDIENTES', 2)
const MAX_PENDIENTES_IP = numEnv('MAX_PENDIENTES_IP', 8)
const pendientesPorIp = new Map()   // ip → [{ id, t }]
async function demasiadasPendientes(v, ip) {
  const corte = new Date(Date.now() - RESERVA_MINUTOS * 60 * 1000)
  const mias = await Orden.count({ where: { estado: 'pendiente', metodo: { [Op.in]: [...ONLINE, 'mp'] }, createdAt: { [Op.gte]: corte },
    [Op.or]: [{ dni: v.dni }, { email: v.email }] } })
  if (mias >= MAX_PENDIENTES) return 'Ya tenés compras empezadas sin pagar. Terminá de pagar una (te llegó el link al email) o esperá unos minutos.'
  if (pendientesPorIp.size > 50000) pendientesPorIp.clear()   // nunca crece sin límite
  const lista = (pendientesPorIp.get(ip) || []).filter(x => x.t > corte.getTime())
  pendientesPorIp.set(ip, lista)
  if (lista.length >= MAX_PENDIENTES_IP) {
    const siguen = await Orden.count({ where: { id: lista.map(x => x.id), estado: 'pendiente' } })
    if (siguen >= MAX_PENDIENTES_IP) return 'Hay demasiadas compras sin terminar desde esta conexión. Probá de nuevo en unos minutos.'
  }
  return null
}

// ── Chytapay: ¿se ofrece en la compra? Solo con las credenciales cargadas Y la cuenta del organizador
//    conectada (o el modo simulado de una PC). Se mira la base como mucho cada 30 s.
let _cyDisponible = { t: 0, v: false }
async function chytapayDisponible() {
  if (CHYTAPAY_APAGADO || !chytapayConfigurado()) return false
  if (Date.now() - _cyDisponible.t < 30000) return _cyDisponible.v
  let v = false
  try {
    v = clavePublicable() === 'simulado' || Boolean(await vinculoActual())
      || (!chytapayEsProduccion() && Boolean(process.env.CHYTAPAY_ID_TOKEN_PRUEBA))   // comercio de prueba del sandbox
  } catch { v = false }
  _cyDisponible = { t: Date.now(), v }
  return v
}
// La misma compra de la misma persona (DNI y email), todavía pendiente y con tiempo para pagar: se retoma ese
// cobro en vez de crear otro. Pasa cuando la pantalla de pago no abrió y vuelve a tocar "Ir a pagar" (galas, 09/11/2026).
const RETOMAR_MINIMO = 5   // minutos que le tienen que quedar al cobro para retomarlo
const compraParaRetomar = v => Orden.findOne({ where: { estado: 'pendiente', metodo: 'chytapay', paymentId: { [Op.ne]: null },
  createdAt: { [Op.gte]: new Date(Date.now() - (RESERVA_MINUTOS - RETOMAR_MINIMO) * 60000) },
  tipo: v.tipo, cantidad: v.cantidad, dni: v.dni, email: v.email }, order: [['createdAt', 'DESC']] })

app.post('/api/orders', rateLimit({ windowMs: 60000, max: 30 }), async (req, res) => {
  try {
    if (!VENTA_ABIERTA) return res.status(403).json({ error: 'La venta online todavía no está abierta.' })
    const v = validarCompra(req.body || {})
    if (v.error) return res.status(400).json({ error: v.error })
    // Medio elegido en la compra: "chytapay" (transferencia con CVU) o, si no, ePagos (QR, débito, crédito).
    const medio = req.body?.medio === 'chytapay' ? 'chytapay' : 'epagos'
    if (medio === 'chytapay' && !(await chytapayDisponible())) {
      return res.status(503).json({ error: 'El pago por transferencia no está disponible en este momento. Elegí QR o tarjeta.' })
    }
    if (medio === 'chytapay') {
      const previa = await compraParaRetomar(v)
      if (previa) {
        const minutos = Math.max(1, Math.floor((new Date(previa.createdAt).getTime() + RESERVA_MINUTOS * 60000 - Date.now()) / 60000))
        console.log(`🔁 Compra retomada: ${previa.id} · ${pesos(previa.total)}`)
        return res.json({ orderId: previa.id, pago: { paymentId: previa.paymentId, pk: clavePublicable(), minutos }, total: previa.total, retomada: true })
      }
    }
    const ip = ipDe(req)
    const freno = await demasiadasPendientes(v, ip)
    if (freno) return res.status(429).json({ error: freno })

    const id = 'orden_' + randomUUID()
    const subtotal = precioDe(v.tipo) * v.cantidad
    const cargo = Math.round(subtotal * CARGO_PCT / 100)
    const total = subtotal + cargo
    const r = await crearOrdenConCupo({ id, ...v, metodo: medio, subtotal, cargo, total, estado: 'pendiente' })
    if (r.error) return res.status(r.status).json({ error: r.error })
    pendientesPorIp.get(ip)?.push({ id, t: Date.now() }) ?? pendientesPorIp.set(ip, [{ id, t: Date.now() }])

    const etiqueta = v.tipo === 'abono' ? `${v.cantidad} abono${v.cantidad > 1 ? 's' : ''} 2 noches` : `${v.cantidad} entrada${v.cantidad > 1 ? 's' : ''} ${TIPOS[v.tipo].corto}`
    if (medio === 'chytapay') {
      // Cobro "checkout" de Chytapay: el widget le pide el DNI, le da un CVU y concilia por el CUIL de quien transfiere.
      // Si Chytapay falla, la orden se borra: si no, guardaría lugar en el cupo sin poder pagarse.
      // webhookUrl: los avisos de ESTE cobro vienen acá (la integración de José es una sola para todos sus sistemas).
      const cobro = await crearCobroCheckout({ referenceId: id, amount: total, description: `${etiqueta} · ${EVENTO_NOMBRE}`,
        expiresInMinutes: RESERVA_MINUTOS, metadata: { orden: id }, webhookUrl: `${PUBLIC_URL}/api/webhooks/chytapay` })
        .catch(async e => { await Orden.destroy({ where: { id, estado: 'pendiente' } }).catch(() => {}); throw e })
      await Orden.update({ paymentId: cobro.paymentRequestId }, { where: { id } })
      console.log(`🧾 Orden creada (Chytapay): ${id} · ${etiqueta} · ${pesos(total)}`)
      // El paymentRequestId es sensible (con la clave pública alcanza para leer el cobro): va solo a esta respuesta.
      return res.json({ orderId: id, pago: { paymentId: cobro.paymentRequestId, pk: clavePublicable(), minutos: RESERVA_MINUTOS }, total })
    }

    // ePagos no se abre con un redirect: devolvemos url + campos y el navegador hace el POST.
    // Si ePagos falla acá, la orden se borra: si no, guardaría lugar en el cupo sin poder pagarse.
    const { url, campos } = await construirCheckout(
      { id, total, nombre: v.nombre, email: v.email, dni: v.dni },
      {
        okUrl: `${PUBLIC_URL}/pago/ok`,
        errorUrl: `${PUBLIC_URL}/pago/error`,
        // ePagos suma los monto_item SIN multiplicar por cantidad_item: cada línea va con
        // cantidad 1 y el monto ya multiplicado (ver Bellatrix). Una sola línea con el total:
        // el comprador ve un precio único, sin el costo de servicio aparte (pedido de José, 27/10).
        detalle: [
          { id_item: 1, desc_item: `${etiqueta} · ${EVENTO_NOMBRE}`, monto_item: total, cantidad_item: 1 },
        ],
      }).catch(async e => { await Orden.destroy({ where: { id, estado: 'pendiente' } }).catch(() => {}); throw e })
    console.log(`🧾 Orden creada: ${id} · ${etiqueta} · ${pesos(total)}`)
    res.json({ orderId: id, checkout: { url, campos } })
  } catch (e) {
    console.error('❌ Error creando orden:', e?.message || e)
    res.status(500).json({ error: 'No se pudo iniciar la compra. Probá de nuevo en un momento.' })
  }
})

// ═══════════════════════════════════════════════════════════════
//  2) ePAGOS: retorno del comprador + webhooks
//  ⚠️ Ni el retorno ni el webhook vienen firmados: NUNCA se emite por lo que
//  dicen. Solo disparan la verificación contra la API, que además controla el importe.
// ═══════════════════════════════════════════════════════════════
async function verificarYEmitir(orden, idTransaccion = null) {
  if (orden.estado === 'pagada') return true
  // Chytapay: se le pregunta por el cobro (con el acceso de la cuenta del organizador) y controla el monto.
  if (orden.metodo === 'chytapay') {
    const c = await cobroPagado(orden.id, orden.total)
    if (!c.ok) return false
    await confirmarYEmitir(orden, null, { tipo: 'transferencia', pagador: c.cobro?.reconciledPayerName })
    return true
  }
  const r = await pagoAcreditado({ idTransaccion, numeroOperacion: idTransaccion ? null : orden.id, totalEsperado: orden.total })
  if (!r.ok) {
    console.log(`ℹ️ Orden ${orden.id}: todavía no acreditada (${r.motivo})`)
    return false
  }
  await confirmarYEmitir(orden, r.pago.idTransaccion, r.pago)
  return true
}
const ordenIdDe = d => d.numero_operacion || d.identificador_2 || d.identificador_externo_2 || d.ExternoId
const transaccionDe = d => d.id_transaccion || d.CodigoUnicoTransaccion || null

// Boleta de pago (transferencia / homebanking): ePagos la devuelve en base64 en el POST
// de vuelta. Vive en memoria: sirve solo en el momento posterior al checkout.
const BOLETAS = new Map()
app.get('/boleta/:orden', (req, res) => {
  const b64 = BOLETAS.get(req.params.orden)
  if (!b64) return res.status(404).send('La boleta ya no está disponible. Revisá tu email.')
  res.set('Content-Type', 'application/pdf')
  res.set('Content-Disposition', `inline; filename="boleta-${req.params.orden}.pdf"`)
  res.send(Buffer.from(b64, 'base64'))
})

async function manejarRetorno(req, res, exito) {
  try {
    const datos = { ...req.query, ...req.body }
    const ordenId = ordenIdDe(datos), idTransaccion = transaccionDe(datos)
    const idResp = String(datos.id_resp || '')
    console.log(`↩️ Retorno ePagos (${exito ? 'ok' : 'error'}) orden=${ordenId} transaccion=${idTransaccion} id_resp=${idResp || '—'} ${datos.respuesta ? '"' + datos.respuesta + '"' : ''}`)
    const motivo = `cod=${encodeURIComponent(idResp)}&msg=${encodeURIComponent(String(datos.respuesta || '').slice(0, 200))}`
    const orden = ordenId ? await Orden.findByPk(ordenId) : null
    if (!orden) return res.redirect(`${FRONTEND_URL}/pago-fallido?${motivo}`)
    if (!exito) return res.redirect(`${FRONTEND_URL}/pago-fallido?orden=${orden.id}&${motivo}`)
    // Solo se guarda si es un PDF de verdad: con la opción apagada en el organismo, ePagos
    // manda el texto "opc_pdf desactivado" y no hay que ofrecer una boleta rota.
    if (datos.pdf) {
      const pdf = Buffer.from(String(datos.pdf), 'base64')
      if (pdf.subarray(0, 4).toString() === '%PDF') BOLETAS.set(orden.id, datos.pdf)
      else console.log(`⚠️ ePagos no mandó la boleta en PDF (orden ${orden.id}): "${pdf.toString().slice(0, 60)}"`)
    }
    const emitida = await verificarYEmitir(orden, idTransaccion)
    return res.redirect(emitida
      ? `${FRONTEND_URL}/pago-exitoso?orden=${orden.id}`
      : `${FRONTEND_URL}/pago-pendiente?orden=${orden.id}${BOLETAS.has(orden.id) ? '&boleta=1' : ''}`)
  } catch (e) {
    console.error('❌ Error en el retorno de ePagos:', e?.message || e)
    return res.redirect(`${FRONTEND_URL}/pago-fallido`)
  }
}
// ePagos vuelve con POST, pero aceptamos GET por las dudas.
const limiteRetorno = rateLimit({ windowMs: 60000, max: 120 })
app.post('/pago/ok', limiteRetorno, (req, res) => manejarRetorno(req, res, true))
app.get('/pago/ok', limiteRetorno, (req, res) => manejarRetorno(req, res, true))
app.post('/pago/error', limiteRetorno, (req, res) => manejarRetorno(req, res, false))
app.get('/pago/error', limiteRetorno, (req, res) => manejarRetorno(req, res, false))

// Webhook de pagos: se registra en el panel de ePagos (Desarrolladores).
const limiteAvisos = rateLimit({ windowMs: 60000, max: 600 })
app.post('/api/webhooks/epagos', limiteAvisos, async (req, res) => {
  res.sendStatus(200)
  try {
    const datos = { ...req.query, ...req.body }
    const ordenId = ordenIdDe(datos)
    console.log(`🔔 Webhook ePagos: orden=${ordenId} transaccion=${transaccionDe(datos)}`)
    const orden = ordenId ? await Orden.findByPk(ordenId) : null
    if (!orden) return console.log('⚠️ Webhook ePagos: no ubico la orden', JSON.stringify(datos).slice(0, 300))
    await verificarYEmitir(orden, transaccionDe(datos))
  } catch (e) {
    console.error('❌ Error en webhook ePagos:', e?.message || e)
  }
})

// Webhook de devoluciones: un pago devuelto anula las entradas (si no, entraría gratis).
app.post('/api/webhooks/epagos/devoluciones', limiteAvisos, async (req, res) => {
  res.sendStatus(200)
  try {
    const datos = { ...req.query, ...req.body }
    const orden = ordenIdDe(datos) ? await Orden.findByPk(ordenIdDe(datos)) : null
    if (!orden) return console.log('⚠️ Devolución: no ubico la orden', JSON.stringify(datos).slice(0, 300))
    // El aviso no viene firmado: se confirma contra la API antes de anular.
    const r = await pagoAcreditado({ numeroOperacion: orden.id, idTransaccion: transaccionDe(datos), totalEsperado: orden.total })
    if (r.ok) return console.log(`⚠️ Devolución avisada para ${orden.id}, pero la API la sigue dando por acreditada. No se anula.`)
    await orden.update({ estado: 'reversada' })
    console.log(`🚫 Orden ${orden.id} REVERSADA. Motivo API: ${r.motivo}`)
  } catch (e) {
    console.error('❌ Error en webhook de devoluciones:', e?.message || e)
  }
})

// ═══════════════════════════════════════════════════════════════
//  2b) CHYTAPAY: avisos firmados (HMAC) + transferencias tardías + traza de la pantalla de pago
//  Sale de las galas (C:\galas-sistema). A diferencia de ePagos, los avisos SÍ vienen firmados.
// ═══════════════════════════════════════════════════════════════
// Transferencia que llegó después de vencer el cobro (el banco la demoró): Chytapay no la asigna y avisa
// "sin asignar". Se emite sola si es inequívoca: es de una compra nuestra sin pagar, por el total, desde una
// cuenta con el mismo DNI de la compra (el CUIL lo lleva adentro) y todavía hay lugar. Si no, la decide el
// organizador desde su cuenta de Chytapay (al asignarla llega el aviso de pago y se emite).
async function emitirTardia(d, fila) {
  const ref = String(d.paymentRequest?.referenceId || '')
  if (d.reason !== 'expired' || !ref) return false
  const orden = await Orden.findByPk(ref)
  if (!orden || orden.metodo !== 'chytapay' || !['pendiente', 'abandonada'].includes(orden.estado)) return false
  const dni = String(orden.dni || '').replace(/\D/g, '').padStart(8, '0')
  const cuil = String(d.payerCuil ?? '').replace(/\D/g, '')
  if (cuil.length !== 11 || cuil.slice(2, 10) !== dni) return false
  if (!(Number(d.amount) + 1 >= Number(orden.total))) return false
  if (libresPara(await ocupacion(), orden.tipo) < orden.cantidad) return false
  if (!await confirmarYEmitir(orden, null, { tipo: 'transferencia', pagador: d.payerName })) return false
  await fila?.update({ emitida: true }).catch(() => {})
  console.log(`✅ Orden ${orden.id}: la transferencia llegó tarde pero es del mismo DNI y por el total → emitida sola`)
  return true
}

const _avisosVistos = new Set()   // X-Chytapay-Webhook-Id ya procesados (los reintentos traen el mismo)
app.post('/api/webhooks/chytapay', limiteAvisos, async (req, res) => {
  // Prueba al registrar la URL en el Portal: responder 2xx y no procesar.
  if (String(req.headers['x-chytapay-webhook-test'] || '') === 'true') return res.sendStatus(200)
  if (!firmaValida(req.cuerpoCrudo, req.headers['x-chytapay-signature'])) {
    console.log('⚠️ Aviso de Chytapay con firma inválida o vencida: rechazado')
    return res.sendStatus(401)   // si fuera de verdad de Chytapay, lo reintenta
  }
  const avisoId = String(req.headers['x-chytapay-webhook-id'] || '')
  if (avisoId && _avisosVistos.has(avisoId)) return res.sendStatus(200)
  res.sendStatus(200)   // responder en menos de 5 s; procesar después
  if (avisoId) { _avisosVistos.add(avisoId); if (_avisosVistos.size > 20000) _avisosVistos.clear() }
  const d = req.body || {}
  try {
    if (d.event === 'payment_request.payment_received') {
      const orden = d.referenceId ? await Orden.findByPk(String(d.referenceId)) : null
      if (!orden || orden.metodo !== 'chytapay') return console.log(`⚠️ Aviso de pago de Chytapay sin orden nuestra (${d.referenceId})`)
      if (d.stateType !== 'total_payment') return console.log(`ℹ️ Orden ${orden.id}: pago parcial ${d.paidAmount} de ${orden.total}`)
      if (Number(d.paidAmount) + 1 < orden.total) return console.log(`⚠️ Orden ${orden.id}: dice pagada pero pagó ${d.paidAmount} de ${orden.total}`)
      await confirmarYEmitir(orden, null, { tipo: 'transferencia', pagador: d.reconciledPayerName })
      // Si era una transferencia tardía que el organizador acaba de asignar en Chytapay, ya no queda pendiente.
      await SinImputar.update({ resuelto: true }, { where: { orden_id: orden.id, motivo: 'expired', resuelto: false } })
    } else if (d.event === 'payment_request.expired') {
      const [n] = await Orden.update({ estado: 'abandonada' }, { where: { id: String(d.referenceId || ''), estado: 'pendiente', metodo: 'chytapay' } })
      if (n) console.log(`⌛ Orden ${d.referenceId}: venció sin pagar (Chytapay)`)
    } else if (d.event === 'payment.unmatched') {
      // Plata que entró a la cuenta del organizador y no se pudo asignar a una compra (pagó otra persona, pagó
      // tarde o dos veces). Con sedes, cada sistema recibe solo los de su cuenta: si llega uno de otra sede, no es nuestro.
      if (d.tenantKey && sedeConfigurada() && d.tenantKey !== sedeConfigurada()) return console.log(`ℹ️ Pago sin imputar de otra sede (${d.tenantKey}): ignorado`)
      const fila = await SinImputar.create({ avisoId: avisoId || null, motivo: d.reason, monto: d.amount, pagador: d.payerName,
        pagadorCuil: d.payerCuil != null ? String(d.payerCuil) : null, orden_id: d.paymentRequest?.referenceId || null,
        fecha: d.operationDate ? new Date(d.operationDate) : new Date() }).catch(e => { if (!/unique/i.test(e?.name || '')) throw e })
      console.log(`⚠️ Pago SIN IMPUTAR (Chytapay): ${pesos(d.amount)} de ${d.payerName || 'desconocido'} (${d.reason})`)
      await emitirTardia(d, fila)
    } else if (d.event === 'refund.succeeded') {
      const ref = d.paymentRequest?.referenceId || d.referenceId
      const [n] = ref ? await Orden.update({ estado: 'reversada' }, { where: { id: String(ref), estado: 'pagada', metodo: 'chytapay' } }) : [0]
      console.log(n ? `🚫 Orden ${ref} REVERSADA (devolución de Chytapay)` : `ℹ️ Devolución de Chytapay sin orden pagada asociada (${ref})`)
    } else {
      console.log(`ℹ️ Aviso de Chytapay sin manejar: ${d.event}`)
    }
  } catch (e) {
    console.error('❌ Error procesando aviso de Chytapay:', e?.message || e)
  }
})

// Traza de la pantalla de pago de Chytapay (la manda comprar.html): un paso por llamada, con la hora argentina.
// La primera línea lleva el navegador. Solo compras de Chytapay de las últimas 2 horas y hasta ~12.000 letras.
app.post('/api/orders/:id/traza', rateLimit({ windowMs: 60000, max: 60 }), async (req, res) => {
  res.sendStatus(204)
  try {
    const paso = String(req.body?.paso || '').replace(/[\u0000-\u001f|]/g, ' ').trim().slice(0, 200)
    const orden = paso && await Orden.findByPk(String(req.params.id).slice(0, 60), { attributes: ['id', 'metodo', 'createdAt', 'traza'] })
    if (!orden || orden.metodo !== 'chytapay' || Date.now() - new Date(orden.createdAt).getTime() > 2 * 3600e3) return
    if ((orden.traza || '').length > 12000) return
    const linea = `${new Date(Date.now() - 3 * 3600e3).toISOString().slice(11, 19)} ${paso}`
    const ua = String(req.headers['user-agent'] || '?').replace(/[\u0000-\u001f|]/g, ' ').slice(0, 250)
    // Se arma en la base: los pasos llegan casi juntos y ninguno pisa al otro (ni se repite el navegador).
    const e = x => sequelize.escape(x)
    await Orden.update({ traza: sequelize.literal(`IF(traza IS NULL OR traza = '', ${e(`[${ua}] ${linea}`)}, CONCAT(traza, ${e(' | ' + linea)}))`) },
      { where: { id: orden.id } })
  } catch (e) { console.error('⚠️ Traza de pago:', e?.message || e) }
})

// ═══════════════════════════════════════════════════════════════
//  SANDBOX: banco de pruebas del plan de certificación de ePagos.
//  🔒 Solo existe mientras ePagos está en sandbox: en producción desaparece solo.
// ═══════════════════════════════════════════════════════════════
const EPAGOS_SANDBOX = !epagosEsProduccion()
app.post('/api/dev/certificacion/:caso', async (req, res) => {
  if (!EPAGOS_SANDBOX) return res.sendStatus(404)
  try {
    const caso = String(req.params.caso)
    if (!/^\d{5}$/.test(caso)) return res.status(400).json({ error: 'Caso inválido' })
    const id = 'cert_' + caso + '_' + randomUUID().slice(0, 8)
    const total = Number(caso) // el plan pide monto = número de caso
    await Orden.create({
      id, tipo: 'sab', nombre: 'Prueba Certificacion', email: process.env.EMAIL_USER || 'prueba@evento.local',
      dni: '30123456', metodo: 'certificacion', cantidad: 1, subtotal: total, cargo: 0, total, estado: 'pendiente',
    })
    // Para la prueba de rechazo los datos del pagador van VACÍOS (hay que poder escribir "CALL").
    const pagador = req.body?.sinDatosPagador ? { id, total }
      : { id, total, nombre: 'Prueba Certificacion', email: process.env.EMAIL_USER, dni: '30123456' }
    const { url, campos } = await construirCheckout(pagador, { okUrl: `${PUBLIC_URL}/pago/ok`, errorUrl: `${PUBLIC_URL}/pago/error`, detalle: [] })
    campos.identificador_externo_2 = caso
    if (req.body?.todosLosMedios) { delete campos.tp_excluidos; delete campos.fp_permitidas }
    if (req.body?.vencimiento) campos.opc_fecha_vencimiento = req.body.vencimiento
    console.log(`🧪 Certificación ${caso} → orden ${id} ($${total})`)
    res.json({ orderId: id, checkout: { url, campos } })
  } catch (e) {
    console.error('❌ Error armando el caso de certificación:', e?.message || e)
    res.status(500).json({ error: e?.message || 'Error' })
  }
})

// Registro de la central de pruebas: cada operación de certificación con el número de
// transacción y el estado que tiene HOY en ePagos (lo que hay que reportarles).
const ESTADO_EPAGOS = { P: 'Pendiente', O: 'Adeudada', A: 'Acreditada', C: 'Cancelada', R: 'Rechazada' }
app.get('/api/dev/certificacion', async (_req, res) => {
  if (!EPAGOS_SANDBOX) return res.sendStatus(404)
  try {
    const ordenes = await Orden.findAll({ where: { metodo: 'certificacion' }, order: [['createdAt', 'DESC']], limit: 30 })
    const filas = []
    for (let i = 0; i < ordenes.length; i += 5) {   // de a 5, para no saturar la API de ePagos
      filas.push(...await Promise.all(ordenes.slice(i, i + 5).map(async o => {
        let p = null
        try { p = await consultarPago({ numeroOperacion: o.id }) } catch { /* sin respuesta: queda vacío */ }
        const letra = (p?.estadoBruto || '').toUpperCase()
        return { caso: o.id.split('_')[1], orden: o.id, creada: o.createdAt, importe: o.total,
          transaccion: p?.idTransaccion || null, estado: letra || null, estadoNombre: ESTADO_EPAGOS[letra] || (letra ? letra : 'Sin elegir medio'),
          medio: p?.tipo || null, entradasEmitidas: o.estado === 'pagada' }
      })))
    }
    res.json({ operaciones: filas })
  } catch (e) {
    console.error('❌ Error armando el registro de certificación:', e?.message || e)
    res.status(500).json({ error: 'No se pudo consultar a ePagos' })
  }
})

// Casos de API del plan (11001, 21001, 21002). Solo sandbox.
app.post('/api/dev/certificacion-api/:caso', async (req, res) => {
  if (!EPAGOS_SANDBOX) return res.sendStatus(404)
  const caso = String(req.params.caso)
  const hoy = fechaAR(), hace7 = fechaAR(new Date(Date.now() - 7 * 86400000))
  try {
    if (caso === '11001') {
      const token = await obtenerTokenCheckout()
      return res.json({ ok: true, caso, detalle: `01001 Token generado (${String(token).slice(0, 6)}…)` })
    }
    if (caso === '21001') {
      const r = await consultarPagosPorFecha({ desde: hace7, hasta: hoy })
      return res.json({ ok: true, caso, detalle: `Obtener Pago del ${hace7} al ${hoy}: ${r.cantidadTotal || r.pagos.length} operación(es)`,
        muestra: r.pagos.slice(0, 8).map(p => `${p.idTransaccion} · ${p.estadoBruto} · $${p.importe}`) })
    }
    if (caso === '21002') {
      const r = await consultarPagosAdicionales({ desde: hace7, hasta: hoy })
      return res.json({ ok: true, caso, detalle: `${r.idResp || '—'} ${r.respuesta || ''} · ${r.cantidad} registro(s)`.trim() })
    }
    res.status(400).json({ error: 'Caso de API inválido' })
  } catch (e) {
    console.error(`❌ Caso de API ${caso}:`, e?.message || e)
    res.status(500).json({ ok: false, caso, error: String(e?.message || e).slice(0, 300) })
  }
})

// Simular el pago de una orden (solo pruebas locales; en producción no existe).
app.post('/api/dev/confirmar/:orden', async (req, res) => {
  if (IS_PROD) return res.sendStatus(404)
  try {
    const orden = await Orden.findByPk(req.params.orden)
    if (!orden) return res.status(404).json({ error: 'Orden no encontrada' })
    await confirmarYEmitir(orden)
    res.json({ ok: true, estado: orden.estado })
  } catch (e) {
    console.error('❌ Error confirmando:', e?.message || e)
    res.status(500).json({ error: 'No se pudo confirmar' })
  }
})

// Estado de una orden al volver del pago. Es también la red de seguridad si el webhook no llegó.
const _ultimaConsulta = new Map()   // orden de Chytapay → última consulta (no más de una cada 4 s: la página pregunta cada 2)
app.post('/api/orders/:id/confirmar', rateLimit({ windowMs: 60000, max: 120 }), async (req, res) => {
  try {
    const orden = await Orden.findByPk(req.params.id)
    if (!orden) return res.status(404).json({ error: 'Orden no encontrada' })
    const consultar = orden.metodo !== 'chytapay' || Date.now() - (_ultimaConsulta.get(orden.id) || 0) > 4000
    if (orden.estado !== 'pagada' && consultar) {
      if (orden.metodo === 'chytapay') { _ultimaConsulta.set(orden.id, Date.now()); if (_ultimaConsulta.size > 20000) _ultimaConsulta.clear() }
      await verificarYEmitir(orden, req.body?.id_transaccion || null).catch(e => console.error('❌ Verificando al retorno:', e?.message || e))
    }
    const entradas = orden.estado === 'pagada' ? await Entrada.findAll({ where: { orden_id: orden.id }, order: [['indice', 'ASC']] }) : []
    res.json({
      id: orden.id, nombre: String(orden.nombre).split(' ')[0], email: orden.email,
      tipo: orden.tipo, tipoNombre: TIPOS[orden.tipo].nombre, cantidad: orden.cantidad, estado: orden.estado,
      boleta: BOLETAS.has(orden.id),
      qrs: entradas.map(e => ({ url: urlQR(e.codigo), indice: e.indice })),
    })
  } catch (e) {
    console.error('❌ Error confirmando al retorno:', e?.message || e)
    res.status(500).json({ error: 'No se pudo verificar el pago' })
  }
})

// "Mis entradas": recuperar las entradas pagadas con email + DNI.
app.post('/api/mis-entradas', rateLimit({ windowMs: 60000, max: 20, msg: 'Demasiados intentos. Esperá un minuto.' }), async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase()
  const dni = String(req.body?.dni || '').replace(/\D/g, '')
  if (!email || !dni) return res.status(400).json({ error: 'Faltan el email y el DNI' })
  try {
    const ordenes = await Orden.findAll({
      where: { estado: 'pagada', email, dni },
      include: [{ model: Entrada, as: 'qrs' }],
      order: [['createdAt', 'DESC'], [{ model: Entrada, as: 'qrs' }, 'indice', 'ASC']],
    })
    res.json({
      ordenes: ordenes.map(o => ({
        id: o.id, fecha: o.createdAt, tipo: o.tipo, tipoNombre: TIPOS[o.tipo].nombre, cantidad: o.cantidad,
        qrs: o.qrs.map(q => ({ url: urlQR(q.codigo), indice: q.indice, usadoSab: q.usadoSab, usadoDom: q.usadoDom })),
      })),
    })
  } catch (e) {
    console.error('❌ Error en mis-entradas:', e?.message || e)
    res.status(500).json({ error: 'No se pudieron buscar las entradas' })
  }
})

// ═══════════════════════════════════════════════════════════════
//  3) PUERTA: validar un QR en una noche (firma + un ingreso por noche)
// ═══════════════════════════════════════════════════════════════
app.post('/api/validar', rateLimit({ windowMs: 60000, max: 1500 }), async (req, res) => {
  const p = tokenDeReq(req)
  const okAuth = (p && ['control', 'admin', 'organizador', 'socio'].includes(p.rol) && await sigueActivo(p)) || (SCAN_TOKEN && req.headers['x-scan-token'] === SCAN_TOKEN)
  if (!okAuth) return res.status(401).json({ ok: false, error: 'No autorizado' })
  const { codigo } = req.body || {}
  const noche = NOCHES[req.body?.noche] ? req.body.noche : nocheActual()
  if (!codigo) return res.status(400).json({ ok: false, error: 'Falta el código' })
  if (!noche) return res.status(400).json({ ok: false, estado: 'sin_noche', msg: 'Elegí qué noche estás controlando' })

  const base = verificarQR(codigo)
  if (!base) return res.json({ ok: false, estado: 'invalido', msg: 'QR inválido o adulterado' })
  try {
    const [ordenId] = base.split('::')
    const orden = await Orden.findByPk(ordenId)
    if (orden?.estado === 'reversada') return res.json({ ok: false, estado: 'reversada', nombre: orden.nombre, msg: 'PAGO DEVUELTO: entrada anulada' })
    if (!orden || orden.estado !== 'pagada') return res.json({ ok: false, estado: 'no_pagada', msg: 'Entrada no válida o no pagada' })
    const entrada = await Entrada.findOne({ where: { base } })
    if (!entrada) return res.json({ ok: false, estado: 'invalido', msg: 'El QR no corresponde a la compra' })
    const tipo = TIPOS[entrada.tipo]
    if (!tipo.noches.includes(noche)) {
      return res.json({ ok: false, estado: 'otra_noche', nombre: orden.nombre, tipo: tipo.nombre,
        msg: `Es una entrada del ${tipo.corto.toUpperCase()}: hoy no vale` })
    }
    const campo = noche === 'sab' ? 'usadoSab' : 'usadoDom'
    // Marcado ATÓMICO: solo pasa si esa noche todavía no había entrado.
    const [afectadas] = await Entrada.update({ [campo]: true, [campo + 'En']: new Date() }, { where: { id: entrada.id, [campo]: false } })
    const ingresadas = await Entrada.count({ where: { orden_id: orden.id, [campo]: true } })
    const extra = { nombre: orden.nombre, tipo: tipo.nombre, cantidad: orden.cantidad, ingresadas, prueba: orden.metodo === 'prueba' }
    if (!afectadas) {
      const ya = await Entrada.findByPk(entrada.id)
      return res.json({ ok: false, estado: 'usado', msg: 'Ya ingresó esta noche', cuando: ya?.[campo + 'En'], ...extra })
    }
    return res.json({ ok: true, estado: 'valido', msg: orden.metodo === 'prueba' ? 'PRUEBA · Ingreso OK' : 'Ingreso OK', ...extra })
  } catch (e) {
    console.error('❌ Error validando:', e?.message || e)
    return res.status(500).json({ ok: false, error: 'Error al validar' })
  }
})

// ═══════════════════════════════════════════════════════════════
//  4) PANEL
// ═══════════════════════════════════════════════════════════════
app.post('/api/admin/login', rateLimit({ windowMs: 60000, max: 10, msg: 'Demasiados intentos. Esperá un minuto.' }), async (req, res) => {
  try {
    const { usuario, password } = req.body || {}
    if (!usuario || !password) return res.status(400).json({ error: 'Faltan usuario y clave' })
    const u = await Usuario.findOne({ where: { usuario: String(usuario).trim().toLowerCase() } })
    if (!u || !verifyPassword(password, u.salt, u.hash)) return res.status(401).json({ error: 'Usuario o clave incorrectos' })
    if (!Number(u.activo)) return res.status(403).json({ error: 'Este acceso está deshabilitado' })
    // cortesias: el panel muestra la herramienta solo al usuario de José (el servidor igual lo controla en cada consulta)
    res.json({ token: firmarToken({ usuario: u.usuario, rol: u.rol }), rol: u.rol, usuario: u.usuario, nombre: u.nombre, noche: nocheActual(),
      cortesias: veCortesias(u) })
  } catch (e) {
    console.error('❌ Error en login:', e?.message || e)
    res.status(500).json({ error: 'Error al iniciar sesión' })
  }
})

// Contador de visitas a la página (público; nunca rompe la carga)
const _visitas = new Map()
app.post('/api/visita', rateLimit({ windowMs: 60000, max: 10 }), async (req, res) => {
  const ip = ipDe(req), ahora = Date.now()
  if (_visitas.get(ip) > ahora - 6 * 3600 * 1000) return res.json({ ok: true })
  _visitas.set(ip, ahora)
  if (_visitas.size > 50000) _visitas.clear()
  try { await Visita.create({ ip }); res.json({ ok: true }) } catch { res.json({ ok: false }) }
})

const filaOrden = (o, ingresos = {}) => ({
  id: o.id, metodo: o.metodo, vendedor: o.vendedor, cobro: o.cobro, tipo: o.tipo,
  nombre: o.nombre, email: o.email, dni: o.dni, cantidad: o.cantidad,
  subtotal: o.subtotal, cargo: o.cargo, total: o.total, estado: o.estado,
  fecha: o.pagadaEn || o.createdAt, medioPago: o.medioPago, pagador: o.pagador,
  ingresoSab: ingresos[o.id]?.sab || 0, ingresoDom: ingresos[o.id]?.dom || 0,
})
async function ingresosDe(ids) {
  const r = {}
  if (!ids.length) return r
  for (const e of await Entrada.findAll({ where: { orden_id: ids }, attributes: ['orden_id', 'usadoSab', 'usadoDom'], raw: true })) {
    const x = r[e.orden_id] || (r[e.orden_id] = { sab: 0, dom: 0 })
    if (e.usadoSab) x.sab++
    if (e.usadoDom) x.dom++
  }
  return r
}

// Parte del socio: entradas vendidas × PARTE_SOCIO (sin cortesías ni pruebas)
async function parteSocio(entradas) {
  const s = await Usuario.findOne({ where: { rol: 'socio', activo: true }, attributes: ['nombre', 'usuario'], raw: true }).catch(() => null)
  return { nombre: s?.nombre || 'el socio', porEntrada: PARTE_SOCIO, entradas, total: entradas * PARTE_SOCIO }
}

// Resumen general (administración y organización)
app.get('/api/admin/resumen', requireAuth(ORGANIZACION), async (req, res) => {
  try {
    const oc = await ocupacion()
    const pagadas = { estado: 'pagada', metodo: { [Op.notIn]: NO_PLATA } }
    const totales = await Orden.findOne({ where: pagadas, raw: true,
      attributes: [[fn('COUNT', col('id')), 'ordenes'], [fn('SUM', col('cantidad')), 'entradas'], [fn('SUM', col('subtotal')), 'recaudado'], [fn('SUM', col('total')), 'cobrado']] })
    // Online: ePagos por medio (transferencia, débito, crédito…) y Chytapay (siempre transferencia), por separado.
    const porMedioFilas = await Orden.findAll({ where: { ...pagadas, metodo: { [Op.in]: ONLINE } }, raw: true, group: ['metodo', 'medioPago'],
      attributes: ['metodo', 'medioPago', [fn('COUNT', col('id')), 'operaciones'], [fn('SUM', col('cantidad')), 'entradas'], [fn('SUM', col('total')), 'importe']] })
    const porPuntoFilas = await Orden.findAll({ where: { ...pagadas, metodo: 'punto' }, raw: true, group: ['vendedor'],
      attributes: ['vendedor', [fn('COUNT', col('id')), 'operaciones'], [fn('SUM', col('cantidad')), 'entradas'], [fn('SUM', col('subtotal')), 'subtotal'], [fn('SUM', col('cargo')), 'cargo'], [fn('SUM', col('total')), 'total']] })
    // Las cortesías solo las ve el admin: para los demás no existen (tampoco en "ingresaron" ni en los libres,
    // que dejarían deducirlas).
    const admin = veCortesias(req.usuario)
    const cortesias = admin ? await Orden.sum('cantidad', { where: { estado: 'pagada', metodo: 'cortesia' } }) || 0 : 0
    const ocultas = admin ? [] : (await Orden.findAll({ where: { metodo: 'cortesia' }, attributes: ['id'], raw: true })).map(o => o.id)
    const sinOcultas = ocultas.length ? { orden_id: { [Op.notIn]: ocultas } } : {}
    const pendientes = await Orden.count({ where: { estado: 'pendiente', metodo: { [Op.in]: ONLINE } } })
    const sinImputar = chytapayConfigurado() ? await SinImputar.count({ where: { resuelto: false, emitida: false } }) : 0
    const ingresos = { sab: await Entrada.count({ where: { usadoSab: true, ...sinOcultas } }), dom: await Entrada.count({ where: { usadoDom: true, ...sinOcultas } }) }
    const inicioHoy = comienzoDelDiaArgentino()
    const ultimas = await Orden.findAll({ where: { estado: 'pagada', metodo: { [Op.notIn]: NO_VENTA }, ...sinCortesias(req.usuario) }, order: [['updatedAt', 'DESC']], limit: 200 })
    const ing = await ingresosDe(ultimas.map(o => o.id))
    const noche = k => {
      const { cortesias: c, libres, ...n } = oc[k]
      return { ...n, ...(admin ? { cortesias: c, libres } : {}), ingresaron: ingresos[k] }
    }
    res.json({
      noches: { sab: noche('sab'), dom: noche('dom') },
      porTipo: oc.porTipo, ...(admin ? { cortesias } : {}), pendientes, sinImputar,
      ordenes: Number(totales?.ordenes || 0), entradas: Number(totales?.entradas || 0),
      recaudado: Number(totales?.recaudado || 0), cobrado: Number(totales?.cobrado || 0),
      // Una fila por medio: las de Chytapay se juntan (unas traen medioPago y otras no, y salían dos filas iguales)
      porMedio: [...porMedioFilas.reduce((m, f) => {
        const medio = f.metodo === 'chytapay' ? 'transferencia · Chytapay' : `${f.medioPago || 'sin identificar'} · ePagos`
        const x = m.get(medio) || { medio, operaciones: 0, entradas: 0, importe: 0 }
        x.operaciones += Number(f.operaciones); x.entradas += Number(f.entradas); x.importe += Number(f.importe)
        return m.set(medio, x)
      }, new Map()).values()],
      porPlataforma: porPlataforma(porMedioFilas, esJose(req.usuario)),
      porPunto: porPuntoFilas.map(f => ({ vendedor: f.vendedor, operaciones: Number(f.operaciones), entradas: Number(f.entradas), subtotal: Number(f.subtotal), cargo: Number(f.cargo), total: Number(f.total) })),
      visitas: { total: await Visita.count(), unicas: await Visita.count({ col: 'ip', distinct: true }), hoy: await Visita.count({ where: { createdAt: { [Op.gte]: inicioHoy } } }) },
      nocheActual: nocheActual(), ventaAbierta: VENTA_ABIERTA, sandbox: EPAGOS_SANDBOX,
      ...(veParteSocio(req.usuario.rol) ? { socio: await parteSocio(Number(totales?.entradas || 0)) } : {}),
      ultimas: ultimas.map(o => filaOrden(o, ing)),
    })
  } catch (e) {
    console.error('❌ Error en resumen:', e?.message || e)
    res.status(500).json({ error: 'Error al armar el resumen' })
  }
})

// Buscar compradores (todo el staff): por DNI, email, nombre o número de compra
app.get('/api/admin/buscar', requireAuth(['admin', 'control', 'venta', 'organizador', 'socio']), async (req, res) => {
  try {
    const q = String(req.query.q || '').trim()
    if (q.length < 3) return res.json({ ordenes: [] })
    const like = { [Op.like]: `%${q}%` }
    const donde = /^\d{6,9}$/.test(q) ? { dni: q } : { [Op.or]: [{ email: like }, { nombre: like }, { id: like }] }
    const ordenes = await Orden.findAll({ where: { ...donde, estado: { [Op.in]: ['pagada', 'reversada'] }, metodo: { [Op.notIn]: NO_VENTA }, ...sinCortesias(req.usuario) }, order: [['createdAt', 'DESC']], limit: 40 })
    const ing = await ingresosDe(ordenes.map(o => o.id))
    res.json({ ordenes: ordenes.map(o => filaOrden(o, ing)) })
  } catch (e) {
    console.error('❌ Error buscando:', e?.message || e)
    res.status(500).json({ error: 'No se pudo buscar' })
  }
})

// Planilla con todas las ventas (solo admin)
app.get('/api/admin/exportar', requireAuth(ORGANIZACION), async (req, res) => {
  try {
    const ordenes = await Orden.findAll({ where: { estado: 'pagada', metodo: { [Op.notIn]: NO_VENTA }, ...sinCortesias(req.usuario) }, order: [['pagadaEn', 'ASC']] })
    const ing = await ingresosDe(ordenes.map(o => o.id))
    const cols = ['id', 'fecha', 'tipo', 'cantidad', 'nombre', 'email', 'dni', 'metodo', 'vendedor', 'cobro', 'medioPago', 'pagador', 'subtotal', 'cargo', 'total', 'ingresoSab', 'ingresoDom']
    const celda = v => `"${String(v ?? '').replace(/"/g, '""')}"`
    const filas = ordenes.map(o => { const f = filaOrden(o, ing); f.fecha = new Date(f.fecha).toISOString(); return cols.map(c => celda(f[c])).join(';') })
    res.set('Content-Type', 'text/csv; charset=utf-8')
    res.set('Content-Disposition', 'attachment; filename="ventas-festival-agricultor.csv"')
    res.send('﻿' + [cols.join(';'), ...filas].join('\n'))
  } catch (e) {
    console.error('❌ Error exportando:', e?.message || e)
    res.status(500).json({ error: 'No se pudo exportar' })
  }
})

// ── Calendario de cobro del organizador ──
// Cuándo deposita ePagos y cuánto le llega al organizador. El convenio reparte el total
// y la comisión de cada medio se descuenta en la misma proporción (rendición real de Bellatrix).
const DEMORA_HABILES = { transferencia: 1, billetera: 1, debito: 5, credito: 18, efectivo: 5 }
const COMISION = { transferencia: 0.00968, billetera: 0.00968, debito: 0.017545, credito: 0.03267, efectivo: 0.035695 }

// Reparto estimado de una venta online (José, 31/12/2026: el panel separa la plata de ePagos y la de Chytapay).
// - ePagos: el convenio da 92,5 % al organizador y 7,5 % a José; la comisión de cada medio se descuenta en la misma
//   proporción y deposita en 1 a 18 días hábiles.
// - Chytapay: acredita en el momento; el organizador se queda con el total menos la comisión de José (7,88 %), y el
//   0,8 % + IVA de Chytapay lo paga cada uno al retirar (no se descuenta acá).
function repartoOnline(metodo, medioPago, total) {
  total = Number(total) || 0
  if (metodo === 'chytapay') return { organizador: total * REPARTO_ORGANIZADOR_CHYTAPAY, jose: total * CHYTAPAY_DISTRIBUCION_PCT / 100 }
  const tasa = COMISION[String(medioPago || 'transferencia').toLowerCase()] ?? COMISION.transferencia
  return { organizador: total * REPARTO_ORGANIZADOR * (1 - tasa), jose: total * (1 - REPARTO_ORGANIZADOR) * (1 - tasa) }
}
// Lo cobrado online, por plataforma. La parte de José solo la ve José.
const pct = n => `${Number(n.toFixed(2)).toLocaleString('es-AR')} %`
function porPlataforma(filasPorMedio, conJose) {
  const p = {
    epagos: { id: 'epagos', nombre: 'ePagos',
      detalle: `QR, débito y crédito · al organizador el ${pct(REPARTO_ORGANIZADOR * 100)}, ya sin la comisión de cada medio · deposita de 1 a 18 días hábiles`,
      compras: 0, entradas: 0, cobrado: 0, organizador: 0, jose: 0 },
    chytapay: { id: 'chytapay', nombre: 'Chytapay',
      detalle: `Transferencia · al organizador el total menos el ${pct(CHYTAPAY_DISTRIBUCION_PCT)} · acredita en el momento · el 0,8 % + IVA de Chytapay se paga al retirar`,
      compras: 0, entradas: 0, cobrado: 0, organizador: 0, jose: 0 },
  }
  for (const f of filasPorMedio) {
    const x = p[f.metodo === 'chytapay' ? 'chytapay' : 'epagos'], r = repartoOnline(f.metodo, f.medioPago, f.importe)
    x.compras += Number(f.operaciones); x.entradas += Number(f.entradas); x.cobrado += Number(f.importe)
    x.organizador += r.organizador; x.jose += r.jose
  }
  return Object.values(p).map(({ jose, ...x }) => ({ ...x, organizador: num2(x.organizador), ...(conJose ? { jose: num2(jose) } : {}) }))
}
const FERIADOS = new Set([
  '2026-11-23', '2026-12-08', '2026-12-25', '2027-01-01',
  '2027-02-08', '2027-02-09', '2027-03-24', '2027-03-25', '2027-03-26', '2027-04-02',
])
const esHabil = d => d.getUTCDay() !== 0 && d.getUTCDay() !== 6 && !FERIADOS.has(aISO(d))
function sumarHabiles(desde, cuantos) {
  const d = new Date(Date.UTC(desde.getUTCFullYear(), desde.getUTCMonth(), desde.getUTCDate()))
  let faltan = cuantos
  while (faltan > 0) { d.setUTCDate(d.getUTCDate() + 1); if (esHabil(d)) faltan-- }
  return d
}
app.get('/api/admin/acreditacion', requireAuth(ORGANIZACION), async (req, res) => {
  try {
    const ordenes = await Orden.findAll({ where: { estado: 'pagada', metodo: { [Op.in]: ONLINE } }, order: [['pagadaEn', 'ASC']] })
    const porDia = new Map()
    let organizador = 0, epagos = 0, chytapay = 0
    for (const o of ordenes) {
      const pagadaEl = fechaAR(o.pagadaEn || o.updatedAt)
      const medio = String(o.medioPago || 'transferencia').toLowerCase()
      // Chytapay acredita en el momento en la cuenta del organizador; ePagos deposita a los días hábiles de cada medio.
      const acredita = o.metodo === 'chytapay' ? pagadaEl : aISO(sumarHabiles(new Date(pagadaEl + 'T12:00:00Z'), DEMORA_HABILES[medio] ?? 1))
      const monto = repartoOnline(o.metodo, o.medioPago, o.total).organizador
      organizador += monto
      if (o.metodo === 'chytapay') chytapay += monto; else epagos += monto
      const d = porDia.get(acredita) || { fecha: acredita, compras: 0, entradas: 0, organizador: 0, epagos: 0, chytapay: 0 }
      d.compras++; d.entradas += o.cantidad; d.organizador += monto; d[o.metodo === 'chytapay' ? 'chytapay' : 'epagos'] += monto
      porDia.set(acredita, d)
    }
    // El socio ve, día por día, su parte: las entradas que se acreditan ese día × PARTE_SOCIO
    const socio = veParteSocio(req.usuario.rol) ? await parteSocio(0) : null
    const dias = [...porDia.values()].sort((a, b) => a.fecha.localeCompare(b.fecha))
      .map(d => ({ ...d, organizador: num2(d.organizador), epagos: num2(d.epagos), chytapay: num2(d.chytapay), ...(socio ? { socio: d.entradas * PARTE_SOCIO } : {}) }))
    res.json({
      dias,
      totales: { compras: ordenes.length, organizador: num2(organizador), epagos: num2(epagos), chytapay: num2(chytapay),
        ...(socio ? { socio: dias.reduce((s, d) => s + d.socio, 0), socioNombre: socio.nombre, porEntrada: PARTE_SOCIO } : {}) },
      reglas: 'ePagos: QR y transferencia 1 día hábil · débito 5 días hábiles · crédito 18 días hábiles · Chytapay: en el momento',
    })
  } catch (e) {
    console.error('❌ Error en acreditación:', e?.message || e)
    res.status(500).json({ error: 'No se pudo armar el calendario' })
  }
})

// Entrada de PRUEBA: QR real para probar los escáneres; no cuenta en ventas ni ocupa lugar.
app.post('/api/admin/entrada-prueba', requireAuth(['admin']), async (req, res) => {
  try {
    const tipo = TIPOS[req.body?.tipo] ? req.body.tipo : 'abono'
    const cantidad = Math.min(Math.max(parseInt(req.body?.cantidad, 10) || 1, 1), 5)
    const orden = await Orden.create({ id: 'orden_' + randomUUID(), tipo, nombre: 'ENTRADA DE PRUEBA', email: 'prueba@evento.local', dni: '0',
      metodo: 'prueba', cantidad, subtotal: 0, cargo: 0, total: 0, estado: 'pagada', pagadaEn: new Date() })
    const { entradas } = await emitirEntradas(orden, { mandarMail: false })
    res.json({ ok: true, ordenId: orden.id, tipo, qrs: entradas.map(e => ({ indice: e.indice, url: urlQR(e.codigo) })) })
  } catch (e) {
    console.error('❌ Error en entrada de prueba:', e?.message || e)
    res.status(500).json({ error: 'No se pudo generar la prueba' })
  }
})

// CORTESÍA (solo el usuario de José): QR real que se manda por mail. Ocupa lugar pero no es venta.
app.post('/api/admin/entrada-cortesia', requireAuth(['admin']), async (req, res) => {
  if (!veCortesias(req.usuario)) return res.status(403).json({ error: 'Sin permiso' })
  try {
    const nombre = String(req.body?.nombre || '').trim() || 'Invitación'
    const email = String(req.body?.email || '').trim().toLowerCase()
    if (!email.includes('@')) return res.status(400).json({ error: 'Falta el email de la persona invitada' })
    const tipo = TIPOS[req.body?.tipo] ? req.body.tipo : 'abono'
    const cantidad = Math.min(Math.max(parseInt(req.body?.cantidad, 10) || 1, 1), 20)
    const r = await crearOrdenConCupo({ id: 'orden_' + randomUUID(), tipo, nombre, email, dni: String(req.body?.dni || '').replace(/\D/g, '') || null,
      metodo: 'cortesia', vendedor: req.usuario.usuario, cantidad, subtotal: 0, cargo: 0, total: 0, estado: 'pagada', pagadaEn: new Date() })
    if (r.error) return res.status(r.status).json({ error: r.error })
    await emitirEntradas(r.orden)
    console.log(`🎫 Cortesía: ${cantidad} ${tipo} → ${email} (por ${req.usuario.usuario})`)
    res.json({ ok: true, ordenId: r.orden.id, cantidad, email })
  } catch (e) {
    console.error('❌ Error emitiendo cortesía:', e?.message || e)
    res.status(500).json({ error: 'No se pudo emitir la cortesía' })
  }
})

// VENTA EN UN PUNTO FÍSICO (vendedor o admin): el público paga en efectivo o por
// transferencia al vendedor, el QR sale en pantalla y se manda al mail.
app.post('/api/admin/venta-punto', requireAuth(['venta', 'admin']), async (req, res) => {
  try {
    const v = validarCompra(req.body || {}, { maximo: 20 })
    if (v.error) return res.status(400).json({ error: v.error })
    const cobro = req.body?.cobro === 'transferencia' ? 'transferencia' : 'efectivo'
    const subtotal = precioDe(v.tipo) * v.cantidad
    const cargo = Math.round(subtotal * CARGO_PUNTO_PCT / 100)
    const r = await crearOrdenConCupo({ id: 'orden_' + randomUUID(), ...v, metodo: 'punto', vendedor: req.usuario.usuario, cobro,
      subtotal, cargo, total: subtotal + cargo, estado: 'pagada', pagadaEn: new Date() })
    if (r.error) return res.status(r.status).json({ error: r.error })
    const { entradas } = await emitirEntradas(r.orden)
    console.log(`💵 Venta en punto (${req.usuario.usuario}, ${cobro}): ${v.cantidad} ${v.tipo} → ${v.email} · ${pesos(subtotal + cargo)}`)
    res.json({ ok: true, ordenId: r.orden.id, total: subtotal + cargo, qrs: entradas.map(e => ({ indice: e.indice, url: urlQR(e.codigo) })) })
  } catch (e) {
    console.error('❌ Error en venta en punto:', e?.message || e)
    res.status(500).json({ error: 'No se pudo registrar la venta' })
  }
})

// Liquidación del vendedor: lo que cobró y lo que tiene que rendir.
app.get('/api/admin/mis-ventas', requireAuth(['venta', 'admin']), async (req, res) => {
  try {
    const ordenes = await Orden.findAll({ where: { estado: 'pagada', metodo: 'punto', vendedor: req.usuario.usuario }, order: [['createdAt', 'DESC']] })
    const suma = k => ordenes.reduce((s, o) => s + Number(o[k]), 0)
    res.json({
      totales: { ventas: ordenes.length, entradas: suma('cantidad'), cobrado: suma('total'), paraOrganizador: suma('subtotal'), costoServicio: suma('cargo'),
        efectivo: ordenes.filter(o => o.cobro === 'efectivo').reduce((s, o) => s + o.total, 0),
        transferencia: ordenes.filter(o => o.cobro === 'transferencia').reduce((s, o) => s + o.total, 0) },
      ordenes: ordenes.map(o => filaOrden(o)),
    })
  } catch (e) {
    console.error('❌ Error en mis-ventas:', e?.message || e)
    res.status(500).json({ error: 'No se pudo armar la liquidación' })
  }
})

// QR de una orden en pantalla (staff)
app.get('/api/admin/orden/:id/qrs', requireAuth(['admin', 'control', 'venta', 'organizador', 'socio']), async (req, res) => {
  try {
    const orden = await Orden.findByPk(req.params.id)
    if (!orden || (orden.metodo === 'cortesia' && !veCortesias(req.usuario))) return res.status(404).json({ error: 'Orden no encontrada' })
    if (req.usuario.rol === 'venta' && orden.vendedor !== req.usuario.usuario) return res.status(403).json({ error: 'Sin permiso' })
    const entradas = await Entrada.findAll({ where: { orden_id: orden.id }, order: [['indice', 'ASC']] })
    res.json({ ok: true, nombre: orden.nombre, email: orden.email, dni: orden.dni, tipo: orden.tipo, tipoNombre: TIPOS[orden.tipo].nombre, cantidad: orden.cantidad,
      qrs: entradas.map(e => ({ indice: e.indice, url: urlQR(e.codigo), usadoSab: e.usadoSab, usadoDom: e.usadoDom })) })
  } catch (e) {
    console.error('❌ Error trayendo los QR:', e?.message || e)
    res.status(500).json({ error: 'No se pudieron traer los QR' })
  }
})

// Reenviar las entradas a otro email (para quien escribió mal el suyo)
app.post('/api/admin/orden/:id/reenviar', requireAuth(['admin', 'venta']), async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase()
    if (email.length > 120 || !/^[^\s@<>"'`]+@[^\s@<>"'`]+\.[^\s@<>"'`]{2,}$/.test(email)) return res.status(400).json({ error: 'Email inválido' })
    const orden = await Orden.findByPk(req.params.id)
    if (!orden || orden.estado !== 'pagada') return res.status(404).json({ error: 'Orden no encontrada o sin pagar' })
    if (req.usuario.rol === 'venta' && orden.vendedor !== req.usuario.usuario) return res.status(403).json({ error: 'Solo podés reenviar tus propias ventas' })
    const entradas = await Entrada.findAll({ where: { orden_id: orden.id }, order: [['indice', 'ASC']] })
    if (!entradas.length) return res.status(404).json({ error: 'La orden no tiene entradas emitidas' })
    await orden.update({ email })
    await enviarMailEntradas(orden, entradas)
    console.log(`📧 Reenvío: orden ${orden.id} → ${email} (por ${req.usuario.usuario})`)
    res.json({ ok: true, email, cantidad: entradas.length })
  } catch (e) {
    console.error('❌ Error reenviando:', e?.message || e)
    res.status(500).json({ error: 'No se pudo reenviar' })
  }
})

// Marcar el ingreso de toda una orden sin escanear (por ejemplo si el celular no prende)
app.post('/api/admin/orden/:id/ingresar', requireAuth(['admin', 'control', 'organizador', 'socio']), async (req, res) => {
  try {
    const noche = NOCHES[req.body?.noche] ? req.body.noche : nocheActual()
    if (!noche) return res.status(400).json({ error: 'Elegí qué noche estás controlando' })
    const orden = await Orden.findByPk(req.params.id)
    if (!orden || (orden.metodo === 'cortesia' && !veCortesias(req.usuario))) return res.status(404).json({ error: 'Orden no encontrada' })
    if (orden.estado !== 'pagada') return res.status(400).json({ error: 'La orden no está pagada' })
    if (!TIPOS[orden.tipo].noches.includes(noche)) return res.status(400).json({ error: `Son entradas del ${TIPOS[orden.tipo].corto}: hoy no valen` })
    const campo = noche === 'sab' ? 'usadoSab' : 'usadoDom'
    const [marcadas] = await Entrada.update({ [campo]: true, [campo + 'En']: new Date() }, { where: { orden_id: orden.id, [campo]: false } })
    console.log(`🚪 Ingreso manual ${orden.id} (${noche}): ${marcadas} (por ${req.usuario.usuario})`)
    res.json({ ok: true, marcadas, total: orden.cantidad, nombre: orden.nombre })
  } catch (e) {
    console.error('❌ Error en ingreso manual:', e?.message || e)
    res.status(500).json({ error: 'No se pudo marcar el ingreso' })
  }
})

// Repesca a pedido ("pagué y no me llegó")
app.post('/api/admin/repescar', requireAuth(['admin']), async (_req, res) => {
  try {
    const antes = await Orden.count({ where: { estado: 'pendiente' } })
    await repescarPagos()
    const despues = await Orden.count({ where: { estado: 'pendiente' } })
    res.json({ ok: true, revisadas: antes, emitidas: antes - despues, pendientes: despues })
  } catch (e) {
    console.error('❌ Error en la repesca manual:', e?.message || e)
    res.status(500).json({ error: 'No se pudo revisar' })
  }
})

// ── Chytapay: conectar la cuenta del organizador (solo admin) ──
// El admin genera el enlace y se lo manda al titular por WhatsApp; lo abre cuando puede, entra con su usuario de
// Chytapay, ve la comisión y autoriza. Chytapay lo manda de vuelta a /chytapay/vuelta. El enlace dura HORAS_ENLACE
// y sobrevive a los deploys: el "state" va firmado, no guardado en memoria. El "code" de Chytapay sirve una sola vez.
const HORAS_ENLACE = 72
const firmaState = cuerpo => createHmac('sha256', QR_SECRET).update('chytapay-state:' + cuerpo).digest('base64url').slice(0, 32)
function nuevoState() {
  const cuerpo = Buffer.from(JSON.stringify({ exp: Date.now() + HORAS_ENLACE * 3600000, n: randomBytes(9).toString('base64url') })).toString('base64url')
  return `${cuerpo}.${firmaState(cuerpo)}`
}
function stateVigente(state) {
  const [cuerpo, firma] = String(state || '').split('.')
  if (!cuerpo || !firma) return false
  const a = Buffer.from(firma), b = Buffer.from(firmaState(cuerpo))
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false
  try { return JSON.parse(Buffer.from(cuerpo, 'base64url').toString()).exp > Date.now() } catch { return false }
}
app.get('/api/admin/chytapay', requireAuth(['admin']), async (_req, res) => {
  try {
    const v = await vinculoActual()
    res.json({ configurado: chytapayConfigurado(), produccion: chytapayEsProduccion(), sede: sedeConfigurada() || null,
      apagado: CHYTAPAY_APAGADO, enLaCompra: await chytapayDisponible(), distribucionPct: CHYTAPAY_DISTRIBUCION_PCT,
      vinculo: v ? { nombre: v.nombre, fantasia: v.fantasia, cuit: v.cuit, email: v.email, conectadoEn: v.conectadoEn } : null })
  } catch (e) {
    res.status(500).json({ error: 'No se pudo consultar la conexión' })
  }
})
app.post('/api/admin/chytapay/conectar', requireAuth(['admin']), (_req, res) => {
  if (!process.env.CHYTAPAY_CLIENT_ID || !process.env.CHYTAPAY_CLIENT_SECRET) return res.status(400).json({ error: 'Faltan CHYTAPAY_CLIENT_ID y CHYTAPAY_CLIENT_SECRET en el servidor' })
  res.json({ url: urlAutorizar(nuevoState()), horas: HORAS_ENLACE })
})
app.get('/chytapay/vuelta', rateLimit({ windowMs: 60000, max: 20 }), async (req, res) => {
  const state = String(req.query.state || ''), code = String(req.query.code || '')
  if (!stateVigente(state)) return res.redirect('/admin?chytapay=vencido')
  if (!code) return res.redirect('/admin?chytapay=cancelado')
  try {
    const tokens = await canjearCode(code)
    const v = await guardarVinculo(tokens)
    _cyDisponible = { t: 0, v: false }   // que la compra lo ofrezca enseguida
    console.log(`🔗 Chytapay conectado: ${v.nombre} (${v.cuit})`)
    // La cuenta queda conectada aunque falle la sede: se reintenta desde Herramientas.
    let sede = ''
    if (sedeConfigurada()) {
      try { await asignarSede(tokens.idToken); sede = '&sede=ok'; console.log(`🏠 Cuenta asignada a la sede "${sedeConfigurada()}"`) }
      catch (e) { sede = '&sede=error'; console.error('❌ Sede de Chytapay:', e?.message || e) }
    }
    res.redirect('/admin?chytapay=ok' + sede)
  } catch (e) {
    console.error('❌ Error conectando Chytapay:', e?.message || e)
    res.redirect('/admin?chytapay=error')
  }
})
// Reasignar la cuenta conectada a la sede del festival (si la sede se creó después de conectar).
app.post('/api/admin/chytapay/sede', requireAuth(['admin']), async (_req, res) => {
  try {
    if (!sedeConfigurada()) return res.status(400).json({ error: 'Falta CHYTAPAY_SEDE en el servidor (la key de la sede del festival)' })
    if (!(await vinculoActual())) return res.status(400).json({ error: 'Primero conectá la cuenta de Chytapay del organizador' })
    await asignarSede(null)
    res.json({ ok: true, sede: sedeConfigurada() })
  } catch (e) {
    console.error('❌ Sede de Chytapay:', e?.message || e)
    res.status(500).json({ error: e?.message || 'No se pudo asignar la sede' })
  }
})
// Transferencias sin asignar a una compra (el organizador las asigna desde su cuenta de Chytapay)
app.get('/api/admin/sin-imputar', requireAuth(ORGANIZACION), async (_req, res) => {
  try {
    const filas = await SinImputar.findAll({ order: [['createdAt', 'DESC']], limit: 100, raw: true })
    res.json({ pagos: filas.map(f => ({ id: f.id, motivo: f.motivo, monto: Number(f.monto), pagador: f.pagador, orden: f.orden_id, fecha: f.fecha,
      resuelto: Boolean(Number(f.resuelto)), emitida: Boolean(Number(f.emitida)) })) })
  } catch (e) {
    console.error('❌ Error en sin-imputar:', e?.message || e)
    res.status(500).json({ error: 'No se pudo armar la lista' })
  }
})
app.post('/api/admin/sin-imputar/:id/resuelto', requireAuth(['admin']), async (req, res) => {
  const [n] = await SinImputar.update({ resuelto: true }, { where: { id: Number(req.params.id) || 0 } }).catch(() => [0])
  res.json({ ok: Boolean(n) })
})

// ═══════════════════════════════════════════════════════════════
//  5) CONFIG PÚBLICA para la página y la compra
//  Los precios salen de acá y NO se escriben a mano en el HTML: si no, la página
//  muestra un total y el checkout cobra otro.
// ═══════════════════════════════════════════════════════════════
let _ocCache = { t: 0, v: null }   // la página la pide en cada visita: 20 s de caché alcanzan
app.get('/api/config', async (_req, res) => {
  let estado = { sab: 'disponible', dom: 'disponible', abono: 'disponible' }
  try {
    if (Date.now() - _ocCache.t > 20000) _ocCache = { t: Date.now(), v: await ocupacion() }
    const oc = _ocCache.v
    for (const t of Object.keys(TIPOS)) {
      const l = libresPara(oc, t)
      estado[t] = l <= 0 ? 'agotado' : l <= POCAS ? 'pocas' : 'disponible'
    }
  } catch { /* sin base, se muestra disponible: la compra igual controla el cupo */ }
  const chytapay = await chytapayDisponible()
  res.set('Cache-Control', 'no-cache')
  res.json({
    ventaAbierta: VENTA_ABIERTA,
    cargoPct: CARGO_PCT, cargoPuntoPct: CARGO_PUNTO_PCT, maxEntradas: MAX_ENTRADAS,
    tipos: Object.fromEntries(Object.entries(TIPOS).map(([k, t]) => {
      const precio = precioDe(k), cargo = Math.round(precio * CARGO_PCT / 100)
      return [k, { nombre: t.nombre, corto: t.corto, precio, cargo, final: precio + cargo, estado: estado[k] }]
    })),
    evento: { nombre: EVENTO_NOMBRE, cuando: EVENTO_CUANDO, lugar: EVENTO_LUGAR, direccion: EVENTO_DIRECCION },
    logosPago: urlLogosPago(),
    sandbox: EPAGOS_SANDBOX,
    // Medios online que ofrece la compra. Chytapay solo con la cuenta del organizador conectada.
    medios: { epagos: true, chytapay: chytapay },
    ...(chytapay && !chytapayEsProduccion() ? { chytapaySandbox: true } : {}),
    ayudaWhatsapp: AYUDA_WHATSAPP || null,
  })
})

// Direcciones cortas (se dictan por teléfono sin decir "punto html")
for (const p of ['comprar', 'admin', 'mis-entradas', 'pago-exitoso', 'pago-pendiente', 'pago-fallido', 'pruebas-epagos']) {
  app.get('/' + p, (_req, res) => res.sendFile(join(FRONT, p + '.html')))
}
app.get('/panel', (_req, res) => res.redirect('/admin'))
app.get('/puerta', (_req, res) => res.redirect('/admin'))
app.get('/entradas', (_req, res) => res.redirect('/mis-entradas'))
app.get('/health', (_req, res) => res.send(`Backend ${EVENTO_NOMBRE} ✅`))

// Levantar el server YA, sin esperar la base (Render necesita que responda rápido)
app.listen(PORT, () => {
  console.log(`🚀 ${EVENTO_NOMBRE}: puerto ${PORT}`)
  if (!epagosConfigurado()) console.warn('⚠️ Faltan credenciales de ePagos (EPAGOS_*)')
  console.log(`💳 ePagos [${epagosEsProduccion() ? 'PRODUCCIÓN' : 'sandbox'}] → ${EPAGOS_URLS.checkout} · cargo ${CARGO_PCT}% online, ${CARGO_PUNTO_PCT}% en puntos`)
  console.log(chytapayConfigurado()
    ? `💸 Chytapay [${chytapayEsProduccion() ? 'PRODUCCIÓN' : clavePublicable() === 'simulado' ? 'SIMULADO' : 'sandbox'}]${sedeConfigurada() ? ` · sede ${sedeConfigurada()}` : ''}${CHYTAPAY_APAGADO ? ' · APAGADO (CHYTAPAY_VENTA=false)' : ' · se ofrece con la cuenta del organizador conectada'}`
    : '💸 Chytapay sin configurar (CHYTAPAY_*): la compra ofrece solo ePagos')
  console.log(`🎟️ Noche ${pesos(PRECIO_NOCHE)} · abono ${pesos(PRECIO_ABONO)} · cupo ${CUPO_NOCHE} por noche · venta ${VENTA_ABIERTA ? 'ABIERTA' : 'cerrada'}`)
  console.log(USUARIO_JOSE ? '🎁 Cortesías: solo el usuario de USUARIO_JOSE' : '⚠️ Falta USUARIO_JOSE: nadie puede ver ni emitir cortesías')
})

// ═══════════════════════════════════════════════════════════════
//  REPESCA DE PAGOS: pregunta a la API por las órdenes pendientes
//  (el comprador cerró la pestaña, el webhook no llegó, la transferencia acreditó más tarde).
// ═══════════════════════════════════════════════════════════════
const REPESCA_MINUTOS = numEnv('REPESCA_MINUTOS', 1)
const REPESCA_HORAS = numEnv('REPESCA_HORAS', 120)   // el débito puede tardar varios días en acreditar
const REPESCA_MAX = numEnv('REPESCA_MAX', 30)
// Chytapay: el cobro vence a la hora; después solo puede entrar si el organizador asigna a mano una transferencia
// (y eso manda su propio aviso). Con 24 h alcanza, como en las galas.
const REPESCA_HORAS_CHYTAPAY = numEnv('REPESCA_HORAS_CHYTAPAY', 24)
let repescaCorriendo = false
async function repescarPagos() {
  const cuales = [
    ...(epagosConfigurado() ? [{ metodo: 'epagos', createdAt: { [Op.gte]: new Date(Date.now() - REPESCA_HORAS * 3600 * 1000) } }] : []),
    ...(chytapayConfigurado() ? [{ metodo: 'chytapay', paymentId: { [Op.ne]: null }, createdAt: { [Op.gte]: new Date(Date.now() - REPESCA_HORAS_CHYTAPAY * 3600 * 1000) } }] : []),
  ]
  if (repescaCorriendo || !cuales.length) return
  repescaCorriendo = true
  try {
    const pendientes = await Orden.findAll({
      where: { estado: { [Op.in]: ['pendiente', 'abandonada'] }, [Op.or]: cuales },
      order: [['updatedAt', 'ASC']], limit: REPESCA_MAX,
    })
    let emitidas = 0
    for (const orden of pendientes) {
      try { if (await verificarYEmitir(orden)) emitidas++ } catch (e) { console.error(`⚠️ Repesca ${orden.id}:`, e?.message || e) }
      // Se toca updatedAt para que la próxima pasada empiece por otras (rota entre todas las pendientes).
      if (orden.estado !== 'pagada') await Orden.update({ avisadoEn: orden.avisadoEn }, { where: { id: orden.id }, silent: false }).catch(() => {})
    }
    if (emitidas) console.log(`✅ Repesca: ${emitidas} de ${pendientes.length} pendientes se emitieron.`)
  } catch (e) {
    console.error('⚠️ Error en la repesca:', e?.message || e)
  } finally {
    repescaCorriendo = false
  }
}

// ═══════════════════════════════════════════════════════════════
//  RECUPERO DE COMPRAS A MEDIO CAMINO: un mail, una sola vez, ofreciendo ayuda.
// ═══════════════════════════════════════════════════════════════
const RECUPERO_MINUTOS = numEnv('RECUPERO_MINUTOS', 30)
const RECUPERO_HORAS = numEnv('RECUPERO_HORAS', 48)
let recuperoCorriendo = false
async function recuperarPendientes() {
  if (recuperoCorriendo) return
  recuperoCorriendo = true
  try {
    const ahora = Date.now()
    // Chytapay: recién después de que vence el cobro (RESERVA_MINUTOS + 15): antes puede estar transfiriendo.
    const desdeChytapay = Math.max(RECUPERO_MINUTOS, RESERVA_MINUTOS + 15)
    const candidatas = await Orden.findAll({
      where: { avisadoEn: null, createdAt: { [Op.gte]: new Date(ahora - RECUPERO_HORAS * 3600000) }, [Op.or]: [
        { metodo: 'epagos', estado: 'pendiente', createdAt: { [Op.lte]: new Date(ahora - RECUPERO_MINUTOS * 60000) } },
        { metodo: 'chytapay', estado: { [Op.in]: ['pendiente', 'abandonada'] }, createdAt: { [Op.lte]: new Date(ahora - desdeChytapay * 60000) } },
      ] },
      order: [['createdAt', 'ASC']], limit: 20,
    })
    const yaEscritos = new Set()
    for (const orden of candidatas) {
      const mail = String(orden.email || '').toLowerCase()
      const compro = await Orden.count({ where: { email: orden.email, estado: 'pagada' } })
      if (!compro && mail.includes('@') && !yaEscritos.has(mail)) {
        try { await enviarMailPendiente(orden); yaEscritos.add(mail) } catch (e) { console.error(`⚠️ No se pudo escribir a ${orden.email}:`, e?.message || e) }
      }
      await orden.update({ avisadoEn: new Date() })   // se marca igual: nunca dos veces
    }
  } catch (e) {
    console.error('⚠️ Error en el recupero:', e?.message || e)
  } finally {
    recuperoCorriendo = false
  }
}

// sync() crea las tablas que faltan pero no les agrega columnas nuevas: esto suma las que falten a una base
// que ya existe (por ejemplo ordenes.pagador y ordenes.traza de Chytapay, 31/12/2026). Nunca borra ni cambia columnas.
async function completarColumnas() {
  const qi = sequelize.getQueryInterface()
  for (const modelo of [Orden, Entrada, SinImputar]) {
    const tabla = modelo.getTableName()
    const hay = await qi.describeTable(tabla)
    for (const [nombre, attr] of Object.entries(modelo.getAttributes())) {
      const columna = attr.field || nombre
      if (!hay[columna]) { await qi.addColumn(tabla, columna, { type: attr.type, allowNull: true }); console.log(`🧩 Columna nueva: ${tabla}.${columna}`) }
    }
  }
}

// Conectar la base en segundo plano y crear las tablas si no existen
sequelize.authenticate()
  .then(() => sequelize.sync())
  .then(completarColumnas)
  .then(() => {
    console.log('🗄️  Base MySQL conectada')
    if (REPESCA_MINUTOS > 0) { setInterval(repescarPagos, REPESCA_MINUTOS * 60000); setTimeout(repescarPagos, 20000) }
    if (RECUPERO_MINUTOS > 0) { setInterval(recuperarPendientes, 5 * 60000); setTimeout(recuperarPendientes, 90000) }
  })
  .catch(e => {
    console.error('❌ No se pudo conectar a la base:', e?.message || e)
    console.error('   Revisá DB_HOST/DB_PORT/DB_USER/DB_PASSWORD/DB_NAME y la lista de IPs permitidas de Aiven')
  })

// Que un error async no tumbe el proceso
process.on('unhandledRejection', e => console.error('⚠️ unhandledRejection:', e?.message || e))
process.on('uncaughtException', e => console.error('⚠️ uncaughtException:', e?.message || e))
