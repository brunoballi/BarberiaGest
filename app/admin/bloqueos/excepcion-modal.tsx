'use client'

import { useState } from 'react'
import {
  createScheduleExceptionSeries,
  createScheduleExtra,
  type SeriesResult,
} from '@/lib/supabase/appointments'
import type { Profile } from '@/lib/supabase/database.types'
import { alertDialog, errorDialog } from '@/lib/confirm-dialog'

/** Texto para avisar que quedaron turnos reservados dentro de lo bloqueado (no se cancelan solos). */
export function avisoDeTurnos(r: SeriesResult): string | null {
  if (r.turnos.length === 0) return null
  const total = r.turnos.reduce((n, t) => n + t.cantidad, 0)
  const fechas = r.turnos.map((t) => `${t.fecha.split('-').reverse().join('/')} (${t.cantidad})`).join(', ')
  return `Atención: ${total === 1 ? 'hay 1 turno reservado' : `hay ${total} turnos reservados`} dentro de lo bloqueado y NO se ${total === 1 ? 'canceló' : 'cancelaron'}. Fechas: ${fechas}.`
}

type Tipo = 'bloqueo' | 'extra'

const inputCls =
  'w-full min-w-0 bg-[var(--bg3)] border border-[var(--border-mid)] text-[var(--text)] rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-amber-500'
const labelCls = 'block text-xs font-semibold uppercase tracking-widest text-[var(--text-muted)] mb-1'

/**
 * Excepción de agenda para fechas puntuales, sin tocar el horario semanal de los barberos ni el de la
 * sucursal: sacar horarios (un día, varios seguidos o cada semana) o habilitar un horario extra.
 */
