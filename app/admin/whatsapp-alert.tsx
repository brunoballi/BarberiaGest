'use client'

// ============================================================
// Aviso del panel de inicio: "los WhatsApp no están saliendo".
//
// Se muestra solo cuando hay un corte (ver lib/whatsapp-health.ts) y se apaga solo cuando vuelve a
// salir un mensaje. No es un cartel que se cierra: si el problema sigue, tiene que seguir a la vista.
// Se vuelve a consultar cada 5 minutos y cuando el administrador vuelve a la pestaña.
// ============================================================

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { getWhatsAppHealth } from '@/lib/supabase/whatsapp-status'
import { causaDelCorte, type WhatsAppHealth } from '@/lib/whatsapp-health'

const REFRESH_MS = 5 * 60 * 1000

function desdeCuando(iso: string | null): string {
  if (!iso) return ''
  return new Date(iso).toLocaleString('es-AR', {
    day: 'numeric',
    month: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: 'America/Argentina/Buenos_Aires',
  })
}

export default function WhatsAppAlert() {
  const [health, setHealth] = useState<WhatsAppHealth | null>(null)

  const refresh = useCallback(() => {
    void getWhatsAppHealth().then(setHealth)
  }, [])

  useEffect(() => {
    refresh()
    const id = setInterval(refresh, REFRESH_MS)
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [refresh])

  if (!health?.down) return null

  const causa = causaDelCorte(health.code, health.title)

  return (
    <div className="wa-alert" role="alert">
      <div className="wa-alert__msg">
        <span className="wa-alert__icon" aria-hidden="true">⚠</span>
        <span>
          <strong>Los WhatsApp a clientes no se están enviando.</strong> {causa.texto}{' '}
          <span className="wa-alert__meta">
            {health.failures} {health.failures === 1 ? 'mensaje fallido' : 'mensajes fallidos'} desde el {desdeCuando(health.since)} hs.
            El aviso se apaga solo cuando vuelva a salir uno bien.
          </span>
        </span>
      </div>
      <div className="wa-alert__actions">
        {causa.accion && (
          <a href={causa.accion.href} target="_blank" rel="noopener noreferrer" className="wa-alert__btn">
            {causa.accion.label}
          </a>
        )}
        <Link href="/admin/turnos" className="wa-alert__btn wa-alert__btn--ghost">
          Ver turnos afectados
        </Link>
      </div>
    </div>
  )
}
