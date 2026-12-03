// Server Component: verifica que el usuario sea barbero.
// Si es admin lo redirige a /admin; sin sesión va a /login.

import { redirect } from 'next/navigation'
import { createSupabaseServerClient, getServerProfile } from '@/lib/supabase/server'
import BarberMobileView from './barber-mobile-view'

export const metadata = {
  title: 'Valhalla — Mi panel',
}

export default async function BarberPage() {
  const profile = await getServerProfile()

  if (!profile) redirect('/login')
  // Permite barberos puros, admins-que-atienden (is_barber) y admins con cuenta de barbero en su
  // misma sucursal (migración 114). Un admin sin capacidad de barbero se va a /admin.
  if (profile.role !== 'barber' && !profile.is_barber) {
    const supabase = await createSupabaseServerClient()
    const { data: linked } = await supabase.rpc('linked_barber_id')
    if (!linked) redirect('/admin')
  }

  return <BarberMobileView />
}
