'use client'

import { deleteScheduleExtra, type ScheduleExtra } from '@/lib/supabase/appointments'
import { confirmDialog, errorDialog } from '@/lib/confirm-dialog'

function fechaCorta(iso: string): string {
  const [, m, d] = iso.split('-')
  const dia = new Date(`${iso}T12:00:00`).toLocaleDateString('es-AR', { weekday: 'short' })
  return `${dia} ${d}/${m}`
}

/**
 * Lista de los horarios extra (fechas en que un barbero toma turnos fuera de lo habitual). Con `date`
 * muestra los de ese día en adelante. Sin `onQuitado` es solo de lectura (agenda del barbero).
 */
export default function ExtrasResumen({
  extras,
  date,
  quien,
  onQuitado,
  abierto,
}: {
  extras: ScheduleExtra[]
  date?: string
  quien: (x: ScheduleExtra) => string
  onQuitado?: () => void
  abierto?: boolean
}) {
  const lista = date ? extras.filter((x) => x.extra_date >= date) : extras
  if (lista.length === 0) return null

  async function quitar(x: ScheduleExtra) {
    if (!(await confirmDialog({
      title: 'Quitar horario extra',
      message: `¿Quitar el horario extra de ${quien(x)} del ${fechaCorta(x.extra_date)} (${x.start_time.slice(0, 5)} a ${x.end_time.slice(0, 5)})? Deja de ofrecerse para reservar. Los turnos ya reservados en ese horario se mantienen.`,
      danger: true,
      confirmLabel: 'Quitar horario extra',
    }))) return
    try {
      await deleteScheduleExtra(x.id)
      onQuitado?.()
    } catch (e) {
      await errorDialog(e instanceof Error ? e.message : 'No se pudo quitar el horario extra')
    }
  }

  return (
    // Cerrado por defecto, como "Próximos bloqueos": no empuja la agenda hacia abajo.
    <details open={abierto} className="bg-[var(--bg2)] border border-emerald-500/30 rounded-xl px-4 py-3">
      <summary className="cursor-pointer text-xs text-amber-400 hover:text-amber-300">
        Horarios extra ({lista.length})
      </summary>
      <ul className="space-y-2 mt-2 max-h-80 overflow-y-auto">
        {lista.map((x) => (
          <li key={x.id} className="text-sm text-[var(--text)] flex flex-wrap items-center justify-between gap-2">
            <span>
              <span className="text-[var(--text-muted)]">{fechaCorta(x.extra_date)} · </span>
              <span className="font-semibold">{quien(x)}</span>
              <span className="text-[var(--text-muted)]"> toma turnos </span>
              <span className="font-semibold">{x.start_time.slice(0, 5)} a {x.end_time.slice(0, 5)}</span>
              {x.reason && <span className="text-[var(--text-muted)]"> · {x.reason}</span>}
            </span>
            {onQuitado && (
              <button
                type="button"
                onClick={() => void quitar(x)}
                className="text-xs px-2.5 py-1 rounded-lg border border-red-500/40 text-red-400 hover:bg-red-500/10"
              >
                Quitar
              </button>
            )}
          </li>
        ))}
      </ul>
    </details>
  )
}
