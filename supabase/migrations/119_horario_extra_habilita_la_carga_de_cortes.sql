-- ============================================================
-- 119 — Un horario extra en domingo o lunes también habilita la carga de cortes
-- ============================================================
-- La vista del barbero no deja registrar cortes los domingos y lunes salvo que la fecha esté en
-- weeks.barber_extra_days (004), que se activaba a mano en Semanas. Un horario extra (113) abría
-- los turnos de ese día pero no la carga: los clientes reservaban y los barberos no podían cobrar.
--
-- Desde ahora, al cargar un horario extra en domingo o lunes se habilita ese día en la semana de la
-- sucursal (para todos sus barberos, igual que el botón de Semanas, que sigue sirviendo para
-- apagarlo). Quitar el horario extra NO deshabilita el día: pudo haberse habilitado a mano o tener
-- cortes cargados.
--
-- Reversión: drop trigger schedule_extras_habilita_cortes on public.schedule_extras;
--            drop function public.schedule_extras_habilitar_cortes();
-- ============================================================

create or replace function public.schedule_extras_habilitar_cortes()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  -- 0 = domingo, 1 = lunes: los demás días ya se pueden cargar.
  if extract(dow from new.extra_date) in (0, 1) then
    update weeks
       set barber_extra_days = array_append(barber_extra_days, new.extra_date)
     where branch_id = new.branch_id
       and status = 'open'
       and new.extra_date between start_date and end_date
       and not (new.extra_date = any(barber_extra_days));
  end if;
  return new;
end;
$function$;

revoke all on function public.schedule_extras_habilitar_cortes() from public, anon, authenticated;

drop trigger if exists schedule_extras_habilita_cortes on public.schedule_extras;
create trigger schedule_extras_habilita_cortes
  after insert on public.schedule_extras
  for each row execute function public.schedule_extras_habilitar_cortes();

-- Los horarios extra que ya estaban cargados de hoy en adelante.
update weeks w
   set barber_extra_days = (select array_agg(distinct d order by d)
                              from unnest(w.barber_extra_days || p.dias) d)
  from (
    select w2.id, array_agg(distinct x.extra_date) as dias
      from weeks w2
      join schedule_extras x
        on x.branch_id = w2.branch_id
       and x.extra_date between w2.start_date and w2.end_date
     where w2.status = 'open'
       and x.extra_date >= (now() at time zone flowi_tz())::date
       and extract(dow from x.extra_date) in (0, 1)
     group by w2.id
  ) p
 where p.id = w.id
   and not (p.dias <@ w.barber_extra_days);
