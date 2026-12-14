// Prueba de la lógica del aviso "los WhatsApp no están saliendo" (lib/whatsapp-health.ts).
// Se corre con:  node scripts/probar-alerta-whatsapp.mjs
// El primer caso reproduce lo que pasó el 9-10/12/2026: pago pendiente en Meta (error 131042), los envíos
// fallaron durante un día y volvieron solos al pagar. Los datos de acá son inventados.
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import Module from 'node:module'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const js = ts.transpileModule(readFileSync('lib/whatsapp-health.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText
const m = new Module('whatsapp-health'); m.paths = Module._nodeModulePaths(process.cwd()); m._compile(js, 'whatsapp-health.js')
const { evaluarSaludWhatsApp, causaDelCorte } = m.exports

const AHORA = Date.parse('2026-12-10T18:00:00Z')
const hace = (h) => new Date(AHORA - h * 3600 * 1000).toISOString()
const ok = (h) => ({ status: 'delivered', error_code: null, error_title: null, created_at: hace(h) })
const leido = (h) => ({ status: 'read', error_code: null, error_title: null, created_at: hace(h) })
const falla = (h, code, title = 'x') => ({ status: 'failed', error_code: code, error_title: title, created_at: hace(h) })
const aceptado = (h) => ({ status: 'accepted', error_code: null, error_title: null, created_at: hace(h) })

const casos = [
  ['sin mensajes: no hay corte', [], { down: false }],
  ['todo entregado: no hay corte', [ok(1), leido(2), ok(3)], { down: false }],
  ['pago pendiente sin ningún envío bueno después: CORTE', [falla(1, 131042), falla(2, 131042), ok(5)], { down: true, failures: 2, code: 131042 }],
  ['pago pendiente y después salió uno bien: el corte se apagó solo', [ok(1), falla(2, 131042), falla(3, 131042)], { down: false }],
  ['un solo número sin WhatsApp (131026): NO es un corte', [falla(1, 131026), ok(6)], { down: false }],
  ['varios números sin WhatsApp seguidos: sigue sin ser un corte', [falla(1, 131026), falla(2, 131026), falla(3, 131026)], { down: false }],
  ['número sin WhatsApp + pago pendiente: cuenta solo el pago', [falla(1, 131026), falla(2, 131042)], { down: true, failures: 1, code: 131042 }],
  ['token vencido rechazado en el momento (190)', [falla(1, 190)], { down: true, failures: 1, code: 190 }],
  ['sin conexión con Meta (código nulo)', [falla(1, null)], { down: true, failures: 1, code: null }],
  ['fallo de hace más de 24 horas: ya no cuenta', [falla(30, 131042)], { down: false }],
  ['mensajes "aceptados" sin resolver no cuentan como bueno ni como malo', [aceptado(1), falla(2, 131042)], { down: true, failures: 1, code: 131042 }],
  ['"sent" cuenta como envío bueno', [{ status: 'sent', error_code: null, error_title: null, created_at: hace(0.5) }, falla(1, 131042)], { down: false }],
  ['el código reportado es el del fallo MÁS reciente', [falla(1, 132001), falla(4, 131042)], { down: true, failures: 2, code: 132001 }],
]

let fallos = 0
for (const [nombre, filas, esperado] of casos) {
  const r = evaluarSaludWhatsApp(filas, AHORA)
  const mal = Object.entries(esperado).filter(([k, v]) => r[k] !== v)
  if (mal.length) {
    fallos++
    console.log(`✗ ${nombre}\n    esperado ${JSON.stringify(esperado)}\n    obtenido ${JSON.stringify(r)}`)
  } else {
    console.log(`✓ ${nombre}`)
  }
}

// "since" = primer fallo desde el último envío bueno
const r = evaluarSaludWhatsApp([falla(1, 131042), falla(3, 131042), ok(5)], AHORA)
if (r.since !== hace(3)) { fallos++; console.log(`✗ since debería ser el primer fallo (${hace(3)}), dio ${r.since}`) } else console.log('✓ since es el primer fallo desde el último envío bueno')

// Textos: el pago pendiente trae el botón a Facturación; un código desconocido usa el título de Meta
const pago = causaDelCorte(131042, null)
if (!pago.accion || !pago.accion.href.includes('billing_hub')) { fallos++; console.log('✗ 131042 debería traer el botón a Facturación de Meta') } else console.log('✓ 131042 trae el botón a Facturación de Meta')
const raro = causaDelCorte(999999, 'Algo raro')
if (!raro.texto.includes('Algo raro')) { fallos++; console.log('✗ un código desconocido debería mostrar el título de Meta') } else console.log('✓ código desconocido muestra el título de Meta')

console.log(fallos === 0 ? '\nTodo bien.' : `\n${fallos} caso(s) con error.`)
process.exit(fallos === 0 ? 0 : 1)
