// ============================================================
// Registro de mensajes de WhatsApp enviados (SOLO servidor).
//
// Meta acepta el pedido de envío de forma síncrona, pero la entrega real (y
// los errores como "falta método de pago") llegan después por el webhook de
// estados. Para poder cruzar uno con otro, cada envío guarda el `wamid`
// que devolvió Meta junto con el turno al que pertenece. Ver migración 110.
//
// Es de mejor esfuerzo a propósito: si el registro falla, el mensaje ya
// salió y no hay nada que reintentar -- solo se pierde el seguimiento.
// ============================================================

import { randomUUID } from 'crypto'
import { serviceRoleClient } from '@/lib/api-admin'
import { WhatsAppError } from '@/lib/whatsapp'

export type WhatsAppKind = 'confirmacion' | 'recordatorio' | 'cancelacion' | 'difusion' | 'aviso_barbero'

export async function registerWhatsAppMessage(params: {
  wamid: string
  branchId: string
  appointmentId: string | null
  kind: WhatsAppKind
  recipient: string
}): Promise<void> {
  if (!params.wamid) return
  try {
    const { error } = await serviceRoleClient().rpc('register_whatsapp_message', {
      p_wamid: params.wamid,
      p_branch_id: params.branchId,
      p_appointment_id: params.appointmentId,
      p_kind: params.kind,
      p_recipient: params.recipient,
    })
    if (error) console.error('[whatsapp-log] no se pudo registrar el envío:', error.message)
  } catch (e) {
    console.error('[whatsapp-log] no se pudo registrar el envío:', e instanceof Error ? e.message : e)
  }
}

/**
 * Anota un envío que Meta RECHAZÓ en el momento (token vencido, plantilla pausada, número de envío
 * inválido, sin conexión). Esos pedidos no devuelven un `wamid`, así que sin esto no quedaría ninguna
 * fila en whatsapp_messages y el aviso del panel de inicio no se enteraría. Usa un `wamid` propio
 * ("local-...") y las mismas dos funciones de la base que el envío normal y el webhook, sin migración.
 * Es de mejor esfuerzo: nunca lanza.
 *
 * No incluye 'aviso_barbero': la base todavía no acepta ese tipo en whatsapp_messages.
 */
export async function registerWhatsAppFailure(params: {
  branchId: string
  appointmentId: string | null
  kind: Exclude<WhatsAppKind, 'aviso_barbero'>
  recipient: string
  error: unknown
}): Promise<void> {
  try {
    const wamid = `local-${randomUUID()}`
    const e = params.error
    const db = serviceRoleClient()
    const { error: regError } = await db.rpc('register_whatsapp_message', {
      p_wamid: wamid,
      p_branch_id: params.branchId,
      p_appointment_id: params.appointmentId,
      p_kind: params.kind,
      p_recipient: params.recipient,
    })
    if (regError) {
      console.error('[whatsapp-log] no se pudo registrar el envío rechazado:', regError.message)
      return
    }
    const { error: statusError } = await db.rpc('record_whatsapp_status', {
      p_wamid: wamid,
      p_status: 'failed',
      p_recipient: params.recipient,
      p_error_code: e instanceof WhatsAppError ? (e.code ?? e.status) : null,
      p_error_title: e instanceof WhatsAppError ? 'Meta rechazó el envío' : 'No se pudo conectar con Meta',
      p_error_detail: e instanceof WhatsAppError ? e.detail : e instanceof Error ? e.message : 'error desconocido',
    })
    if (statusError) console.error('[whatsapp-log] no se pudo marcar el envío como fallido:', statusError.message)
  } catch (err) {
    console.error('[whatsapp-log] no se pudo registrar el envío rechazado:', err instanceof Error ? err.message : err)
  }
}

export interface WhatsAppStatusUpdate {
  wamid: string
  status: string
  recipient: string | null
  errorCode: number | null
  errorTitle: string | null
  errorDetail: string | null
}

/** Vuelca un estado que informó Meta. Devuelve false si la base falló (el webhook responde 500 y Meta reintenta). */
export async function recordWhatsAppStatus(u: WhatsAppStatusUpdate): Promise<boolean> {
  const { error } = await serviceRoleClient().rpc('record_whatsapp_status', {
    p_wamid: u.wamid,
    p_status: u.status,
    p_recipient: u.recipient,
    p_error_code: u.errorCode,
    p_error_title: u.errorTitle,
    p_error_detail: u.errorDetail,
  })
  if (error) {
    console.error('[whatsapp-log] no se pudo registrar el estado:', error.message)
    return false
  }
  return true
}
