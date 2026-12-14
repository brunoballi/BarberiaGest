-- ============================================================
-- 116 — El barbero carga turnos sin teléfono del cliente
-- ============================================================
-- El barbero casi nunca sabe el número (y la idea es que no lo tenga), y el campo obligatorio
-- le trababa la carga. Carga solo nombre, servicios, fecha y hora.
--
--   * appointment_clients.phone pasa a ser opcional. La reserva web y el alta del administrador
--     siguen exigiéndolo en sus propias funciones.
--   * create_appointment_barber (cuerpo de la 114) ya no pide teléfono ni guarda teléfono o mail.
--   * list_appointment_clients (087) no lista a los clientes sin teléfono: esa lista es para
--     escribirles, y cada turno sin teléfono crea un registro suelto.
--
-- Aplicar ANTES de desplegar la pantalla nueva. Mismas firmas: los permisos se conservan.
-- (La 115 sigue en docs/migraciones-pendientes; no toca estas funciones.)
-- ============================================================

alter table public.appointment_clients alter column phone drop not null;

-- create_appointment_barber
create or replace function public.create_appointment_barber(p_client_name text, p_client_phone text, p_starts_at timestamp with time zone, p_service_ids uuid[], p_client_email text DEFAULT NULL::text, p_notes text DEFAULT NULL::text)
 returns table(id uuid, reference text)
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_barber      uuid := public._barbero_actual();
  v_branch      uuid;
  v_client_id   uuid;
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

  -- El barbero no carga teléfono ni mail: aunque lleguen, no se guardan. Sin teléfono no se
  -- puede saber si es el mismo cliente de otra vez, así que cada turno crea su registro.
  insert into appointment_clients (branch_id, full_name, phone, email)
  values (v_branch, btrim(p_client_name), null, null)
  returning appointment_clients.id into v_client_id;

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

-- list_appointment_clients
create or replace function public.list_appointment_clients(p_branch_id uuid)
returns table (
  client_id     uuid,
  full_name     text,
  phone         text,
  email         text,
  created_at    timestamptz,
  total_turnos  integer,
  atendidos     integer,
  no_vino       integer,
  cancelados    integer,
  ultimo_turno  timestamptz,
  proximo_turno timestamptz
)
language plpgsql
stable
security invoker
set search_path to 'public'
as $$
begin
  if not public._admin_can_manage_branch(p_branch_id) then
    raise exception 'Sin permiso sobre esta sucursal';
  end if;

  return query
    select
      c.id,
      c.full_name,
      c.phone,
      c.email,
      c.created_at,
      count(a.id)::integer,
      (count(a.id) filter (where a.status = 'atendido'))::integer,
      (count(a.id) filter (where a.status = 'no_vino'))::integer,
      (count(a.id) filter (where a.status = 'cancelado'))::integer,
      -- Última vez que vino de verdad (atendido o llegó), no la última reserva.
      max(a.starts_at) filter (where a.status in ('atendido', 'llego')),
      min(a.starts_at) filter (where a.status = 'reservado' and a.starts_at > now())
    from appointment_clients c
    left join appointments a on a.client_id = c.id
    where c.branch_id = p_branch_id
      and c.phone is not null
    group by c.id, c.full_name, c.phone, c.email, c.created_at
    order by 10 desc nulls last, 2;
end;
$$;