export default function ExcepcionModal({
  branchId,
  barbers,
  defaultDate,
  defaultBarberId = '',
  onClose,
  onSaved,
}: {
  branchId: string
  barbers: Pick<Profile, 'id' | 'full_name'>[]
  defaultDate: string
  /** '' = todos. */
  defaultBarberId?: string
  onClose: () => void
  onSaved: () => void
}) {
  const [tipo, setTipo] = useState<Tipo>('bloqueo')
  const [barberId, setBarberId] = useState(defaultBarberId)
  const [fecha, setFecha] = useState(defaultDate)
  const [repetir, setRepetir] = useState<0 | 1 | 7>(0)
  const [hasta, setHasta] = useState(defaultDate)
  const [todoElDia, setTodoElDia] = useState(true)
  const [desde, setDesde] = useState('18:00')
  const [fin, setFin] = useState('21:00')
  const [cada, setCada] = useState('30')
  const [motivo, setMotivo] = useState('')
  const [guardando, setGuardando] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const esExtra = tipo === 'extra'
  const conHoras = esExtra || !todoElDia

  async function guardar(e: React.FormEvent) {
    e.preventDefault()
    if (conHoras && desde >= fin) { setErr('La hora de inicio tiene que ser antes que la de fin'); return }
    if (!esExtra && repetir !== 0 && hasta < fecha) { setErr('La fecha "hasta" no puede ser anterior a la primera'); return }
    setGuardando(true)
    setErr(null)
    try {
      if (esExtra) {
        await createScheduleExtra({
          branchId,
          date: fecha,
          startTime: desde,
          endTime: fin,
          barberId: barberId || null,
          slotMinutes: Number(cada),
          reason: motivo.trim() || null,
        })
      } else {
        const r = await createScheduleExceptionSeries({
          branchId,
          from: fecha,
          until: repetir === 0 ? fecha : hasta,
          everyDays: repetir === 7 ? 7 : 1,
          barberId: barberId || null,
          closedAllDay: todoElDia,
          startTime: todoElDia ? null : desde,
          endTime: todoElDia ? null : fin,
          reason: motivo.trim() || null,
        })
        const aviso = avisoDeTurnos(r)
        if (aviso) await alertDialog({ title: 'Horario bloqueado', message: aviso })
      }
      onSaved()
    } catch (er) {
      const msg = er instanceof Error ? er.message : 'No se pudo guardar la excepción'
      setErr(msg)
      void errorDialog(msg)
    } finally {
      setGuardando(false)
    }
  }

  return (
    // Sin cierre por clic afuera: hay un formulario cargado. Se sale con la X o con Cancelar.
    <div className="fixed inset-0 z-50 flex items-start sm:items-center justify-center bg-black/70 px-4 py-6 overflow-y-auto">
      <form onSubmit={guardar} className="bg-[var(--bg2)] border border-[var(--border-mid)] rounded-2xl w-full max-w-md p-6 space-y-4 my-auto">
        <div className="flex items-center justify-between">
          <h3 className="text-[var(--text)] font-bold text-base">Excepción de horario</h3>
          <button type="button" onClick={onClose} aria-label="Cerrar" className="text-lg leading-none text-[var(--text-muted)] hover:text-[var(--text)]">✕</button>
        </div>

        <div role="tablist" className="grid grid-cols-2 rounded-lg border border-[var(--border-mid)] p-1 gap-1">
          {([['bloqueo', 'Sacar horarios'], ['extra', 'Horario extra']] as const).map(([k, label]) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={tipo === k}
              onClick={() => { setTipo(k); setErr(null) }}
              className={`px-3 py-1.5 rounded-md text-sm font-semibold ${tipo === k ? 'bg-amber-500 text-zinc-950' : 'text-[var(--text-muted)] hover:text-[var(--text)]'}`}
            >
              {label}
            </button>
          ))}
        </div>
        <p className="text-xs text-[var(--text-muted)]">
          {esExtra
            ? 'Abre turnos en una fecha puntual fuera de lo habitual, aunque la sucursal esté cerrada a esa hora.'
            : 'Deja de tomar turnos en esas fechas.'}{' '}
          Los horarios habituales no cambian.
        </p>

        <div>
          <label className={labelCls} htmlFor="exc-quien">Aplica a</label>
          <select id="exc-quien" value={barberId} onChange={(e) => setBarberId(e.target.value)} className={inputCls}>
            <option value="">{esExtra ? 'Todos los barberos que toman turnos' : 'Toda la sucursal'}</option>
            {barbers.map((b) => <option key={b.id} value={b.id}>{b.full_name}</option>)}
          </select>
        </div>

        <div className="grid grid-cols-2 gap-3 [&>*]:min-w-0">
          <div>
            <label className={labelCls} htmlFor="exc-fecha">{!esExtra && repetir !== 0 ? 'Desde el día' : 'Fecha'}</label>
            <input id="exc-fecha" type="date" required value={fecha} onChange={(e) => setFecha(e.target.value)} className={inputCls} />
          </div>
          {!esExtra && (
            <div>
              <label className={labelCls} htmlFor="exc-repetir">Repetir</label>
              <select id="exc-repetir" value={repetir} onChange={(e) => setRepetir(Number(e.target.value) as 0 | 1 | 7)} className={inputCls}>
                <option value={0}>No se repite</option>
                <option value={1}>Todos los días</option>
                <option value={7}>Cada semana</option>
              </select>
            </div>
          )}
        </div>

        {!esExtra && repetir !== 0 && (
          <div>
            <label className={labelCls} htmlFor="exc-hasta">Hasta el día</label>
            <input id="exc-hasta" type="date" required min={fecha} value={hasta} onChange={(e) => setHasta(e.target.value)} className={inputCls} />
          </div>
        )}

        {!esExtra && (
          <label className="flex items-center gap-2 cursor-pointer select-none">
            <input type="checkbox" checked={todoElDia} onChange={(e) => setTodoElDia(e.target.checked)} className="w-4 h-4 accent-amber-500" />
            <span className="text-sm text-[var(--text)]">Todo el día</span>
          </label>
        )}

        {conHoras && (
          <div className="grid grid-cols-2 gap-3 [&>*]:min-w-0">
            <div>
              <label className={labelCls} htmlFor="exc-desde">Desde</label>
              <input id="exc-desde" type="time" required value={desde} onChange={(e) => setDesde(e.target.value)} className={inputCls} />
            </div>
            <div>
              <label className={labelCls} htmlFor="exc-fin">Hasta</label>
              <input id="exc-fin" type="time" required value={fin} onChange={(e) => setFin(e.target.value)} className={inputCls} />
            </div>
          </div>
        )}

        {esExtra && (
          <div>
            <label className={labelCls} htmlFor="exc-cada">Un turno cada (minutos)</label>
            <input id="exc-cada" type="number" required min={5} max={240} step={5} value={cada} onChange={(e) => setCada(e.target.value)} className={inputCls} />
          </div>
        )}

        <div>
          <label className={labelCls} htmlFor="exc-motivo">Motivo (opcional)</label>
          <input id="exc-motivo" type="text" maxLength={120} value={motivo} onChange={(e) => setMotivo(e.target.value)}
            placeholder={esExtra ? 'ej: víspera de feriado' : 'ej: vacaciones'} className={inputCls} />
        </div>

        {err && <p className="text-red-400 text-sm">{err}</p>}

        <div className="flex gap-2 pt-1">
          <button type="submit" disabled={guardando} className="flex-1 bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-zinc-950 font-bold px-4 py-2.5 rounded-lg text-sm">
            {guardando ? 'Guardando...' : esExtra ? 'Habilitar horario' : 'Sacar horarios'}
          </button>
          <button type="button" onClick={onClose} className="flex-1 border border-[var(--border-mid)] text-[var(--text)] hover:bg-[var(--bg3)] px-4 py-2.5 rounded-lg text-sm">
            Cancelar
          </button>
        </div>
      </form>
    </div>
  )
}
