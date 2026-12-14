'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import { usePersistedBranch, getStoredBranch } from '@/lib/hooks/usePersistedBranch'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import {
  type Branch,
  type Week,
  type MonthWithWeeks,
  type SettlementWithBarber,
  type TransactionWithRelations,
  type Profile,
  type Advance,
  type ServiceCatalog,
  type PaymentMethod,
  type Benefit,
  PAYMENT_METHOD_LABELS,
  WEEK_STATUS_LABELS,
  SETTLEMENT_STATUS_LABELS,
} from '@/lib/supabase/database.types'
import { settlementCompensation } from '@/lib/settlement-model'
import { txServiceName } from '@/lib/transaction-model'
import { getMyBranchesCached } from '@/lib/hooks/use-catalogs'
import {
  getMonthsWithWeeks,
  yearHasMonths,
  MONTH_NAMES,
  getBarbersByBranch,
  getSettlementsForWeek,
  getWeekTransactions,
  getExpensesByWeek,
  type ExpenseWithUser,
  closeWeek,
  calculateAllSettlementsForWeek,
  setPresentismo,
  recalculateSettlementFull,
  setMantenimiento,
  getMaintenanceStatusByBarber,
  maintenanceGate,
  type MaintenanceStatus,
  setObjetivoMet,
  setObjetivoPct,
  setBonusPresentismoOverride,
  setBonusMantenimientoOverride,
  deleteTransaction,
  confirmSettlement,
  markSettlementPaid,
  deleteSettlement,
  cancelSettlement,
  overrideTransactionSplit,
  fullEditTransaction,
  getBarberDayGross,
  getBarberDayNeto,
  getServicesByBranch,
  getWeeksByBranch,
  getActiveBenefitsByBranch,
  computeBenefitDiscount,
  getCurrentProfile,
  getAdvancesPendingForBarber,
  todayLocal,
  supabase,
  hasClientFlowyReview,
} from '@/lib/supabase/supabase.client'
import './admin-dashboard.css'
import ManualCutModal from './manual-cut-modal'
import { DebtPaymentModal } from '@/app/components/debt-payment-modal'
import { FlowyReviewAdminModal } from '@/app/components/flowy-review-admin-modal'
import AdvancesTab from './advances-tab'
import WhatsAppAlert from './whatsapp-alert'
import { canUseTurnero } from '@/lib/turnero-access'
import { PaginationControls } from '@/app/components/pagination-controls'
import { CurrencyInput } from '@/app/components/currency-input'
import { CurrencyInputInline } from '@/app/components/currency-input-inline'
import { TextInput } from '@/app/components/text-input'
import { ADMIN_REGISTER_CUT_EVENT } from '@/app/components/admin-nav-rail'
import { confirmDialog, errorDialog } from '@/lib/confirm-dialog'
import { ofrecerAplicarModeloActual } from '@/lib/modelo-desactualizado'

// ─── Utilidades ────────────────────────────────────────────────────────────
function formatARS(n: number): string {
  return new Intl.NumberFormat('es-AR', {
    style: 'currency',
    currency: 'ARS',
    maximumFractionDigits: 0,
  }).format(n)
}

function formatDate(d: string): string {
  return new Date(d + 'T12:00:00').toLocaleDateString('es-AR', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
  })
}

// Grilla de Transacciones: monto a mostrar del lado del BARBERO. Por defecto es
// lo que el barbero ya tiene en la mano (transferencia; el efectivo queda en
// caja). Excepción VIP: la barbería absorbe el descuento y el barbero se lleva
// el 100% del corte, sin importar el medio de pago → se muestra el monto
// completo. Se detecta por el split económico (branch_share 0 y barber_share = total).
function txBarberSide(t: { amount: number; branch_share: number; barber_share: number; barber_already_collected: number }): number {
  const barberGetsFull = Number(t.branch_share) === 0 && Number(t.barber_share) === Number(t.amount)
  return barberGetsFull ? t.amount : t.barber_already_collected
}

// Grilla de Transacciones: parte en efectivo / transferencia de un corte. En un
// pago simple es el monto entero; en uno mixto, lo que se cargó en cada medio.
type TxPayParts = { payment_method: string; amount: number; cash_amount?: number | null; transfer_amount?: number | null }
function txCashPart(t: TxPayParts): number {
  if (t.payment_method === 'cash') return t.amount
  return t.payment_method === 'mixed' ? Number(t.cash_amount ?? 0) : 0
}
function txTransferPart(t: TxPayParts): number {
  if (t.payment_method === 'transfer') return t.amount
  return t.payment_method === 'mixed' ? Number(t.transfer_amount ?? 0) : 0
}
// El filtro Efectivo/Transferencia incluye los mixtos que tienen algo en ese medio.
function txMatchesMethod(t: TxPayParts, method: string): boolean {
  if (t.payment_method === method) return true
  if (t.payment_method !== 'mixed') return false
  if (method === 'cash') return txCashPart(t) > 0
  if (method === 'transfer') return txTransferPart(t) > 0
  return false
}
// Lado del barbero según el filtro de medio. Solo un pago mixto se parte: lo que
// el barbero ya cobró sale primero de la transferencia y el resto del efectivo.
// No se prorratea, porque "ya cobrado" suele ser justamente la transferencia y
// volver a achicarlo la descontaría dos veces. Excepción alquiler de box: su
// parte no depende del medio de pago, así que ahí sí va en proporción.
type TxBarberParts = TxPayParts & Parameters<typeof txBarberSide>[0] & { barber: { compensation_type?: string | null } }
function txBarberPart(t: TxBarberParts, method: string): number {
  const total = txBarberSide(t)
  if (t.payment_method !== 'mixed' || (method !== 'cash' && method !== 'transfer')) return total
  if (t.barber.compensation_type === 'box_rental') {
    const part = method === 'cash' ? txCashPart(t) : txTransferPart(t)
    return t.amount > 0 ? Math.round(total * part / t.amount) : total
  }
  const fromTransfer = Math.min(total, txTransferPart(t))
  return method === 'transfer' ? fromTransfer : total - fromTransfer
}

// Liquidaciones — desglose del beneficio VIP (comisión %).
// El barbero se lleva el 100% de esos cortes y ya se los llevó en el momento, así
// que no se liquidan: se muestran aparte en "Ingresos por benef. VIP" y se restan
// de "Total ganado" y "Total cobrado". Clave: se resta SIEMPRE el mismo valor
// (vip_settled) de los dos lados, con lo cual la diferencia sigue siendo exactamente
// net_payable. Restarlo de un solo lado le pagaría el VIP dos veces.
// vip_settled < vip_amount solo si el VIP se cobró por transferencia y el barbero no
// las recibe (fue a la cuenta de Valhalla): esa parte no está saldada y sigue dentro
// del "Total ganado" porque la barbería se la debe.
// Facturado NETO = lo que realmente comisiona: el bruto menos los cortes VIP.
// En un corte VIP barber_share = amount (el barbero se lleva el 100%), así que
// vip_amount equivale al facturado de esos cortes y se puede restar del bruto.
function settlFacturadoNeto(s: SettlementWithBarber): number {
  return s.gross_amount - s.vip_amount
}

// "Comisión base": solo lo ganado por comisión convencional. En barberos no
// nuevos = todo el ganado por cortes; en barberos nuevos = solo los días que
// superaron el doble (los días de "básico" van en su propia columna).
function settlComisionBase(s: SettlementWithBarber): number {
  return s.barber_comision - s.vip_amount
}

// "Básico" (barbero nuevo): lo que se llevó los días de 2 cortes clásicos.
function settlBasico(s: SettlementWithBarber): number {
  return s.barber_basico
}

// Todo lo ganado por cortes (comisión + básico), sin bonos.
function settlGanadoCortes(s: SettlementWithBarber): number {
  return s.barber_gross - s.vip_amount
}

// % efectivo de comisión, derivado de los montos ya guardados (no de la tasa
// actual del perfil): así el subtexto no miente si la comisión cambió después
// o si algún corte se editó a mano. Solo aplica al esquema convencional (sin básico).
function settlComisionPct(s: SettlementWithBarber): number | null {
  const neto = settlFacturadoNeto(s)
  if (neto <= 0) return null
  return Math.round((settlComisionBase(s) / neto) * 100)
}

function settlTotalGanado(s: SettlementWithBarber): number {
  return s.total_earned - s.vip_settled
}

// Liquidaciones — "Total cobrado" del barbero en la semana:
// - comisión / sueldo: lo que efectivamente cobró (transferencias que entraron
//   a su cuenta), sin el VIP ya saldado.
// - alquiler de box: el facturado de la semana (lo cobró en sus cortes).
function settlTotalCobrado(s: SettlementWithBarber): number {
  if (settlementCompensation(s) === 'box_rental') return s.gross_amount
  return s.already_collected - s.vip_settled
}

// Liquidaciones — "A pagar" (movimiento de plata al cerrar la semana):
// - alquiler de box: el alquiler que el barbero le paga a la barbería.
// - comisión / sueldo: el neto (diferencia) que queda por saldar entre lo
//   ganado y lo ya cobrado.
function settlAPagar(s: SettlementWithBarber): number {
  if (settlementCompensation(s) === 'box_rental') return s.box_rent
  return s.net_payable
}

// ─── Tipos de tab ──────────────────────────────────────────────────────────
// Gastos y Saldo inicial salieron del dashboard: son módulos propios
// (/admin/gastos, /admin/saldo-inicial). Ambos se manejan por mes, no por semana.
type Tab = 'live' | 'liquidaciones' | 'transacciones' | 'adelantos'
const TAB_LABELS: Record<Tab, string> = {
  live: '🔴 En vivo',
  liquidaciones: 'Liquidaciones',
  transacciones: 'Transacciones',
  adelantos: '💰 Adelantos',
}

