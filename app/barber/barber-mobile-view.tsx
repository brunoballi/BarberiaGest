'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import { CurrencyInput } from '@/app/components/currency-input'
import { TextInput } from '@/app/components/text-input'
import {
  type Profile,
  type Transaction,
  type Week,
  type ServiceCatalog,
  type SettlementWithBarber,
  type PaymentMethod,
  type RegisterCutPayload,
  PAYMENT_METHOD_LABELS,
  SETTLEMENT_STATUS_LABELS,
} from '@/lib/supabase/database.types'
import {
  getCurrentProfile,
  getLinkedBarberProfile,
  handleMissingProfile,
  getOpenWeek,
  getWeeksByBranch,
  getBarberTransactionsForWeek,
  getBarberTransactionsByDateRange,
  getBarberSettlements,
  getBarberMaintenanceForWeek,
  type BarberMaintenanceStatus,
  getSettlementStatusForWeek,
  computeBenefitDiscount,
  findLifetimeMemberByDocument,
  registerCut,
  updateCut,
  getBarberClosedWeekIds,
  createAdvance,
  todayLocal,
  supabase,
} from '@/lib/supabase/supabase.client'
import { settlementCompensation, isBoxRentalSettlement } from '@/lib/settlement-model'
import { useServices, useActiveBenefits } from '@/lib/hooks/use-catalogs'
import {
  BARBER_NAV_GO_EVENT,
  setBarberNavState,
  resetBarberNavState,
  type BarberNavTarget,
} from '@/lib/barber-nav-store'
import BarberAgendaView from './barber-agenda-view'
import { linkAppointmentTransaction, type BarberAgendaAppointment } from '@/lib/supabase/appointments'
import { canUseTurnero } from '@/lib/turnero-access'
import { FlowyReviewBarberPrompt } from '@/app/components/flowy-review-barber-prompt'
import './barber.css'

// ─── Utilidades ───────────────────────────────────────────────────────────
function formatARS(amount: number): string {
  return new Intl.NumberFormat('es-AR', {
    style: 'currency',
    currency: 'ARS',
    maximumFractionDigits: 0,
  }).format(amount)
}

function formatDate(dateStr: string): string {
  return new Date(dateStr + 'T12:00:00').toLocaleDateString('es-AR', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  })
}

/** 'YYYY-MM' → 'Agosto 2026' */
function formatMonthLabel(ym: string): string {
  const [y, m] = ym.split('-').map(Number)
  const lbl = new Date(y, m - 1, 1).toLocaleDateString('es-AR', { month: 'long', year: 'numeric' })
  return lbl.charAt(0).toUpperCase() + lbl.slice(1)
}

/** 'Sem. 3 (18/08–24/08)' */
function formatWeekOption(w: Week): string {
  const dm = (d: string) =>
    new Date(d + 'T12:00:00').toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit' })
  return `Sem. ${w.week_number} (${dm(w.start_date)}–${dm(w.end_date)})`
}

// ─── Íconos inline SVG ────────────────────────────────────────────────────
const IconScissors = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} className="w-6 h-6">
    <circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/>
    <line x1="20" y1="4" x2="8.12" y2="15.88"/>
    <line x1="14.47" y1="14.48" x2="20" y2="20"/>
    <line x1="8.12" y1="8.12" x2="12" y2="12"/>
  </svg>
)
const IconCash = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} className="w-7 h-7">
    <rect x="2" y="6" width="20" height="12" rx="2"/>
    <circle cx="12" cy="12" r="3"/>
    <path d="M6 12h.01M18 12h.01"/>
  </svg>
)
const IconTransfer = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} className="w-7 h-7">
    <path d="M8 7h12M8 12h12M8 17h12M4 7h.01M4 12h.01M4 17h.01"/>
  </svg>
)
const IconCard = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} className="w-7 h-7">
    <rect x="2" y="5" width="20" height="14" rx="2"/>
    <line x1="2" y1="10" x2="22" y2="10"/>
    <line x1="6" y1="15" x2="10" y2="15"/>
  </svg>
)
const IconAdvance = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} className="w-7 h-7">
    <path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>
  </svg>
)
const IconCheck = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} className="w-8 h-8">
    <polyline points="20 6 9 17 4 12"/>
  </svg>
)
const IconBack = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-5 h-5">
    <polyline points="15 18 9 12 15 6"/>
  </svg>
)
const IconLogout = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} className="w-5 h-5">
    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
    <polyline points="16 17 21 12 16 7"/>
    <line x1="21" y1="12" x2="9" y2="12"/>
  </svg>
)

type ServiceOption = { id?: string; name: string; base_price: number; is_active: boolean }

const DEFAULT_SERVICES: ServiceOption[] = [
  { name: 'Corte', base_price: 15000, is_active: true },
  { name: 'Barba', base_price: 8000, is_active: true },
  { name: 'Combo', base_price: 20000, is_active: true },
  { name: 'Degradé', base_price: 18000, is_active: true },
  { name: 'Cejas', base_price: 5000, is_active: true },
  { name: 'Otro', base_price: 0, is_active: true },
]

type View = 'home' | 'register' | 'success' | 'settlements' | 'maintenance' | 'agenda'

