// ============================================================
// ¿Están saliendo los WhatsApp? Lógica del aviso del panel de inicio (admin).
//
// Pura a propósito (sin base ni React): la usa el panel y la prueba
// scripts/probar-alerta-whatsapp.mjs.
//
// Idea: el sistema está "caído" cuando hay envíos fallidos por un motivo de la CUENTA (pago
// pendiente, token vencido, plantilla pausada...) y desde el último falló no salió ningún mensaje
// bien. Un número sin WhatsApp no cuenta: es un problema de ese cliente, no del sistema. El aviso
// se apaga solo cuando vuelve a salir un mensaje (sent / delivered / read).
// ============================================================

export interface WhatsAppHealthRow {
  status: string
  error_code: number | null
  error_title: string | null
  created_at: string
}

/** Errores de Meta que dependen del DESTINATARIO, no de la cuenta: nunca disparan el aviso. */
export const RECIPIENT_ERROR_CODES: ReadonlySet<number> = new Set([
  131026, // el número no tiene WhatsApp o no puede recibir el mensaje
  131021, // el destinatario es el mismo número que envía
  131030, // el número no está en la lista de destinatarios permitidos (modo prueba)
  131049, // Meta no entrega a ese usuario para cuidar la experiencia
])

/** Cuántas horas hacia atrás se mira. Más viejo que eso ya no es "ahora". */
export const HEALTH_WINDOW_HOURS = 24

export interface WhatsAppHealth {
  /** true = hay un corte que el administrador tiene que mirar. */
  down: boolean
  /** Cuántos envíos fallaron por ese motivo desde el último que salió bien. */
  failures: number
  /** Código de Meta del fallo más reciente (null si no hubo conexión con Meta). */
  code: number | null
  title: string | null
  /** Cuándo empezó (el primer fallo desde el último envío bueno). */
  since: string | null
}

const OK_STATUSES = new Set(['sent', 'delivered', 'read'])

export function evaluarSaludWhatsApp(rows: WhatsAppHealthRow[], now: number = Date.now()): WhatsAppHealth {
  const desde = now - HEALTH_WINDOW_HOURS * 3600 * 1000
  const recientes = rows.filter((r) => new Date(r.created_at).getTime() >= desde)

  let ultimoBueno = -Infinity
  for (const r of recientes) {
    if (OK_STATUSES.has(r.status)) ultimoBueno = Math.max(ultimoBueno, new Date(r.created_at).getTime())
  }

  const fallas = recientes
    .filter((r) => r.status === 'failed')
    .filter((r) => r.error_code == null || !RECIPIENT_ERROR_CODES.has(r.error_code))
    .filter((r) => new Date(r.created_at).getTime() > ultimoBueno)
    .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())

  if (fallas.length === 0) return { down: false, failures: 0, code: null, title: null, since: null }

  const ultima = fallas[fallas.length - 1]
  return {
    down: true,
    failures: fallas.length,
    code: ultima.error_code,
    title: ultima.error_title,
    since: fallas[0].created_at,
  }
}

export interface CausaDelCorte {
  texto: string
  /** Botón con el paso que lo resuelve, si lo hay. */
  accion?: { label: string; href: string }
}

/** Qué pasó y qué hacer, en lenguaje de barbería. Los códigos son los de la Cloud API de Meta. */
export function causaDelCorte(code: number | null, title: string | null): CausaDelCorte {
  switch (code) {
    case 131042:
      return {
        texto: 'Meta frenó los envíos: la cuenta de WhatsApp Business tiene un pago pendiente o un método de pago con problemas.',
        accion: { label: 'Ir a Facturación de Meta', href: 'https://business.facebook.com/billing_hub/accounts' },
      }
    case 190:
    case 401:
      return { texto: 'Meta rechazó el acceso: el token de WhatsApp venció o fue revocado. Hay que generar uno nuevo y cargarlo en Vercel.' }
    case 131031:
      return { texto: 'Meta bloqueó la cuenta de WhatsApp Business. Hay que revisar el estado de la cuenta en el Administrador de WhatsApp.' }
    case 132001:
      return { texto: 'La plantilla del mensaje no existe o todavía no está aprobada por Meta.' }
    case 132015:
      return { texto: 'Meta pausó la plantilla del mensaje por baja calidad.' }
    case 132000:
      return { texto: 'Los datos del mensaje no coinciden con la plantilla aprobada.' }
    case 133010:
      return { texto: 'El número de WhatsApp de la sucursal no está registrado en Meta.' }
    case null:
      return { texto: 'El sistema no pudo comunicarse con Meta para enviar los mensajes.' }
    default:
      return { texto: title ? `Meta no pudo enviar los mensajes: ${title}.` : 'Meta no pudo enviar los mensajes.' }
  }
}
