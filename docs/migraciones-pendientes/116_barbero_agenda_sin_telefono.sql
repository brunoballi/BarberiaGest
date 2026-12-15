-- ============================================================
-- 116 — El barbero puede agendar un turno a mano SIN teléfono
--
-- PREPARADA, NO APLICADA. Va junto con el cambio de código (formulario del
-- barbero con teléfono opcional, ya en master): hasta aplicarla, la base sigue
-- rechazando el turno sin teléfono con "El teléfono del cliente es obligatorio".
--
-- Qué cambia: create_appointment_barber deja de exigir teléfono. Si viene vacío
-- se guarda NULL. La tabla ya lo permitía (appointment_clients.phone admite NULL
-- y el CHECK de "no vacío" deja pasar los NULL), y list_appointment_clients ya
-- ignora a los clientes sin teléfono.
--
-- Consecuencias a tener presentes:
--   * Ese turno no recibe ningún WhatsApp (los recordatorios ya eran solo para
--     turnos de la web pública).
--   * Dos turnos sin teléfono no se unifican en un mismo cliente: cada uno crea
--     su propia ficha (no hay teléfono con que reconocerlos).
--   * Quien tenga el turno puede completar el teléfono después desde el admin
--     (corregir teléfono).
--
-- Vuelta atrás: volver a crear la función con el chequeo de teléfono
-- (definición anterior en la migración que la creó).
-- ============================================================

create or replace function public.create_appointment_barber(
  p_client_name text,
  p_client_phone text,
  p_starts_at timestamp with time zone,
  p_service_ids uuid[],
  p_client_email text default null::text,
  p_notes text default null::text)
returns table(id uuid, reference text)
language plpgsql security definer set search_path to 'public' as $function$
declare
  v_barber      uuid := public._barbero_actual();
  v_branch      uuid;
  v_client_id   uuid;
  v_phone       text := nullif(btrim(coalesce(p_client_phone, '')), '');
  v_total_min   integer;
  v_ends_at     timestamptz;
  v_appt_id     uuid;
  v_reference   text;
  v_intentos    integer := 0;
  v_svc_count   integer;
  v_bloqueo     text;
begin
  if not exists (
    select 1 from profiles
     where profiles.id = v_barber and (profiles.role = 'barber' or profiles.is_barber)
  ) then
    raise exception 'Solo barberos pueden agendar turnos propios';
  end if;

  v_branch := current_user_branch();
  if v_branch is null then
    raise exception 'No tenés una sucursal asignada';
  end if;

  if p_service_ids is null or array_length(p_service_ids, 1) is null then
    raise exception 'Elegí al menos un servicio';
  end if;

  if btrim(coalesce(p_client_name, '')) = '' then
    raise exception 'El nombre del cliente es obligatorio';
  end if;

  select count(*), coalesce(sum(duration_min), 0)
    into v_svc_count, v_total_min
    from service_catalog
   where service_catalog.id = any(p_service_ids)
     and branch_id = v_branch
     and is_active
     and duration_min is not null;

  if v_svc_count <> array_length(p_service_ids, 1) then
    raise exception 'Algún servicio elegido no existe, está inactivo o no tiene duración configurada';
  end if;

  v_ends_at := p_starts_at + make_interval(mins => v_total_min);

  v_bloqueo := public._bloqueo_en_horario(v_branch, v_barber, p_starts_at, v_ends_at);
  if v_bloqueo is not null then
    raise exception 'Ese horario está bloqueado (%). Borrá el bloqueo si querés agendar igual.', v_bloqueo;
  end if;

  if v_phone is not null then
    -- Con teléfono: se reutiliza la ficha del cliente si ya existe en la sucursal.
    insert into appointment_clients (branch_id, full_name, phone, email)
    values (v_branch, btrim(p_client_name), v_phone, p_client_email)
    on conflict (branch_id, phone) do update
      set full_name = excluded.full_name,
          email     = coalesce(excluded.email, appointment_clients.email)
    returning appointment_clients.id into v_client_id;
  else
    -- Sin teléfono no hay con qué reconocerlo: ficha nueva.
    insert into appointment_clients (branch_id, full_name, phone, email)
    values (v_branch, btrim(p_client_name), null, p_client_email)
    returning appointment_clients.id into v_client_id;
  end if;

  loop
    v_intentos := v_intentos + 1;
    v_reference := upper(substr(md5(random()::text || clock_timestamp()::text), 1, 8));
    begin
      insert into appointments (branch_id, barber_id, client_id, starts_at, ends_at,
                                source, reference, notes, created_by)
      values (v_branch, v_barber, v_client_id, p_starts_at, v_ends_at,
              'barbero', v_reference, p_notes, auth.uid())
      returning appointments.id into v_appt_id;
      exit;
    exception
      when unique_violation then
        if v_intentos >= 5 then
          raise exception 'No se pudo generar un código de referencia único, reintentá';
        end if;
      when exclusion_violation then
        raise exception 'Ese horario ya no está libre';
    end;
  end loop;

  insert into appointment_services (appointment_id, service_id, service_name, price, duration_min)
  select v_appt_id, sc.id, sc.name, sc.base_price, sc.duration_min
    from service_catalog sc
   where sc.id = any(p_service_ids);

  return query select v_appt_id, v_reference;
end;
$function$;