// ─────────────────────────────────────────────────────────────────────────
// COMPONENTE PRINCIPAL
// ─────────────────────────────────────────────────────────────────────────
export default function BarberMobileView() {
  const [view, setView] = useState<View>('home')
  // `profile` es el barbero cuya vista se muestra. `account` es la cuenta que inició sesión: es otra
  // cuando un admin entra a su vista de barbero (dos cuentas de la misma sucursal).
  const [profile, setProfile] = useState<Profile | null>(null)
  const [account, setAccount] = useState<Profile | null>(null)
  const [week, setWeek] = useState<Week | null>(null)
  const [weekClosed, setWeekClosed] = useState(false) // liquidación confirmed/paid → semana cerrada para este barbero
  const [transactions, setTransactions] = useState<Transaction[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  // Servicios desde React Query (cache 10 min, compartido). Fallback a defaults.
  const servicesQuery = useServices(profile?.branch_id)
  const activeServices = (servicesQuery.data ?? []).filter((s) => s.is_active)
  const services: ServiceOption[] = activeServices.length > 0 ? activeServices : DEFAULT_SERVICES
  // Agenda del turnero (en prueba): solo para el usuario desarrollador. Servicios reservables y con duración.
  const turneroOn = canUseTurnero(account?.id)
  const bookableServices = activeServices.filter((s) => s.is_bookable && s.duration_min != null)
  const [settlements, setSettlements] = useState<SettlementWithBarber[]>([])
  const [settlementsLoaded, setSettlementsLoaded] = useState(false)
  const [settlementsLoading, setSettlementsLoading] = useState(false)
  // Mantenimiento: tareas que el admin le asignó al barbero. Arranca en la semana
  // en curso, pero se puede filtrar por mes/semana igual que Liquidaciones: la
  // liquidación de una semana se cierra cuando esa semana ya terminó, así que el
  // barbero necesita poder mirar el cumplimiento de semanas anteriores.
  const [maintenance, setMaintenance] = useState<BarberMaintenanceStatus | null>(null)
  const [maintenanceLoading, setMaintenanceLoading] = useState(false)
  const [maintWeeks, setMaintWeeks] = useState<Week[]>([])
  const [maintFilterMonth, setMaintFilterMonth] = useState<string>('')
  const [maintFilterWeek, setMaintFilterWeek] = useState<string>('')
  const [settlFilterStatus, setSettlFilterStatus] = useState('')
  // Filtros de liquidaciones: por defecto el mes actual. Semana opcional dentro del mes.
  const [settlFilterMonth, setSettlFilterMonth] = useState<string>(() => todayLocal().slice(0, 7))
  const [settlFilterWeek, setSettlFilterWeek] = useState<string>('')
  const [settlPage, setSettlPage] = useState(1)
  const SETTL_PAGE_SIZE = 6
  // Meses del calendario de la sucursal (los arma el admin); pueblan el filtro de mes
  // aunque ese mes todavía no tenga liquidaciones.
  const [branchMonths, setBranchMonths] = useState<string[]>([])
  const [expandedSettlement, setExpandedSettlement] = useState<string | null>(null)
  const [selectedService, setSelectedService] = useState<string>('')
  const [customAmount, setCustomAmount] = useState<string>('')
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [lastRegistered, setLastRegistered] = useState<Transaction | null>(null)
  const [clientName, setClientName] = useState<string>('')
  const [clientSurname, setClientSurname] = useState<string>('')
  const [discountAmount, setDiscountAmount] = useState<string>('')
  const [discountReason, setDiscountReason] = useState<string>('')
  const benefitsQuery = useActiveBenefits(profile?.branch_id)
  const benefits = benefitsQuery.data ?? []
  const [benefitId, setBenefitId] = useState<string>('')
  // DNI del socio vitalicio: lo exigen los beneficios con requires_member_document.
  const [memberDocument, setMemberDocument] = useState<string>('')
  const [observations, setObservations] = useState<string>('')
  const [splitPayment, setSplitPayment] = useState(false)
  const [cashPart, setCashPart] = useState<string>('')
  const [transferPart, setTransferPart] = useState<string>('')
  const [formSubmitError, setFormSubmitError] = useState<string | null>(null)

  // Día seleccionado en la grilla de la semana (default: hoy)
  const [selectedDay, setSelectedDay] = useState<string>('')  // YYYY-MM-DD
  // Días expandidos en la vista de rango (cortes filtrados)
  const [expandedDates, setExpandedDates] = useState<Set<string>>(new Set())

  // Filtro avanzado por rango (opcional)
  const [showRangeFilter, setShowRangeFilter] = useState(false)
  const [filterFrom, setFilterFrom] = useState<string>('')  // YYYY-MM-DD
  const [filterTo, setFilterTo]     = useState<string>('')  // YYYY-MM-DD
  const [filteredTxs, setFilteredTxs] = useState<Transaction[] | null>(null)
  const [filterLoading, setFilterLoading] = useState(false)
  const [filterMode, setFilterMode] = useState<'week' | 'range'>('week')

  // Advance request
  const [showAdvanceModal, setShowAdvanceModal] = useState(false)
  const [advanceAmount, setAdvanceAmount] = useState('')
  const [advanceReason, setAdvanceReason] = useState('')
  const [advanceSubmitting, setAdvanceSubmitting] = useState(false)
  const [advanceError, setAdvanceError] = useState<string | null>(null)
  const [advanceDone, setAdvanceDone] = useState(false)

  // Edit transaction — reusa el formulario completo del alta (view 'register').
  // editingTx != null ⇒ el form está en modo edición (vs alta).
  // Precarga del corte desde un turno atendido: al guardar se vincula con linkAppointmentTransaction.
  const [precargaAppointmentId, setPrecargaAppointmentId] = useState<string | null>(null)
  const [editingTx, setEditingTx] = useState<Transaction | null>(null)
  // week_ids liquidados (confirmed/paid) dentro del filtro por rango → bloquean edición.
  const [closedWeekIds, setClosedWeekIds] = useState<Set<string>>(new Set())

  // Popup de opinión para Flowi: se ofrece hasta que el barbero la haga una
  // vez, o mientras no esté "posponida" (snoozed_until en el futuro).
  const [showFlowyReviewPrompt, setShowFlowyReviewPrompt] = useState(false)

  const loadData = useCallback(async () => {
    try {
      setLoading(true)
      setError(null)

      const yo = await getCurrentProfile()
      if (!yo) { setError(await handleMissingProfile()); return }
      const p = yo.role === 'admin' && !yo.is_barber ? (await getLinkedBarberProfile()) ?? yo : yo
      setAccount(yo)
      setProfile(p)

      // El popup de opinión a Flowi queda apagado para los barberos: las reseñas las dejan
      // los administradores. Para reactivarlo, ver hasBarberFlowyReview / getFlowyReviewSnooze.

      // Servicios y beneficios ahora vienen de React Query (useServices/useActiveBenefits).
      const w = await getOpenWeek(p.branch_id)
      if (!w) { setError('No hay semana abierta. Contactá al admin.'); return }
      setWeek(w)

      const [txs, settlStatus] = await Promise.all([
        getBarberTransactionsForWeek(p.id, w.id),
        getSettlementStatusForWeek(w.id, p.id),
      ])
      setTransactions(txs)
      setWeekClosed(settlStatus === 'confirmed' || settlStatus === 'paid')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error inesperado')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { loadData() }, [loadData])

  // Realtime: si el admin agrega/edita/borra un corte del barbero, o confirma su
  // liquidación, la vista se actualiza al instante (sin recargar).
  useEffect(() => {
    if (!profile || !week) return
    const bid = profile.id
    const wid = week.id
    const channel = supabase
      .channel(`barber-${bid}-week-${wid}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'transactions', filter: `barber_id=eq.${bid}` }, async () => {
        const txs = await getBarberTransactionsForWeek(bid, wid)
        setTransactions(txs)
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'settlements', filter: `barber_id=eq.${bid}` }, async () => {
        const st = await getSettlementStatusForWeek(wid, bid)
        setWeekClosed(st === 'confirmed' || st === 'paid')
      })
      .subscribe()
    return () => { supabase.removeChannel(channel) }
  }, [profile, week])

  async function goToSettlements() {
    // Al entrar siempre arrancamos en el mes actual, sin filtros de semana/estado.
    setSettlFilterMonth(todayLocal().slice(0, 7))
    setSettlFilterWeek('')
    setSettlFilterStatus('')
    setSettlPage(1)
    setView('settlements')
    if (settlementsLoaded || !profile) return
    setSettlementsLoading(true)
    try {
      const [data, weeks] = await Promise.all([
        getBarberSettlements(profile.id),
        getWeeksByBranch(profile.branch_id),
      ])
      setSettlements(data)
      setBranchMonths([...new Set(weeks.map((w) => w.start_date.slice(0, 7)))])
      setSettlementsLoaded(true)
    } catch {
      // silently ignore — list will be empty
    } finally {
      setSettlementsLoading(false)
    }
  }

  /** Trae el checklist de una semana puntual (la elegida en el filtro). */
  const loadMaintenance = useCallback(async (weekId: string) => {
    if (!profile) return
    setMaintenanceLoading(true)
    try {
      setMaintenance(await getBarberMaintenanceForWeek(profile.branch_id, weekId, profile.id))
    } catch {
      setMaintenance(null)
    } finally {
      setMaintenanceLoading(false)
    }
  }, [profile])

  async function goToMaintenance() {
    setView('maintenance')
    if (!profile || !week) return
    // Al entrar siempre se muestra la semana en curso.
    setMaintFilterMonth(week.start_date.slice(0, 7))
    setMaintFilterWeek(week.id)
    loadMaintenance(week.id)

    if (maintWeeks.length > 0) return
    try {
      const ws = await getWeeksByBranch(profile.branch_id)
      // Solo semanas ya empezadas: el calendario de la sucursal está armado con
      // años de anticipación y las semanas futuras no tienen nada que mostrar.
      const today = todayLocal()
      setMaintWeeks(ws.filter((w) => w.start_date <= today))
    } catch {
      // Sin el listado, el filtro queda con la semana en curso únicamente.
    }
  }

  /** Cambia la semana del checklist y trae su cumplimiento. */
  function selectMaintWeek(weekId: string) {
    if (!weekId || weekId === maintFilterWeek) return
    setMaintFilterWeek(weekId)
    loadMaintenance(weekId)
  }

  const today = todayLocal()

  // ── Barbero nuevo: el "tuya" se calcula POR DÍA (esquema "2 cortes clásicos"),
  // no por corte. Necesitamos el precio del corte clásico elegido para el barbero.
  const isNewBarberPct = profile?.compensation_type === 'percentage' && !!profile?.is_new_barber
  const classicPrice = isNewBarberPct && profile?.classic_service_id
    ? services.find((s) => s.id === profile.classic_service_id)?.base_price ?? null
    : null
  const basicoDia = classicPrice != null ? 2 * classicPrice : null      // 2 cortes clásicos
  const dobleDia  = basicoDia != null ? 2 * basicoDia : null             // el doble
  const cRate     = profile?.commission_rate ?? 0.5

  // Tramo de un DÍA (por su facturado): 0 / lo facturado / básico / % convencional.
  function dayTierShare(dayNeto: number): number {
    if (basicoDia == null || dobleDia == null) return 0
    if (dayNeto <= 0) return 0
    if (dayNeto <= basicoDia) return dayNeto
    if (dayNeto <= dobleDia) return basicoDia
    return Math.round(dayNeto * cRate * 100) / 100
  }
  // ¿Ese día trabajó por comisión (superó el doble)? Solo ahí tiene sentido
  // mostrar el "tuya" por corte (el %); si no, el valor es del día completo.
  function dayIsCommission(dayNeto: number): boolean {
    return dobleDia != null && dayNeto > dobleDia
  }
  // "Tuya" de un conjunto de cortes: convencional (suma de barber_share) o, para
  // barbero nuevo, la suma de los tramos por día.
  function tuyaOf(txs: Transaction[]): number {
    if (basicoDia == null) return txs.reduce((s, t) => s + t.barber_share, 0)
    const byDay: Record<string, number> = {}
    txs.forEach((t) => { byDay[t.transaction_date] = (byDay[t.transaction_date] || 0) + t.amount })
    return Object.values(byDay).reduce((s, neto) => s + dayTierShare(neto), 0)
  }

  const todayTxs = transactions.filter((t) => t.transaction_date === today)
  const todayTotal = todayTxs.reduce((s, t) => s + t.amount, 0)
  const todayBarber = tuyaOf(todayTxs)

  // ── Días de la semana según el rango real start_date → end_date ───────────
  // Las semanas son lunes-domingo (7 días). Derivamos la cantidad de días del
  // rango y etiquetamos por el día real de la semana. Mejora 2: los barberos
  // solo cargan mar-sáb; dom/lun se grisan salvo que el admin los habilite.
  const DAY_LABELS_BY_DOW = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb']
  const weekDays: { date: string; label: string; dayNum: number; isToday: boolean; dow: number }[] = (() => {
    if (!week) return []
    const [sy, sm, sd] = week.start_date.split('-').map(Number)
    const [ey, em, ed] = week.end_date.split('-').map(Number)
    const startDt = new Date(sy, sm - 1, sd)
    const endDt   = new Date(ey, em - 1, ed)
    const count = Math.round((endDt.getTime() - startDt.getTime()) / 86400000) + 1
    return Array.from({ length: Math.max(1, count) }, (_, i) => {
      const date = new Date(sy, sm - 1, sd + i)
      const dateStr = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
      return {
        date: dateStr,
        label: DAY_LABELS_BY_DOW[date.getDay()],
        dayNum: date.getDate(),
        isToday: dateStr === today,
        dow: date.getDay(),
      }
    })
  })()

  // ── Mejora 2: los barberos solo cargan martes(2)–sábado(6).
  // Domingo(0) y lunes(1) quedan bloqueados (grisados), salvo que el admin
  // habilite ese día puntual (week.barber_extra_days). El admin no tiene este límite.
  const BARBER_BLOCKED_DOWS = new Set([0, 1])
  const extraEnabledDays = new Set(week?.barber_extra_days ?? [])
  function isBarberAllowedDay(dateStr: string): boolean {
    const [y, m, d] = dateStr.split('-').map(Number)
    const dow = new Date(y, m - 1, d).getDay()
    return !BARBER_BLOCKED_DOWS.has(dow) || extraEnabledDays.has(dateStr)
  }
  const todayAllowedForBarber = isBarberAllowedDay(today)

  // Asegurar selectedDay inicial = hoy (o el primer día de la semana si hoy no cae)
  useEffect(() => {
    if (!selectedDay && weekDays.length > 0) {
      const todayInWeek = weekDays.find((d) => d.isToday)
      setSelectedDay(todayInWeek ? todayInWeek.date : weekDays[0].date)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [week?.id])

  // Transacciones agrupadas por día (de la semana actual)
  const txsByDay: Record<string, Transaction[]> = transactions.reduce<Record<string, Transaction[]>>((acc, t) => {
    (acc[t.transaction_date] ||= []).push(t)
    return acc
  }, {})

  // Cortes del día seleccionado
  const dayTxs = txsByDay[selectedDay] ?? []
  const dayTotal = dayTxs.reduce((s, t) => s + t.amount, 0)
  const dayBarber = tuyaOf(dayTxs)
  const weekTotal = transactions.reduce((s, t) => s + t.amount, 0)
  const weekBarber = tuyaOf(transactions)
  const weekCuts = transactions.length

  const selectedServiceData = services.find((s) => s.name === selectedService)
  const resolvedAmount = customAmount
    ? parseFloat(customAmount)
    : selectedServiceData?.base_price ?? 0

  // Box_rental: alquiler de box DIARIO. Los primeros $box_rental_amount de cortes
  // de cada día saldan el alquiler (van a la barbería); lo que exceda es del barbero.
  // Las transferencias se reflejan hacia el barbero (el alquiler se concilia en la
  // liquidación), así que no pedimos datos para transferencia a Valhalla.
  const isBoxRental = profile?.compensation_type === 'box_rental'
  const dailyRent = profile?.box_rental_amount ?? 0
  const commissionRate = profile?.commission_rate ?? 0.5
  const receivesTransfers = isBoxRental ? true : (profile?.receives_transfers ?? true)
  // Los barberos de alquiler de box NO piden adelantos (su circuito es el alquiler diario).
  const advancesAllowed = !isBoxRental && (profile?.advance_enabled ?? false)
  // Aplicar descuento al amount efectivo (lo que paga el cliente)
  const discountNum = parseFloat(discountAmount) || 0
  const effectiveAmount = Math.max(0, resolvedAmount - discountNum)
  const selectedBenefit = benefits.find((b) => b.id === benefitId)

  // Acumulado del día del corte (registro = hoy; edición = fecha original), excluyendo
  // el corte que se está editando. Sirve para saber cuánto de este corte salda alquiler.
  const cutDate = editingTx ? editingTx.transaction_date : today
  const accumulatedForCutDate = transactions
    .filter((t) => t.transaction_date === cutDate && t.id !== editingTx?.id)
    .reduce((s, t) => s + t.amount, 0)
  const rentRemaining = Math.max(0, dailyRent - accumulatedForCutDate)
  // Parte de ESTE corte que va a la barbería (alquiler) y parte que queda para el barbero.
  const boxToShop = isBoxRental ? Math.min(effectiveAmount, rentRemaining) : 0
  const boxToBarber = Math.max(0, effectiveAmount - boxToShop)

  // Mejora 1: al elegir un beneficio, pre-rellenar descuento y motivo.
  // El descuento solo baja el monto neto; la comisión sigue siendo el %
  // convencional sobre ese neto (nadie "absorbe" una parte aparte).
  useEffect(() => {
    if (!benefitId) return
    const b = benefits.find((x) => x.id === benefitId)
    if (!b) return
    const dsc = computeBenefitDiscount(b, resolvedAmount)
    setDiscountAmount(dsc > 0 ? String(dsc) : '')
    setDiscountReason(b.name)
  }, [benefitId, resolvedAmount, benefits])

  // Recalcular partes mixtas cuando cambia effectiveAmount
  useEffect(() => {
    // En modo edición NO auto-balanceamos: respetamos el split original del corte.
    // (Si el barbero cambia el monto, ajusta el split a mano; la validación de la
    // suma lo obliga antes de guardar.)
    if (!splitPayment || editingTx) return
    if (effectiveAmount === 0) { setCashPart('0'); setTransferPart('0'); return }
    const half = Math.round(effectiveAmount / 2)
    setCashPart(String(half))
    setTransferPart(String(effectiveAmount - half))
  }, [effectiveAmount, splitPayment, editingTx])

  // Beneficio VIP: en comisión %, el monto ya descontado va 100% al barbero.
  const isVipFullToBarber =
    !!selectedBenefit?.full_amount_to_barber && profile?.compensation_type === 'percentage'

  // Comisión = % sobre el monto facturado (ya con el descuento aplicado).
  // Box_rental: la "parte del barbero" es lo que excede el alquiler diario.
  const previewBarberShare = isBoxRental
    ? Math.max(0, Math.round(boxToBarber))
    : isVipFullToBarber
    ? Math.max(0, Math.round(effectiveAmount))
    : Math.max(0, Math.round(effectiveAmount * commissionRate))
  // Transferencia → barbero ya tiene su parte; efectivo → queda en caja
  const previewAlreadyCollected = paymentMethod === 'transfer' ? previewBarberShare : 0

  // Mejora 1: si el barbero NO recibe transferencias, las transferencias van a la
  // cuenta de Valhalla. En ese caso pedimos nombre + apellido del cliente para que
  // el dueño pueda verificar contra el home banking.
  const transferGoesToValhalla =
    !receivesTransfers &&
    (splitPayment ? (parseFloat(transferPart) || 0) > 0 : paymentMethod === 'transfer')

  async function handleSubmit() {
    setFormSubmitError(null)
    if (!profile || !week) return

    // Guards solo de alta (no aplican al editar un corte ya existente)
    if (!editingTx) {
      if (weekClosed) { setFormSubmitError('Tu semana está cerrada (liquidación confirmada). Contactá al admin.'); return }
      if (!todayAllowedForBarber) { setFormSubmitError('Hoy no se cargan cortes (domingo/lunes). Pedile al admin que habilite el día.'); return }
    }
    if (!selectedService) { setFormSubmitError('Seleccioná un servicio antes de continuar'); return }
    if (discountNum > resolvedAmount) { setFormSubmitError('El descuento no puede superar el precio del servicio'); return }
    if (resolvedAmount <= 0)          { setFormSubmitError('Ingresá un monto válido'); return }
    if (transferGoesToValhalla && (!clientName.trim() || !clientSurname.trim())) {
      setFormSubmitError('Para transferencias a la barbería ingresá nombre y apellido del cliente'); return
    }

    let paymentMethodFinal: PaymentMethod
    let cashAmt = 0
    let transferAmt = 0

    if (effectiveAmount === 0) {
      // Descuento 100%: no hay dinero que cobrar
      paymentMethodFinal = 'cash'
      cashAmt = 0; transferAmt = 0
    } else if (splitPayment) {
      const cashNum  = parseFloat(cashPart)  || 0
      const transNum = parseFloat(transferPart) || 0
      if (cashNum <= 0 && transNum <= 0) { setFormSubmitError('Ingresá los montos de cada medio de pago'); return }
      if (Math.abs(cashNum + transNum - effectiveAmount) > 1) {
        setFormSubmitError(`La suma (${formatARS(cashNum + transNum)}) debe ser igual al total (${formatARS(effectiveAmount)})`)
        return
      }
      paymentMethodFinal = 'mixed'
      cashAmt   = cashNum
      transferAmt = transNum
    } else {
      if (!paymentMethod) { setFormSubmitError('Seleccioná un método de pago'); return }
      paymentMethodFinal = paymentMethod
      cashAmt     = paymentMethod === 'cash'     ? effectiveAmount : 0
      transferAmt = paymentMethod === 'transfer' ? effectiveAmount : 0
    }

    // Protección cambio de día a medianoche (solo al dar de alta; el corte editado
    // conserva su fecha original)
    if (!editingTx) {
      const nowDate = todayLocal()
      if (nowDate !== today) { setFormSubmitError('El día cambió. Recargá la app para continuar.'); return }
    }

    // Combinar discount reason + observaciones en un solo campo
    const parts = [discountReason.trim(), observations.trim()].filter(Boolean)
    const discountReasonFinal = parts.length ? parts.join(' | ') : null

    try {
      setSubmitting(true)

      // Beneficio de socio vitalicio: el DNI tiene que estar en la lista.
      // Si no está, NO se guarda el corte (misma regla que en el alta del admin).
      let lifetimeMemberId: string | null = null
      if (selectedBenefit?.requires_member_document) {
        const keepExisting =
          !!editingTx &&
          editingTx.benefit_id === selectedBenefit.id &&
          !!editingTx.lifetime_member_id &&
          !memberDocument.trim()
        if (keepExisting) {
          // Edición de un corte que ya tenía socio validado: se conserva.
          lifetimeMemberId = editingTx.lifetime_member_id
        } else {
          if (!memberDocument.trim()) {
            setFormSubmitError('Ingresá el DNI de la persona')
            return
          }
          const member = await findLifetimeMemberByDocument(memberDocument, selectedBenefit.member_list_id)
          if (!member) {
            setFormSubmitError('El DNI no está habilitado para este beneficio. Por favor, comunicate con el administrador.')
            return
          }
          lifetimeMemberId = member.id
        }
      }

      const payload: RegisterCutPayload = {
        service_id:       selectedServiceData?.id ?? null,
        amount:           effectiveAmount,
        payment_method:   paymentMethodFinal,
        transaction_date: editingTx ? editingTx.transaction_date : today,
        cash_amount:      cashAmt,
        transfer_amount:  transferAmt,
        card_amount:      0,
        client_name:      clientName.trim() || null,
        client_surname:   transferGoesToValhalla ? (clientSurname.trim() || null) : null,
        discount_amount:  discountNum > 0 ? discountNum : 0,
        discount_reason:  discountReasonFinal,
        benefit_id:       benefitId || null,
        benefit_full_amount_to_barber: isVipFullToBarber,
        lifetime_member_id: lifetimeMemberId,
      }
      if (editingTx) {
        const updated = await updateCut(editingTx.id, payload, profile)
        if (isBoxRental) {
          // Editar corre el umbral del día → el split de TODOS los cortes del día pudo
          // cambiar. Refrescamos la semana completa (y el rango si está activo) en paralelo.
          const refreshRange = !!(filteredTxs && filterFrom && filterTo)
          const [txs, rangeData] = await Promise.all([
            getBarberTransactionsForWeek(profile.id, week.id),
            refreshRange ? getBarberTransactionsByDateRange(profile.id, filterFrom, filterTo) : Promise.resolve(null),
          ])
          setTransactions(txs)
          if (rangeData) setFilteredTxs(rangeData)
        } else {
          // Reflejar el cambio en ambas listas (semana actual y filtro por rango)
          setTransactions((prev) => prev.map((t) => t.id === updated.id ? updated : t))
          setFilteredTxs((prev) => prev ? prev.map((t) => t.id === updated.id ? updated : t) : prev)
        }
        setEditingTx(null)
        setView('home')
      } else {
        const tx = await registerCut(payload, profile, week.id, account?.id)
        setLastRegistered(tx)
        setTransactions((prev) => [tx, ...prev])
        if (precargaAppointmentId) {
          // Si el vínculo falla no se pierde el corte, solo el vínculo informativo con el turno.
          try {
            await linkAppointmentTransaction(precargaAppointmentId, tx.id)
          } catch (linkErr) {
            console.warn('[precarga] no se pudo vincular el turno al corte', linkErr)
          }
          setPrecargaAppointmentId(null)
        }
        setView('success')
      }
    } catch (e) {
      setFormSubmitError(e instanceof Error ? e.message : editingTx ? 'Error al guardar' : 'Error al registrar')
    } finally {
      setSubmitting(false)
    }
  }

  // Aplicar filtro de fechas (carga del servidor)
  async function applyDateFilter() {
    if (!profile || !filterFrom || !filterTo) return
    if (filterFrom > filterTo) {
      setError('La fecha "desde" no puede ser mayor que "hasta"')
      return
    }
    try {
      setFilterLoading(true)
      // Transacciones del rango y semanas liquidadas del barbero en paralelo
      // (el Set solo se consulta con .has(week_id), así que traer TODAS las
      // liquidadas del barbero es equivalente y evita el viaje encadenado).
      const [data, closed] = await Promise.all([
        getBarberTransactionsByDateRange(profile.id, filterFrom, filterTo),
        getBarberClosedWeekIds(profile.id),
      ])
      setFilteredTxs(data)
      setFilterMode('range')
      setClosedWeekIds(new Set(closed))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error al filtrar')
    } finally {
      setFilterLoading(false)
    }
  }

  function resetFilter() {
    setFilteredTxs(null)
    setFilterFrom('')
    setFilterTo('')
    setFilterMode('week')
    setShowRangeFilter(false)
  }

  async function handleRequestAdvance() {
    if (!profile) return
    if (isBoxRental) { setAdvanceError('Los barberos de alquiler de box no piden adelantos.'); return }
    if (!profile.advance_enabled) { setAdvanceError('No tenés adelantos habilitados. Contactá al admin.'); return }
    const amount = parseFloat(advanceAmount)
    if (!amount || amount <= 0) { setAdvanceError('Ingresá un monto válido'); return }
    if (profile.advance_limit > 0 && amount > profile.advance_limit) {
      setAdvanceError(`El máximo que podés solicitar es ${formatARS(profile.advance_limit)}`)
      return
    }
    setAdvanceSubmitting(true)
    setAdvanceError(null)
    try {
      await createAdvance({
        barber_id: profile.id,
        branch_id: profile.branch_id,
        week_id: null,
        amount,
        advance_date: todayLocal(),
        reason: advanceReason.trim() || null,
        registered_by: account?.id ?? profile.id,
      })
      setAdvanceDone(true)
      setAdvanceAmount('')
      setAdvanceReason('')
    } catch (e) {
      setAdvanceError(e instanceof Error ? e.message : 'Error al enviar')
    } finally {
      setAdvanceSubmitting(false)
    }
  }

  function closeAdvanceModal() {
    setShowAdvanceModal(false)
    setAdvanceDone(false)
    setAdvanceAmount('')
    setAdvanceReason('')
    setAdvanceError(null)
  }

  // Un corte está bloqueado para edición si su semana ya fue liquidada
  // (confirmed/paid). La semana actual usa weekClosed; las semanas del filtro por
  // rango usan el set closedWeekIds calculado al filtrar.
  function isTxLocked(tx: Transaction): boolean {
    if (week && tx.week_id === week.id) return weekClosed
    return closedWeekIds.has(tx.week_id)
  }

  // Abre el formulario COMPLETO del alta en modo edición, pre-cargado con el corte.
  function openEditFull(tx: Transaction) {
    if (isTxLocked(tx)) return
    const svc = services.find((s) => s.id === tx.service_id)
    setEditingTx(tx)
    setSelectedService(svc?.name ?? '')
    // El form trabaja con subtotal (resolvedAmount); amount guardado ya tiene el
    // descuento aplicado, así que reconstruimos subtotal = amount + descuento.
    setCustomAmount(String(tx.amount + (tx.discount_amount || 0)))
    setDiscountAmount(tx.discount_amount > 0 ? String(tx.discount_amount) : '')
    setBenefitId(tx.benefit_id ?? '')
    setMemberDocument('')
    setClientName(tx.client_name ?? '')
    setClientSurname(tx.client_surname ?? '')
    // discount_reason guardado = "[beneficio] | [observaciones]". Recuperamos solo
    // las observaciones (el beneficio se re-deriva del benefit_id seleccionado).
    const reason = tx.discount_reason ?? ''
    if (tx.benefit_id) {
      const parts = reason.split(' | ')
      setObservations(parts.length > 1 ? parts.slice(1).join(' | ') : '')
    } else {
      setObservations(reason)
    }
    if (tx.payment_method === 'mixed') {
      setSplitPayment(true)
      setCashPart(String(tx.cash_amount || 0))
      setTransferPart(String(tx.transfer_amount || 0))
      setPaymentMethod(null)
    } else {
      setSplitPayment(false)
      setPaymentMethod(tx.payment_method)
      setCashPart('')
      setTransferPart('')
    }
    setFormSubmitError(null)
    setView('register')
  }

  function clearFormFields() {
    setSelectedService('')
    setCustomAmount('')
    setPaymentMethod(null)
    setSplitPayment(false)
    setCashPart('')
    setTransferPart('')
    setObservations('')
    setBenefitId('')
    setMemberDocument('')
    setClientName('')
    setClientSurname('')
    setDiscountAmount('')
    setDiscountReason('')
    setEditingTx(null)
    setPrecargaAppointmentId(null)
    setFormSubmitError(null)
  }

  function resetForm() {
    clearFormFields()
    setLastRegistered(null)
    setView('home')
  }

  // Precarga del corte desde la agenda: abre el formulario de siempre, precargado; el barbero confirma.
  function handlePrecarga(appt: BarberAgendaAppointment) {
    if (weekClosed) return
    clearFormFields()
    const primary = appt.services[0]
    const matched = services.find((s) => s.id === primary?.service_id)
    setSelectedService(matched?.name ?? primary?.name ?? '')
    setCustomAmount(String(Math.round(appt.total_price)))
    const [first, ...rest] = appt.client_name.trim().split(/s+/)
    setClientName(first ?? '')
    setClientSurname(rest.join(' '))
    setObservations(`Turno ${appt.reference}`)
    setPrecargaAppointmentId(appt.id)
    setView('register')
  }

  function goToRegister() {
    if (weekClosed) return
    clearFormFields()
    setView('register')
  }

  // Menú lateral (components/barber-nav, en el layout): se le publica qué vista está abierta y qué
  // secciones tiene habilitadas este barbero, y se atienden sus pedidos de ir a una sección.
  useEffect(() => {
    setBarberNavState({
      view,
      name: profile?.full_name ?? '',
      turnero: turneroOn,
      advances: advancesAllowed,
      isAdmin: account?.role === 'admin',
    })
  }, [view, profile?.full_name, account?.role, turneroOn, advancesAllowed])
  useEffect(() => resetBarberNavState, [])

  const navGoRef = useRef<(target: BarberNavTarget) => void>(() => {})
  useEffect(() => {
    // Sin lista de dependencias a propósito: cada render deja la versión actual de las funciones.
    navGoRef.current = (target) => {
      switch (target) {
        case 'home': setEditingTx(null); setView('home'); break
        case 'register': goToRegister(); break
        case 'settlements': void goToSettlements(); break
        case 'maintenance': void goToMaintenance(); break
        case 'agenda': setView('agenda'); break
        // "Pedir adelanto" se pide desde el inicio, que es donde vive su ventana.
        case 'advance': setView('home'); setShowAdvanceModal(true); setAdvanceDone(false); break
      }
    }
  })
  useEffect(() => {
    const onGo = (e: Event) => navGoRef.current((e as CustomEvent<{ target: BarberNavTarget }>).detail.target)
    window.addEventListener(BARBER_NAV_GO_EVENT, onGo)
    return () => window.removeEventListener(BARBER_NAV_GO_EVENT, onGo)
  }, [])

  if (loading) {
    return (
      <div className="valhalla-app flex items-center justify-center min-h-screen">
        <div className="text-center space-y-3">
          <div className="loader mx-auto" />
          <p className="text-zinc-400 text-sm tracking-widest uppercase">Cargando</p>
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <div className="valhalla-app flex items-center justify-center min-h-screen px-6">
        <div className="text-center space-y-4">
          <p className="text-red-400 text-base">{error}</p>
          <button onClick={loadData} className="btn-primary w-full">Reintentar</button>
        </div>
      </div>
    )
  }

  // ── ADVANCE REQUEST MODAL ────────────────────────────────────────────────
  const advanceModal = showAdvanceModal && (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 px-4 py-6 overflow-y-auto" onClick={closeAdvanceModal}>
      <div className="bg-zinc-900 border border-zinc-700 rounded-2xl w-full max-w-lg p-6 space-y-6 animate-fadein max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between">
          <h2 className="text-white font-bold text-base">Pedir adelanto</h2>
          <button onClick={closeAdvanceModal} className="icon-btn"><span className="text-lg leading-none">✕</span></button>
        </div>

        {advanceDone ? (
          <div className="text-center py-6 space-y-3">
            <div className="text-4xl">✓</div>
            <p className="text-emerald-400 font-semibold">¡Solicitud enviada!</p>
            <p className="text-zinc-400 text-sm">El admin va a ver tu pedido en el módulo de adelantos.</p>
            <button onClick={closeAdvanceModal} className="btn-primary w-full mt-2">Cerrar</button>
          </div>
        ) : (
          <div className="flex flex-col gap-6">
            <div>
              <p className="section-label mb-2.5">Monto solicitado</p>
              <div className="amount-input-wrapper">
                <span className="amount-prefix">$</span>
                <CurrencyInput
                  placeholder="0,00"
                  value={advanceAmount}
                  onChange={setAdvanceAmount}
                  className="amount-input"
                  autoFocus
                />
              </div>
              {profile?.advance_limit != null && profile.advance_limit > 0 && (
                <p className="text-xs text-zinc-500 mt-2">Máximo permitido: {formatARS(profile.advance_limit)}</p>
              )}
            </div>

            <div>
              <p className="section-label mb-2.5">Motivo <span className="text-zinc-600 font-normal normal-case">(opcional)</span></p>
              <TextInput
                placeholder="ej: gastos personales"
                value={advanceReason}
                onChange={setAdvanceReason}
                className="reason-input"
              />
            </div>

            {advanceError && <p className="text-red-400 text-sm">{advanceError}</p>}

            <button
              onClick={handleRequestAdvance}
              disabled={advanceSubmitting || !advanceAmount}
              className="btn-primary w-full disabled:opacity-40"
            >
              {advanceSubmitting ? 'Enviando...' : 'Enviar solicitud'}
            </button>
          </div>
        )}
      </div>
    </div>
  )

  // ── SUCCESS ──────────────────────────────────────────────────────────────
  if (view === 'success' && lastRegistered) {
    return (
      <div className="valhalla-app animate-fadein flex flex-col items-center justify-center min-h-screen px-6 text-center">
        <div className="success-circle mb-8">
          <IconCheck />
        </div>
        <h2 className="text-2xl font-bold text-white mb-1">¡Registrado!</h2>
        <p className="text-zinc-400 text-sm mb-8">
          {selectedService} — {formatARS(lastRegistered.amount)}
        </p>

        <div className="card w-full mb-8 space-y-3">
          <div className="flex justify-between text-sm">
            <span className="text-zinc-400">Total corte</span>
            <span className="text-white font-semibold">{formatARS(lastRegistered.amount)}</span>
          </div>
          <div className="flex justify-between text-sm">
            <span className="text-zinc-400">Tu parte</span>
            <span className="text-amber-400 font-bold">{formatARS(lastRegistered.barber_share)}</span>
          </div>
          <div className="divider" />
          <div className="flex justify-between text-sm">
            <span className="text-zinc-400">Método</span>
            <span className="text-white">{PAYMENT_METHOD_LABELS[lastRegistered.payment_method]}</span>
          </div>
          {lastRegistered.barber_already_collected > 0 && (
            <div className="flex justify-between text-sm">
              <span className="text-zinc-400">
                {lastRegistered.payment_method === 'cash' ? 'Te lo quedás en efectivo' : 'Ya en tu cuenta'}
              </span>
              <span className="text-emerald-400">{formatARS(lastRegistered.barber_already_collected)}</span>
            </div>
          )}
        </div>

        <button onClick={goToRegister} className="btn-primary w-full mb-3">
          Registrar otro
        </button>
        <button onClick={resetForm} className="btn-ghost w-full">
          Volver al inicio
        </button>
      </div>
    )
  }

  // ── REGISTER ─────────────────────────────────────────────────────────────
  if (view === 'register') {
    const cashNum    = parseFloat(cashPart)    || 0
    const transferNum = parseFloat(transferPart) || 0
    const splitValid = effectiveAmount === 0
      ? true
      : splitPayment
        ? cashNum + transferNum > 0 && Math.abs(cashNum + transferNum - effectiveAmount) <= 1
        : !!paymentMethod
    const isValid = !!selectedService && effectiveAmount >= 0 && !!selectedService && splitValid
    return (
      <>
      {advanceModal}
      <div className="valhalla-app animate-fadein min-h-screen flex flex-col">
        <header className="flex items-center gap-3 px-5 pt-safe pt-6 pb-4">
          <button onClick={() => { setEditingTx(null); setView('home') }} className="icon-btn">
            <IconBack />
          </button>
          <h1 className="text-lg font-bold text-white">{editingTx ? 'Editar corte' : 'Registrar corte'}</h1>
        </header>

        <div className="flex-1 overflow-y-auto px-5 pb-10 space-y-6">
          <section>
            <label className="section-label">¿Qué hiciste?</label>
            <div className="grid grid-cols-3 gap-2">
              {services.map((svc) => (
                <button
                  key={svc.name}
                  onClick={() => {
                    setSelectedService(svc.name)
                    if (svc.base_price > 0) setCustomAmount('')
                  }}
                  className={`service-chip ${selectedService === svc.name ? 'service-chip--active' : ''}`}
                >
                  {svc.name}
                  {svc.base_price > 0 && (
                    <span className="block text-xs opacity-60 mt-0.5">
                      {formatARS(svc.base_price)}
                    </span>
                  )}
                </button>
              ))}
            </div>
          </section>

          <section>
            <label className="section-label">Monto cobrado</label>
            <div className="amount-input-wrapper">
              <span className="amount-prefix">$</span>
              <input
                type="text"
                readOnly
                tabIndex={-1}
                aria-readonly="true"
                value={Math.round(effectiveAmount).toLocaleString('es-AR')}
                className="amount-input"
                style={{ opacity: 0.6, cursor: 'not-allowed' }}
              />
            </div>
            {effectiveAmount > 0 && !isBoxRental && (
              <div className="preview-row mt-3">
                <span className="text-zinc-400 text-sm">Tu parte ({Math.round(commissionRate * 100)}%)</span>
                <span className="text-amber-400 font-bold text-lg">{formatARS(previewBarberShare)}</span>
              </div>
            )}

            {/* ── Box_rental: progreso del alquiler diario + reparto de este corte ── */}
            {isBoxRental && dailyRent > 0 && (
              <div className="box-rent-panel mt-3">
                <div className="box-rent-panel__row">
                  <span>Alquiler del día</span>
                  <span className="box-rent-panel__rent">{formatARS(dailyRent)}</span>
                </div>
                <div className="box-rent-panel__row box-rent-panel__row--muted">
                  <span>Ya saldado con cortes previos</span>
                  <span>{formatARS(Math.min(accumulatedForCutDate, dailyRent))}</span>
                </div>
                {effectiveAmount > 0 && (
                  <>
                    <div className="box-rent-panel__divider" />
                    {boxToShop > 0 && (
                      <div className="box-rent-panel__row">
                        <span>De este corte → barbería (alquiler)</span>
                        <span className="box-rent-panel__shop">{formatARS(boxToShop)}</span>
                      </div>
                    )}
                    <div className="box-rent-panel__row">
                      <span>De este corte → tuyo</span>
                      <span className="box-rent-panel__mine">{formatARS(previewBarberShare)}</span>
                    </div>
                    {rentRemaining > effectiveAmount && (
                      <p className="box-rent-panel__hint">
                        Todavía falta saldar {formatARS(rentRemaining - effectiveAmount)} del alquiler de hoy.
                      </p>
                    )}
                  </>
                )}
              </div>
            )}
          </section>

          {/* ── Nombre del cliente (opcional, salvo transferencia a Valhalla) ── */}
          <section>
            <label className="section-label">
              {transferGoesToValhalla ? 'Cliente (obligatorio)' : 'Cliente (opcional)'}
            </label>
            <TextInput
              placeholder="Nombre del cliente"
              value={clientName}
              onChange={setClientName}
              className="client-name-input"
              maxLength={60}
            />
            {transferGoesToValhalla && (
              <>
                <TextInput
                  placeholder="Apellido del cliente (obligatorio)"
                  value={clientSurname}
                  onChange={setClientSurname}
                  className="client-name-input"
                  style={{ marginTop: 8 }}
                  maxLength={60}
                />
                <p className="text-xs text-amber-400" style={{ marginTop: 6 }}>
                  Esta transferencia va a la cuenta de Valhalla. Cargá nombre y apellido para poder verificarla en el home banking.
                </p>
              </>
            )}
          </section>

          {/* ── Beneficio (opcional) — Mejora 1 ── */}
          {benefits.length > 0 && (
            <section>
              <label className="section-label">Beneficio (opcional)</label>
              <select
                value={benefitId}
                onChange={(e) => {
                  const id = e.target.value
                  setBenefitId(id)
                  setMemberDocument('')
                  if (!id) { setDiscountAmount(''); setDiscountReason('') }
                }}
                className="client-name-input"
              >
                <option value="">— sin beneficio —</option>
                {benefits.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name} ({b.discount_type === 'percentage' ? `${b.discount_value}%` : formatARS(b.discount_value)})
                  </option>
                ))}
              </select>
              {/* Beneficio con lista: DNI obligatorio, se valida contra la lista del beneficio al guardar */}
              {selectedBenefit?.requires_member_document && (
                <div style={{ marginTop: 10 }}>
                  <label className="section-label">Número de documento *</label>
                  <TextInput
                    className="client-name-input"
                    value={memberDocument}
                    onChange={setMemberDocument}
                    placeholder={
                      editingTx?.lifetime_member_id && editingTx.benefit_id === selectedBenefit.id
                        ? 'Ya validado — dejalo vacío para conservarlo'
                        : 'DNI sin puntos'
                    }
                    inputMode="numeric"
                    allowNumbers
                    maxLength={12}
                  />
                  <p className="text-xs text-zinc-500" style={{ marginTop: 6 }}>
                    Se valida contra la lista de personas habilitadas de este beneficio al guardar.
                  </p>
                </div>
              )}
              {selectedBenefit && discountNum > 0 && (
                <p className="discount-hint" style={{ color: '#34d399' }}>
                  Ahorra {formatARS(discountNum)} con &quot;{selectedBenefit.name}&quot;
                </p>
              )}
            </section>
          )}

          {/* ── Descuento (solo lectura — se aplica vía Beneficio) ── */}
          <section>
            <label className="section-label">Descuento</label>
            <div className="amount-input-wrapper">
              <span className="amount-prefix">$</span>
              <input
                type="text"
                readOnly
                tabIndex={-1}
                aria-readonly="true"
                value={Math.round(discountNum).toLocaleString('es-AR')}
                className="amount-input"
                style={{ opacity: 0.6, cursor: 'not-allowed' }}
              />
            </div>
            {discountNum > 0 && resolvedAmount > 0 && (
              <p className="discount-hint">
                Subtotal {formatARS(resolvedAmount)} − descuento {formatARS(discountNum)} = <strong>{formatARS(effectiveAmount)}</strong>
              </p>
            )}
          </section>

          {/* ── Observaciones (opcional) ── */}
          <section>
            <label className="section-label">Observaciones <span className="text-zinc-600 font-normal normal-case">(opcional)</span></label>
            <TextInput
              placeholder="Detalle adicional del servicio..."
              value={observations}
              onChange={setObservations}
              className="client-name-input"
              maxLength={120}
            />
          </section>

          <section>
            <label className="section-label">Método de pago</label>

            {/* Chips cash / transfer (modo simple) */}
            {!splitPayment && (
              <div className="grid grid-cols-2 gap-2">
                {([
                  { method: 'cash' as PaymentMethod, label: 'Efectivo', Icon: IconCash },
                  { method: 'transfer' as PaymentMethod, label: 'Transf.', Icon: IconTransfer },
                ] as const).map(({ method, label, Icon }) => (
                  <button
                    key={method}
                    onClick={() => setPaymentMethod(method)}
                    className={`payment-chip ${paymentMethod === method ? 'payment-chip--active' : ''}`}
                  >
                    <Icon />
                    <span className="text-xs mt-1">{label}</span>
                    {!isBoxRental && paymentMethod === method && method !== 'cash' && resolvedAmount > 0 && (
                      <span className="text-xs text-emerald-400 mt-0.5">Ya en tu cuenta</span>
                    )}
                  </button>
                ))}
              </div>
            )}

            {/* Toggle pago mixto */}
            <label className="flex items-center gap-2 mt-3 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={splitPayment}
                onChange={(e) => {
                  setSplitPayment(e.target.checked)
                  if (e.target.checked) {
                    setPaymentMethod(null)
                    if (effectiveAmount > 0) {
                      const half = Math.round(effectiveAmount / 2)
                      setCashPart(String(half))
                      setTransferPart(String(effectiveAmount - half))
                    }
                  } else {
                    setCashPart('')
                    setTransferPart('')
                  }
                }}
                className="w-4 h-4 accent-amber-500"
              />
              <span className="text-sm text-zinc-400">Pago mixto (efectivo + transferencia)</span>
            </label>

            {/* Campos split */}
            {splitPayment && (
              <div className="grid grid-cols-2 gap-2 mt-3">
                <div>
                  <p className="text-xs text-zinc-500 mb-1">Efectivo</p>
                  <div className="amount-input-wrapper amount-input-wrapper--split">
                    <span className="amount-prefix amount-prefix--split">$</span>
                    <CurrencyInput
                      placeholder="0"
                      value={cashPart}
                      onChange={(v) => {
                        setCashPart(v)
                        const rest = effectiveAmount - (parseFloat(v) || 0)
                        if (rest >= 0) setTransferPart(String(Math.round(rest)))
                      }}
                      className="amount-input amount-input--split"
                    />
                  </div>
                </div>
                <div>
                  <p className="text-xs text-zinc-500 mb-1">Transferencia</p>
                  <div className="amount-input-wrapper amount-input-wrapper--split">
                    <span className="amount-prefix amount-prefix--split">$</span>
                    <CurrencyInput
                      placeholder="0"
                      value={transferPart}
                      onChange={(v) => {
                        setTransferPart(v)
                        const rest = effectiveAmount - (parseFloat(v) || 0)
                        if (rest >= 0) setCashPart(String(Math.round(rest)))
                      }}
                      className="amount-input amount-input--split"
                    />
                  </div>
                </div>
                {(cashNum + transferNum) > 0 && (
                  <p className={`col-span-2 text-xs text-right ${Math.abs(cashNum + transferNum - effectiveAmount) <= 1 ? 'text-emerald-400' : 'text-red-400'}`}>
                    Suma: {formatARS(cashNum + transferNum)} · Total: {formatARS(effectiveAmount)}
                  </p>
                )}
              </div>
            )}
          </section>

          {isValid && (
            <div className="card space-y-2 animate-fadein">
              <p className="text-xs text-zinc-500 uppercase tracking-widest mb-3">Resumen</p>
              <div className="flex justify-between text-sm">
                <span className="text-zinc-400">Servicio</span>
                <span className="text-white">{selectedService}</span>
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-zinc-400">Total</span>
                <span className="text-white">{formatARS(effectiveAmount)}</span>
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-zinc-400">Método</span>
                <span className="text-white">
                  {splitPayment ? `Mixto: ${formatARS(cashNum)} ef + ${formatARS(transferNum)} transf` : PAYMENT_METHOD_LABELS[paymentMethod!]}
                </span>
              </div>
              {isBoxRental && boxToShop > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-zinc-400">A la barbería (alquiler)</span>
                  <span className="text-sky-400 font-semibold">{formatARS(boxToShop)}</span>
                </div>
              )}
              <div className="divider" />
              <div className="flex justify-between">
                <span className="text-zinc-400 text-sm">Tu parte</span>
                <span className="text-amber-400 font-bold text-lg">{formatARS(previewBarberShare)}</span>
              </div>
              {!isBoxRental && !splitPayment && paymentMethod === 'transfer' && (
                <p className="text-xs text-emerald-400 text-right">Ya depositado en tu cuenta</p>
              )}
              {!isBoxRental && splitPayment && transferNum > 0 && (
                <p className="text-xs text-emerald-400 text-right">{formatARS(transferNum)} ya en tu cuenta</p>
              )}
            </div>
          )}
        </div>

        <div className="px-5 pb-safe pb-8 pt-4 border-t border-zinc-800">
          {formSubmitError && (
            <p className="text-red-400 text-sm mb-3 text-center">{formSubmitError}</p>
          )}
          <button
            onClick={handleSubmit}
            disabled={submitting}
            className="btn-primary w-full text-lg py-5 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {submitting ? (editingTx ? 'Guardando...' : 'Registrando...') : (editingTx ? 'Guardar cambios' : 'Confirmar corte')}
          </button>
        </div>
      </div>
      </>
    )
  }

  // ── SETTLEMENTS ──────────────────────────────────────────────────────────
  if (view === 'agenda' && turneroOn && profile) {
    return (
      <BarberAgendaView
        services={bookableServices}
        branchId={profile.branch_id}
        barber={{ id: profile.id, full_name: profile.full_name, avatar_url: profile.avatar_url }}
        accountId={account?.id ?? profile.id}
        locked={false}
        onBack={() => setView('home')}
        onPrecarga={handlePrecarga}
      />
    )
  }

  if (view === 'maintenance') {
    const pct = maintenance && maintenance.total > 0
      ? Math.round((maintenance.done / maintenance.total) * 100)
      : 0

    // ── Opciones del filtro. maintWeeks son las semanas ya empezadas de la
    // sucursal; la semana en curso se suma siempre, tanto si el listado todavía
    // no cargó como si getOpenWeek devolvió una semana futura (pasa cuando la
    // sucursal no tiene abierta la semana de hoy): si no, el selector arrancaría
    // apuntando a una semana que no está entre sus opciones. ──
    const maintWeekPool = week && !maintWeeks.some((w) => w.id === week.id)
      ? [week, ...maintWeeks]
      : maintWeeks
    const maintMonthOptions = [...new Set(maintWeekPool.map((w) => w.start_date.slice(0, 7)))]
      .sort((a, b) => b.localeCompare(a))
    const maintWeekOptions = maintWeekPool
      .filter((w) => w.start_date.slice(0, 7) === maintFilterMonth)
      .sort((a, b) => b.start_date.localeCompare(a.start_date))
    const selectedMaintWeek = maintWeekPool.find((w) => w.id === maintFilterWeek) ?? null
    const isCurrentMaintWeek = !!week && maintFilterWeek === week.id

    // Al cambiar de mes se salta a la semana más reciente de ese mes.
    function changeMaintMonth(ym: string) {
      setMaintFilterMonth(ym)
      const first = maintWeekPool
        .filter((w) => w.start_date.slice(0, 7) === ym)
        .sort((a, b) => b.start_date.localeCompare(a.start_date))[0]
      if (first) selectMaintWeek(first.id)
    }

    return (
      <div className="valhalla-app animate-fadein min-h-screen flex flex-col">
        <header className="flex items-center gap-3 px-5 pt-safe pt-6 pb-4">
          <button onClick={() => setView('home')} className="icon-btn"><IconBack /></button>
          <div className="min-w-0">
            <h1 className="text-lg font-bold text-white leading-tight">Mantenimiento</h1>
            {selectedMaintWeek && (
              <p className="text-xs text-zinc-500 truncate">
                {formatWeekOption(selectedMaintWeek)}
                {isCurrentMaintWeek ? ' · en curso' : ''}
              </p>
            )}
          </div>
        </header>

        {/* Filtros mes + semana (mismo patrón que Mis liquidaciones) */}
        <div className="px-5 pb-3 grid grid-cols-2 gap-2">
          <select
            value={maintFilterMonth}
            onChange={(e) => changeMaintMonth(e.target.value)}
            className="settl-select"
            aria-label="Filtrar mantenimiento por mes"
          >
            {maintMonthOptions.map((ym) => (
              <option key={ym} value={ym}>{formatMonthLabel(ym)}</option>
            ))}
          </select>
          <select
            value={maintFilterWeek}
            onChange={(e) => selectMaintWeek(e.target.value)}
            className="settl-select"
            disabled={maintWeekOptions.length === 0}
            aria-label="Filtrar mantenimiento por semana"
          >
            {maintWeekOptions.map((w) => (
              <option key={w.id} value={w.id}>
                {formatWeekOption(w)}{w.id === week?.id ? ' · en curso' : ''}
              </option>
            ))}
          </select>
        </div>

        <div className="flex-1 overflow-y-auto px-5 pb-8">
          {maintenanceLoading ? (
            <p className="text-zinc-500 text-sm text-center py-10">Cargando tus tareas...</p>
          ) : !maintenance || !maintenance.sheetExists ? (
            <div className="bg-zinc-900 border border-zinc-800 rounded-xl px-5 py-8 text-center">
              <p className="text-zinc-400 text-sm">
                No hay planilla de mantenimiento para esta semana.
              </p>
              <p className="text-zinc-600 text-xs mt-2">
                Cuando el administrador la cargue, vas a ver acá las tareas que te tocan.
              </p>
            </div>
          ) : maintenance.total === 0 ? (
            <div className="bg-zinc-900 border border-zinc-800 rounded-xl px-5 py-8 text-center">
              <p className="text-zinc-400 text-sm">Esta semana no tenés tareas asignadas.</p>
            </div>
          ) : (
            <>
              <div className="bg-zinc-900 border border-zinc-800 rounded-xl p-4 mb-4">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-semibold uppercase tracking-widest text-zinc-500">
                    {isCurrentMaintWeek ? 'Tu semana' : 'Cumplimiento'}
                  </span>
                  <span className={`text-sm font-bold ${maintenance.allDone ? 'text-emerald-400' : 'text-amber-400'}`}>
                    {maintenance.done} de {maintenance.total}
                  </span>
                </div>
                <div className="h-2 rounded-full bg-zinc-800 overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all ${maintenance.allDone ? 'bg-emerald-500' : 'bg-amber-500'}`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
                {!maintenance.allDone && (
                  <p className="text-zinc-500 text-xs mt-2">
                    Las marca el administrador a medida que verifica las tareas.
                  </p>
                )}
              </div>

              <div className="bg-zinc-900 border border-zinc-800 rounded-xl divide-y divide-zinc-800">
                {maintenance.items.map((it) => (
                  <div key={it.id} className="px-4 py-3 flex items-center gap-3">
                    <span className="text-zinc-600 text-sm w-5 text-right flex-shrink-0">{it.item_number}.</span>
                    <span className={`flex-1 text-sm ${it.done ? 'text-zinc-500 line-through' : 'text-zinc-200'}`}>
                      {it.description}
                    </span>
                    <span className={`flex-shrink-0 text-xs font-bold px-2.5 py-1 rounded-lg border ${
                      it.done
                        ? 'bg-emerald-500/15 border-emerald-600 text-emerald-400'
                        : 'bg-zinc-800 border-zinc-700 text-zinc-500'
                    }`}>
                      {it.done ? 'SÍ' : 'NO'}
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    )
  }

  if (view === 'settlements') {
    const STATUS_FILTERS = [
      { value: '', label: 'Todas' },
      { value: 'draft', label: 'Borrador' },
      { value: 'confirmed', label: 'Confirmado' },
      { value: 'paid', label: 'Pagado' },
    ]
    const STATUS_CFG: Record<string, { label: string; color: string; dot: string }> = {
      draft:     { label: 'Borrador',   color: 'text-zinc-400',    dot: 'bg-zinc-600' },
      confirmed: { label: 'Confirmado', color: 'text-amber-400',   dot: 'bg-amber-500' },
      paid:      { label: 'Pagado',     color: 'text-emerald-400', dot: 'bg-emerald-500' },
    }
    // ── Opciones de mes: salen del calendario de semanas que arma el admin
    // (branchMonths), más los meses con liquidaciones y el mes actual por las dudas.
    // Así el barbero puede elegir un mes aunque todavía no tenga liquidaciones. ──
    const monthsSet = new Set<string>(branchMonths)
    settlements.forEach((s) => monthsSet.add(s.week.start_date.slice(0, 7)))
    monthsSet.add(todayLocal().slice(0, 7))
    const monthOptions = [...monthsSet].sort((a, b) => b.localeCompare(a))
    const monthLabel = (ym: string) => {
      const [y, m] = ym.split('-').map(Number)
      const lbl = new Date(y, m - 1, 1).toLocaleDateString('es-AR', { month: 'long', year: 'numeric' })
      return lbl.charAt(0).toUpperCase() + lbl.slice(1)
    }

    // ── Liquidaciones del mes elegido (también pueblan el filtro de semana) ──
    const monthSettlements = settlements
      .filter((s) => s.week.start_date.slice(0, 7) === settlFilterMonth)
      .sort((a, b) => b.week.start_date.localeCompare(a.week.start_date))
    const weekLabel = (s: SettlementWithBarber) =>
      `Sem. ${s.week.week_number} (${new Date(s.week.start_date + 'T12:00:00').toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit' })}–${new Date(s.week.end_date + 'T12:00:00').toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit' })})`

    // ── Filtrado final: mes → semana → estado ──
    const filtered = monthSettlements.filter((s) =>
      (!settlFilterWeek || s.week_id === settlFilterWeek) &&
      (!settlFilterStatus || s.status === settlFilterStatus)
    )

    // ── Totalizador del mes (acumula TODAS las semanas del filtro, no solo la página) ──
    const totalGross   = filtered.reduce((sum, s) => sum + s.gross_amount, 0)
    const totalCuts    = filtered.reduce((sum, s) => sum + s.total_cuts, 0)
    // Box_rental: el barbero cobra durante la semana; su "resultado" es lo que se
    // llevó tras el alquiler (total_earned), no el neto a recibir (que tiende a 0).
    // Sale de las liquidaciones del filtro, no del perfil de hoy: si el barbero
    // cambió de modelo, un mes viejo se etiquetaría mal. Mes con esquemas
    // mezclados → cae en la etiqueta genérica "Total ganado".
    const isBoxRentalBarber = filtered.length > 0 && filtered.every(isBoxRentalSettlement)
    const totalEarnedMonth  = filtered.reduce((sum, s) => sum + s.total_earned, 0)

    // ── Paginación ──
    const pageCount = Math.max(1, Math.ceil(filtered.length / SETTL_PAGE_SIZE))
    const page = Math.min(settlPage, pageCount)
    const pageItems = filtered.slice((page - 1) * SETTL_PAGE_SIZE, page * SETTL_PAGE_SIZE)

    return (
      <div className="valhalla-app animate-fadein min-h-screen flex flex-col">
        <header className="flex items-center gap-3 px-5 pt-safe pt-6 pb-4">
          <button onClick={() => setView('home')} className="icon-btn"><IconBack /></button>
          <h1 className="text-lg font-bold text-white">Mis liquidaciones</h1>
        </header>

        {/* Filtros mes + semana */}
        <div className="px-5 pb-3 grid grid-cols-2 gap-2">
          <select
            value={settlFilterMonth}
            onChange={(e) => { setSettlFilterMonth(e.target.value); setSettlFilterWeek(''); setSettlPage(1) }}
            className="settl-select"
            aria-label="Filtrar por mes"
          >
            {monthOptions.map((ym) => (
              <option key={ym} value={ym}>{monthLabel(ym)}</option>
            ))}
          </select>
          <select
            value={settlFilterWeek}
            onChange={(e) => { setSettlFilterWeek(e.target.value); setSettlPage(1) }}
            className="settl-select"
            disabled={monthSettlements.length === 0}
            aria-label="Filtrar por semana"
          >
            <option value="">Todas las semanas</option>
            {monthSettlements.map((s) => (
              <option key={s.week_id} value={s.week_id}>{weekLabel(s)}</option>
            ))}
          </select>
        </div>

        {/* Filtro de estado + contador */}
        <div className="px-5 pb-3 flex items-center gap-2 overflow-x-auto">
          {STATUS_FILTERS.map((f) => (
            <button
              key={f.value}
              onClick={() => { setSettlFilterStatus(f.value); setSettlPage(1) }}
              className={`px-3 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap transition-colors flex-shrink-0 ${
                settlFilterStatus === f.value
                  ? 'bg-amber-500 text-zinc-950'
                  : 'bg-zinc-800 border border-zinc-700 text-zinc-400 hover:text-white'
              }`}
            >
              {f.label}
            </button>
          ))}
          <span className="text-xs text-zinc-600 ml-auto whitespace-nowrap flex-shrink-0">
            {filtered.length} semana{filtered.length !== 1 ? 's' : ''}
          </span>
        </div>

        <div className="flex-1 overflow-y-auto px-5 pb-10 space-y-1.5">
          {settlementsLoading ? (
            <div className="flex items-center justify-center py-16"><div className="loader" /></div>
          ) : filtered.length === 0 ? (
            <div className="card text-center py-10">
              <p className="text-zinc-500 text-sm">
                {settlements.length === 0
                  ? 'No hay liquidaciones todavía'
                  : `Sin liquidaciones en ${monthLabel(settlFilterMonth)}`}
              </p>
            </div>
          ) : pageItems.map((s) => {
            const isExpanded = expandedSettlement === s.id
            const cfg = STATUS_CFG[s.status] ?? STATUS_CFG.draft
            return (
              <div key={s.id} className="bg-zinc-900 border border-zinc-800 rounded-xl overflow-hidden">
                <button
                  onClick={() => setExpandedSettlement(isExpanded ? null : s.id)}
                  className="w-full px-4 py-3.5 flex items-center gap-3 text-left"
                >
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1">
                      <span className="text-white font-bold text-sm">Sem. {s.week.week_number}</span>
                      <span className="text-zinc-500 text-xs">
                        {new Date(s.week.start_date + 'T12:00:00').toLocaleDateString('es-AR', { day: '2-digit', month: 'short' })}
                        {' – '}
                        {new Date(s.week.end_date + 'T12:00:00').toLocaleDateString('es-AR', { day: '2-digit', month: 'short', year: '2-digit' })}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 text-xs flex-wrap">
                      <span className="text-zinc-500">{s.total_cuts} cortes</span>
                      <span className="text-zinc-700">·</span>
                      <span className="text-zinc-400">Facturado {formatARS(s.gross_amount)}</span>
                      <span className="text-zinc-700">·</span>
                      {isBoxRentalSettlement(s) ? (
                        <span className="text-amber-400 font-semibold">Llevado {formatARS(s.total_earned)}</span>
                      ) : (
                        <span className="text-amber-400 font-semibold">Neto {formatARS(s.net_payable)}</span>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 flex-shrink-0">
                    <div className="flex items-center gap-1.5">
                      <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${cfg.dot}`} />
                      <span className={`text-xs font-semibold ${cfg.color}`}>{cfg.label}</span>
                    </div>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5}
                      className={`w-3.5 h-3.5 text-zinc-600 transition-transform duration-150 flex-shrink-0 ${isExpanded ? 'rotate-90' : ''}`}>
                      <polyline points="9 18 15 12 9 6"/>
                    </svg>
                  </div>
                </button>

                {isExpanded && (
                  <div className="border-t border-zinc-800 px-4 py-3 space-y-2">
                    {isBoxRentalSettlement(s) ? (
                      // ── Alquiler de box: facturado − alquiler diario = saldo que se llevó ──
                      <>
                        <SettlRow label="Facturado" value={formatARS(s.gross_amount)} />
                        <SettlRow label="– Alquiler del box" value={formatARS(s.box_rent)} valueClass="text-sky-400" />
                        <div className="h-px bg-zinc-800 my-0.5" />
                        <SettlRow label="Saldo que te llevaste" value={formatARS(s.total_earned)} bold />
                        {s.advances_deducted > 0 && <SettlRow label="– Adelantos" value={formatARS(s.advances_deducted)} valueClass="text-red-400" />}
                        {/* El alquiler se cobra por semana completa (suma de los alquileres
                            diarios), no día a día: que un día puntual no lo cubra no es una
                            deuda a mostrar acá, ya está reflejado arriba en "Alquiler del box". */}
                        {s.status === 'paid' && (
                          <p className="text-xs mt-1 flex items-center gap-1 text-emerald-400">
                            <span>✓</span>
                            <span>Alquiler de la semana saldado</span>
                          </p>
                        )}
                        <p className="text-xs text-zinc-500 mt-1">
                          Cobrás tus cortes durante la semana; la barbería descuenta el alquiler diario del box.
                        </p>
                      </>
                    ) : (
                      <>
                        {/* El VIP viaja dentro de barber_comision/barber_gross (igual que en
                            la grilla admin): acá se resta de la comisión y se muestra aparte. */}
                        {s.barber_basico > 0 ? (
                          // Barbero nuevo con días mixtos: discriminar comisión (días que
                          // superaron el doble de 2 cortes clásicos) de básico (días que no).
                          <>
                            {s.barber_comision - s.vip_amount > 0 && (
                              <SettlRow
                                label={`Comisión (${s.barber_comision_dias} día${s.barber_comision_dias !== 1 ? 's' : ''})`}
                                value={formatARS(s.barber_comision - s.vip_amount)}
                              />
                            )}
                            <SettlRow
                              label={`Básico (${s.barber_basico_dias} día${s.barber_basico_dias !== 1 ? 's' : ''})`}
                              value={formatARS(s.barber_basico)}
                            />
                          </>
                        ) : (
                          (s.vip_amount === 0 || s.barber_gross - s.vip_amount > 0) && (
                            <SettlRow label={settlementCompensation(s) === 'salary' ? 'Sueldo base' : 'Comisión'} value={formatARS(s.barber_gross - s.vip_amount)} />
                          )
                        )}
                        {s.vip_amount > 0 && (
                          <SettlRow label="Beneficio VIP" value={formatARS(s.vip_amount)} valueClass="text-violet-400" />
                        )}
                        {/* Presentismo/Mantenimiento pueden ser negativos (ajuste del barbero nuevo):
                            mostrar el signo y en rojo si descuenta. */}
                        {s.bonus_presentismo !== 0 && <SettlRow label={`${s.bonus_presentismo < 0 ? '−' : '+'} Presentismo`} value={formatARS(Math.abs(s.bonus_presentismo))} valueClass={s.bonus_presentismo < 0 ? 'text-red-400' : 'text-emerald-400'} />}
                        {s.bonus_mantenimiento !== 0 && <SettlRow label={`${s.bonus_mantenimiento < 0 ? '−' : '+'} Mantenimiento`} value={formatARS(Math.abs(s.bonus_mantenimiento))} valueClass={s.bonus_mantenimiento < 0 ? 'text-red-400' : 'text-emerald-400'} />}
                        {s.bonus_objetivo_pct > 0 && <SettlRow label="+ Objetivo" value={formatARS(s.bonus_objetivo_pct)} valueClass="text-emerald-400" />}
                        <div className="h-px bg-zinc-800 my-0.5" />
                        <SettlRow label="Ganado" value={formatARS(s.total_earned)} />
                        {s.already_collected > 0 && <SettlRow label="– Ya cobrado (transf.)" value={formatARS(s.already_collected)} valueClass="text-zinc-400" />}
                        {s.advances_deducted > 0 && <SettlRow label="– Adelantos" value={formatARS(s.advances_deducted)} valueClass="text-red-400" />}
                        <div className="h-px bg-zinc-800 my-0.5" />
                        <SettlRow label="A recibir" value={formatARS(s.net_payable)} bold />
                        {s.net_payable < 0 && s.status === 'paid' && (
                          <p className="text-xs text-emerald-400 mt-1 flex items-center gap-1">
                            <span>✓</span>
                            <span>Saldado con la barbería</span>
                          </p>
                        )}
                        {s.net_payable < 0 && s.status !== 'paid' && (
                          <p className="text-xs text-red-400 mt-1 flex items-center gap-1">
                            <span>ℹ️</span>
                            <span>Se debe a la barbería</span>
                          </p>
                        )}
                        {s.presentismo_met !== null && (
                          <p className="text-xs text-zinc-600 mt-1">
                            Presentismo: {s.presentismo_met ? 'marcado' : 'no marcado'}
                            {s.mantenimiento_met !== null && <span> · Mantenimiento: {s.mantenimiento_met ? 'alcanzado' : 'no alcanzado'}</span>}
                          </p>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>

        {/* Totalizador del mes — acumulado de todas las liquidaciones filtradas */}
        {filtered.length > 0 && (
          <div className="settl-total">
            <div className="settl-total__head">
              <span className="settl-total__title">Total {monthLabel(settlFilterMonth)}</span>
              <span className="settl-total__meta">{filtered.length} sem · {totalCuts} cortes</span>
            </div>
            <div className="settl-total__row">
              <span className="settl-total__label">Facturado</span>
              <span className="settl-total__val">{formatARS(totalGross)}</span>
            </div>
            {/* Lo que se llevó el barbero: comisión + básico + VIP + bonos
                (total_earned), mismo criterio que el detalle del mes del admin. */}
            <div className="settl-total__row">
              <span className="settl-total__label">{isBoxRentalBarber ? 'Total llevado' : 'Total ganado'}</span>
              <span className={`settl-total__net ${totalEarnedMonth < 0 ? 'settl-total__net--neg' : ''}`}>
                {formatARS(totalEarnedMonth)}
              </span>
            </div>
            {/* Sin "Total a recibir" en el totalizador: el saldo a cobrar es por
                semana (cada una tiene su fila "A recibir" y su estado), y acumularlo
                mezcla semanas cerradas con pendientes y se lee como una deuda. */}
          </div>
        )}

        {/* Paginación */}
        {filtered.length > SETTL_PAGE_SIZE && (
          <div className="px-5 pb-safe pb-6 pt-3 border-t border-zinc-800 flex items-center justify-between">
            <button
              onClick={() => setSettlPage((p) => Math.max(1, p - 1))}
              disabled={page <= 1}
              className="settl-page-btn disabled:opacity-30 disabled:cursor-not-allowed"
            >
              ‹ Anterior
            </button>
            <span className="text-xs text-zinc-500">Página {page} de {pageCount}</span>
            <button
              onClick={() => setSettlPage((p) => Math.min(pageCount, p + 1))}
              disabled={page >= pageCount}
              className="settl-page-btn disabled:opacity-30 disabled:cursor-not-allowed"
            >
              Siguiente ›
            </button>
          </div>
        )}
      </div>
    )
  }

  // ── HOME ─────────────────────────────────────────────────────────────────
  return (
    <>
    {advanceModal}
    {showFlowyReviewPrompt && profile && (
      <FlowyReviewBarberPrompt
        profileId={profile.id}
        branchId={profile.branch_id}
        fullName={profile.full_name}
        onClose={() => setShowFlowyReviewPrompt(false)}
      />
    )}
    <div className="valhalla-app animate-fadein min-h-screen flex flex-col">
      <header className="barber-header">
        <div className="barber-header__brand">
          <span className="barber-header__logo">VALHALLA</span>
        </div>
        <div className="barber-header__row">
          <div className="barber-header__user">
            <div className="barber-avatar-circle">
              {(profile?.full_name ?? 'U').split(' ').map((n) => n[0]).join('').slice(0, 2).toUpperCase()}
            </div>
            <div>
              <h1 className="barber-header__name">{profile?.full_name.split(' ')[0]}</h1>
              <p className="barber-header__sub">
                {week ? `Semana ${week.week_number} · ${formatDate(today)}` : ''}
              </p>
            </div>
          </div>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-5 pb-10 space-y-5">
        {profile?.birth_date && today.slice(5) === profile.birth_date.slice(5) && (
          <div className="birthday-banner">
            <div className="birthday-banner__icon">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} className="w-5 h-5">
                <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/>
                <circle cx="12" cy="7" r="4"/>
              </svg>
            </div>
            <div>
              <p className="birthday-banner__title">¡Feliz cumpleaños, {profile.full_name.split(' ')[0]}!</p>
              <p className="birthday-banner__sub">El equipo de Valhalla te desea un excelente año.</p>
            </div>
          </div>
        )}
        <div className="grid grid-cols-2 gap-3">
          <div className="stat-card">
            <p className="stat-label">Hoy</p>
            <p className="stat-value">{formatARS(todayTotal)}</p>
            <p className="stat-sub">
              Tu parte: <span className="text-amber-400">{formatARS(todayBarber)}</span>
            </p>
            <p className="stat-count">{todayTxs.length} cortes</p>
          </div>
          <div className="stat-card">
            <p className="stat-label">Semana</p>
            <p className="stat-value">{formatARS(weekTotal)}</p>
            <p className="stat-sub">
              Tu parte: <span className="text-amber-400">{formatARS(weekBarber)}</span>
            </p>
            <p className="stat-count">{weekCuts} cortes</p>
          </div>
        </div>

        <button
          onClick={goToRegister}
          disabled={weekClosed || !todayAllowedForBarber || (!!selectedDay && selectedDay > today)}
          className="register-btn w-full disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <div className="flex items-center justify-center gap-3">
            <IconScissors />
            <span className="text-xl font-bold">Registrar corte</span>
          </div>
          {weekClosed ? (
            <p className="text-xs text-amber-200/60 mt-1">Semana cerrada: tu liquidación ya fue confirmada</p>
          ) : !todayAllowedForBarber ? (
            <p className="text-xs text-amber-200/60 mt-1">Hoy no se cargan cortes (domingo/lunes). Si se trabaja, pedile al admin que habilite el día.</p>
          ) : (!!selectedDay && selectedDay > today) ? (
            // Día futuro seleccionado: no se cargan cortes por adelantado.
            <p className="text-xs text-amber-200/60 mt-1">No se cargan cortes en días futuros. Volvé a hoy para registrar.</p>
          ) : (!!selectedDay && selectedDay !== today) && (
            // El selector de días es solo para VER cortes; el registro siempre es de hoy.
            <p className="text-xs text-amber-200/60 mt-1">Registrás el corte de hoy ({formatDate(today).replace(/^\w/, (c) => c.toUpperCase())})</p>
          )}
        </button>

        <div className="grid grid-cols-2 gap-3">
          <button
            onClick={goToSettlements}
            className="bg-zinc-900 border border-zinc-800 rounded-2xl px-4 py-4 flex items-center justify-between text-left"
          >
            <div>
              <p className="text-white font-semibold text-sm">Liquidaciones</p>
              <p className="text-zinc-500 text-xs mt-0.5">Historial de pagos</p>
            </div>
            <span className="text-zinc-600 text-lg">›</span>
          </button>

          {advancesAllowed && (
            <button
              onClick={() => { setShowAdvanceModal(true); setAdvanceDone(false) }}
              className="bg-zinc-900 border border-zinc-800 rounded-2xl px-4 py-4 flex items-center justify-between text-left hover:border-violet-700 transition-colors"
            >
              <div>
                <p className="text-violet-400 font-semibold text-sm">Pedir adelanto</p>
                <p className="text-zinc-500 text-xs mt-0.5">Solicitud al admin</p>
              </div>
              <IconAdvance />
            </button>
          )}
        </div>

        <section>
          <div className="flex items-center justify-between mb-3">
            <h2 className="section-label mb-0">
              {filterMode === 'range' ? 'Cortes filtrados' : 'Cortes de la semana'}
            </h2>
            <button
              onClick={() => {
                if (filterMode === 'range') resetFilter()
                setShowRangeFilter((v) => !v)
              }}
              className="text-xs text-zinc-400 hover:text-amber-400"
            >
              {showRangeFilter || filterMode === 'range' ? '✕ Cerrar' : '🔍 Filtrar por fecha'}
            </button>
          </div>

          {/* Bloques de días de la semana (modo semana) */}
          {filterMode === 'week' && weekDays.length > 0 && (
            <div className="day-blocks">
              {weekDays.map((d) => {
                const count = (txsByDay[d.date] ?? []).length
                const isActive = selectedDay === d.date
                const isBlocked = !isBarberAllowedDay(d.date) // dom/lun no habilitado
                return (
                  <button
                    key={d.date}
                    onClick={() => setSelectedDay(d.date)}
                    title={isBlocked ? 'Día no habilitado para cargar cortes' : undefined}
                    className={`day-block ${isActive ? 'day-block--active' : ''} ${d.isToday ? 'day-block--today' : ''}`}
                    style={isBlocked && !isActive ? { opacity: 0.4 } : undefined}
                  >
                    <span className="day-block__label">{d.label}</span>
                    <span className="day-block__num">{d.dayNum}</span>
                    {count > 0 && <span className="day-block__count">{count}</span>}
                  </button>
                )
              })}
            </div>
          )}

          {/* Filtro avanzado por rango (colapsable) */}
          {(showRangeFilter || filterMode === 'range') && (
            <div className="date-filter">
              <div className="date-filter__inputs">
                <div>
                  <label className="date-filter__label">Desde</label>
                  <input
                    type="date"
                    value={filterFrom}
                    onChange={(e) => setFilterFrom(e.target.value)}
                    className="date-filter__input"
                  />
                </div>
                <div>
                  <label className="date-filter__label">Hasta</label>
                  <input
                    type="date"
                    value={filterTo}
                    onChange={(e) => setFilterTo(e.target.value)}
                    className="date-filter__input"
                  />
                </div>
              </div>
              <button
                onClick={applyDateFilter}
                disabled={!filterFrom || !filterTo || filterLoading}
                className="date-filter__apply"
              >
                {filterLoading ? '⏳ Buscando...' : '🔍 Buscar'}
              </button>
            </div>
          )}

          {(() => {
            const list = filterMode === 'range' ? (filteredTxs ?? []) : dayTxs
            const totalAmount = list.reduce((s, t) => s + t.amount, 0)
            const totalBarber = tuyaOf(list)
            // Box_rental: saldo del alquiler diario del día seleccionado (solo modo semana).
            const showRentStatus = isBoxRental && filterMode === 'week' && dailyRent > 0
            const dayRentRemaining = Math.max(0, dailyRent - totalAmount)
            const totalCash = list.reduce((s, t) => s + (t.cash_amount || 0), 0)
            const totalTransfer = list.reduce((s, t) => s + (t.transfer_amount || 0), 0)
            const totalCard = list.reduce((s, t) => s + (t.card_amount || 0), 0)

            return (
              <>
                {/* Resumen del día / rango */}
                {list.length > 0 && (
                  <div className="filter-summary">
                    <div>
                      <span className="filter-summary__label">Total</span>
                      <span className="filter-summary__value">{formatARS(totalAmount)}</span>
                    </div>
                    <div>
                      <span className="filter-summary__label">Tu parte</span>
                      <span className="filter-summary__value text-amber-400">{formatARS(totalBarber)}</span>
                    </div>
                    <div>
                      <span className="filter-summary__label">Cortes</span>
                      <span className="filter-summary__value">{list.length}</span>
                    </div>
                    {showRentStatus && (
                      <div className={`rent-status ${dayRentRemaining <= 0 ? 'rent-status--ok' : 'rent-status--due'}`}>
                        {dayRentRemaining <= 0 ? (
                          <span>Alquiler diario: <strong>Saldado ✓</strong></span>
                        ) : (
                          <span>Alquiler diario: falta saldar <strong>{formatARS(dayRentRemaining)}</strong></span>
                        )}
                      </div>
                    )}
                    <div className="filter-summary__breakdown">
                      <span className="filter-summary__chip">
                        <span className="payment-dot payment-dot--cash" />
                        Efectivo <strong>{formatARS(totalCash)}</strong>
                      </span>
                      <span className="filter-summary__chip">
                        <span className="payment-dot payment-dot--transfer" />
                        Transferencia <strong>{formatARS(totalTransfer)}</strong>
                      </span>
                      {totalCard > 0 && (
                        <span className="filter-summary__chip">
                          <span className="payment-dot payment-dot--card" />
                          Tarjeta <strong>{formatARS(totalCard)}</strong>
                        </span>
                      )}
                    </div>
                  </div>
                )}

                {list.length === 0 ? (
                  <div className="card text-center py-8">
                    <p className="text-zinc-500 text-sm">
                      {filterMode === 'range'
                        ? 'Sin cortes en ese rango'
                        : selectedDay === today
                        ? 'Todavía no registraste cortes hoy'
                        : 'Sin cortes ese día'}
                    </p>
                  </div>
                ) : filterMode === 'range' ? (
                  // ── Modo rango: agrupado por fecha, expandible ──
                  (() => {
                    const byDate: Record<string, Transaction[]> = {}
                    list.forEach((tx) => { (byDate[tx.transaction_date] ||= []).push(tx) })
                    const sortedDates = Object.keys(byDate).sort((a, b) => b.localeCompare(a))
                    return (
                      <div>
                        {sortedDates.map((date) => {
                          const dayList = byDate[date]
                          const dayTotal = dayList.reduce((s, t) => s + t.amount, 0)
                          const dayShare = tuyaOf(dayList)
                          const dayCash = dayList.reduce((s, t) => s + (t.cash_amount || 0), 0)
                          const dayTransfer = dayList.reduce((s, t) => s + (t.transfer_amount || 0), 0)
                          const dayCard = dayList.reduce((s, t) => s + (t.card_amount || 0), 0)
                          const isOpen = expandedDates.has(date)
                          const label = new Date(date + 'T12:00:00').toLocaleDateString('es-AR', {
                            weekday: 'short', day: '2-digit', month: 'short',
                          })
                          return (
                            <div key={date} className={`tx-day-group ${isOpen ? 'tx-day-group--open' : ''}`}>
                              <button
                                onClick={() => {
                                  setExpandedDates((prev) => {
                                    const next = new Set(prev)
                                    if (next.has(date)) next.delete(date)
                                    else next.add(date)
                                    return next
                                  })
                                }}
                                className="tx-day-group__header"
                              >
                                <div className="tx-day-group__main">
                                  <div className="tx-day-group__left">
                                    <span className="tx-day-group__arrow">▶</span>
                                    <span className="tx-day-group__date">{label}</span>
                                    <span className="tx-day-group__count">{dayList.length} {dayList.length === 1 ? 'corte' : 'cortes'}</span>
                                  </div>
                                  <div className="tx-day-group__right">
                                    <span className="tx-day-group__total">{formatARS(dayTotal)}</span>
                                    <span className="tx-day-group__share">tuya {formatARS(dayShare)}</span>
                                  </div>
                                </div>
                                <div className="tx-day-group__breakdown">
                                  <span className="tx-day-group__chip">
                                    <span className="payment-dot payment-dot--cash" />
                                    Efectivo <strong>{formatARS(dayCash)}</strong>
                                  </span>
                                  <span className="tx-day-group__chip">
                                    <span className="payment-dot payment-dot--transfer" />
                                    Transferencia <strong>{formatARS(dayTransfer)}</strong>
                                  </span>
                                  {dayCard > 0 && (
                                    <span className="tx-day-group__chip">
                                      <span className="payment-dot payment-dot--card" />
                                      Tarjeta <strong>{formatARS(dayCard)}</strong>
                                    </span>
                                  )}
                                </div>
                              </button>
                              {isOpen && (
                                <div className="tx-day-group__body">
                                  <div className="tx-grid">
                                    {dayList.map((tx) => (
                                      <div key={tx.id} className="tx-card">
                                        <div className="tx-card__top">
                                          <div className={`payment-dot payment-dot--${tx.payment_method}`} />
                                          <span className="tx-card__date">
                                            {new Date(tx.created_at).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' })}
                                          </span>
                                          {isTxLocked(tx) ? (
                                            <span className="tx-card__lock" title="Semana liquidada — no se puede editar">
                                              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-3 h-3">
                                                <rect x="3" y="11" width="18" height="11" rx="2"/>
                                                <path d="M7 11V7a5 5 0 0 1 10 0v4"/>
                                              </svg>
                                            </span>
                                          ) : (
                                            <button onClick={() => openEditFull(tx)} className="tx-card__edit" title="Editar">
                                              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-3 h-3">
                                                <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                                                <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
                                              </svg>
                                            </button>
                                          )}
                                        </div>
                                        <div className="tx-card__amount">{formatARS(tx.amount)}</div>
                                        {basicoDia != null && !dayIsCommission(dayTotal) ? (
                                          <div className="tx-card__share text-zinc-600 text-xs">según el día</div>
                                        ) : (
                                          <div className="tx-card__share">{formatARS(tx.barber_share)} <span className="text-zinc-600 text-xs">tuya</span></div>
                                        )}
                                        {tx.client_name && <div className="tx-card__client">👤 {tx.client_name}</div>}
                                        {tx.discount_amount > 0 && (
                                          <div className="tx-card__discount">-{formatARS(tx.discount_amount)} desc.</div>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )
                  })()
                ) : (
                  // ── Modo semana: grilla normal del día seleccionado ──
                  <div className="tx-grid">
                    {list.map((tx) => (
                      <div key={tx.id} className="tx-card">
                        <div className="tx-card__top">
                          <div className={`payment-dot payment-dot--${tx.payment_method}`} />
                          <span className="tx-card__date">
                            {new Date(tx.created_at).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' })}
                          </span>
                          {isTxLocked(tx) ? (
                            <span className="tx-card__lock" title="Semana liquidada — no se puede editar">
                              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-3 h-3">
                                <rect x="3" y="11" width="18" height="11" rx="2"/>
                                <path d="M7 11V7a5 5 0 0 1 10 0v4"/>
                              </svg>
                            </span>
                          ) : (
                            <button onClick={() => openEditFull(tx)} className="tx-card__edit" title="Editar">
                              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-3 h-3">
                                <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                                <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
                              </svg>
                            </button>
                          )}
                        </div>
                        <div className="tx-card__amount">{formatARS(tx.amount)}</div>
                        {basicoDia != null && !dayIsCommission(totalAmount) ? (
                          <div className="tx-card__share text-zinc-600 text-xs">según el día</div>
                        ) : (
                          <div className="tx-card__share">{formatARS(tx.barber_share)} <span className="text-zinc-600 text-xs">tuya</span></div>
                        )}
                        {tx.client_name && <div className="tx-card__client">👤 {tx.client_name}</div>}
                        {tx.discount_amount > 0 && (
                          <div className="tx-card__discount">-{formatARS(tx.discount_amount)} desc.</div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </>
            )
          })()}
        </section>
      </div>
    </div>
    </>
  )
}

function SettlRow({ label, value, valueClass, bold }: {
  label: string
  value: string
  valueClass?: string
  bold?: boolean
}) {
  return (
    <div className="flex justify-between text-sm">
      <span className="text-zinc-400">{label}</span>
      <span className={bold ? 'font-bold text-amber-400' : (valueClass ?? 'text-white')}>{value}</span>
    </div>
  )
}
