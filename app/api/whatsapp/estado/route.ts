// ============================================================
// ¿Están saliendo los WhatsApp? Respuesta mínima para el panel del barbero.
//
//   GET /api/whatsapp/estado  ->  { down: boolean }
//
// El barbero no puede leer whatsapp_messages (RLS: solo admins), y tampoco le
// hace falta: acá sale únicamente si hay un corte o no, sin números, causa ni
// cantidades. Mira todas las sucursales porque la cuenta de Meta es una sola:
// un corte de la cuenta las afecta a todas. Misma regla que el aviso del admin
// (lib/whatsapp-health.ts).
// ============================================================

import { NextResponse } from 'next/server'
import { getServerProfile } from '@/lib/supabase/server'
import { serviceRoleClient } from '@/lib/api-admin'
import { canUseTurnero } from '@/lib/turnero-access'
import { evaluarSaludWhatsApp, HEALTH_WINDOW_HOURS, type WhatsAppHealthRow } from '@/lib/whatsapp-health'

export async function GET() {
  const profile = await getServerProfile()
  if (!profile || profile.is_active === false) {
    return NextResponse.json({ error: 'No autenticado' }, { status: 401 })
  }
  if (!canUseTurnero(profile.id)) return NextResponse.json({ down: false })

  const since = new Date(Date.now() - HEALTH_WINDOW_HOURS * 3600 * 1000).toISOString()
  const { data, error } = await serviceRoleClient()
    .from('whatsapp_messages')
    .select('status, error_code, error_title, created_at')
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(1000)
  // Si la consulta falla no se muestra nada: peor que no avisar es una falsa alarma.
  if (error) {
    console.warn('[whatsapp/estado]', error.message)
    return NextResponse.json({ down: false })
  }

  return NextResponse.json({ down: evaluarSaludWhatsApp((data ?? []) as WhatsAppHealthRow[]).down })
}
