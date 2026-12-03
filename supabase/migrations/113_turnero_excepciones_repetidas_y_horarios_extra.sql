-- ============================================================
-- 113 — Turnero: excepciones que se repiten y horarios extra por fecha
-- ============================================================
-- Dos excepciones que no tocan ni el horario semanal de los barberos ni el de la sucursal:
--
--   1. Bloqueos repetidos (todos los días de un período = vacaciones, o la misma franja todas las
--      semanas). Se guardan como un bloqueo por fecha en schedule_exceptions, unidos por serie_id:
--      todo lo que ya lee bloqueos (reserva pública, agenda, turnos manuales) sigue igual.
--
--   2. Horario extra: una fecha puntual en la que un barbero toma turnos fuera de lo habitual
--      (ej. "este sábado hasta las 22"), aunque la sucursal esté cerrada a esa hora o ese día.
--      Tabla aparte (schedule_extras) para que nada lo confunda con un bloqueo.
--
-- Si un bloqueo y un horario extra se pisan, gana el bloqueo.
-- ============================================================

-- ------------------------------------------------------------
-- 1. Series de bloqueos
-- ------------------------------------------------------------
alter table public.schedule_exceptions add column if not exists serie_id uuid;

create index if not exists idx_schedule_exceptions_serie
  on public.schedule_exceptions(serie_id) where serie_id is not null;

