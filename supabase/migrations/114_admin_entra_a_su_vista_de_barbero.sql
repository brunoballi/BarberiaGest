-- ============================================================
-- 114 — Un admin que corta en su misma sucursal entra a su vista de barbero
-- ============================================================
-- Hay personas con dos cuentas: una de admin y otra de barbero. No se unifican ni se mueve ningún
-- dato. Cuando las dos son de la MISMA sucursal (y con el mismo nombre), la cuenta de admin puede
-- abrir la vista de ese barbero. Si son de sucursales distintas, no aparece nada.
--
-- Va en un solo sentido (admin -> barbero): la cuenta de barbero no gana ningún permiso.
-- Un admin con is_barber no cambia: sigue usando su propio perfil.
--
-- Las funciones del barbero del turnero pasan a actuar sobre _barbero_actual(). Sus cuerpos son los
-- últimos publicados (095, 096, 098, 108 y 070); lo único que cambia es de quién es la agenda.
-- ============================================================

-- El barbero vinculado a quien llama, o null. Con dos barberos del mismo nombre en la sucursal no
-- se elige ninguno.
create or replace function public.linked_barber_id()
returns uuid
language sql
stable
security definer
set search_path to 'public'
as $function$
  select (array_agg(b.id))[1]
    from profiles a
    join profiles b
      on b.role = 'barber'
     and b.is_active
     and b.branch_id = a.branch_id
     and lower(btrim(regexp_replace(b.full_name, '\s+', ' ', 'g')))
       = lower(btrim(regexp_replace(a.full_name, '\s+', ' ', 'g')))
   where a.id = auth.uid()
     and a.role = 'admin'
     and a.is_active
     and not coalesce(a.is_barber, false)
  having count(*) = 1;
$function$;

revoke all on function public.linked_barber_id() from public, anon;
grant execute on function public.linked_barber_id() to authenticated, service_role;

create or replace function public._barbero_actual()
returns uuid
language sql
stable
security definer
set search_path to 'public'
as $function$
  select coalesce(public.linked_barber_id(), auth.uid());
$function$;

revoke all on function public._barbero_actual() from public, anon, authenticated;
grant execute on function public._barbero_actual() to service_role;

-- get_barber_agenda (cuerpo de la 095)
create or replace function public.get_barber_agenda(p_date date)
returns table (
  id uuid, client_name text, starts_at timestamptz, ends_at timestamptz,
  status appointment_status, source appointment_source, reference text,
  notes text, total_price numeric, services jsonb, transaction_id uuid
)
language plpgsql
stable
security definer
set search_path to 'public'
as $function$
declare
  v_barber uuid := public._barbero_actual();
begin
  if not exists (
    select 1 from profiles
     where profiles.id = v_barber and (profiles.role = 'barber' or profiles.is_barber)
  ) then
    raise exception 'Solo barberos pueden ver su propia agenda';
  end if;

  return query
    select
      a.id, c.full_name,
      a.starts_at, a.ends_at, a.status, a.source, a.reference, a.notes,
      coalesce(sum(s.price), 0),
      coalesce(jsonb_agg(jsonb_build_object(
        'service_id', s.service_id,
        'name', s.service_name,
        'price', s.price,
        'duration_min', s.duration_min
      ) order by s.created_at), '[]'::jsonb),
      a.transaction_id
    from appointments a
    join appointment_clients c on c.id = a.client_id
    left join appointment_services s on s.appointment_id = a.id
   where a.barber_id = v_barber
     and (a.starts_at at time zone 'America/Argentina/Buenos_Aires')::date = p_date
   group by a.id, c.full_name, a.starts_at, a.ends_at, a.status,
            a.source, a.reference, a.notes, a.transaction_id
   order by a.starts_at;
end;
$function$;

-- create_appointment_barber (cuerpo de la 096)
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
  if btrim(coalesce(p_client_phone, '')) = '' then
    raise exception 'El teléfono del cliente es obligatorio';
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

  insert into appointment_clients (branch_id, full_name, phone, email)
  values (v_branch, btrim(p_client_name), btrim(p_client_phone), p_client_email)
  on conflict (branch_id, phone) do update
    set full_name = excluded.full_name,
        email     = coalesce(excluded.email, appointment_clients.email)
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

-- edit_appointment_barber (cuerpo de la 098)
create or replace function public.edit_appointment_barber(
  p_appointment_id uuid,
  p_new_starts_at  timestamptz,
  p_service_ids    uuid[] default null
)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_me        uuid := public._barbero_actual();
  v_branch    uuid;
  v_barber    uuid;
  v_status    appointment_status;
  v_tx        uuid;
  v_total_min integer;
  v_new_ends  timestamptz;
  v_bloqueo   text;
  v_svc_count integer;
