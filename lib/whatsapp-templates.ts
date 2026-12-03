// ============================================================
// Definición de las plantillas de WhatsApp del turnero (confirmación, recordatorio
// y cancelación en v5: suman el barbero; los avisos del barbero siguen en v1).
//
// Una sola fuente de verdad: /api/whatsapp/plantillas las manda a Meta con un
// clic en cada instancia nueva, en vez de cargarlas a mano en WhatsApp Manager
// (donde la categoría viene en "Marketing" por defecto y se equivoca fácil).
//
// El ORDEN de las variables {{1}}, {{2}}... tiene que coincidir con el que
// arman las rutas que las envían (confirmar-whatsapp, cancelar-whatsapp y
// cron/appointment-reminders). Meta no valida la cantidad hasta que se manda
// el mensaje. Texto y motivos de cada decisión: docs/whatsapp_templates.md.
//
// Categoría UTILITY (= "Servicio" en el panel). Los emojis rotulan datos (uno
// por línea) y NO llevan texto de venta: el tono promocional es lo que hace que
// Meta reclasifique a Marketing, que sale más cara. Si algún día reclasifica
// estas por los emojis, sacarlos y crear una versión nueva (una plantilla
// borrada bloquea su nombre 30 días, por eso se versiona con _vN).
//
// Lo único que el cliente puede hacer desde el botón es CANCELAR (todavía no se
// puede reprogramar): los textos no prometen otra cosa.
// ============================================================

export interface TemplateDef {
  name: string
  language: 'es_AR'
  category: 'UTILITY'
  components: unknown[]
}

/** Valores de ejemplo que Meta pide para revisar. No son datos reales de nadie. */
const GESTIONAR_EJEMPLO = '9CD153CA&sucursal=00000000-0000-0000-0000-000000000000'

/**
 * Leyenda al final de cada aviso: los avisos salen de un número SOLO para avisos (no recibe
 * mensajes), y el cliente tiene que saber a qué WhatsApp escribir. La variable es el WhatsApp
 * de consulta de LA SUCURSAL del turno (branches.whatsapp_phone, formateado con numeroConsulta).
 * Termina en texto a propósito: Meta rechaza plantillas que terminan en una variable.
 */
const leyenda = (n: number) =>
  `\n\n💬 Este número es solo para avisos. Para consultas o atención al cliente, escribinos al WhatsApp de la sucursal: {{${n}}}. ¡Gracias!`
const EJEMPLO_CONSULTA = '341 682-5981'

export function plantillasTurnero(origin: string): TemplateDef[] {
  const boton = (texto: string, url: string, dinamica: boolean) => ({
    type: 'BUTTONS',
    buttons: [
      dinamica
        ? { type: 'URL', text: texto, url, example: [GESTIONAR_EJEMPLO] }
        : { type: 'URL', text: texto, url },
    ],
  })

  return [
    {
      name: 'confirmacion_turno_v5',
      language: 'es_AR',
      category: 'UTILITY',
      components: [
        {
          type: 'BODY',
          text:
            'Hola {{1}}, tu turno está confirmado ✅\n\n' +
            '📍 *Dónde:* {{2}}\n' +
            '🗓️ *Cuándo:* {{3}} a las {{4}} hs\n' +
            '✂️ *Servicio:* {{5}}\n' +
            '💈 *Barbero:* {{6}}\n' +
            '🔖 *Código de reserva:* {{7}}\n\n' +
            'Si no podés venir, cancelalo desde el botón de abajo.' +
            leyenda(8),
          example: { body_text: [['Juan', 'Barbería Central', 'viernes, 2 de octubre', '18:40', 'Corte clásico', 'Martín Gómez', '9CD153CA', EJEMPLO_CONSULTA]] },
        },
        boton('Gestionar mi turno', `${origin}/reservar/gestionar?ref={{1}}`, true),
      ],
    },
    {
      name: 'recordatorio_turno_v5',
      language: 'es_AR',
      category: 'UTILITY',
      components: [
        {
          type: 'BODY',
          text:
            'Hola {{1}}, te recordamos que hoy tenés turno ⏰\n\n' +
            '📍 *Dónde:* {{2}}\n' +
            '🕒 *Hora:* {{3}} hs\n' +
            '✂️ *Servicio:* {{4}}\n' +
            '💈 *Barbero:* {{5}}\n\n' +
            'Si no podés venir, cancelalo desde el botón de abajo así otra persona puede usar el horario.' +
            leyenda(6),
          example: { body_text: [['Juan', 'Barbería Central', '18:40', 'Corte clásico', 'Martín Gómez', EJEMPLO_CONSULTA]] },
        },
        boton('Gestionar mi turno', `${origin}/reservar/gestionar?ref={{1}}`, true),
      ],
    },
    {
      name: 'cancelacion_turno_v5',
      language: 'es_AR',
      category: 'UTILITY',
      components: [
        {
          type: 'BODY',
          text:
            'Hola {{1}}, tu turno en {{2}} del {{3}} a las {{4}} hs quedó cancelado ❌\n\n' +
            '💈 *Barbero:* {{5}}\n\n' +
            'Cuando quieras, podés reservar uno nuevo desde el botón de abajo.' +
            leyenda(6),
          example: { body_text: [['Juan', 'Barbería Central', 'viernes, 2 de octubre', '18:40', 'Martín Gómez', EJEMPLO_CONSULTA]] },
        },
        boton('Reservar de nuevo', `${origin}/reservar`, false),
      ],
    },
    {
      name: 'aviso_espera_turno_v1',
      language: 'es_AR',
      category: 'UTILITY',
      components: [
        {
          type: 'BODY',
          text:
            'Hola {{1}}, te escribimos de {{2}}: tu turno de las {{3}} hs ya empezó y te estamos esperando ⏳\n\n' +
            'Si no vas a llegar, cancelalo desde el botón de abajo así otra persona puede usar el horario.' +
            leyenda(4),
          example: { body_text: [['Juan', 'Barbería Central', '18:40', EJEMPLO_CONSULTA]] },
        },
        boton('Gestionar mi turno', `${origin}/reservar/gestionar?ref={{1}}`, true),
      ],
    },
    {
      name: 'aviso_demora_turno_v1',
      language: 'es_AR',
      category: 'UTILITY',
      components: [
        {
          type: 'BODY',
          text:
            'Hola {{1}}, en {{2}} tuvimos un imprevisto y tu turno de las {{3}} hs puede demorarse unos minutos. Gracias por la paciencia 🙏\n\n' +
            'Si preferís no esperar, podés cancelarlo desde el botón de abajo.' +
            leyenda(4),
          example: { body_text: [['Juan', 'Barbería Central', '18:40', EJEMPLO_CONSULTA]] },
        },
        boton('Gestionar mi turno', `${origin}/reservar/gestionar?ref={{1}}`, true),
      ],
    },
  ]
}