-- Crea uno o varios bloqueos: de p_from a p_until, cada p_every_days días (1 = todos los días,
-- 7 = mismo día de cada semana). Admin de la sucursal: cualquier barbero o toda la sucursal.
-- Barbero: solo para sí mismo. Los turnos ya reservados NO se cancelan: se devuelven para avisar.
create or replace function public.create_schedule_exception_series(
  p_branch_id      uuid,
  p_from           date,
  p_until          date    default null,
  p_every_days     integer default 1,
  p_barber_id      uuid    default null,
  p_closed_all_day boolean default true,
  p_start_time     time    default null,
  p_end_time       time    default null,
  p_reason         text    default null
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_until  date := coalesce(p_until, p_from);
  v_todo   boolean := coalesce(p_closed_all_day, true);
  v_dates  date[];
  v_serie  uuid;
  v_turnos jsonb;
  v_ok     boolean;
begin
  v_ok := coalesce(
            (select role from profiles where id = auth.uid()) = 'admin'
            and coalesce(current_admin_has_branch(p_branch_id) or p_branch_id = current_user_branch(), false),
            false)
          or coalesce(
            p_barber_id = auth.uid()
            and p_branch_id = current_user_branch()
            and exists (select 1 from profiles where id = auth.uid() and (role = 'barber' or is_barber)),
            false);
  if not v_ok then
    raise exception 'Sin permisos para configurar excepciones de esta sucursal';
  end if;

  if p_barber_id is not null
     and not exists (select 1 from profiles where id = p_barber_id and branch_id = p_branch_id) then
    raise exception 'Ese barbero no es de esta sucursal';
  end if;
  if p_from is null then
    raise exception 'Falta la fecha del bloqueo';
  end if;
  if v_until < p_from then
    raise exception 'La fecha "hasta" no puede ser anterior a la primera';
  end if;
  if v_until - p_from > 366 then
    raise exception 'La repetición puede abarcar como máximo un año';
  end if;
  if p_every_days is null or p_every_days not in (1, 7) then
    raise exception 'La repetición tiene que ser diaria o semanal';
  end if;
  if not v_todo and (p_start_time is null or p_end_time is null or p_end_time <= p_start_time) then
    raise exception 'La hora de inicio tiene que ser antes que la de fin';
  end if;

  select array_agg(p_from + n order by n) into v_dates
    from generate_series(0, v_until - p_from, p_every_days) n;

  if array_length(v_dates, 1) > 1 then
    v_serie := gen_random_uuid();
  end if;

  insert into schedule_exceptions (branch_id, barber_id, exception_date, closed_all_day,
                                   start_time, end_time, reason, created_by, serie_id)
  select p_branch_id, p_barber_id, d, v_todo,
         case when v_todo then null else p_start_time end,
         case when v_todo then null else p_end_time end,
         nullif(btrim(coalesce(p_reason, '')), ''), auth.uid(), v_serie
    from unnest(v_dates) d;

  -- Turnos activos que quedaron adentro de lo bloqueado, contados por fecha.
  select coalesce(jsonb_agg(jsonb_build_object('fecha', t.d, 'cantidad', t.n) order by t.d), '[]'::jsonb)
    into v_turnos
    from (
      select d, count(*) as n
        from unnest(v_dates) d
        join appointments a
          on a.branch_id = p_branch_id
         and (p_barber_id is null or a.barber_id = p_barber_id)
         and a.status in ('reservado', 'llego')
         and a.ends_at > now()
         and a.starts_at < case when v_todo
                                then ((d + 1)::timestamp) at time zone flowi_tz()
                                else (d + p_end_time) at time zone flowi_tz() end
         and a.ends_at   > case when v_todo
                                then (d::timestamp) at time zone flowi_tz()
                                else (d + p_start_time) at time zone flowi_tz() end
       group by d
    ) t;

  return jsonb_build_object('creados', array_length(v_dates, 1), 'turnos', v_turnos);
end;
$function$;

revoke all on function public.create_schedule_exception_series(uuid, date, date, integer, uuid, boolean, time, time, text) from public, anon;
grant execute on function public.create_schedule_exception_series(uuid, date, date, integer, uuid, boolean, time, time, text) to authenticated, service_role;

-- Quita los bloqueos de una serie desde p_from (inclusive). Mismos permisos que
-- delete_schedule_exception (112): admin de la sucursal, o el barbero los que cargó él.
create or replace function public.delete_schedule_exception_series(p_serie_id uuid, p_from date)
returns integer
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_total integer;
  v_n     integer;
  v_admin boolean := coalesce((select role from profiles where id = auth.uid()) = 'admin', false);
begin
  if p_serie_id is null or p_from is null then
    raise exception 'Falta indicar qué repetición quitar';
  end if;

  select count(*) into v_total
    from schedule_exceptions where serie_id = p_serie_id and exception_date >= p_from;
  if v_total = 0 then
    raise exception 'No hay bloqueos para quitar en esa repetición';
  end if;

  delete from schedule_exceptions e
   where e.serie_id = p_serie_id
     and e.exception_date >= p_from
     and (
       (v_admin and coalesce(current_admin_has_branch(e.branch_id) or e.branch_id = current_user_branch(), false))
       or coalesce(e.barber_id = auth.uid() and e.created_by = auth.uid()
                   and e.branch_id = current_user_branch(), false)
     );
  get diagnostics v_n = row_count;

  -- Todo o nada: si alguna fecha no se puede tocar, no se quita ninguna.
  if v_n <> v_total then
    raise exception 'Sin permisos para configurar excepciones de esta sucursal';
  end if;
  return v_n;
end;
$function$;

revoke all on function public.delete_schedule_exception_series(uuid, date) from public, anon;
grant execute on function public.delete_schedule_exception_series(uuid, date) to authenticated, service_role;

-- ------------------------------------------------------------
-- 2. Horarios extra
-- ------------------------------------------------------------
create table if not exists public.schedule_extras (
  id           uuid        primary key default gen_random_uuid(),
  branch_id    uuid        not null references branches(id) on delete cascade,
  barber_id    uuid        not null references profiles(id) on delete cascade,
  extra_date   date        not null,
  start_time   time        not null,
  end_time     time        not null,
  slot_minutes integer     not null default 30 check (slot_minutes between 5 and 240),
  reason       text,
  created_at   timestamptz not null default now(),
  created_by   uuid        references auth.users(id),
  constraint schedule_extras_times_check check (end_time > start_time),
  constraint schedule_extras_sin_solape exclude using gist (
    barber_id with =,
    tsrange(extra_date + start_time, extra_date + end_time) with &&
  )
);

create index if not exists idx_schedule_extras_lookup
  on public.schedule_extras(branch_id, extra_date);

alter table public.schedule_extras enable row level security;

drop policy if exists "schedule_extras_read" on public.schedule_extras;
create policy "schedule_extras_read" on public.schedule_extras
  for select to authenticated
  using (current_admin_has_branch(branch_id) or branch_id = current_user_branch());

-- Igual que el resto del turnero (091): anon nada; authenticated solo lee; escribe por funciones.
revoke all on public.schedule_extras from public, anon, authenticated;
grant select on public.schedule_extras to authenticated;
grant all on public.schedule_extras to service_role;

-- p_barber_id nulo = todos los barberos activos de la sucursal que toman turnos.
create or replace function public.create_schedule_extra(
  p_branch_id    uuid,
  p_date         date,
  p_start_time   time,
  p_end_time     time,
  p_barber_id    uuid    default null,
  p_slot_minutes integer default 30,
  p_reason       text    default null
)
returns integer
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_barbers uuid[];
  v_barber  uuid;
  v_bloqueo text;
begin
  if (select role from profiles where id = auth.uid()) is distinct from 'admin'
     or not coalesce(current_admin_has_branch(p_branch_id) or p_branch_id = current_user_branch(), false) then
    raise exception 'Sin permisos para configurar excepciones de esta sucursal';
  end if;

  if p_date is null or p_date < (now() at time zone flowi_tz())::date then
    raise exception 'Elegí una fecha de hoy en adelante';
  end if;
  if p_start_time is null or p_end_time is null or p_end_time <= p_start_time then
    raise exception 'La hora de inicio tiene que ser antes que la de fin';
  end if;
  if p_slot_minutes is null or p_slot_minutes not between 5 and 240 then
    raise exception 'Cada cuántos minutos: entre 5 y 240';
  end if;

  if p_barber_id is not null then
    if not exists (select 1 from profiles where id = p_barber_id and branch_id = p_branch_id and is_active) then
      raise exception 'Ese barbero no es de esta sucursal o está inactivo';
    end if;
    v_barbers := array[p_barber_id];
  else
    select array_agg(distinct p.id) into v_barbers
      from profiles p
      join barber_schedules bs on bs.barber_id = p.id and bs.branch_id = p_branch_id and bs.mode = 'turno'
     where p.branch_id = p_branch_id and p.is_active;
    if v_barbers is null then
      raise exception 'No hay barberos con horarios de turnos cargados en esta sucursal';
    end if;
  end if;

  foreach v_barber in array v_barbers loop
    v_bloqueo := public._bloqueo_en_horario(
      p_branch_id, v_barber,
      (p_date + p_start_time) at time zone flowi_tz(),
      (p_date + p_end_time)   at time zone flowi_tz());
    if v_bloqueo is not null then
      raise exception 'Hay un bloqueo en ese horario (%). Quitalo primero.', v_bloqueo;
    end if;

    insert into schedule_extras (branch_id, barber_id, extra_date, start_time, end_time,
                                 slot_minutes, reason, created_by)
    values (p_branch_id, v_barber, p_date, p_start_time, p_end_time, p_slot_minutes,
            nullif(btrim(coalesce(p_reason, '')), ''), auth.uid());
  end loop;

  return array_length(v_barbers, 1);
exception
  when exclusion_violation then
    raise exception 'Ese horario se superpone con otro horario extra del mismo barbero';
end;
$function$;

revoke all on function public.create_schedule_extra(uuid, date, time, time, uuid, integer, text) from public, anon;
grant execute on function public.create_schedule_extra(uuid, date, time, time, uuid, integer, text) to authenticated, service_role;

-- Los turnos ya reservados dentro del horario extra se mantienen.
create or replace function public.delete_schedule_extra(p_id uuid)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_branch uuid;
begin
  select branch_id into v_branch from schedule_extras where id = p_id;
  if v_branch is null then
    raise exception 'El horario extra no existe';
  end if;
  if (select role from profiles where id = auth.uid()) is distinct from 'admin'
     or not coalesce(current_admin_has_branch(v_branch) or v_branch = current_user_branch(), false) then
    raise exception 'Sin permisos para configurar excepciones de esta sucursal';
  end if;
  delete from schedule_extras where id = p_id;
end;
$function$;

revoke all on function public.delete_schedule_extra(uuid) from public, anon;
grant execute on function public.delete_schedule_extra(uuid) to authenticated, service_role;

-- ¿El rango entra en lo que ese barbero atiende ese día contando sus horarios extra? Se suman el
-- horario de la sucursal y los extra, así un turno puede arrancar antes del cierre y terminar en el extra.
create or replace function public._cubierto_por_extra(
  p_branch_id uuid, p_barber_id uuid, p_starts timestamptz, p_ends timestamptz
) returns boolean
language sql
stable
security definer
set search_path to 'public'
as $function$
  with dia as (
    select (p_starts at time zone flowi_tz())::date as d
  ), extras as (
    select tstzrange((x.extra_date + x.start_time) at time zone flowi_tz(),
                     (x.extra_date + x.end_time)   at time zone flowi_tz()) as r
      from schedule_extras x, dia
     where x.branch_id = p_branch_id
       and x.barber_id = p_barber_id
       and x.extra_date = dia.d
  ), sucursal as (
    select tstzrange(
             (dia.d + (h->>'open')::time) at time zone flowi_tz(),
             case when (h->>'close')::time <= (h->>'open')::time
                  then ((dia.d + 1)::timestamp) at time zone flowi_tz()
                  else (dia.d + (h->>'close')::time) at time zone flowi_tz() end) as r
      from dia, branches b,
           jsonb_array_elements(case when jsonb_typeof(b.business_hours) = 'array'
                                     then b.business_hours else '[]'::jsonb end) h
     where b.id = p_branch_id
       and (h->>'weekday')::int = extract(dow from dia.d)::int
       and h->>'open' <> h->>'close'
  )
  select exists (select 1 from extras)
     and tstzrange(p_starts, p_ends) <@ (
           select range_agg(u.r)
             from (select r from extras union all select r from sucursal) u
         );
$function$;

revoke all on function public._cubierto_por_extra(uuid, uuid, timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public._cubierto_por_extra(uuid, uuid, timestamptz, timestamptz) to service_role;

-- ------------------------------------------------------------
-- 3. El horario de la sucursal (101) deja pasar los turnos en horario extra
-- ------------------------------------------------------------
create or replace function public.appointments_dentro_de_horario()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_motivo text;
begin
  if new.status = 'cancelado' then
    return new;
  end if;
  if tg_op = 'UPDATE'
     and new.starts_at = old.starts_at
     and new.ends_at   = old.ends_at
     and new.branch_id = old.branch_id
     and new.barber_id = old.barber_id then
    return new;
  end if;

  v_motivo := public._sucursal_cerrada_en(new.branch_id, new.starts_at, new.ends_at);
  if v_motivo is not null
     and not public._cubierto_por_extra(new.branch_id, new.barber_id, new.starts_at, new.ends_at) then
    raise exception '%', v_motivo;
  end if;
  return new;
end;
$function$;

-- Suma barber_id: pasar un turno a otro barbero lo puede sacar del horario extra.
drop trigger if exists appointments_dentro_de_horario on public.appointments;
create trigger appointments_dentro_de_horario
  before insert or update of starts_at, ends_at, branch_id, barber_id on public.appointments
  for each row execute function public.appointments_dentro_de_horario();

-- ------------------------------------------------------------
-- 4. Reserva pública: ofrece también los horarios extra
-- ------------------------------------------------------------
-- Misma firma que en la 101: los permisos de 091 se conservan.
create or replace function public.get_available_slots(
  p_branch_id   uuid,
  p_barber_id   uuid,
  p_date        date,
  p_service_ids uuid[]
)
returns table (slot_at timestamptz, period text)
language plpgsql
stable
security definer
set search_path to 'public'
as $function$
declare
  v_tz          text := flowi_tz();
  v_total_min   integer;
  v_svc_count   integer;
  v_weekday     smallint := extract(dow from p_date)::smallint;
begin
  if p_service_ids is null or array_length(p_service_ids, 1) is null then
    return;
  end if;

  select count(*), coalesce(sum(sc.duration_min), 0)
    into v_svc_count, v_total_min
    from service_catalog sc
   where sc.id = any(p_service_ids)
     and sc.branch_id = p_branch_id
     and sc.is_active
     and sc.is_bookable
     and sc.duration_min is not null;

  -- Si alguno no pasó el filtro, no se devuelve nada: mejor una pantalla sin
  -- horarios que ofrecer un turno que después la reserva va a rechazar.
  if v_svc_count is null or v_svc_count <> array_length(p_service_ids, 1) or v_total_min <= 0 then
    return;
  end if;

  -- Feriado / franco de día completo: no hay nada que ofrecer.
  if exists (
    select 1 from schedule_exceptions e
     where e.branch_id = p_branch_id
       and e.exception_date = p_date
       and e.closed_all_day
       and (e.barber_id is null or e.barber_id = p_barber_id)
  ) then
    return;
  end if;

  return query
  with franjas as (
    -- El horario semanal del barbero para ese día de la semana...
    select tstzrange((p_date + bs.start_time) at time zone v_tz,
                     (p_date + bs.end_time)   at time zone v_tz) as r,
           bs.slot_minutes, false as es_extra
      from barber_schedules bs
     where bs.branch_id = p_branch_id
       and bs.barber_id = p_barber_id
       and bs.weekday = v_weekday
       and bs.mode = 'turno'
    union all
    -- ...más los horarios extra de esa fecha puntual.
    select tstzrange((p_date + x.start_time) at time zone v_tz,
                     (p_date + x.end_time)   at time zone v_tz),
           x.slot_minutes, true
      from schedule_extras x
     where x.branch_id = p_branch_id
       and x.barber_id = p_barber_id
       and x.extra_date = p_date
  ), corrido as (
    -- Todo lo que atiende ese día, uniendo las franjas que se tocan o se pisan.
    select range_agg(f.r) as todo from franjas f
  ), candidatos as (
    select distinct g.ini, g.ini + make_interval(mins => v_total_min) as fin
      from franjas f
     cross join corrido u
     cross join lateral generate_series(
             lower(f.r),
             upper(f.r) - interval '1 minute',
             make_interval(mins => f.slot_minutes)
           ) as g(ini)
     cross join lateral (
             select tstzrange(g.ini, g.ini + make_interval(mins => v_total_min)) as turno
           ) t
     -- Entra en su franja; o la cruza hacia un horario extra pegado (ej. 19:45 a 20:15 con la
     -- franja hasta las 20 y un extra de 20 a 22).
     where t.turno <@ f.r
        or (t.turno <@ u.todo
            and exists (select 1 from franjas x where x.es_extra and x.r && t.turno))
  )
  select c.ini,
         case when extract(hour from (c.ini at time zone v_tz)) < 12 then 'manana'
              when extract(hour from (c.ini at time zone v_tz)) < 18 then 'tarde'
              else 'noche' end
    from candidatos c
   where c.ini > now()
     and not exists (
       select 1 from appointments a
        where a.barber_id = p_barber_id
          and a.status not in ('cancelado', 'no_vino')
          and tstzrange(a.starts_at, a.ends_at) && tstzrange(c.ini, c.fin)
     )
     -- Dentro del horario de la sucursal, salvo que lo habilite un horario extra.
     and (
       public._sucursal_cerrada_en(p_branch_id, c.ini, c.fin) is null
       or public._cubierto_por_extra(p_branch_id, p_barber_id, c.ini, c.fin)
     )
     -- Bloqueo parcial: no se ofrece ningún horario que lo toque.
     and not exists (
       select 1 from schedule_exceptions e
        where e.branch_id = p_branch_id
          and e.exception_date = p_date
          and not e.closed_all_day
          and (e.barber_id is null or e.barber_id = p_barber_id)
          and c.ini < ((e.exception_date + e.end_time)   at time zone v_tz)
          and c.fin > ((e.exception_date + e.start_time) at time zone v_tz)
     )
   order by c.ini;
end;
$function$;

-- Un barbero sin franjas semanales con turno pero con un horario extra por venir también se puede elegir.
create or replace function public.get_public_barbers(p_branch_id uuid)
returns table (id uuid, full_name text, avatar_url text)
language sql
stable
security definer
set search_path to 'public'
as $function$
  select p.id, p.full_name, p.avatar_url
    from profiles p
   where p.branch_id = p_branch_id
     and p.is_active
     and (
       exists (select 1 from barber_schedules bs where bs.barber_id = p.id and bs.mode = 'turno')
       or exists (
         select 1 from schedule_extras x
          where x.barber_id = p.id
            and x.branch_id = p_branch_id
            and x.extra_date >= (now() at time zone flowi_tz())::date
       )
     )
   order by p.full_name;
$function$;

-- ------------------------------------------------------------
-- 5. Agenda en vivo
-- ------------------------------------------------------------
do $$ begin
  -- (una réplica local puede no tener la publicación: ahí no hay nada que sumar)
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') and not exists (
    select 1 from pg_publication_tables
     where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'schedule_extras'
  ) then
    alter publication supabase_realtime add table public.schedule_extras;
  end if;
  alter table public.schedule_extras replica identity full;
end $$;