begin
  if not exists (
    select 1 from profiles
     where profiles.id = v_me and (profiles.role = 'barber' or profiles.is_barber)
  ) then
    raise exception 'Solo barberos pueden editar sus turnos';
  end if;

  select branch_id, barber_id, status, transaction_id
    into v_branch, v_barber, v_status, v_tx
    from appointments where id = p_appointment_id;

  if v_branch is null then
    raise exception 'El turno no existe';
  end if;
  if v_barber is distinct from v_me then
    raise exception 'Solo podés editar tus propios turnos';
  end if;
  if v_status = 'cancelado' then
    raise exception 'Un turno cancelado no se puede editar';
  end if;

  if p_service_ids is not null then
    if v_tx is not null then
      raise exception 'Este turno ya tiene el corte cargado: no se pueden cambiar sus servicios';
    end if;
    if array_length(p_service_ids, 1) is null then
      raise exception 'Elegí al menos un servicio';
    end if;

    select count(*) into v_svc_count
      from service_catalog sc
     where sc.id = any(p_service_ids)
       and sc.branch_id = v_branch
       and sc.duration_min is not null
       and (sc.is_active
            or exists (select 1 from appointment_services x
                        where x.appointment_id = p_appointment_id and x.service_id = sc.id));
    if v_svc_count <> (select count(distinct s) from unnest(p_service_ids) s) then
      raise exception 'Algún servicio elegido no existe, está inactivo o no tiene duración configurada';
    end if;

    delete from appointment_services
     where appointment_id = p_appointment_id
       and not (service_id = any(p_service_ids));

    insert into appointment_services (appointment_id, service_id, service_name, price, duration_min)
    select p_appointment_id, sc.id, sc.name, sc.base_price, sc.duration_min
      from service_catalog sc
     where sc.id = any(p_service_ids)
       and not exists (select 1 from appointment_services x
                        where x.appointment_id = p_appointment_id and x.service_id = sc.id);
  end if;

  select coalesce(sum(duration_min), 0) into v_total_min
    from appointment_services where appointment_id = p_appointment_id;

  v_new_ends := p_new_starts_at + make_interval(mins => v_total_min);

  v_bloqueo := public._bloqueo_en_horario(v_branch, v_barber, p_new_starts_at, v_new_ends);
  if v_bloqueo is not null then
    raise exception 'Ese horario está bloqueado (%). Borrá el bloqueo si querés dejar el turno ahí.', v_bloqueo;
  end if;

  begin
    update appointments
       set starts_at = p_new_starts_at,
           ends_at   = v_new_ends
     where id = p_appointment_id;
  exception
    when exclusion_violation then
      raise exception 'Ese horario ya no está libre';
  end;
end;
$function$;

-- cancel_appointment_barber (cuerpo de la 108)
CREATE OR REPLACE FUNCTION public.cancel_appointment_barber(p_appointment_id uuid, p_reason text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_me     uuid := public._barbero_actual();
  v_barber uuid;
  v_status appointment_status;
  v_tx     uuid;
begin
  if not exists (
    select 1 from profiles
     where profiles.id = v_me and (profiles.role = 'barber' or profiles.is_barber)
  ) then
    raise exception 'Solo barberos pueden cancelar sus turnos';
  end if;

  select barber_id, status, transaction_id
    into v_barber, v_status, v_tx
    from appointments where id = p_appointment_id
   for update;

  if v_barber is null then
    raise exception 'El turno no existe';
  end if;
  if v_barber is distinct from v_me then
    raise exception 'Solo podés cancelar tus propios turnos';
  end if;
  if v_status = 'cancelado' then
    raise exception 'El turno ya estaba cancelado';
  end if;
  if v_status in ('atendido', 'no_vino') or v_tx is not null then
    raise exception 'Este turno ya fue atendido: no se puede cancelar';
  end if;

  update appointments
     set status = 'cancelado',
         notes  = case when p_reason is not null and btrim(p_reason) <> ''
                        then coalesce(notes || ' — ', '') || 'Cancelado: ' || p_reason
                        else notes end
   where id = p_appointment_id;
end;
$function$;

-- create_schedule_exception_barber (cuerpo de la 070)
create or replace function public.create_schedule_exception_barber(
  p_exception_date date,
  p_closed_all_day boolean default true,
  p_start_time     time    default null,
  p_end_time       time    default null,
  p_reason         text    default null
)
returns uuid
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_barber uuid := public._barbero_actual();
  v_branch uuid;
  v_id     uuid;
begin
  if not exists (
    select 1 from profiles
     where id = v_barber and (role = 'barber' or is_barber)
  ) then
    raise exception 'Solo barberos pueden bloquear su propio horario';
  end if;

  v_branch := current_user_branch();
  if v_branch is null then
    raise exception 'No tenés una sucursal asignada';
  end if;

  insert into schedule_exceptions (branch_id, barber_id, exception_date, closed_all_day,
                                   start_time, end_time, reason, created_by)
  values (v_branch, v_barber, p_exception_date, p_closed_all_day,
          p_start_time, p_end_time, p_reason, auth.uid())
  returning id into v_id;

  return v_id;
end;
$function$;
