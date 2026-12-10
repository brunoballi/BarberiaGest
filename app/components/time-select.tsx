/** Horas en punto y y media, de 00:00 a 23:30. */
const HORAS = Array.from({ length: 48 }, (_, i) =>
  `${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`
)

/**
 * Reemplaza a <input type="time"> en turnos cargados a mano y bloqueos: una hora como 14:20
 * deja corrida la agenda y le saca al turnero los dos horarios que toca.
 */
export default function TimeSelect({
  value,
  onChange,
  id,
  className,
}: {
  value: string
  onChange: (value: string) => void
  id?: string
  className?: string
}) {
  // Un turno o bloqueo cargado antes puede estar fuera de la grilla: se muestra
  // tal cual para no cambiarle la hora sin querer al editar otra cosa.
  const opciones = HORAS.includes(value) ? HORAS : [...HORAS, value].sort()

  return (
    <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className={className}>
      {opciones.map((h) => <option key={h} value={h}>{h}</option>)}
    </select>
  )
}
