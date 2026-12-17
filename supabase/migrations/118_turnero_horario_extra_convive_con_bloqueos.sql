-- ============================================================
-- 118 — Turnero: un horario extra se puede cargar aunque haya bloqueos
-- ============================================================
-- La 113 rechazaba el horario extra si se superponía con un bloqueo ("Quitalo primero"). Al cargarlo
-- para todos los barberos, el bloqueo de UNO solo frenaba la carga de todos.
--
-- El rechazo sobraba: los bloqueos ya mandan sobre cualquier horario en la reserva pública
-- (get_available_slots), en los turnos a mano y al mover o editar un turno (_bloqueo_en_horario).
-- El extra abre la franja y lo bloqueado adentro sigue sin reservarse.
--
-- Único cambio además de eso: el error por superposición con otro horario extra dice de quién es.
-- Misma firma que en la 113: los permisos se conservan.
--
-- Reversión: volver a correr el create_schedule_extra de la 113.
-- ============================================================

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
    insert into schedule_extras (branch_id, barber_id, extra_date, start_time, end_time,
                                 slot_minutes, reason, created_by)
    values (p_branch_id, v_barber, p_date, p_start_time, p_end_time, p_slot_minutes,
            nullif(btrim(coalesce(p_reason, '')), ''), auth.uid());
  end loop;

  return array_length(v_barbers, 1);
exception
  when exclusion_violation then
    raise exception 'Ese horario se superpone con otro horario extra de %',
      coalesce((select full_name from profiles where id = v_barber), 'ese barbero');
end;
$function$;
