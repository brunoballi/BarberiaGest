'use client'

// ============================================================
// Aviso del panel del barbero: "no están saliendo las confirmaciones".
//
// Es solo para que le avise al dueño o al encargado: sin botones ni detalles.
// Se apaga solo cuando vuelve a salir un mensaje. Se vuelve a consultar cada
// 5 minutos y cuando el barbero vuelve a la pantalla.
// ============================================================

import { useCallback, useEffect, useState } from 'react'

const REFRESH_MS = 5 * 60 * 1000

export default function WhatsAppAviso() {
  const [down, setDown] = useState(false)

  const refresh = useCallback(() => {
    void fetch('/api/whatsapp/estado', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { down?: boolean } | null) => {
        // Sin respuesta (sin señal, sesión vencida) se deja como estaba.
        if (json) setDown(!!json.down)
      })
      .catch(() => {})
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

  if (!down) return null

  return (
    <div role="alert" className="flex items-start gap-2.5 px-4 py-3 border-b border-red-500/45 bg-red-500/15 text-sm text-red-300">
      <span aria-hidden="true" className="shrink-0 text-base leading-5">⚠</span>
      <span className="min-w-0">
        <strong className="text-red-200">No se están enviando los mensajes de confirmación a los clientes.</strong>{' '}
        Avisale al dueño o al encargado.
      </span>
    </div>
  )
}