// ─────────────────────────────────────────────────────────────────────────
// COMPONENTE PRINCIPAL
// ─────────────────────────────────────────────────────────────────────────
export default function AdminDashboard() {
  const router = useRouter()
  const [branches, setBranches] = useState<Branch[]>([])
  const [selectedBranch, setSelectedBranch] = usePersistedBranch()
  const [months, setMonths] = useState<MonthWithWeeks[]>([])
  const [selectedMonthIdx, setSelectedMonthIdx] = useState<number>(0)
  const [selectedWeek, setSelectedWeek] = useState<Week | null>(null)
  const [tab, setTab] = useState<Tab>('liquidaciones')
  // Paginación grillas dashboard (default 20)
  const [txPage, setTxPage] = useState(1)
  const [txPageSize, setTxPageSize] = useState(20)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [currentUserId, setCurrentUserId] = useState<string>('')
  const [adminName, setAdminName]         = useState<string>('')
  const [showManualCut, setShowManualCut] = useState(false)
  const [debtModal, setDebtModal] = useState<{ settlementId: string; barberId: string; branchId: string; barberName: string; outstanding: number } | null>(null)

  // "Registrar corte" desde el menú: el modal vive acá (depende de la semana elegida).
  useEffect(() => {
    const abrir = () => {
      if (selectedWeek?.status === 'open') setShowManualCut(true)
      else void errorDialog('La semana seleccionada está cerrada. Posicionate en una semana abierta para registrar cortes.')
    }
    window.addEventListener(ADMIN_REGISTER_CUT_EVENT, abrir)
    return () => window.removeEventListener(ADMIN_REGISTER_CUT_EVENT, abrir)
  }, [selectedWeek?.status])

  // Llegada desde otra pantalla con "Registrar corte" (?registrar-corte=1): se abre una sola vez.
  useEffect(() => {
    if (!selectedWeek || !currentUserId) return
    if (!new URLSearchParams(window.location.search).has('registrar-corte')) return
    window.history.replaceState(null, '', '/admin')
    const t = setTimeout(() => {
      if (selectedWeek.status === 'open') setShowManualCut(true)
      else void errorDialog('La semana seleccionada está cerrada. Posicionate en una semana abierta para registrar cortes.')
    }, 0)
    return () => clearTimeout(t)
  }, [selectedWeek, currentUserId])

  // Semanas del mes seleccionado (derivado)
  const weeks: Week[] = months[selectedMonthIdx]?.weeks ?? []
  const selectedMonthId: string | undefined = months[selectedMonthIdx]?.id

  const [settlements, setSettlements] = useState<SettlementWithBarber[]>([])
  // Checklist de mantenimiento de la semana mostrada: decide, por fila, si el
  // toggle Sí/No de Mantenimiento se puede tocar. Se pide para la semana
  // seleccionada, esté abierta o cerrada.
  const [maintStatus, setMaintStatus] = useState<MaintenanceStatus | null>(null)
  const [loadingMaint, setLoadingMaint] = useState(false)
  const [transactions, setTransactions] = useState<TransactionWithRelations[]>([])
  const [expenses, setExpenses] = useState<ExpenseWithUser[]>([])

  const [actionLoading, setActionLoading] = useState<string | null>(null)
  const [overrideTx, setOverrideTx] = useState<TransactionWithRelations | null>(null)
  const [editTx, setEditTx] = useState<TransactionWithRelations | null>(null)
  const [confirmDeleteTxId, setConfirmDeleteTxId] = useState<string | null>(null)

  // Live view
  const [liveTransactions, setLiveTransactions] = useState<TransactionWithRelations[]>([])

  // Detalle de adelantos en liquidación
  const [advancesDetail, setAdvancesDetail] = useState<{
    barberName: string
    advances: Advance[]
    loading: boolean
  } | null>(null)

  async function openAdvancesDetail(barberId: string, branchIdParam: string, barberName: string) {
    setAdvancesDetail({ barberName, advances: [], loading: true })
    try {
      const list = await getAdvancesPendingForBarber(barberId, branchIdParam)
      setAdvancesDetail({ barberName, advances: list, loading: false })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error cargando adelantos')
      setAdvancesDetail(null)
    }
  }

  // Banner: año próximo no cargado (cuando estamos en Nov/Dic)
  const [showYearBanner, setShowYearBanner] = useState(false)
  const [bannerDismissed, setBannerDismissed] = useState(false)

  useEffect(() => {
    if (!selectedBranch || bannerDismissed) return
    const now = new Date()
    const currentMonth = now.getMonth() + 1
    const nextYear = now.getFullYear() + 1
    // Solo mostrar en noviembre o diciembre
    if (currentMonth < 11) { setShowYearBanner(false); return }
    yearHasMonths(selectedBranch, nextYear)
      .then((hasIt) => setShowYearBanner(!hasIt))
      .catch(() => {})
  }, [selectedBranch, bannerDismissed])

  // Dropdown configuración
  const [showConfigMenu, setShowConfigMenu] = useState(false)
  const [menuPos, setMenuPos] = useState({ top: 0, right: 0 })
  const configBtnRef = useRef<HTMLButtonElement>(null)
  const configMenuRef = useRef<HTMLDivElement>(null)

  function openConfigMenu() {
    if (configBtnRef.current) {
      const rect = configBtnRef.current.getBoundingClientRect()
      setMenuPos({
        top: rect.bottom + 6,
        right: window.innerWidth - rect.right,
      })
    }
    setShowConfigMenu((v) => !v)
  }

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      const target = e.target as Node
      if (
        configMenuRef.current && !configMenuRef.current.contains(target) &&
        configBtnRef.current  && !configBtnRef.current.contains(target)
      ) {
        setShowConfigMenu(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [])

  // Barberos activos de la sucursal (para poblar los filtros, no solo los que
  // tienen registros en la semana). Permite filtrar por un barbero aunque aún
  // no haya cargado nada, para chequear si viene trabajando.
  const [branchBarbers, setBranchBarbers] = useState<Profile[]>([])

  // Popup de reseña a Flowi: se ofrece una vez por sesión si el cliente
  // (esta instalación) todavía no dejó ninguna reseña de admin.
  const [showFlowyReviewModal, setShowFlowyReviewModal] = useState(false)

  // Filtros tab transacciones
  const [filterDateFrom, setFilterDateFrom] = useState('')
  const [filterDateTo, setFilterDateTo] = useState('')
  const [filterBarber, setFilterBarber] = useState('')
  const [filterMethod, setFilterMethod] = useState('')
  const [filterService, setFilterService] = useState('')

  // Filtros tab liquidaciones
  const [settlFilterBarber, setSettlFilterBarber] = useState('')
  const [settlFilterMantenimiento, setSettlFilterMantenimiento] = useState('')
  const [settlFilterPresentismo, setSettlFilterPresentismo] = useState('')
  const [settlFilterAdelantos, setSettlFilterAdelantos] = useState('')
  const [settlFilterAPagar, setSettlFilterAPagar] = useState('')
  const [settlFilterEstado, setSettlFilterEstado] = useState('')
  const [confirmDeleteSettlId, setConfirmDeleteSettlId] = useState<string | null>(null)
  const [confirmCancelSettlId, setConfirmCancelSettlId] = useState<string | null>(null)
  // Paginación tab liquidaciones
  const [settlPage, setSettlPage] = useState(1)
  const [settlPageSize, setSettlPageSize] = useState(20)

  // ─── Carga inicial ─────────────────────────────────────────────────
  useEffect(() => {
    async function init() {
      try {
        const [profile, branchList] = await Promise.all([
          getCurrentProfile(),
          getMyBranchesCached(),
        ])
        if (!profile || profile.role !== 'admin') {
          setError('Acceso denegado. Se requiere rol Admin.')
          return
        }
        if (branchList.length === 0) {
          setError('No tenés sucursales asignadas. Contactá al administrador.')
          return
        }
        setCurrentUserId(profile.id)
        setAdminName(profile.full_name ?? '')
        setBranches(branchList)

        // Reseña a Flowi: se ofrece una sola vez por sesión de navegador, y
        // solo si ningún admin de esta instalación la dejó todavía.
        if (typeof window !== 'undefined' && !sessionStorage.getItem('flowy_admin_review_prompted')) {
          hasClientFlowyReview()
            .then((already) => { if (!already) setShowFlowyReviewModal(true) })
            .catch(() => {})
        }

        // Validar sucursal almacenada contra las sucursales asignadas
        const stored = getStoredBranch()
        const valid = stored && branchList.some((b) => b.id === stored)
        if (!valid) {
          // Forzar al admin a elegir sucursal
          router.replace('/admin/select-branch')
          return
        }
        setSelectedBranch(stored)
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Error de inicialización')
      } finally {
        setLoading(false)
      }
    }
    init()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ─── Carga de meses/semanas al cambiar sucursal ────────────────────
  useEffect(() => {
    if (!selectedBranch) return
    async function loadMonths() {
      try {
        // Reset inmediato para no mostrar datos de la sucursal anterior
        setSelectedMonthIdx(0)
        setSelectedWeek(null)
        setMonths([])
        const ms = await getMonthsWithWeeks(selectedBranch)
        setMonths(ms)
        // Prioridad: 1) mes actual (hoy), 2) mes con semana abierta, 3) último mes
        const today = new Date()
        const curMonth = today.getMonth() + 1 // 1-12
        const curYear = today.getFullYear()
        const currentIdx = ms.findIndex((m) => m.month === curMonth && m.year === curYear)
        const openIdx = ms.findIndex((m) => m.weeks.some((w) => w.status === 'open'))
        const idx =
          currentIdx >= 0 ? currentIdx : openIdx >= 0 ? openIdx : Math.max(0, ms.length - 1)
        setSelectedMonthIdx(idx)
        const ws = ms[idx]?.weeks ?? []
        setSelectedWeek(ws.find((w) => w.status === 'open') ?? ws[ws.length - 1] ?? null)
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Error cargando meses')
      }
    }
    loadMonths()
  }, [selectedBranch])

  // ─── Carga de datos al cambiar semana/tab ─────────────────────────
  const loadTabData = useCallback(async () => {
    if (!selectedWeek) return
    try {
      if (tab === 'live') {
        const data = await getWeekTransactions(selectedWeek.id)
        setLiveTransactions(data)
      } else if (tab === 'liquidaciones') {
        setLoadingMaint(true)
        try {
          const [settlData, expData, maintData] = await Promise.all([
            getSettlementsForWeek(selectedWeek.id),
            getExpensesByWeek(selectedWeek.id),
            getMaintenanceStatusByBarber(selectedBranch, selectedWeek.id),
          ])
          setSettlements(settlData)
          setExpenses(expData)
          setMaintStatus(maintData)
        } finally {
          setLoadingMaint(false)
        }
      } else if (tab === 'transacciones') {
        setTransactions(await getWeekTransactions(selectedWeek.id))
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error cargando datos')
    }
  }, [selectedWeek, tab, selectedBranch])

  useEffect(() => { loadTabData() }, [loadTabData])

  // ─── Al cambiar de semana: pre-cargar el filtro de fechas de Transacciones
  // con el rango de la semana, para que el usuario vea que la grilla ya está
  // filtrada por la semana seleccionada (evita confusión con el filtro vacío). ─
  useEffect(() => {
    if (selectedWeek) {
      setFilterDateFrom(selectedWeek.start_date)
      setFilterDateTo(selectedWeek.end_date)
    } else {
      setFilterDateFrom('')
      setFilterDateTo('')
    }
    setTxPage(1)
  }, [selectedWeek?.id, selectedWeek?.start_date, selectedWeek?.end_date])

  // ─── Barberos activos de la sucursal (para poblar los filtros) ─────
  useEffect(() => {
    if (!selectedBranch) { setBranchBarbers([]); return }
    let cancel = false
    getBarbersByBranch(selectedBranch)
      .then((bs) => { if (!cancel) setBranchBarbers(bs) })
      .catch(() => { if (!cancel) setBranchBarbers([]) })
    return () => { cancel = true }
  }, [selectedBranch])

  // ─── Realtime: suscripción live cuando la semana está abierta ─────
  useEffect(() => {
    if (tab !== 'live' || !selectedWeek || selectedWeek.status !== 'open') return
    const channel = supabase
      .channel(`live-week-${selectedWeek.id}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'transactions', filter: `week_id=eq.${selectedWeek.id}` },
        async () => {
          const data = await getWeekTransactions(selectedWeek.id)
          setLiveTransactions(data)
        }
      )
      .subscribe()
    return () => { supabase.removeChannel(channel) }
  }, [tab, selectedWeek])

  // ─── Realtime: auto-refresh en pestaña transacciones ──────────────
  useEffect(() => {
    if (tab !== 'transacciones' || !selectedWeek || selectedWeek.status !== 'open') return
    const channel = supabase
      .channel(`tx-tab-week-${selectedWeek.id}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'transactions', filter: `week_id=eq.${selectedWeek.id}` },
        async () => {
          setTransactions(await getWeekTransactions(selectedWeek.id))
        }
      )
      .subscribe()
    return () => { supabase.removeChannel(channel) }
  }, [tab, selectedWeek])

  // ─── Realtime: pestaña liquidaciones (settlements + expenses de la semana) ──
  // Sin guard de 'open': las liquidaciones se confirman/pagan en semanas cerradas.
  useEffect(() => {
    if (tab !== 'liquidaciones' || !selectedWeek) return
    const reload = async () => {
      const [settlData, expData] = await Promise.all([
        getSettlementsForWeek(selectedWeek.id),
        getExpensesByWeek(selectedWeek.id),
      ])
      setSettlements(settlData)
      setExpenses(expData)
    }
    const channel = supabase
      .channel(`liq-week-${selectedWeek.id}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'settlements', filter: `week_id=eq.${selectedWeek.id}` }, reload)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'expenses', filter: `week_id=eq.${selectedWeek.id}` }, reload)
      .subscribe()
    return () => { supabase.removeChannel(channel) }
  }, [tab, selectedWeek])

  // ─── Acciones ──────────────────────────────────────────────────────

  async function handleCloseWeek() {
    if (!selectedWeek || !currentUserId) return
    const weekIdx = weeks.findIndex((w) => w.id === selectedWeek.id)
    const weekDisplayNum = weekIdx + 1
    if (!(await confirmDialog(`¿Cerrar la Semana ${weekDisplayNum}? Se calcularán todas las liquidaciones.`))) return
    try {
      setActionLoading('close-week')
      const barbers = await getBarbersByBranch(selectedBranch)
      // Antes de cerrar: si el perfil de algún barbero cambió de modelo, preguntar
      // si se aplica (después de cerrar la semana ya no se puede corregir).
      await ofrecerAplicarModeloActual(selectedWeek)
      await closeWeek(selectedWeek.id, currentUserId)
      await calculateAllSettlementsForWeek(selectedWeek.id, barbers.map((b) => b.id))
      const ms = await getMonthsWithWeeks(selectedBranch)
      setMonths(ms)
      const updatedWeeks = ms[selectedMonthIdx]?.weeks ?? []
      setSelectedWeek(updatedWeeks.find((w) => w.id === selectedWeek.id) ?? null)
      await loadTabData()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error cerrando semana')
    } finally {
      setActionLoading(null)
    }
  }

  async function handleRecalculate() {
    if (!selectedWeek) return
    try {
      setActionLoading('recalc')
      const barbers = await getBarbersByBranch(selectedBranch)
      await ofrecerAplicarModeloActual(selectedWeek)
      await calculateAllSettlementsForWeek(selectedWeek.id, barbers.map((b) => b.id))
      await loadTabData()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error recalculando')
    } finally {
      setActionLoading(null)
    }
  }

  async function handleRecalcularSettlement(
    settlementId: string,
    weekId: string,
    barberId: string
  ) {
    try {
      setActionLoading(`recalc-${settlementId}`)
      if (selectedWeek && selectedWeek.id === weekId) {
        await ofrecerAplicarModeloActual(selectedWeek, barberId)
      }
      await recalculateSettlementFull(weekId, barberId)
      await loadTabData()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error recalculando la liquidación')
    } finally {
      setActionLoading(null)
    }
  }

  async function handlePresentismo(
    settlementId: string,
    weekId: string,
    barberId: string,
    current: boolean
  ) {
    try {
      setActionLoading(`presentismo-${settlementId}`)
      await setPresentismo(settlementId, weekId, barberId, !current)
      await loadTabData()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error actualizando presentismo')
    } finally {
      setActionLoading(null)
    }
  }

  async function handleMantenimiento(
    settlementId: string,
    weekId: string,
    barberId: string,
    current: boolean
  ) {
    try {
      setActionLoading(`mantenimiento-${settlementId}`)
      await setMantenimiento(settlementId, weekId, barberId, !current)
      await loadTabData()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error actualizando mantenimiento')
    } finally {
      setActionLoading(null)
    }
  }

  async function handleObjetivoMet(
    settlementId: string,
    weekId: string,
    barberId: string,
    current: boolean
  ) {
    try {
      setActionLoading(`objetivo-${settlementId}`)
      await setObjetivoMet(settlementId, weekId, barberId, !current)
      await loadTabData()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error actualizando el objetivo')
    } finally {
      setActionLoading(null)
    }
  }

  async function handleSetObjetivoPct(settlementId: string, pct: number | null) {
    try {
      setActionLoading(`objetivo-pct-${settlementId}`)
      await setObjetivoPct(settlementId, pct)
      await loadTabData()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error actualizando el objetivo')
    } finally {
      setActionLoading(null)
    }
  }

  async function handleDeleteTransaction(txId: string) {
    setConfirmDeleteTxId(null)
    try {
      setActionLoading(`tx-del-${txId}`)
      await deleteTransaction(txId)
      await loadTabData()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error al eliminar la transacción')
    } finally {
      setActionLoading(null)
    }
  }

  async function handleSetPresentismoOverride(
    settlementId: string,
    weekId: string,
    barberId: string,
    amount: number | null
  ) {
    try {
      setActionLoading(`presentismo-${settlementId}`)
      await setBonusPresentismoOverride(settlementId, weekId, barberId, amount)
      await loadTabData()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error ajustando presentismo')
    } finally {
      setActionLoading(null)
    }
  }

  async function handleSetMantenimientoOverride(
    settlementId: string,
    weekId: string,
    barberId: string,
    amount: number | null
  ) {
    try {
      setActionLoading(`mantenimiento-${settlementId}`)
      await setBonusMantenimientoOverride(settlementId, weekId, barberId, amount)
      await loadTabData()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error ajustando mantenimiento')
    } finally {
      setActionLoading(null)
    }
  }


  async function handleConfirmSettlement(settlementId: string) {
    try {
      setActionLoading(`confirm-${settlementId}`)
      await confirmSettlement(settlementId)
      await loadTabData()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error confirmando liquidación')
    } finally {
      setActionLoading(null)
    }
  }

  async function handleMarkPaid(s: SettlementWithBarber) {
    // Si el barbero debía (liquidación negativa), abrir primero el modal de
    // devolución. Marcar como pagada se hace recién al confirmar dentro del
    // modal (cancelar o cerrar NO cambia el estado). Opción C.
    // Alquiler de box: el net_payable negativo es solo el neteo día a día del
    // alquiler devengado (ver "A pagar"), no una deuda real del barbero — el
    // alquiler total de la semana se cobra igual. No corresponde el modal de
    // devolución acá, se marca pagado directo.
    if (s.net_payable < 0 && settlementCompensation(s) !== 'box_rental') {
      setDebtModal({
        settlementId: s.id,
        barberId:     s.barber_id,
        branchId:     s.branch_id,
        barberName:   s.barber.full_name,
        outstanding:  -s.net_payable,
      })
      return
    }
    try {
      setActionLoading(`paid-${s.id}`)
      await markSettlementPaid(s.id)
      await loadTabData()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error marcando como pagado')
    } finally {
      setActionLoading(null)
    }
  }

  async function handleDeleteSettlement(settlementId: string) {
    setConfirmDeleteSettlId(null)
    try {
      setActionLoading(`delete-${settlementId}`)
      const { weekReverted } = await deleteSettlement(settlementId)
      if (weekReverted && selectedWeek) {
        const ms = await getMonthsWithWeeks(selectedBranch)
        setMonths(ms)
        const updatedWeeks = ms[selectedMonthIdx]?.weeks ?? []
        setSelectedWeek(updatedWeeks.find((w) => w.id === selectedWeek.id) ?? null)
      }
      await loadTabData()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error al eliminar liquidación')
    } finally {
      setActionLoading(null)
    }
  }

  async function handleCancelSettlement(settlementId: string) {
    setConfirmCancelSettlId(null)
    try {
      setActionLoading(`cancel-${settlementId}`)
      const { weekReverted } = await cancelSettlement(settlementId)
      if (weekReverted && selectedWeek) {
        const ms = await getMonthsWithWeeks(selectedBranch)
        setMonths(ms)
        const updatedWeeks = ms[selectedMonthIdx]?.weeks ?? []
        setSelectedWeek(updatedWeeks.find((w) => w.id === selectedWeek.id) ?? null)
      }
      await loadTabData()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error al anular liquidación')
    } finally {
      setActionLoading(null)
    }
  }

  // ─── KPIs de la semana ─────────────────────────────────────────────
  const kpis = {
    grossTotal: settlements.reduce((s, x) => s + x.gross_amount, 0),
    branchTotal: settlements.reduce((s, x) => s + (x.gross_amount - x.barber_gross - x.bonus_presentismo - x.bonus_mantenimiento - x.bonus_objetivo_pct), 0),
    // Total que cobra el barbero (comisión + bonos + VIP = total_earned), todos los
    // barberos. Incluye el VIP a propósito: es plata que se lleva el barbero, así que
    // restarla del facturado es lo que da la ganancia real de la barbería (branchTotal).
    barberTotal: settlements.reduce((s, x) => s + x.total_earned, 0),
    vipTotal: settlements.reduce((s, x) => s + x.vip_amount, 0),
    totalPayable: settlements.reduce((s, x) => s + Math.max(x.net_payable, 0), 0),
    totalCuts: settlements.reduce((s, x) => s + x.total_cuts, 0),
    cashTotal: settlements.reduce((s, x) => s + x.cash_amount, 0),
    transferTotal: settlements.reduce((s, x) => s + x.transfer_amount, 0),
    cardTotal: settlements.reduce((s, x) => s + x.card_amount, 0),
    barberCount: new Set(settlements.map((s) => s.barber_id)).size,
  }

  // ─── RENDER ────────────────────────────────────────────────────────
  if (loading) return <AdminLoadingScreen />
  if (error) return <AdminErrorScreen message={error} onRetry={() => setError(null)} />

  return (
    <div className="admin-app">
      {/* ── HEADER WRAPPER (sticky) ── */}
      <div className="admin-header-wrapper">

        {/* ── Barra de marca ── */}
        <div className="admin-brand-bar">
          <span className="admin-logo">VALHALLA</span>
          <span className="admin-badge">Admin</span>
          <span className="admin-brand-separator">·</span>
          <span className="admin-brand-branch">
            {branches.find((b) => b.id === selectedBranch)?.name ?? '—'}
          </span>
          {branches.length > 1 && (
            <button
              onClick={() => router.push('/admin/select-branch')}
              className="admin-brand-switch"
              title="Cambiar de sucursal"
            >
              cambiar
            </button>
          )}
          {adminName && (
            <span className="admin-brand-greeting" title={adminName}>
              Hola, {adminName.split(' ')[0]} <span aria-hidden="true">👋</span>
            </span>
          )}
        </div>

        {/* ── Barra de controles ── */}
        <header className="admin-topbar">
          {/* Izquierda: semana */}
          <div className="admin-topbar-left">
            {months.length > 0 && (
              <div className="month-nav">
                <button
                  className="month-nav-arrow"
                  disabled={selectedMonthIdx === 0}
                  onClick={() => {
                    const idx = selectedMonthIdx - 1
                    setSelectedMonthIdx(idx)
                    const ws = months[idx]?.weeks ?? []
                    setSelectedWeek(ws.find((w) => w.status === 'open') ?? ws[ws.length - 1] ?? null)
                  }}
                >‹</button>
                <span className="month-nav-label">
                  {MONTH_NAMES[(months[selectedMonthIdx]?.month ?? 1) - 1]}{' '}
                  {months[selectedMonthIdx]?.year}
                </span>
                <button
                  className="month-nav-arrow"
                  disabled={selectedMonthIdx === months.length - 1}
                  onClick={() => {
                    const idx = selectedMonthIdx + 1
                    setSelectedMonthIdx(idx)
                    const ws = months[idx]?.weeks ?? []
                    setSelectedWeek(ws.find((w) => w.status === 'open') ?? ws[ws.length - 1] ?? null)
                  }}
                >›</button>
              </div>
            )}
            {weeks.length > 0 && (
              <div className="week-pills">
                {weeks.map((w, i) => (
                  <button
                    key={w.id}
                    onClick={() => setSelectedWeek(w)}
                    title={`${formatDate(w.start_date)} – ${formatDate(w.end_date)} · ${WEEK_STATUS_LABELS[w.status]}`}
                    className={[
                      'week-pill',
                      selectedWeek?.id === w.id ? 'week-pill--active' : '',
                      w.status === 'open' ? 'week-pill--open' : '',
                      w.status === 'paid' ? 'week-pill--paid' : '',
                    ].join(' ')}
                  >
                    S{i + 1}
                  </button>
                ))}
              </div>
            )}
            {selectedWeek?.status === 'open' && (
              <button
                onClick={handleCloseWeek}
                disabled={actionLoading === 'close-week'}
                className="admin-btn admin-btn--danger"
              >
                {actionLoading === 'close-week' ? 'Cerrando...' : 'Cerrar semana'}
              </button>
            )}
            {selectedWeek && selectedWeek.status !== 'open' && (
              <button
                onClick={handleRecalculate}
                disabled={actionLoading === 'recalc'}
                className="admin-btn admin-btn--ghost"
              >
                {actionLoading === 'recalc' ? 'Recalculando...' : '↺ Recalcular'}
              </button>
            )}
          </div>

          {/* Derecha: navegación a secciones */}
          <div className="admin-topbar-right">
            {selectedWeek?.status === 'open' && (
              <button
                onClick={() => setShowManualCut(true)}
                className="admin-btn admin-btn--primary"
                title="Registrar un corte de un barbero en cualquier día de la semana"
              >
                + Registrar corte
              </button>
            )}
          </div>
        </header>

        {/* ── TABS (dentro del sticky para que no se oculten al scrollear) ── */}
        <div className="admin-tabs">
          {((['live', 'liquidaciones', 'transacciones', 'adelantos'] as Tab[])
            .filter((t) => t !== 'live' || selectedWeek?.status === 'open')
          ).map((t) => (
            <button
              key={t}
              onClick={() => setTab(t)}
              className={`admin-tab ${tab === t ? 'admin-tab--active' : ''}`}
            >
              {TAB_LABELS[t]}
            </button>
          ))}
        </div>

        {/* ── KPIs de liquidaciones: dentro del header sticky para que queden fijos ── */}
        {tab === 'liquidaciones' && selectedWeek && (
          <div className="kpi-strip">
            <KpiCard
              label="Facturado bruto"
              value={formatARS(kpis.grossTotal)}
              sub={`${kpis.totalCuts} cortes`}
              tooltip="Lo facturado en los cortes de la semana."
            />
            <KpiCard
              label="Para la barbería"
              value={formatARS(kpis.branchTotal)}
              accent="positive"
              tooltip="Lo que queda del facturado tras comisiones y bonos."
            />
            <KpiCard
              label="Total barbero"
              value={formatARS(kpis.barberTotal)}
              sub={kpis.vipTotal > 0 ? `incl. ${formatARS(kpis.vipTotal)} VIP` : undefined}
              tooltip="Lo que ganan los barberos: comisión + bonos + lo que se llevan por cortes con beneficio VIP (total devengado de la semana)."
            />
            <KpiCard
              label="A pagar barberos"
              value={formatARS(kpis.totalPayable)}
              accent="warning"
              tooltip="Neto a pagar a los barberos."
            />
            <KpiCard
              label="Efectivo"
              value={formatARS(kpis.cashTotal)}
              sub="en caja"
              tooltip="Total cobrado en efectivo."
            />
            <KpiCard
              label="Transferencias"
              value={formatARS(kpis.transferTotal)}
              tooltip="Total cobrado por transferencia."
            />
          </div>
        )}

      </div>

      {/* ── Aviso: los WhatsApp a clientes no se están enviando (solo si hay un corte) ── */}
      {canUseTurnero(currentUserId) && <WhatsAppAlert />}

      {/* ── Banner: alerta de año próximo no cargado ── */}
      {showYearBanner && (
        <div className="year-banner">
          <div className="year-banner__msg">
            <span className="year-banner__icon">⚠</span>
            <span>
              El año <strong>{new Date().getFullYear() + 1}</strong> todavía no está cargado en esta sucursal.
              Creá el calendario antes de fin de año para no perder continuidad.
            </span>
          </div>
          <div className="year-banner__actions">
            <Link href="/admin/configuracion" className="year-banner__btn">
              Ir a Configuración
            </Link>
            <button onClick={() => setBannerDismissed(true)} className="year-banner__dismiss" title="Ocultar">✕</button>
          </div>
        </div>
      )}

      {/* ── CONTENT ── */}
      <main className="admin-content">

        {/* ─── TAB: LIVE ─── */}
        {tab === 'live' && selectedWeek && (
          <LiveDashboard transactions={liveTransactions} weekNumber={weeks.findIndex((w) => w.id === selectedWeek.id) + 1} />
        )}

        {/* ─── TAB: LIQUIDACIONES ─── */}
        {tab === 'liquidaciones' && (() => {
          // Opciones del filtro: barberos activos de la sucursal + cualquiera
          // con liquidación en la semana (cubre barberos dados de baja con datos).
          const barberOptsSettl = (() => {
            const m = new Map<string, string>()
            for (const b of branchBarbers) m.set(b.id, b.full_name)
            for (const s of settlements) if (!m.has(s.barber_id)) m.set(s.barber_id, s.barber.full_name)
            return Array.from(m).sort((a, b) => a[1].localeCompare(b[1]))
          })()
          const hasSettlFilters = !!(settlFilterBarber || settlFilterMantenimiento || settlFilterPresentismo || settlFilterAdelantos || settlFilterAPagar || settlFilterEstado)
          const filteredSettlements = settlements.filter((s) => {
            // Mantenimiento/presentismo aplican a salary y % comisión (no a alquiler de box)
            const hasBonuses = settlementCompensation(s) !== 'box_rental'
            if (settlFilterBarber && s.barber_id !== settlFilterBarber) return false
            if (settlFilterEstado && s.status !== settlFilterEstado) return false
            if (settlFilterMantenimiento === 'na' && hasBonuses) return false
            if (settlFilterMantenimiento === 'met' && (!hasBonuses || !s.mantenimiento_met)) return false
            if (settlFilterMantenimiento === 'not_met' && (!hasBonuses || s.mantenimiento_met === true)) return false
            if (settlFilterPresentismo === 'na' && hasBonuses) return false
            if (settlFilterPresentismo === 'met' && (!hasBonuses || !s.presentismo_met)) return false
            if (settlFilterPresentismo === 'not_met' && (!hasBonuses || s.presentismo_met === true)) return false
            if (settlFilterAdelantos === 'with' && s.advances_deducted <= 0) return false
            if (settlFilterAdelantos === 'without' && s.advances_deducted > 0) return false
            if (settlFilterAPagar === 'positive' && s.net_payable < 0) return false
            if (settlFilterAPagar === 'negative' && s.net_payable >= 0) return false
            return true
          })
          // Filas fijas: orden alfabético por nombre del barbero (columna Barbero).
          .sort((a, b) => a.barber.full_name.localeCompare(b.barber.full_name, 'es', { sensitivity: 'base' }))
          // Paginación: recorta la grilla a la página actual (los TOTALES siguen sobre todo el filtro)
          const settlTotalPages = Math.max(1, Math.ceil(filteredSettlements.length / settlPageSize))
          const settlCurrentPage = Math.min(settlPage, settlTotalPages)
          const settlStartIdx = (settlCurrentPage - 1) * settlPageSize
          const pagedSettlements = filteredSettlements.slice(settlStartIdx, settlStartIdx + settlPageSize)
          // Número de semana visible (igual que en las pills "S{n}")
          const settlWeekNumber = selectedWeek ? weeks.findIndex((w) => w.id === selectedWeek.id) + 1 : 0
          return (
          <div>
          {settlements.length > 0 && (
            <div className="filter-bar">
              {selectedWeek && (
                <span className="week-chip" title={`Liquidaciones de la Semana ${settlWeekNumber}`}>
                  📅 Semana {settlWeekNumber} · {formatDate(selectedWeek.start_date)}–{formatDate(selectedWeek.end_date)}
                </span>
              )}
              <select value={settlFilterBarber} onChange={(e) => setSettlFilterBarber(e.target.value)} className="filter-input">
                <option value="">Todos los barberos</option>
                {barberOptsSettl.map(([id, name]) => (
                  <option key={id} value={id}>{name}</option>
                ))}
              </select>
              <select value={settlFilterEstado} onChange={(e) => setSettlFilterEstado(e.target.value)} className="filter-input">
                <option value="">Todos los estados</option>
                <option value="draft">Borrador</option>
                <option value="confirmed">Confirmado</option>
                <option value="paid">Pagado</option>
              </select>
              <select value={settlFilterMantenimiento} onChange={(e) => setSettlFilterMantenimiento(e.target.value)} className="filter-input">
                <option value="">Mantenimiento (todos)</option>
                <option value="met">Mantenimiento cumplido</option>
                <option value="not_met">No cumplido</option>
                <option value="na">No aplica</option>
              </select>
              <select value={settlFilterPresentismo} onChange={(e) => setSettlFilterPresentismo(e.target.value)} className="filter-input">
                <option value="">Presentismo (todos)</option>
                <option value="met">Presentismo ok</option>
                <option value="not_met">Sin presentismo</option>
                <option value="na">No aplica</option>
              </select>
              <select value={settlFilterAdelantos} onChange={(e) => setSettlFilterAdelantos(e.target.value)} className="filter-input">
                <option value="">Adelantos (todos)</option>
                <option value="with">Con adelantos</option>
                <option value="without">Sin adelantos</option>
              </select>
              <select value={settlFilterAPagar} onChange={(e) => setSettlFilterAPagar(e.target.value)} className="filter-input">
                <option value="">A pagar (todos)</option>
                <option value="positive">A cobrar</option>
                <option value="negative">Debe</option>
              </select>
              {hasSettlFilters && (
                <button
                  onClick={() => { setSettlFilterBarber(''); setSettlFilterMantenimiento(''); setSettlFilterPresentismo(''); setSettlFilterAdelantos(''); setSettlFilterAPagar(''); setSettlFilterEstado(''); setSettlPage(1) }}
                  className="filter-clear"
                >
                  ✕ Limpiar
                </button>
              )}
              <span className="filter-count">{filteredSettlements.length} resultado{filteredSettlements.length !== 1 ? 's' : ''}</span>
            </div>
          )}
          <div className="admin-table-wrap">
            {settlements.length === 0 ? (
              <EmptyState message="No hay liquidaciones para esta semana. Cerrá la semana para generarlas." />
            ) : filteredSettlements.length === 0 ? (
              <EmptyState message="Sin resultados para los filtros aplicados." />
            ) : (
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Barbero</th>
                    <th>Cortes</th>
                    <th title="Todo lo que pagaron los clientes en la semana, incluidos los cortes con beneficio VIP.">Facturado bruto</th>
                    <th title="El bruto menos los cortes con beneficio VIP: es la base sobre la que se calcula la comisión.">Facturado neto</th>
                    <th title="Cortes con beneficio VIP: el barbero se lleva el 100% y ya se lo llevó. Informativo: no se liquida.">Ingresos por benef. VIP</th>
                    <th title="Lo ganado por comisión convencional (para el barbero nuevo, solo los días que superaron el doble de 2 cortes clásicos).">Comisión base</th>
                    <th title="Barbero nuevo: lo que se llevó los días que no superaron el doble (valor de 2 cortes clásicos por día).">Básico</th>
                    <th>Presentismo</th>
                    <th>Mantenimiento</th>
                    <th title="% cargado a mano por el admin para esta liquidación, sobre el facturado neto.">Objetivo</th>
                    <th>Alquiler box</th>
                    <th>Total ganado</th>
                    <th>Total cobrado</th>
                    <th>Adelantos</th>
                    <th className="th-highlight">A pagar</th>
                    <th>Estado</th>
                    <th>Acciones</th>
                  </tr>
                </thead>
                <tbody>
                  {pagedSettlements.map((s) => {
                    const hasBonuses = settlementCompensation(s) !== 'box_rental'
                    // Bono de mantenimiento: bloqueado si al barbero le falta al
                    // menos una tarea de la planilla de esta semana.
                    const maint = maintenanceGate(maintStatus, s.barber_id)
                    const isBoxRentalRow = settlementCompensation(s) === 'box_rental'
                    const isPositive = s.net_payable >= 0
                    // Deuda saldada: liquidación negativa ya marcada como pagada.
                    // Ya no debe nada, así que no se muestra como "Debe" ni en rojo.
                    const isSettledDebt = s.status === 'paid' && s.net_payable < 0
                    const loadingKey = actionLoading
                    // Alquiler de box: el neteo es SEMANAL (alquiler diario × días con
                    // cortes), no día a día — que un día puntual no cubra el alquiler no
                    // es una "deuda" en rojo, es normal y se compensa dentro de la misma
                    // semana. No pintamos la fila en rojo por eso.
                    return (
                      <tr key={s.id} className={!isBoxRentalRow && !isPositive && !isSettledDebt ? 'tr-danger' : ''}>
                        <td>
                          <div className="barber-cell">
                            <div className="barber-avatar">
                              {s.barber.full_name.split(' ').map((n) => n[0]).join('').slice(0, 2)}
                            </div>
                            <div>
                              <p className="barber-name">{s.barber.full_name}</p>
                              <p className="barber-type">
                                {settlementCompensation(s) === 'percentage' ? '% comisión' : settlementCompensation(s) === 'box_rental' ? 'Alquiler box' : 'Salario'}
                              </p>
                            </div>
                          </div>
                        </td>
                        <td className="td-center">{s.total_cuts}</td>
                        <td>
                          {formatARS(s.gross_amount)}
                          {s.vip_amount > 0 && (
                            <div className="td-subnote">incl. {formatARS(s.vip_amount)} VIP</div>
                          )}
                        </td>
                        <td>
                          {formatARS(settlFacturadoNeto(s))}
                          {s.vip_amount > 0 && (
                            <div className="td-subnote">{formatARS(s.gross_amount)} − {formatARS(s.vip_amount)}</div>
                          )}
                        </td>
                        <td>
                          {s.vip_amount > 0 ? (
                            <>
                              <span className="badge badge--violet" title="El barbero se lleva el 100% de estos cortes; la barbería no gana nada. Ya cobrado, no se liquida.">{formatARS(s.vip_amount)}</span>
                              <div className="td-subnote">100% al barbero</div>
                            </>
                          ) : <span className="td-na">—</span>}
                        </td>
                        <td>
                          {hasBonuses ? (
                            <>
                              {formatARS(settlComisionBase(s))}
                              {s.barber_basico > 0 ? (
                                s.barber_comision_facturado > 0 && (
                                  <div className="td-subnote">
                                    {/* Comisión SIN VIP sobre el facturado de los días que comisionaron.
                                        barber_comision incluye el VIP (mig. 038): usar settlComisionBase. */}
                                    {Math.round((settlComisionBase(s) / s.barber_comision_facturado) * 100)}% de {formatARS(s.barber_comision_facturado)}
                                  </div>
                                )
                              ) : (
                                settlComisionPct(s) != null && (
                                  <div className="td-subnote">{settlComisionPct(s)}% de {formatARS(settlFacturadoNeto(s))}</div>
                                )
                              )}
                            </>
                          ) : <span className="td-na">—</span>}
                        </td>
                        <td>
                          {hasBonuses && s.barber_basico > 0 ? (
                            <>
                              {formatARS(settlBasico(s))}
                              <div className="td-subnote">{s.barber_basico_dias} día{s.barber_basico_dias !== 1 ? 's' : ''}</div>
                            </>
                          ) : <span className="td-na">—</span>}
                        </td>
                        <td>
                          {hasBonuses ? (
                            s.status === 'draft' ? (
                              <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                                <button
                                  onClick={() => handlePresentismo(s.id, s.week_id, s.barber_id, s.presentismo_met ?? false)}
                                  disabled={loadingKey === `presentismo-${s.id}`}
                                  className={`toggle-btn ${s.presentismo_met ? 'toggle-btn--on' : 'toggle-btn--off'}`}
                                >
                                  {s.presentismo_met ? 'Sí' : 'No'}
                                </button>
                                {s.presentismo_met && (
                                  <>
                                    <CurrencyInputInline
                                      key={`pres-${s.id}-${s.bonus_presentismo}`}
                                      defaultValue={s.bonus_presentismo || ''}
                                      disabled={loadingKey === `presentismo-${s.id}`}
                                      // Solo el barbero nuevo puede tipear un ajuste negativo (descuento).
                                      allowNegative={s.barber.is_new_barber === true}
                                      onCommit={(next) => {
                                        if (Math.abs(next - s.bonus_presentismo) > 0.001) {
                                          handleSetPresentismoOverride(s.id, s.week_id, s.barber_id, next)
                                        }
                                      }}
                                      className="filter-input"
                                      style={{ width: 96 }}
                                      title={s.barber.is_new_barber ? 'Monto del bono (editable a mano; admite negativo)' : 'Monto del bono (editable a mano)'}
                                    />
                                    {s.bonus_presentismo_override != null && (
                                      <button
                                        type="button"
                                        title="Volver al cálculo automático"
                                        onClick={() => handleSetPresentismoOverride(s.id, s.week_id, s.barber_id, null)}
                                        className="admin-btn admin-btn--ghost"
                                        style={{ padding: '0.25rem 0.5rem' }}
                                      >↺ auto</button>
                                    )}
                                  </>
                                )}
                              </div>
                            ) : (
                              <span className={`badge ${s.presentismo_met ? 'badge--green' : 'badge--red'}`}>
                                {s.presentismo_met ? `Sí · ${formatARS(s.bonus_presentismo)}` : 'No'}
                              </span>
                            )
                          ) : (
                            <span className="td-na">—</span>
                          )}
                        </td>
                        <td>
                          {hasBonuses ? (
                            s.status === 'draft' ? (
                              <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                                <button
                                  onClick={() => handleMantenimiento(s.id, s.week_id, s.barber_id, s.mantenimiento_met ?? false)}
                                  // El bloqueo impide ACTIVAR el bono, nunca desactivarlo: si
                                  // quedó en Sí y después apareció una tarea pendiente, el admin
                                  // tiene que poder corregirlo.
                                  disabled={loadingKey === `mantenimiento-${s.id}` || loadingMaint || (maint.blocked && !s.mantenimiento_met)}
                                  title={maint.blocked ? maint.reason : undefined}
                                  className={`toggle-btn ${s.mantenimiento_met ? 'toggle-btn--on' : 'toggle-btn--off'}`}
                                >
                                  {/* El label refleja el dato real: nunca "No" con el bono en Sí. */}
                                  {s.mantenimiento_met ? 'Sí' : maint.blocked ? '🔒 No' : 'No'}
                                </button>
                                {maint.blocked && s.mantenimiento_met && (
                                  <span title={maint.reason} style={{ color: '#f59e0b', fontSize: '0.85rem' }}>⚠</span>
                                )}
                                {s.mantenimiento_met && (
                                  <>
                                    <CurrencyInputInline
                                      key={`mant-${s.id}-${s.bonus_mantenimiento}`}
                                      defaultValue={s.bonus_mantenimiento || ''}
                                      // El monto a mano es la otra puerta al bono: si el toggle
                                      // está bloqueado, escribir el importe lo saltearía.
                                      disabled={loadingKey === `mantenimiento-${s.id}` || loadingMaint || maint.blocked}
                                      // Solo el barbero nuevo puede tipear un ajuste negativo (descuento).
                                      allowNegative={s.barber.is_new_barber === true}
                                      onCommit={(next) => {
                                        if (Math.abs(next - s.bonus_mantenimiento) > 0.001) {
                                          handleSetMantenimientoOverride(s.id, s.week_id, s.barber_id, next)
                                        }
                                      }}
                                      className="filter-input"
                                      style={{ width: 96 }}
                                      title={maint.blocked ? maint.reason : s.barber.is_new_barber ? 'Monto del bono (editable a mano; admite negativo)' : 'Monto del bono (editable a mano)'}
                                    />
                                    {s.bonus_mantenimiento_override != null && (
                                      <button
                                        type="button"
                                        disabled={loadingKey === `mantenimiento-${s.id}` || loadingMaint || maint.blocked}
                                        title={maint.blocked ? maint.reason : 'Volver al cálculo automático'}
                                        onClick={() => handleSetMantenimientoOverride(s.id, s.week_id, s.barber_id, null)}
                                        className="admin-btn admin-btn--ghost"
                                        style={{ padding: '0.25rem 0.5rem' }}
                                      >↺ auto</button>
                                    )}
                                  </>
                                )}
                              </div>
                            ) : (
                              // Confirmada o pagada: el toggle no se dibuja, pero si el bono
                              // quedó en Sí con tareas pendientes se marca, para que el
                              // incumplimiento no quede escondido. No cambia el dato.
                              <span
                                className={`badge ${s.mantenimiento_met ? 'badge--green' : 'badge--red'}`}
                                title={maint.blocked && s.mantenimiento_met ? maint.reason : undefined}
                              >
                                {s.mantenimiento_met
                                  ? `${maint.blocked ? '⚠ ' : ''}Sí · ${formatARS(s.bonus_mantenimiento)}`
                                  : 'No'}
                              </span>
                            )
                          ) : (
                            <span className="td-na">—</span>
                          )}
                        </td>
                        <td>
                          {hasBonuses ? (
                            s.status === 'draft' ? (
                              <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                                <button
                                  onClick={() => handleObjetivoMet(s.id, s.week_id, s.barber_id, s.objetivo_met ?? false)}
                                  disabled={loadingKey === `objetivo-${s.id}`}
                                  className={`toggle-btn ${s.objetivo_met ? 'toggle-btn--on' : 'toggle-btn--off'}`}
                                >
                                  {s.objetivo_met ? 'Sí' : 'No'}
                                </button>
                                {s.objetivo_met && (
                                  <>
                                    <input
                                      key={`obj-pct-${s.id}-${s.objetivo_pct}`}
                                      type="number"
                                      inputMode="decimal"
                                      step="0.01"
                                      defaultValue={s.objetivo_pct != null ? String(s.objetivo_pct * 100) : ''}
                                      disabled={loadingKey === `objetivo-pct-${s.id}`}
                                      onBlur={(e) => {
                                        const raw = e.target.value.trim()
                                        const next = raw === '' ? null : parseFloat(raw) / 100
                                        const current = s.objetivo_pct
                                        const changed = next === null ? current != null : (current == null || Math.abs(next - current) > 0.0001)
                                        if (changed) handleSetObjetivoPct(s.id, next)
                                      }}
                                      onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
                                      className="filter-input"
                                      style={{ width: 72 }}
                                      placeholder="0"
                                      autoFocus
                                      title="% sobre el facturado neto para esta liquidación"
                                    />
                                    <span className="td-muted">%</span>
                                    {s.bonus_objetivo_pct > 0 && (
                                      <span className="td-subnote">{formatARS(s.bonus_objetivo_pct)}</span>
                                    )}
                                  </>
                                )}
                              </div>
                            ) : (
                              <span className={`badge ${s.objetivo_met && s.bonus_objetivo_pct > 0 ? 'badge--green' : 'badge--red'}`}>
                                {s.objetivo_met && s.bonus_objetivo_pct > 0 ? `Sí · ${formatARS(s.bonus_objetivo_pct)}` : 'No'}
                              </span>
                            )
                          ) : (
                            <span className="td-na">—</span>
                          )}
                        </td>
                        <td>
                          {settlementCompensation(s) === 'box_rental' ? (
                            <span className="td-muted" title="Alquiler devengado: alquiler diario × días con cortes en la semana">
                              {formatARS(s.box_rent)}
                            </span>
                          ) : (
                            <span className="td-na">—</span>
                          )}
                        </td>
                        <td className="td-bold">
                          {formatARS(settlTotalGanado(s))}
                          {(() => {
                            // Los bonos pueden ser negativos (ajuste/descuento del barbero nuevo):
                            // mostrar "+ $Y" o "− $Y" según el signo.
                            const bonos = s.bonus_presentismo + s.bonus_mantenimiento + s.bonus_objetivo_pct
                            if (!hasBonuses || bonos === 0) return null
                            return (
                              <div className="td-subnote">
                                {formatARS(settlGanadoCortes(s))} {bonos < 0 ? '−' : '+'} {formatARS(Math.abs(bonos))} bonos
                              </div>
                            )
                          })()}
                        </td>
                        <td className="td-muted">
                          {(() => {
                            const v = settlTotalCobrado(s)
                            return v > 0 ? <span className="td-collected">{formatARS(v)}</span> : '—'
                          })()}
                          {s.vip_settled > 0 && (
                            <div className="td-subnote">sin benef. VIP</div>
                          )}
                        </td>
                        <td className="td-muted">
                          {s.advances_deducted > 0 ? (
                            <button
                              type="button"
                              onClick={() => openAdvancesDetail(s.barber_id, s.branch_id, s.barber.full_name)}
                              className="td-advance td-advance--btn"
                              title="Ver detalle de adelantos aplicados"
                            >
                              {formatARS(s.advances_deducted)} <span className="td-advance__icon">›</span>
                            </button>
                          ) : '—'}
                        </td>
                        <td>
                          {isBoxRentalRow ? (
                            // Alquiler de box: acá se muestra el alquiler devengado de la
                            // semana completa (mismo valor que la columna "Alquiler box"),
                            // no el neteo día a día. Al marcar la liquidación "pagado" queda
                            // saldado, sin importar cómo se cubrió día por día.
                            <span className={`net-payable ${s.status === 'paid' ? 'net-payable--pos' : ''}`}>
                              {s.status === 'paid' ? '✓ Saldado ' : ''}
                              {formatARS(s.box_rent)}
                            </span>
                          ) : (
                            <span className={`net-payable ${isPositive || isSettledDebt ? 'net-payable--pos' : 'net-payable--neg'}`}>
                              {isSettledDebt ? '✓ Saldado ' : isPositive ? '' : '↑ Debe '}
                              {formatARS(Math.abs(s.net_payable))}
                            </span>
                          )}
                        </td>
                        <td>
                          <span className={`badge badge--${s.status}`}>
                            {SETTLEMENT_STATUS_LABELS[s.status]}
                          </span>
                        </td>
                        <td>
                          <div className="action-group">
                            {s.status === 'draft' && (
                              <button
                                onClick={() => handleRecalcularSettlement(s.id, s.week_id, s.barber_id)}
                                disabled={loadingKey === `recalc-${s.id}`}
                                className="action-btn"
                                title="Recalcular con los datos actuales del barbero (comisión, presentismo, objetivo)"
                              >
                                {loadingKey === `recalc-${s.id}` ? 'Recalculando…' : 'Recalcular'}
                              </button>
                            )}
                            {s.status === 'draft' && (
                              <button
                                onClick={() => handleConfirmSettlement(s.id)}
                                disabled={loadingKey === `confirm-${s.id}`}
                                className="action-btn action-btn--confirm"
                              >
                                Confirmar
                              </button>
                            )}
                            {s.status === 'confirmed' && (
                              <button
                                onClick={() => handleMarkPaid(s)}
                                disabled={loadingKey === `paid-${s.id}`}
                                className="action-btn action-btn--pay"
                              >
                                Marcar pagado
                              </button>
                            )}
                            {s.status === 'paid' && (
                              <span className="action-done">✓ Pagado</span>
                            )}
                            {(s.status === 'confirmed' || s.status === 'paid') && (
                              confirmCancelSettlId === s.id ? (
                                <span className="flex items-center gap-1 text-xs">
                                  <span className="td-muted">¿Anular?</span>
                                  <button
                                    onClick={() => handleCancelSettlement(s.id)}
                                    disabled={loadingKey === `cancel-${s.id}`}
                                    className="action-btn action-btn--warn"
                                  >
                                    Sí
                                  </button>
                                  <button
                                    onClick={() => setConfirmCancelSettlId(null)}
                                    className="action-btn"
                                  >
                                    No
                                  </button>
                                </span>
                              ) : (
                                <button
                                  onClick={() => setConfirmCancelSettlId(s.id)}
                                  disabled={!!loadingKey}
                                  className="action-btn action-btn--warn"
                                  title="Devolver a borrador para corregir"
                                >
                                  Anular
                                </button>
                              )
                            )}
                            {confirmDeleteSettlId === s.id ? (
                              <span className="flex items-center gap-1 text-xs">
                                <span className="td-muted">¿Eliminar?</span>
                                <button
                                  onClick={() => handleDeleteSettlement(s.id)}
                                  disabled={loadingKey === `delete-${s.id}`}
                                  className="action-btn action-btn--danger"
                                >
                                  Sí
                                </button>
                                <button
                                  onClick={() => setConfirmDeleteSettlId(null)}
                                  className="action-btn"
                                >
                                  No
                                </button>
                              </span>
                            ) : (
                              <button
                                onClick={() => setConfirmDeleteSettlId(s.id)}
                                disabled={!!loadingKey}
                                className="action-btn action-btn--danger"
                              >
                                Eliminar
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
                <tfoot>
                  <tr className="tfoot-row">
                    <td colSpan={2}><strong>TOTALES</strong></td>
                    <td><strong>{formatARS(filteredSettlements.reduce((s, x) => s + x.gross_amount, 0))}</strong></td>
                    <td><strong>{formatARS(filteredSettlements.reduce((s, x) => s + settlFacturadoNeto(x), 0))}</strong></td>
                    <td><strong>{formatARS(filteredSettlements.reduce((s, x) => s + x.vip_amount, 0))}</strong></td>
                    <td><strong>{formatARS(filteredSettlements.reduce((s, x) => s + (settlementCompensation(x) !== 'box_rental' ? settlComisionBase(x) : 0), 0))}</strong></td>
                    <td><strong>{formatARS(filteredSettlements.reduce((s, x) => s + (settlementCompensation(x) !== 'box_rental' ? settlBasico(x) : 0), 0))}</strong></td>
                    <td colSpan={4}></td>
                    <td><strong>{formatARS(filteredSettlements.reduce((s, x) => s + settlTotalGanado(x), 0))}</strong></td>
                    <td><strong>{formatARS(filteredSettlements.reduce((s, x) => s + settlTotalCobrado(x), 0))}</strong></td>
                    <td><strong>{formatARS(filteredSettlements.reduce((s, x) => s + x.advances_deducted, 0))}</strong></td>
                    <td>
                      {(() => {
                        // "A pagar" neteado: lo que la barbería paga (netos positivos) y,
                        // aparte, lo que los barberos deben (netos negativos sin saldar).
                        const aPagar = filteredSettlements.reduce((s, x) => s + Math.max(settlAPagar(x), 0), 0)
                        const deuda = filteredSettlements.reduce(
                          (s, x) => s + (settlementCompensation(x) !== 'box_rental' && x.status !== 'paid' && x.net_payable < 0 ? -x.net_payable : 0), 0)
                        return (
                          <>
                            <strong className="net-payable--pos">{formatARS(aPagar)}</strong>
                            {deuda > 0 && (
                              <div className="td-subnote net-payable--neg">Deuda {formatARS(deuda)}</div>
                            )}
                          </>
                        )
                      })()}
                    </td>
                    <td colSpan={2}></td>
                  </tr>
                </tfoot>
              </table>
            )}
          </div>
          <PaginationControls
            currentPage={settlCurrentPage}
            totalPages={settlTotalPages}
            pageSize={settlPageSize}
            totalItems={filteredSettlements.length}
            startIdx={filteredSettlements.length === 0 ? 0 : settlStartIdx + 1}
            endIdx={Math.min(settlStartIdx + settlPageSize, filteredSettlements.length)}
            canGoPrevious={settlCurrentPage > 1}
            canGoNext={settlCurrentPage < settlTotalPages}
            onPageChange={setSettlPage}
            onPageSizeChange={(s) => { setSettlPageSize(s); setSettlPage(1) }}
            itemLabel="liquidaciones"
          />
          </div>
          )
        })()}

        {/* ─── TAB: TRANSACCIONES ─── */}
        {tab === 'transacciones' && (() => {
          // Opciones únicas para los selects.
          // Filtro de barbero: activos de la sucursal + cualquiera con
          // transacciones en el período (cubre barberos dados de baja con datos).
          const barberOptions = (() => {
            const m = new Map<string, string>()
            for (const b of branchBarbers) m.set(b.id, b.full_name)
            for (const t of transactions) if (!m.has(t.barber_id)) m.set(t.barber_id, t.barber.full_name)
            return Array.from(m).sort((a, b) => a[1].localeCompare(b[1]))
          })()
          const serviceOptions = Array.from(new Set(transactions.map((t) => txServiceName(t)).filter(Boolean))) as string[]
          const hasFilters = filterDateFrom || filterDateTo || filterBarber || filterMethod || filterService
          const filtered = transactions.filter((tx) => {
            if (filterDateFrom && tx.transaction_date < filterDateFrom) return false
            if (filterDateTo && tx.transaction_date > filterDateTo) return false
            if (filterBarber && tx.barber_id !== filterBarber) return false
            if (filterMethod && !txMatchesMethod(tx, filterMethod)) return false
            if (filterService && (txServiceName(tx) ?? '') !== filterService) return false
            return true
          })
          // Totales del período filtrado. Un pago mixto aporta su parte a efectivo
          // y a transferencia, y además se suma aparte en "Pagos mixtos".
          const mixedTxs = filtered.filter((t) => t.payment_method === 'mixed')
          const sumCash = filtered.reduce((s, t) => s + txCashPart(t), 0)
          const sumTransfer = filtered.reduce((s, t) => s + txTransferPart(t), 0)
          const sumMixed = mixedTxs.reduce((s, t) => s + t.amount, 0)
          // Con el filtro en Efectivo o Transferencia, cada corte muestra SOLO lo que se
          // pagó por ese medio (en un pago mixto, su parte). El reparto entre barbería y
          // barbero lo resuelve txBarberPart. Sin filtro de medio, el corte entero.
          const partOf = (t: (typeof transactions)[number]) =>
            filterMethod === 'cash' ? txCashPart(t)
              : filterMethod === 'transfer' ? txTransferPart(t)
              : t.amount
          const barberOf = (t: (typeof transactions)[number]) => txBarberPart(t, filterMethod)
          const shopOf = (t: (typeof transactions)[number]) => partOf(t) - barberOf(t)
          const txTotalPages = Math.max(1, Math.ceil(filtered.length / txPageSize))
          const txCurrent = Math.min(txPage, txTotalPages)
          const txPaged = filtered.slice((txCurrent - 1) * txPageSize, txCurrent * txPageSize)
          return (
          <div>
            {/* Barra de filtros */}
            <div className="filter-bar">
              <input
                type="date"
                value={filterDateFrom}
                onChange={(e) => setFilterDateFrom(e.target.value)}
                className="filter-input"
                title="Desde"
              />
              <input
                type="date"
                value={filterDateTo}
                onChange={(e) => setFilterDateTo(e.target.value)}
                className="filter-input"
                title="Hasta"
              />
              <select value={filterBarber} onChange={(e) => setFilterBarber(e.target.value)} className="filter-input">
                <option value="">Todos los barberos</option>
                {barberOptions.map(([id, name]) => (
                  <option key={id} value={id}>{name}</option>
                ))}
              </select>
              <select value={filterMethod} onChange={(e) => setFilterMethod(e.target.value)} className="filter-input">
                <option value="">Todos los métodos</option>
                <option value="cash">Efectivo</option>
                <option value="transfer">Transferencia</option>
                <option value="mixed">Mixto</option>
              </select>
              <select value={filterService} onChange={(e) => setFilterService(e.target.value)} className="filter-input">
                <option value="">Todos los servicios</option>
                {serviceOptions.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
              {hasFilters && (
                <button onClick={() => { setFilterDateFrom(''); setFilterDateTo(''); setFilterBarber(''); setFilterMethod(''); setFilterService('') }}
                  className="filter-clear">
                  ✕ Limpiar
                </button>
              )}
              <span className="filter-count">{filtered.length} resultado{filtered.length !== 1 ? 's' : ''}</span>
            </div>

            {filtered.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem 1.5rem', padding: '0.5rem 0.25rem 0.75rem', fontSize: '0.85rem', color: '#a1a1aa' }}>
                <span>Efectivo <strong style={{ color: '#fff' }}>{formatARS(sumCash)}</strong></span>
                <span>Transferencia <strong style={{ color: '#fff' }}>{formatARS(sumTransfer)}</strong></span>
                <span>
                  Pagos mixtos <strong style={{ color: '#fff' }}>{formatARS(sumMixed)}</strong>
                  {mixedTxs.length > 0 && ` (${mixedTxs.length})`}
                </span>
              </div>
            )}

            <div className="admin-table-wrap">
            {filtered.length === 0 ? (
              <EmptyState message="Sin resultados para los filtros aplicados." />
            ) : (
              <table className="admin-table">
                <thead>
                  <tr>
                    <th rowSpan={2}>Fecha</th>
                    <th rowSpan={2}>Barbero</th>
                    <th rowSpan={2}>Servicio</th>
                    <th rowSpan={2}>Cliente</th>
                    <th rowSpan={2}>Beneficio</th>
                    <th rowSpan={2}>Método</th>
                    <th rowSpan={2}>Total</th>
                    <th colSpan={2} style={{ textAlign: 'center' }}>Detalle</th>
                    <th rowSpan={2}>Modificado</th>
                    <th rowSpan={2}></th>
                  </tr>
                  <tr>
                    <th>Barbería</th>
                    <th>Barbero</th>
                  </tr>
                </thead>
                <tbody>
                  {txPaged.map((tx) => {
                    const barberSide = barberOf(tx)
                    const rowPart = partOf(tx)
                    return (
                    <tr key={tx.id} className={tx.is_manual_override ? 'tr-override' : ''}>
                      <td className="td-date td-left">{formatDate(tx.transaction_date)}</td>
                      <td className="td-left">{tx.barber.full_name}</td>
                      <td className="td-left">{txServiceName(tx) ?? "—"}</td>
                      <td className="td-muted td-left">{[tx.client_name, tx.client_surname].filter(Boolean).join(' ') || '—'}</td>
                      <td className="td-left">
                        {tx.benefit ? (
                          <>
                            <span className={`badge ${tx.benefit.full_amount_to_barber ? 'badge--violet' : 'badge--gray'}`}>{tx.benefit.name}</span>
                            {(tx.discount_amount ?? 0) > 0 && (
                              <div style={{ fontSize: '0.7rem', color: '#a1a1aa', marginTop: '0.2rem', whiteSpace: 'nowrap' }}>
                                −{formatARS(tx.discount_amount ?? 0)} desc.
                              </div>
                            )}
                          </>
                        ) : (tx.discount_amount ?? 0) > 0 ? (
                          <span className="td-muted" style={{ fontSize: '0.75rem' }} title={tx.discount_reason ?? ''}>
                            Desc. −{formatARS(tx.discount_amount ?? 0)}
                          </span>
                        ) : '—'}
                      </td>
                      <td>
                        <span className={`dot-badge dot-badge--${tx.payment_method}`}>
                          {PAYMENT_METHOD_LABELS[tx.payment_method]}
                        </span>
                        {tx.payment_method === 'mixed' && (
                          <div style={{ fontSize: '0.7rem', color: '#a1a1aa', marginTop: '0.2rem', whiteSpace: 'nowrap' }}>
                            {formatARS(tx.cash_amount ?? 0)} ef · {formatARS(tx.transfer_amount ?? 0)} transf
                          </div>
                        )}
                      </td>
                      <td className="td-bold">
                        {formatARS(rowPart)}
                        {rowPart !== tx.amount && (
                          <div style={{ fontSize: '0.7rem', fontWeight: 400, color: '#a1a1aa', marginTop: '0.2rem', whiteSpace: 'nowrap' }}>
                            de {formatARS(tx.amount)}
                          </div>
                        )}
                      </td>
                      <td>{formatARS(rowPart - barberSide)}</td>
                      <td>
                        {barberSide > 0
                          ? <span className="td-collected">{formatARS(barberSide)}</span>
                          : formatARS(0)}
                      </td>
                      <td>
                        {tx.is_manual_override
                          ? <span className="badge badge--orange" title={tx.override_notes ?? ''}>Editado</span>
                          : '—'}
                      </td>
                      <td>
                        <div className="action-group">
                          <button
                            onClick={() => setEditTx(tx)}
                            className="action-btn action-btn--confirm"
                          >
                            Editar
                          </button>
                          {confirmDeleteTxId === tx.id ? (
                            <span className="flex items-center gap-1 text-xs">
                              <span className="td-muted">¿Eliminar?</span>
                              <button
                                onClick={() => handleDeleteTransaction(tx.id)}
                                disabled={actionLoading === `tx-del-${tx.id}`}
                                className="action-btn action-btn--danger"
                              >
                                Sí
                              </button>
                              <button
                                onClick={() => setConfirmDeleteTxId(null)}
                                className="action-btn"
                              >
                                No
                              </button>
                            </span>
                          ) : (
                            <button
                              onClick={() => setConfirmDeleteTxId(tx.id)}
                              disabled={!!actionLoading}
                              className="action-btn action-btn--danger"
                            >
                              Eliminar
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  )})}
                </tbody>
                <tfoot>
                  <tr className="tfoot-row">
                    <td colSpan={6}><strong>{filtered.length} transacción{filtered.length !== 1 ? 'es' : ''}</strong></td>
                    <td><strong>{formatARS(filtered.reduce((s, t) => s + partOf(t), 0))}</strong></td>
                    <td><strong>{formatARS(filtered.reduce((s, t) => s + shopOf(t), 0))}</strong></td>
                    <td><strong>{formatARS(filtered.reduce((s, t) => s + barberOf(t), 0))}</strong></td>
                    <td colSpan={2}></td>
                  </tr>
                </tfoot>
              </table>
            )}
            </div>{/* /admin-table-wrap */}
            <PaginationControls
              currentPage={txCurrent}
              totalPages={txTotalPages}
              pageSize={txPageSize}
              totalItems={filtered.length}
              startIdx={filtered.length === 0 ? 0 : (txCurrent - 1) * txPageSize + 1}
              endIdx={Math.min(txCurrent * txPageSize, filtered.length)}
              canGoPrevious={txCurrent > 1}
              canGoNext={txCurrent < txTotalPages}
              onPageChange={setTxPage}
              onPageSizeChange={(s) => { setTxPageSize(s); setTxPage(1) }}
              itemLabel="transacciones"
            />
          </div>
          )
        })()}

        {/* ─── TAB: GASTOS ─── */}
        {tab === 'adelantos' && selectedBranch && (
          <AdvancesTab branchId={selectedBranch} />
        )}

        {/* ─── TAB: SALDO INICIAL ─── */}
      </main>

      {/* ── MODALES ── */}
      {editTx && (
        <EditTransactionModal
          tx={editTx}
          onClose={() => setEditTx(null)}
          onSaved={async () => {
            setEditTx(null)
            await loadTabData()
          }}
        />
      )}
      {overrideTx && (
        <OverrideSplitModal
          tx={overrideTx}
          onClose={() => setOverrideTx(null)}
          onSaved={async () => {
            setOverrideTx(null)
            await loadTabData()
          }}
        />
      )}

      {/* ── Marca de agua Flowi (fija en el centro) ── */}
      {/* ── Modal detalle de adelantos ── */}
      {advancesDetail && (
        <div className="modal-overlay" onClick={() => setAdvancesDetail(null)}>
          <div className="modal-box" style={{ maxWidth: '520px' }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>Adelantos · {advancesDetail.barberName}</h3>
              <button className="modal-close" onClick={() => setAdvancesDetail(null)}>✕</button>
            </div>
            <div className="modal-body">
              {advancesDetail.loading ? (
                <div className="flex-center" style={{ padding: '2rem' }}>
                  <div className="admin-loader" />
                </div>
              ) : advancesDetail.advances.length === 0 ? (
                <div className="empty-state"><p>Sin adelantos pendientes/autorizados.</p></div>
              ) : (
                <>
                  <p style={{ fontSize: '0.8rem', color: '#a1a1aa', margin: '0 0 0.75rem' }}>
                    Estos {advancesDetail.advances.length} adelantos se restan del neto a pagar.
                    Al marcar la liquidación como <strong>pagada</strong>, pasan a estado <code>deducted</code>.
                  </p>
                  <div className="advances-detail-list">
                    {advancesDetail.advances.map((a) => (
                      <div key={a.id} className="advances-detail-row">
                        <div className="advances-detail-row__left">
                          <span className="advances-detail-row__date">
                            {new Date(a.advance_date + 'T12:00:00').toLocaleDateString('es-AR', { day: '2-digit', month: 'short' })}
                          </span>
                          <span className={`badge badge--${a.status === 'approved' ? 'green' : 'violet'}`}>
                            {a.status === 'approved' ? 'Autorizado' : 'Pendiente'}
                          </span>
                          {a.reason && <span className="advances-detail-row__reason">{a.reason}</span>}
                        </div>
                        <span className="advances-detail-row__amount">{formatARS(a.amount)}</span>
                      </div>
                    ))}
                  </div>
                  <div className="advances-detail-total">
                    <span>Total descontado</span>
                    <strong>{formatARS(advancesDetail.advances.reduce((s, a) => s + a.amount, 0))}</strong>
                  </div>
                </>
              )}
            </div>
            <div className="modal-footer">
              <button className="admin-btn admin-btn--ghost" onClick={() => setAdvancesDetail(null)}>Cerrar</button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Registrar corte manual (admin) */}
      {showManualCut && selectedWeek && selectedBranch && currentUserId && (
        <ManualCutModal
          branchId={selectedBranch}
          weekId={selectedWeek.id}
          weekStartDate={selectedWeek.start_date}
          weekEndDate={selectedWeek.end_date}
          adminId={currentUserId}
          onClose={() => setShowManualCut(false)}
          onSuccess={() => {
            setShowManualCut(false)
            // Forzar reload de transactions via cambio de referencia
            setSelectedWeek((w) => (w ? { ...w } : null))
          }}
        />
      )}

      {/* Modal: Registrar devolución de deuda del barbero (Opción C).
          Marcar la liquidación como pagada se ejecuta al confirmar (no al abrir),
          para que cancelar/cerrar no deje la liquidación en pagada sin querer. */}
      {debtModal && currentUserId && (
        <DebtPaymentModal
          barberId={debtModal.barberId}
          branchId={debtModal.branchId}
          barberName={debtModal.barberName}
          registeredBy={currentUserId}
          outstanding={debtModal.outstanding}
          beforeSubmit={() => markSettlementPaid(debtModal.settlementId)}
          onMarkPaidOnly={async () => {
            await markSettlementPaid(debtModal.settlementId)
            setDebtModal(null)
            await loadTabData()
          }}
          onClose={() => setDebtModal(null)}
          onSuccess={() => { setDebtModal(null); loadTabData() }}
        />
      )}

      {/* Popup: reseña a Flowi (una vez por sesión, hasta que el cliente ya haya dejado una) */}
      {showFlowyReviewModal && selectedBranch && (
        <FlowyReviewAdminModal
          branchId={selectedBranch}
          adminName={adminName}
          onClose={() => {
            sessionStorage.setItem('flowy_admin_review_prompted', '1')
            setShowFlowyReviewModal(false)
          }}
          onDone={() => sessionStorage.setItem('flowy_admin_review_prompted', '1')}
        />
      )}

      <div className="admin-watermark" aria-hidden="true">
        <svg viewBox="0 0 16 16" fill="none" className="admin-watermark__icon">
          <circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.5"/>
          <path d="M5 8.5h3.5M5 6h6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
        </svg>
        <span className="admin-watermark__text">Flowi Management</span>
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────
// SUB-COMPONENTES
// ─────────────────────────────────────────────────────────────────────────

function KpiCard({
  label,
  value,
  sub,
  accent,
  tooltip,
}: {
  label: string
  value: string
  sub?: string
  accent?: 'positive' | 'negative' | 'warning'
  tooltip?: string
}) {
  const colorMap = {
    positive: '#34d399',
    negative: '#f87171',
    warning: '#f59e0b',
  }
  const color = accent ? colorMap[accent] : 'inherit'
  return (
    <div className={`kpi-card${tooltip ? ' kpi-card--tip' : ''}`}>
      <p className="kpi-label">
        {label}
        {tooltip && <span className="kpi-info" aria-hidden="true">ⓘ</span>}
      </p>
      <p className="kpi-value" style={{ color }}>{value}</p>
      {sub && <p className="kpi-sub">{sub}</p>}
      {tooltip && <span className="kpi-tooltip" role="tooltip">{tooltip}</span>}
    </div>
  )
}

function EmptyState({ message }: { message: string }) {
  return (
    <div className="empty-state">
      <p>{message}</p>
    </div>
  )
}

function AdminLoadingScreen() {
  return (
    <div className="admin-app flex-center">
      <div className="admin-loader" />
    </div>
  )
}

function AdminErrorScreen({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="admin-app flex-center">
      <div className="error-box">
        <p className="error-msg">{message}</p>
        <button onClick={onRetry} className="admin-btn admin-btn--primary">Reintentar</button>
      </div>
    </div>
  )
}

// ─── Modal: Editar split de transacción ───────────────────────────────────
// ─── EditTransactionModal helpers ────────────────────────────────────────
const EDIT_DAY_NAMES   = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb']
const EDIT_MONTH_NAMES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic']

function buildEditScrollDays(center: string, back = 60, forward = 7) {
  const [y, m, d] = center.split('-').map(Number)
  return Array.from({ length: back + forward + 1 }, (_, i) => {
    const dt  = new Date(y, m - 1, d - back + i)
    const str = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
    return { date: str, label: EDIT_DAY_NAMES[dt.getDay()], dayNum: dt.getDate(), month: EDIT_MONTH_NAMES[dt.getMonth()] }
  })
}

function EditSvcChip({ label, price, active, onClick }: { label: string; price: number; active: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} style={{ padding: '0.55rem 0.4rem', borderRadius: '0.5rem', textAlign: 'center', cursor: 'pointer', background: active ? '#a78bfa' : '#18181b', border: `1px solid ${active ? '#a78bfa' : '#27272a'}`, color: active ? '#0d0d0d' : '#e4e4e7', fontSize: '0.78rem', fontWeight: 600, transition: 'background 0.1s' }}>
      {label}
      {price > 0 && <span style={{ display: 'block', fontSize: '0.65rem', opacity: 0.6, marginTop: '0.15rem' }}>{formatARS(price)}</span>}
    </button>
  )
}

function EditPayChip({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} style={{ flex: 1, padding: '0.55rem', borderRadius: '0.5rem', background: active ? '#a78bfa' : '#18181b', border: `1px solid ${active ? '#a78bfa' : '#27272a'}`, color: active ? '#0d0d0d' : '#e4e4e7', fontSize: '0.85rem', fontWeight: 600, cursor: 'pointer', transition: 'background 0.1s' }}>
      {label}
    </button>
  )
}

// ─── EditTransactionModal ─────────────────────────────────────────────────
function EditTransactionModal({
  tx,
  onClose,
  onSaved,
}: {
  tx: TransactionWithRelations
  onClose: () => void
  onSaved: () => void
}) {
  const commissionRate = tx.commission_rate_snapshot ?? 0.5
  const todayStr = todayLocal()

  const [services,  setServices]  = useState<ServiceCatalog[]>([])
  const [benefits,  setBenefits]  = useState<Benefit[]>([])
  const [allWeeks,  setAllWeeks]  = useState<Week[]>([])
  const [loading,   setLoading]   = useState(true)
  const [saving,    setSaving]    = useState(false)
  const [err,       setErr]       = useState<string | null>(null)

  const [date,          setDate]          = useState(tx.transaction_date)
  const [serviceId,     setServiceId]     = useState(tx.service_id ?? '')
  const [customAmt,     setCustomAmt]     = useState(String(tx.amount + (tx.discount_amount ?? 0)))
  const [clientName,    setClientName]    = useState(tx.client_name ?? '')
  const [clientSurname, setClientSurname] = useState(tx.client_surname ?? '')
  const [discount,      setDiscount]      = useState(String(tx.discount_amount ?? 0))
  const [discountReason, setDiscountReason] = useState(tx.discount_reason ?? '')
  const [benefitId,     setBenefitId]     = useState(tx.benefit_id ?? '')
  const [method,        setMethod]        = useState<PaymentMethod | ''>(tx.payment_method === 'mixed' ? '' : tx.payment_method as PaymentMethod)
  const [splitPayment,  setSplitPayment]  = useState(tx.payment_method === 'mixed')
  const [cashPart,      setCashPart]      = useState(String(tx.cash_amount ?? ''))
  const [transferPart,  setTransferPart]  = useState(String(tx.transfer_amount ?? ''))

  const [effectiveWeekId,    setEffectiveWeekId]    = useState(tx.week_id)
  const [effectiveWeekLabel, setEffectiveWeekLabel] = useState<string | null>(null)
  // Box_rental: acumulado facturado del día (otros cortes de esa fecha, excluye este).
  const [dayOtherGross, setDayOtherGross] = useState(0)
  // Barbero nuevo: facturado NETO del día (otros cortes, excluye este) + precio del
  // corte clásico elegido para ese barbero (esquema "2 cortes clásicos" por día).
  const [dayOtherNeto, setDayOtherNeto] = useState(0)
  const [allServicesRaw, setAllServicesRaw] = useState<ServiceCatalog[]>([])

  const scrollDays = buildEditScrollDays(date)
  const dayRef  = useRef<HTMLButtonElement>(null)
  const stripRef = useRef<HTMLDivElement>(null)

  function slideLeft()  { stripRef.current?.scrollBy({ left: -132, behavior: 'smooth' }) }
  function slideRight() { stripRef.current?.scrollBy({ left:  132, behavior: 'smooth' }) }

  useEffect(() => {
    async function load() {
      try {
        const [svcs, weeks, bnfs] = await Promise.all([
          getServicesByBranch(tx.branch_id),
          getWeeksByBranch(tx.branch_id),
          getActiveBenefitsByBranch(tx.branch_id),
        ])
        setServices(svcs.filter((s) => s.is_active))
        setAllServicesRaw(svcs)
        setAllWeeks(weeks)
        setBenefits(bnfs)
      } catch (e) {
        setErr(e instanceof Error ? e.message : 'Error cargando datos')
      } finally {
        setLoading(false)
      }
    }
    load()
  }, [tx.branch_id])

  // Box_rental: cargar acumulado del día (excluyendo este corte) para calcular el
  // reparto alquiler/barbero y el saldo del alquiler diario.
  useEffect(() => {
    if (tx.barber.compensation_type !== 'box_rental') return
    getBarberDayGross(tx.barber_id, date, tx.id).then(setDayOtherGross).catch(() => {})
  }, [date, tx.barber_id, tx.id, tx.barber.compensation_type])

  // Barbero nuevo: cargar el facturado NETO del día (excluyendo este corte) para
  // previsualizar el tramo real — se calcula por DÍA, no por transacción.
  const isNewBarberPct = tx.barber.compensation_type === 'percentage' && !!tx.barber.is_new_barber
  useEffect(() => {
    if (!isNewBarberPct) return
    getBarberDayNeto(tx.barber_id, date, tx.id).then(setDayOtherNeto).catch(() => {})
  }, [date, tx.barber_id, tx.id, isNewBarberPct])

  useEffect(() => {
    if (allWeeks.length === 0) return
    const match = allWeeks.find((w) => w.start_date <= date && date <= w.end_date)
    if (match) {
      setEffectiveWeekId(match.id)
      setEffectiveWeekLabel(match.id === tx.week_id ? null : `Semana ${match.start_date} → ${match.end_date}`)
    } else {
      setEffectiveWeekId(tx.week_id)
      setEffectiveWeekLabel('⚠️ Esta fecha no pertenece a ninguna semana registrada')
    }
  }, [date, allWeeks, tx.week_id])

  useEffect(() => {
    dayRef.current?.scrollIntoView({ behavior: 'instant', block: 'nearest', inline: 'center' })
  }, [loading])

  const selectedService = services.find((s) => s.id === serviceId)
  const resolvedAmount  = customAmt ? parseFloat(customAmt) : (selectedService?.base_price ?? 0)
  const selectedBenefit = benefits.find((b) => b.id === benefitId)
  // VIP: en barberos de comisión %, la barbería absorbe el descuento y el barbero
  // se lleva el 100% del corte (branch_share 0). Sin efecto en alquiler de box.
  const isVipFull = !!selectedBenefit?.full_amount_to_barber && tx.barber.compensation_type === 'percentage'

  // Al elegir/cambiar servicio con un beneficio activo, recalcular el descuento
  // sobre el nuevo precio (mismo criterio que al registrar el corte).
  // OJO: solo cuando el admin CAMBIA el beneficio o el precio en esta sesión del
  // modal — no al montar ni al cargar el catálogo. Un descuento tipeado a mano
  // (guardado en la transacción) debe respetarse al reabrir el modal.
  const prevBenefitCalc = useRef<{ benefitId: string; amount: number } | null>(null)
  useEffect(() => {
    const prev = prevBenefitCalc.current
    prevBenefitCalc.current = { benefitId, amount: resolvedAmount }
    if (!prev) return                                                        // montaje: respetar lo guardado
    if (prev.benefitId === benefitId && prev.amount === resolvedAmount) return // solo cargó el catálogo
    if (!benefitId) return
    const b = benefits.find((x) => x.id === benefitId)
    if (!b) return
    const d = computeBenefitDiscount(b, resolvedAmount)
    setDiscount(d > 0 ? String(d) : '0')
    setDiscountReason(b.name)
  }, [benefitId, resolvedAmount, benefits])

  const discountNum     = parseFloat(discount) || 0
  const effectiveAmount = Math.max(0, resolvedAmount - discountNum)
  const cashNum         = parseFloat(cashPart) || 0
  const transferNum     = parseFloat(transferPart) || 0

  // Comisión = % sobre el monto facturado (ya con el descuento aplicado).
  // El barbero nuevo NO cambia el split por corte: su reparto por tramos se
  // resuelve sobre el total facturado en la liquidación.
  const barberShareCalc = Math.max(0, Math.min(
    Number((effectiveAmount * commissionRate).toFixed(2)),
    effectiveAmount
  ))
  const branchShareCalc = Number((effectiveAmount - barberShareCalc).toFixed(2))

  // Barbero nuevo: el esquema "2 cortes clásicos" se define por DÍA (sumando
  // todos los cortes de esa fecha), no por transacción. Acá estimamos el tramo
  // del día completo (incluyendo este corte) para no mostrar un % de comisión
  // que en la práctica no se va a aplicar si el día no supera el doble.
  const classicPrice = tx.barber.classic_service_id
    ? allServicesRaw.find((s) => s.id === tx.barber.classic_service_id)?.base_price ?? null
    : null
  const dayTramoAplica = isNewBarberPct && classicPrice != null && !isVipFull
  const dayNetoConEste = dayOtherNeto + (isVipFull ? 0 : effectiveAmount)
  const basicoDia = dayTramoAplica ? 2 * (classicPrice as number) : 0
  const dobleDia  = dayTramoAplica ? 2 * basicoDia : 0
  const diaSupraDoble = dayTramoAplica && dayNetoConEste > dobleDia
  const diaBarberShare = dayTramoAplica
    ? (dayNetoConEste <= basicoDia ? dayNetoConEste : basicoDia)
    : 0
  const diaBranchShare = Number((dayNetoConEste - diaBarberShare).toFixed(2))

  // ── Box_rental: alquiler DIARIO. Los primeros $dailyRent de cortes del día van a
  // la barbería; lo que exceda es del barbero. Reparto de ESTE corte según el
  // acumulado previo del día + saldo pendiente del alquiler.
  const isBoxRental  = tx.barber.compensation_type === 'box_rental'
  const dailyRent    = tx.barber.box_rental_amount ?? 0
  const boxToShop    = isBoxRental ? Math.min(effectiveAmount, Math.max(0, dailyRent - dayOtherGross)) : 0
  const boxToBarber  = Math.max(0, effectiveAmount - boxToShop)
  const dayRentRemaining = Math.max(0, dailyRent - (dayOtherGross + effectiveAmount))

  // NO auto-balancear el split al editar: respetamos los montos reales del corte
  // (mismo criterio que la vista del barbero). El 50/50 solo se pre-carga cuando
  // el admin activa el toggle de pago mixto a mano; si cambia el monto, ajusta el
  // split manualmente y la validación de la suma lo obliga antes de guardar.

  const splitValid = splitPayment
    ? effectiveAmount === 0 || (cashNum + transferNum > 0 && Math.abs(cashNum + transferNum - effectiveAmount) <= 1)
    : !!method
  const weekError = effectiveWeekLabel?.startsWith('⚠️')
  const isValid = !!serviceId && effectiveAmount >= 0 && !!date && splitValid && !weekError

  async function handleSave() {
    setErr(null)
    if (!serviceId)                     { setErr('Seleccioná un servicio'); return }
    if (discountNum > resolvedAmount)   { setErr('El descuento no puede superar el precio del servicio'); return }
    if (resolvedAmount < 0)             { setErr('Ingresá un monto válido'); return }
    if (weekError)                      { setErr('La fecha no pertenece a ninguna semana registrada'); return }

    let paymentMethodFinal: PaymentMethod
    let cashAmt = 0
    let transferAmt = 0

    if (effectiveAmount === 0) {
      paymentMethodFinal = 'cash'
    } else if (splitPayment) {
      if (!splitValid) { setErr(`La suma (${formatARS(cashNum + transferNum)}) debe ser igual al total (${formatARS(effectiveAmount)})`); return }
      paymentMethodFinal = 'mixed'
      cashAmt = cashNum; transferAmt = transferNum
    } else {
      if (!method) { setErr('Seleccioná un método de pago'); return }
      paymentMethodFinal = method as PaymentMethod
      cashAmt     = method === 'cash'     ? effectiveAmount : 0
      transferAmt = method === 'transfer' ? effectiveAmount : 0
    }

    // Alquiler de box DIARIO: reparto según el acumulado del día (los primeros
    // $dailyRent van a la barbería; el resto al barbero). fullEditTransaction
    // recalcula además el día completo (el umbral se corre al editar).
    // VIP (comisión %): 100% al barbero, la barbería absorbe el descuento.
    const barberShareFinal = isBoxRental ? boxToBarber : (isVipFull ? effectiveAmount : barberShareCalc)
    const branchShareFinal = isBoxRental ? boxToShop : (isVipFull ? 0 : branchShareCalc)
    // VIP (comisión %): el barbero se queda en el momento con TODO lo que pagó el
    // cliente (efectivo y transferencia), sin importar receives_transfers — en un
    // corte VIP el cliente le paga directo. Siempre cuenta como ya cobrado.
    const barberAlreadyCollected = isBoxRental
      ? boxToBarber
      : isVipFull
      ? cashAmt + transferAmt
      : (tx.barber.receives_transfers ? transferAmt : 0)

    try {
      setSaving(true)
      await fullEditTransaction(tx.id, {
        transaction_date: date,
        week_id:          effectiveWeekId,
        service_id:       serviceId || null,
        amount:           effectiveAmount,
        discount_amount:  discountNum,
        discount_reason:  discountReason.trim() || null,
        payment_method:   paymentMethodFinal,
        cash_amount:      cashAmt,
        transfer_amount:  transferAmt,
        card_amount:      0,
        client_name:      clientName.trim() || null,
        client_surname:   clientSurname.trim() || null,
        barber_share:     barberShareFinal,
        branch_share:     branchShareFinal,
        barber_already_collected: barberAlreadyCollected,
        override_notes:   'Editado manualmente',
        benefit_id:       benefitId || null,
      })
      onSaved()
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Error guardando')
    } finally {
      setSaving(false)
    }
  }

  const barberName = (tx.barber as { full_name: string } | null)?.full_name ?? '—'

  return (
    // Sin onClick={onClose} en el overlay: un click accidental fuera del modal
    // no debe descartar la edición en curso (se cierra con ✕ o Cancelar).
    <div className="modal-overlay">
      <div className="modal-box" style={{ maxWidth: '540px' }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>Editar corte · {barberName}</h3>
          <button className="modal-close" onClick={onClose}>✕</button>
        </div>

        {loading ? (
          <div className="modal-body" style={{ textAlign: 'center', padding: '2rem' }}>
            <div className="admin-loader" style={{ margin: '0 auto' }} />
          </div>
        ) : (
          <>
            <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              {err && <p className="form-error">{err}</p>}

              {/* Barbero (readonly) */}
              <div>
                <label className="form-label">Barbero</label>
                <div style={{ background: '#18181b', border: '1px solid #27272a', borderRadius: '0.5rem', padding: '0.55rem 0.75rem', color: '#a1a1aa', fontSize: '0.9rem' }}>{barberName}</div>
              </div>

              {/* Día (slider) */}
              <div>
                <label className="form-label">Día *</label>
                <div style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
                  <button type="button" onClick={slideLeft} style={{ flexShrink: 0, width: '1.6rem', height: '1.6rem', borderRadius: '50%', background: '#27272a', border: '1px solid #3f3f46', color: '#a1a1aa', fontSize: '1rem', lineHeight: 1, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>‹</button>
                  <div style={{ position: 'relative', flex: 1, overflow: 'hidden' }}>
                    <div style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: '1.25rem', zIndex: 1, background: 'linear-gradient(to right, #1a1a1a, transparent)', pointerEvents: 'none' }} />
                    <div style={{ position: 'absolute', right: 0, top: 0, bottom: 0, width: '1.25rem', zIndex: 1, background: 'linear-gradient(to left, #1a1a1a, transparent)', pointerEvents: 'none' }} />
                    <div ref={stripRef} style={{ display: 'flex', gap: '0.3rem', overflowX: 'auto', padding: '0.1rem 0 4px', scrollbarWidth: 'none' }}>
                      {scrollDays.map((d) => {
                        const isToday  = d.date === todayStr
                        const selected = d.date === date
                        return (
                          <button key={d.date} ref={selected ? dayRef : undefined} type="button" onClick={() => setDate(d.date)}
                            style={{ flex: '0 0 auto', width: '2.75rem', padding: '0.45rem 0.2rem', borderRadius: '0.5rem', textAlign: 'center', cursor: 'pointer', background: selected ? '#a78bfa' : '#18181b', border: `1px solid ${selected ? '#a78bfa' : isToday ? '#52525b' : '#27272a'}`, boxShadow: selected ? '0 0 0 2px rgba(167,139,250,0.35)' : 'none', transition: 'background 0.12s' }}
                          >
                            <div style={{ fontSize: '0.62rem', fontWeight: 600, color: selected ? '#2e006c' : '#71717a' }}>{d.label}</div>
                            <div style={{ fontSize: '0.9rem', fontWeight: 700, color: selected ? '#0d0d0d' : '#e4e4e7' }}>{d.dayNum}</div>
                            <div style={{ fontSize: '0.58rem', color: selected ? '#2e006c' : isToday ? '#a78bfa' : '#3f3f46' }}>{isToday ? 'hoy' : d.month}</div>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                  <button type="button" onClick={slideRight} style={{ flexShrink: 0, width: '1.6rem', height: '1.6rem', borderRadius: '50%', background: '#27272a', border: '1px solid #3f3f46', color: '#a1a1aa', fontSize: '1rem', lineHeight: 1, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>›</button>
                </div>
                {effectiveWeekLabel && (
                  <p style={{ fontSize: '0.73rem', marginTop: '0.35rem', color: weekError ? '#f87171' : '#34d399' }}>
                    {weekError ? effectiveWeekLabel : `✓ Se moverá a: ${effectiveWeekLabel}`}
                  </p>
                )}
              </div>

              {/* Servicio (chips) */}
              <div>
                <label className="form-label">Servicio *</label>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '0.4rem' }}>
                  {services.map((s) => (
                    <EditSvcChip key={s.id} label={s.name} price={s.base_price} active={serviceId === s.id}
                      onClick={() => { setServiceId(s.id); setCustomAmt('') }} />
                  ))}
                </div>
              </div>

              {/* Monto */}
              <div>
                <label className="form-label">Monto cobrado</label>
                <CurrencyInput className="form-input"
                  placeholder={selectedService ? String(selectedService.base_price) : '0'}
                  value={customAmt} onChange={setCustomAmt} />
              </div>

              {/* Cliente */}
              <div>
                <label className="form-label">Cliente <span style={{ color: '#52525b', fontWeight: 400 }}>(opcional)</span></label>
                <TextInput className="form-input" placeholder="Nombre del cliente" value={clientName}
                  onChange={setClientName} maxLength={60} />
                <TextInput className="form-input" placeholder="Apellido del cliente" value={clientSurname}
                  onChange={setClientSurname} maxLength={60} style={{ marginTop: 8 }} />
              </div>

              {/* Beneficio */}
              {benefits.length > 0 && (
                <div>
                  <label className="form-label">Beneficio <span style={{ color: '#52525b', fontWeight: 400 }}>(opcional)</span></label>
                  <select
                    className="form-input"
                    value={benefitId}
                    onChange={(e) => {
                      const id = e.target.value
                      setBenefitId(id)
                      if (!id) { setDiscount('0'); setDiscountReason(''); return }
                      const b = benefits.find((x) => x.id === id)
                      if (b) {
                        const d = computeBenefitDiscount(b, resolvedAmount)
                        setDiscount(d > 0 ? String(d) : '0')
                        setDiscountReason(b.name)
                      }
                    }}
                  >
                    <option value="">— sin beneficio —</option>
                    {benefits.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name} ({b.discount_type === 'percentage' ? `${b.discount_value}%` : formatARS(b.discount_value)})
                      </option>
                    ))}
                  </select>
                  {isVipFull && (
                    <p style={{ color: '#f59e0b', fontSize: '0.75rem', marginTop: '0.3rem' }}>
                      ⚠️ Beneficio VIP: el monto cobrado va 100% al barbero, la barbería no gana nada de este corte.
                    </p>
                  )}
                </div>
              )}

              {/* Descuento */}
              <div>
                <label className="form-label">Descuento <span style={{ color: '#52525b', fontWeight: 400 }}>(opcional)</span></label>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.6fr', gap: '0.5rem' }}>
                  <CurrencyInput className="form-input" placeholder="$0"
                    value={discount} onChange={setDiscount} />
                  <input className="form-input" placeholder="Motivo del descuento" value={discountReason}
                    onChange={(e) => setDiscountReason(e.target.value)} disabled={discountNum <= 0} maxLength={80} />
                </div>
                {discountNum > 0 && resolvedAmount > 0 && (
                  <p style={{ color: '#f59e0b', fontSize: '0.75rem', marginTop: '0.3rem' }}>
                    {formatARS(resolvedAmount)} − {formatARS(discountNum)} = <strong>{formatARS(effectiveAmount)}</strong>
                  </p>
                )}
              </div>

              {/* Método de pago */}
              <div>
                <label className="form-label">Método de pago *</label>
                {!splitPayment && (
                  <div style={{ display: 'flex', gap: '0.5rem' }}>
                    <EditPayChip label="Efectivo"      active={method === 'cash'}     onClick={() => setMethod('cash')} />
                    <EditPayChip label="Transferencia" active={method === 'transfer'} onClick={() => setMethod('transfer')} />
                  </div>
                )}
                <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginTop: '0.6rem', cursor: 'pointer' }}>
                  <input type="checkbox" checked={splitPayment}
                    onChange={(e) => {
                      setSplitPayment(e.target.checked)
                      if (e.target.checked) {
                        setMethod('')
                        if (effectiveAmount > 0) { const h = Math.round(effectiveAmount / 2); setCashPart(String(h)); setTransferPart(String(effectiveAmount - h)) }
                      } else { setCashPart(''); setTransferPart('') }
                    }}
                    style={{ width: '1rem', height: '1rem', accentColor: '#a78bfa' }} />
                  <span style={{ fontSize: '0.85rem', color: '#a1a1aa' }}>Pago mixto (efectivo + transferencia)</span>
                </label>
                {splitPayment && (
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem', marginTop: '0.5rem' }}>
                    <div>
                      <p style={{ fontSize: '0.72rem', color: '#71717a', marginBottom: '0.25rem' }}>Efectivo $</p>
                      <CurrencyInput className="form-input" placeholder="0" value={cashPart}
                        onChange={(v) => { setCashPart(v); const r = effectiveAmount - (parseFloat(v) || 0); if (r >= 0) setTransferPart(String(Math.round(r))) }} />
                    </div>
                    <div>
                      <p style={{ fontSize: '0.72rem', color: '#71717a', marginBottom: '0.25rem' }}>Transferencia $</p>
                      <CurrencyInput className="form-input" placeholder="0" value={transferPart}
                        onChange={(v) => { setTransferPart(v); const r = effectiveAmount - (parseFloat(v) || 0); if (r >= 0) setCashPart(String(Math.round(r))) }} />
                    </div>
                    {(cashNum + transferNum) > 0 && (
                      <p style={{ gridColumn: '1/-1', fontSize: '0.75rem', textAlign: 'right', color: Math.abs(cashNum + transferNum - effectiveAmount) <= 1 ? '#34d399' : '#f87171' }}>
                        Suma: {formatARS(cashNum + transferNum)} · Total: {formatARS(effectiveAmount)}
                      </p>
                    )}
                  </div>
                )}
              </div>

              {/* Preview */}
              {isValid && (
                <div style={{ background: '#18181b', border: '1px solid #27272a', borderRadius: '0.5rem', padding: '0.65rem 0.85rem', fontSize: '0.84rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '0.25rem' }}>
                    <span style={{ color: '#a1a1aa' }}>Total a cobrar</span>
                    <strong style={{ color: '#fff' }}>{formatARS(effectiveAmount)}</strong>
                  </div>
                  {splitPayment && (
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.75rem', color: '#71717a' }}>
                      <span>Ef {formatARS(cashNum)} + Transf {formatARS(transferNum)}</span>
                    </div>
                  )}
                  {discountNum > 0 && (
                    <div style={{ display: 'flex', justifyContent: 'space-between', color: '#f59e0b', fontSize: '0.75rem' }}>
                      {/* Etiqueta sin "(50/50)": el descuento no se reparte a medias.
                          El % del barbero se calcula sobre el monto ya descontado. */}
                      <span>Descuento</span><span>−{formatARS(discountNum)}</span>
                    </div>
                  )}
                  {isBoxRental ? (
                    <>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '0.35rem' }}>
                        <span style={{ color: '#a1a1aa' }}>A la barbería (alquiler)</span>
                        <span style={{ color: '#60a5fa', fontWeight: 600 }}>{formatARS(boxToShop)}</span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span style={{ color: '#a1a1aa' }}>Parte barbero</span>
                        <span style={{ color: '#f59e0b', fontWeight: 600 }}>{formatARS(boxToBarber)}</span>
                      </div>
                      <div style={{
                        marginTop: '0.5rem', padding: '0.4rem 0.55rem', borderRadius: '0.4rem',
                        textAlign: 'center', fontSize: '0.78rem',
                        color: dayRentRemaining <= 0 ? '#34d399' : '#f87171',
                        background: dayRentRemaining <= 0 ? 'rgba(52,211,153,0.1)' : 'rgba(248,113,113,0.1)',
                        border: `1px solid ${dayRentRemaining <= 0 ? 'rgba(52,211,153,0.3)' : 'rgba(248,113,113,0.3)'}`,
                      }}>
                        {dayRentRemaining <= 0
                          ? <>Alquiler diario ({formatARS(dailyRent)}): <strong>Saldado ✓</strong></>
                          : <>Alquiler diario ({formatARS(dailyRent)}): falta saldar <strong>{formatARS(dayRentRemaining)}</strong></>}
                      </div>
                    </>
                  ) : dayTramoAplica && !diaSupraDoble ? (
                    <>
                      {/* Barbero nuevo, día <= doble: NO aplica % por corte — se liquida
                          por tramos sobre el facturado del DÍA completo. */}
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '0.35rem' }}>
                        <span style={{ color: '#a1a1aa' }}>
                          Parte barbero ({dayNetoConEste <= basicoDia ? 'facturado del día' : 'básico · 2 clásicos'})
                        </span>
                        <span style={{ color: '#f59e0b', fontWeight: 600 }}>{formatARS(diaBarberShare)}</span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span style={{ color: '#a1a1aa' }}>Parte barbería</span>
                        <span style={{ color: '#fff' }}>{formatARS(diaBranchShare)}</span>
                      </div>
                      <div style={{ marginTop: '0.4rem', fontSize: '0.72rem', color: '#71717a' }}>
                        Barbero nuevo: este valor es del <strong>día completo</strong> ({formatDate(date)}, facturado neto {formatARS(dayNetoConEste)} de {formatARS(dobleDia)} para pasar a comisión), no solo de este corte.
                      </div>
                    </>
                  ) : (
                    <>
                      {/* VIP: el barbero se lleva el 100% del monto descontado; la barbería absorbe el descuento */}
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '0.35rem' }}>
                        <span style={{ color: '#a1a1aa' }}>
                          Parte barbero ({isVipFull ? '100% VIP' : `${Math.round(commissionRate * 100)}%`})
                        </span>
                        <span style={{ color: '#f59e0b', fontWeight: 600 }}>{formatARS(isVipFull ? effectiveAmount : barberShareCalc)}</span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span style={{ color: '#a1a1aa' }}>Parte barbería</span>
                        <span style={{ color: '#fff' }}>{formatARS(isVipFull ? 0 : branchShareCalc)}</span>
                      </div>
                      {dayTramoAplica && diaSupraDoble && (
                        <div style={{ marginTop: '0.4rem', fontSize: '0.72rem', color: '#71717a' }}>
                          Barbero nuevo: el día ({formatDate(date)}) superó el doble de 2 cortes clásicos ({formatARS(dobleDia)}) → aplica el % convencional.
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
            <div className="modal-footer">
              <button onClick={onClose} className="admin-btn admin-btn--ghost">Cancelar</button>
              <button onClick={handleSave} disabled={saving || !isValid} className="admin-btn admin-btn--primary">
                {saving ? 'Guardando...' : 'Guardar cambios'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

function OverrideSplitModal({
  tx,
  onClose,
  onSaved,
}: {
  tx: TransactionWithRelations
  onClose: () => void
  onSaved: () => void
}) {
  const [branchShare, setBranchShare] = useState(String(tx.branch_share))
  const [barberShare, setBarberShare] = useState(String(tx.barber_share))
  const [alreadyCollected, setAlreadyCollected] = useState(String(tx.barber_already_collected))
  const [notes, setNotes] = useState(tx.override_notes ?? '')
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const total = tx.amount
  const bShop = parseFloat(branchShare) || 0
  const bBarber = parseFloat(barberShare) || 0
  const splitOk = Math.abs(bShop + bBarber - total) < 0.01

  async function handleSave() {
    if (!splitOk) { setErr('La suma del split debe ser igual al total del corte.'); return }
    if (!notes.trim()) { setErr('Agregá una nota explicando el cambio.'); return }
    try {
      setSaving(true)
      await overrideTransactionSplit(
        tx.id,
        bShop,
        bBarber,
        parseFloat(alreadyCollected) || 0,
        notes.trim()
      )
      onSaved()
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Error guardando')
    } finally {
      setSaving(false)
    }
  }

  function formatARS(n: number) {
    return new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', maximumFractionDigits: 0 }).format(n)
  }

  return (
    <div className="modal-overlay">
      <div className="modal-box" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>Editar split · {tx.barber.full_name}</h3>
          <button onClick={onClose} className="modal-close">✕</button>
        </div>
        <div className="modal-body">
          <p className="form-label" style={{ marginBottom: 12 }}>
            Total del corte: <strong>{formatARS(total)}</strong>
            {txServiceName(tx) && <span style={{ color: '#a1a1aa' }}> · {txServiceName(tx)}</span>}
          </p>
          {err && <p className="form-error">{err}</p>}
          <div className="form-row">
            <div className="form-group">
              <label className="form-label">Parte barbería</label>
              <CurrencyInput
                className="form-input"
                value={branchShare}
                onChange={setBranchShare}
              />
            </div>
            <div className="form-group">
              <label className="form-label">Parte barbero</label>
              <CurrencyInput
                className="form-input"
                value={barberShare}
                onChange={setBarberShare}
              />
            </div>
          </div>
          {!splitOk && bShop + bBarber > 0 && (
            <p className="form-error">Suma actual: {formatARS(bShop + bBarber)} · Diferencia: {formatARS(bShop + bBarber - total)}</p>
          )}
          <label className="form-label">Ya cobrado por barbero</label>
          <CurrencyInput
            className="form-input"
            value={alreadyCollected}
            onChange={setAlreadyCollected}
          />
          <label className="form-label">Motivo del ajuste *</label>
          <textarea
            className="form-input"
            rows={2}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Ej: Descuento acordado con el cliente"
          />
        </div>
        <div className="modal-footer">
          <button onClick={onClose} className="admin-btn admin-btn--ghost">Cancelar</button>
          <button onClick={handleSave} disabled={saving || !splitOk} className="admin-btn admin-btn--primary">
            {saving ? 'Guardando...' : 'Guardar cambio'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ─── LiveDashboard ────────────────────────────────────────────────────────
function LiveDashboard({
  transactions,
  weekNumber,
}: {
  transactions: TransactionWithRelations[]
  weekNumber: number
}) {
  const today = todayLocal()

  // Agrupar por barbero
  const byBarber = transactions.reduce<Record<string, {
    name: string
    todayCuts: number
    todayAmount: number
    weekCuts: number
    weekAmount: number
    weekBarberShare: number
  }>>((acc, tx) => {
    const bid = tx.barber_id
    const name = (tx.barber as { full_name: string } | null)?.full_name ?? bid
    if (!acc[bid]) acc[bid] = { name, todayCuts: 0, todayAmount: 0, weekCuts: 0, weekAmount: 0, weekBarberShare: 0 }
    acc[bid].weekCuts++
    acc[bid].weekAmount += tx.amount
    acc[bid].weekBarberShare += tx.barber_share
    if (tx.transaction_date === today) {
      acc[bid].todayCuts++
      acc[bid].todayAmount += tx.amount
    }
    return acc
  }, {})

  const rows = Object.values(byBarber).sort((a, b) => b.weekAmount - a.weekAmount)

  const totalToday = transactions.filter((t) => t.transaction_date === today).reduce((s, t) => s + t.amount, 0)
  const totalTodayCuts = transactions.filter((t) => t.transaction_date === today).length
  const totalWeek = transactions.reduce((s, t) => s + t.amount, 0)
  const totalWeekCuts = transactions.length

  return (
    <div className="space-y-5">
      {/* KPIs globales */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 mx-5 mt-5">
        {[
          { label: 'Hoy — cortes', value: String(totalTodayCuts) },
          { label: 'Hoy — facturado', value: formatARS(totalToday) },
          { label: `Semana ${weekNumber} — cortes`, value: String(totalWeekCuts) },
          { label: `Semana ${weekNumber} — facturado`, value: formatARS(totalWeek) },
        ].map((k) => (
          <div key={k.label} className="admin-kpi-card">
            <p className="admin-kpi-label">{k.label}</p>
            <p className="admin-kpi-value">{k.value}</p>
          </div>
        ))}
      </div>

      {/* Tabla por barbero */}
      {rows.length === 0 ? (
        <EmptyState message="Sin cortes registrados todavía en esta semana." />
      ) : (
        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>Barbero</th>
                <th>Cortes hoy</th>
                <th>Facturado hoy</th>
                <th>Cortes semana</th>
                <th>Facturado semana</th>
                <th className="th-highlight">Comisión semana</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.name}>
                  <td className="font-semibold">{r.name}</td>
                  <td>{r.todayCuts}</td>
                  <td>{formatARS(r.todayAmount)}</td>
                  <td>{r.weekCuts}</td>
                  <td>{formatARS(r.weekAmount)}</td>
                  <td className="td-highlight">{formatARS(r.weekBarberShare)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <p className="text-xs text-zinc-500 text-right mx-5 mb-5">
        Actualización automática · {transactions.length} transacciones cargadas
      </p>
    </div>
  )
}
