-- ============================================================
-- 115 — Que el filtro por sucursal valga en la BASE y no solo en la pantalla
--
-- PREPARADA, NO APLICADA. (Está en docs/migraciones-pendientes a propósito: al aprobarla se mueve a supabase/migrations/.) Revisar y probar con un admin de una sola sucursal
-- (ej. Bárbara, solo Jujuy) y con uno de varias (ej. Jesús) antes de aplicar.
--
-- Hallazgo (revisión 2026-12-14): además de las políticas por sucursal
-- (current_admin_has_branch) quedaron políticas viejas "admin_all_*" que dejan a
-- CUALQUIER admin leer y escribir los datos de TODAS las sucursales llamando a
-- la API directo. Las políticas de Postgres se suman con OR, así que con una
-- política abierta el resto no sirve. Y las funciones delete_*_force / *_safe y
-- create_expense solo chequeaban "es admin", no "es admin de ESA sucursal".
--
-- Qué hace:
--   1) Agrega las políticas por sucursal que faltaban (INSERT/DELETE en
--      settlements y transactions; months con admin_branches en vez de
--      profiles.branch_id, que solo conoce UNA sucursal).
--   2) Saca las políticas admin_all_* de advances, expenses, weeks,
--      service_catalog, settlements, transactions y months.
--   3) Agrega el chequeo de sucursal a delete_week/month/year (force y safe) y
--      a create_expense.
--   4) Le saca EXECUTE a las 3 funciones de trigger.
--
-- NO toca (decisión aparte): profiles.admin_all_profiles, admin_branches
-- (cualquier admin puede darse sucursales), branches, lifetime_members,
-- member_lists, admin_unarchive y admin_delete_member_list.
--
-- Vuelta atrás: recrear las políticas admin_all_* (ver bloque al final) y las
-- funciones con la definición anterior (están en la 0xx que las creó).
-- ============================================================

begin;

-- 1) Políticas por sucursal que faltaban ------------------------------------

drop policy if exists settlements_admin_insert on settlements;
create policy settlements_admin_insert on settlements for insert to authenticated
  with check (public._admin_can_manage_branch(branch_id));

drop policy if exists settlements_admin_delete on settlements;
create policy settlements_admin_delete on settlements for delete to authenticated
  using (public._admin_can_manage_branch(branch_id));

drop policy if exists transactions_admin_insert on transactions;
create policy transactions_admin_insert on transactions for insert to authenticated
  with check (public._admin_can_manage_branch(branch_id));

drop policy if exists transactions_admin_delete on transactions;
create policy transactions_admin_delete on transactions for delete to authenticated
  using (public._admin_can_manage_branch(branch_id));

drop policy if exists months_admin_all on months;
create policy months_admin_all on months for all to authenticated
  using (public._admin_can_manage_branch(branch_id))
  with check (public._admin_can_manage_branch(branch_id));

-- 2) Sacar las políticas abiertas --------------------------------------------

drop policy if exists admin_all_advances      on advances;
drop policy if exists admin_all_expenses      on expenses;
drop policy if exists admin_all_weeks         on weeks;
drop policy if exists admin_all_services      on service_catalog;
drop policy if exists admin_all_settlements   on settlements;
drop policy if exists admin_all_transactions  on transactions;
drop policy if exists admin_all_months        on months;

-- 3) Funciones: el admin tiene que ser de ESA sucursal -----------------------

create or replace function public.delete_week_force(p_week_id uuid)
returns jsonb language plpgsql security definer set search_path to 'public' as $function$
declare
  v_tx int; v_set int; v_exp int; v_adv int;
begin
  if (select auth_role()) <> 'admin' then
    raise exception 'Solo administradores pueden forzar el borrado de una semana';
  end if;
  if auth.uid() is not null
     and not public._admin_can_manage_branch((select branch_id from weeks where id = p_week_id)) then
    raise exception 'Sin permisos sobre esta sucursal';
  end if;

  delete from advances    where week_id = p_week_id;
  GET DIAGNOSTICS v_adv = ROW_COUNT;
  update advances set deducted_in = null where deducted_in = p_week_id;
  delete from transactions where week_id = p_week_id;
  GET DIAGNOSTICS v_tx = ROW_COUNT;
  delete from settlements  where week_id = p_week_id;
  GET DIAGNOSTICS v_set = ROW_COUNT;
  delete from expenses     where week_id = p_week_id;
  GET DIAGNOSTICS v_exp = ROW_COUNT;
  delete from weeks where id = p_week_id;
  return jsonb_build_object('deleted', true, 'transactions', v_tx, 'settlements', v_set, 'expenses', v_exp, 'advances', v_adv);
end;
$function$;

create or replace function public.delete_week_safe(p_week_id uuid)
returns jsonb language plpgsql security definer set search_path to 'public' as $function$
declare
  v_tx_count       int;
  v_set_count      int;
  v_exp_count      int;
  v_adv_count      int;
begin
  if (select auth_role()) <> 'admin' then
    raise exception 'Solo administradores pueden borrar una semana';
  end if;
  if auth.uid() is not null
     and not public._admin_can_manage_branch((select branch_id from weeks where id = p_week_id)) then
    raise exception 'Sin permisos sobre esta sucursal';
  end if;

  select count(*) into v_tx_count   from transactions where week_id = p_week_id;
  select count(*) into v_set_count  from settlements  where week_id = p_week_id;
  select count(*) into v_exp_count  from expenses     where week_id = p_week_id;
  select count(*) into v_adv_count  from advances     where week_id = p_week_id or deducted_in = p_week_id;

  if v_tx_count + v_set_count + v_exp_count + v_adv_count > 0 then
    return jsonb_build_object(
      'deleted', false,
      'reason',  'La semana tiene datos asociados',
      'transactions', v_tx_count,
      'settlements',  v_set_count,
      'expenses',     v_exp_count,
      'advances',     v_adv_count
    );
  end if;

  delete from weeks where id = p_week_id;
  return jsonb_build_object('deleted', true);
end;
$function$;

create or replace function public.delete_month_force(p_month_id uuid)
returns jsonb language plpgsql security definer set search_path to 'public' as $function$
declare
  v_week record;
  v_tx int := 0; v_set int := 0; v_exp int := 0; v_adv int := 0;
  v_w  int := 0;
  v_res jsonb;
begin
  if (select auth_role()) <> 'admin' then
    raise exception 'Solo administradores pueden forzar el borrado de un mes';
  end if;
  if auth.uid() is not null
     and not public._admin_can_manage_branch((select branch_id from months where id = p_month_id)) then
    raise exception 'Sin permisos sobre esta sucursal';
  end if;

  for v_week in select id from weeks where month_id = p_month_id loop
    v_res := delete_week_force(v_week.id);
    v_tx  := v_tx  + coalesce((v_res->>'transactions')::int, 0);
    v_set := v_set + coalesce((v_res->>'settlements')::int, 0);
    v_exp := v_exp + coalesce((v_res->>'expenses')::int, 0);
    v_adv := v_adv + coalesce((v_res->>'advances')::int, 0);
    v_w   := v_w + 1;
  end loop;
  delete from months where id = p_month_id;
  return jsonb_build_object('deleted', true, 'weeks_deleted', v_w, 'transactions', v_tx, 'settlements', v_set, 'expenses', v_exp, 'advances', v_adv);
end;
$function$;

create or replace function public.delete_month_safe(p_month_id uuid)
returns jsonb language plpgsql security definer set search_path to 'public' as $function$
declare
  v_tx int;
  v_set int;
  v_exp int;
  v_adv int;
  v_weeks_deleted int;
begin
  if (select auth_role()) <> 'admin' then
    raise exception 'Solo administradores pueden borrar un mes';
  end if;
  if auth.uid() is not null
     and not public._admin_can_manage_branch((select branch_id from months where id = p_month_id)) then
    raise exception 'Sin permisos sobre esta sucursal';
  end if;

  select coalesce(sum(c.tx), 0), coalesce(sum(c.s), 0), coalesce(sum(c.e), 0), coalesce(sum(c.a), 0)
  into v_tx, v_set, v_exp, v_adv
  from weeks w,
  lateral (
    select
      (select count(*) from transactions t where t.week_id = w.id) as tx,
      (select count(*) from settlements  s where s.week_id = w.id) as s,
      (select count(*) from expenses     e where e.week_id = w.id) as e,
      (select count(*) from advances     a where a.week_id = w.id or a.deducted_in = w.id) as a
  ) c
  where w.month_id = p_month_id;

  if v_tx + v_set + v_exp + v_adv > 0 then
    return jsonb_build_object(
      'deleted', false,
      'reason',  'El mes tiene semanas con datos',
      'transactions', v_tx, 'settlements', v_set, 'expenses', v_exp, 'advances', v_adv
    );
  end if;

  delete from weeks where month_id = p_month_id;
  GET DIAGNOSTICS v_weeks_deleted = ROW_COUNT;
  delete from months where id = p_month_id;
  return jsonb_build_object('deleted', true, 'weeks_deleted', v_weeks_deleted);
end;
$function$;

create or replace function public.delete_year_force(p_branch_id uuid, p_year integer)
returns jsonb language plpgsql security definer set search_path to 'public' as $function$
declare
  v_month record;
  v_tx int := 0; v_set int := 0; v_exp int := 0; v_adv int := 0;
  v_m int := 0; v_w int := 0;
  v_res jsonb;
begin
  if (select auth_role()) <> 'admin' then
    raise exception 'Solo administradores pueden forzar el borrado de un año';
  end if;
  if auth.uid() is not null and not public._admin_can_manage_branch(p_branch_id) then
    raise exception 'Sin permisos sobre esta sucursal';
  end if;

  for v_month in select id from months where branch_id = p_branch_id and year = p_year loop
    v_res := delete_month_force(v_month.id);
    v_w   := v_w + coalesce((v_res->>'weeks_deleted')::int, 0);
    v_tx  := v_tx + coalesce((v_res->>'transactions')::int, 0);
    v_set := v_set + coalesce((v_res->>'settlements')::int, 0);
    v_exp := v_exp + coalesce((v_res->>'expenses')::int, 0);
    v_adv := v_adv + coalesce((v_res->>'advances')::int, 0);
    v_m := v_m + 1;
  end loop;
  return jsonb_build_object('deleted', true, 'months_deleted', v_m, 'weeks_deleted', v_w, 'transactions', v_tx, 'settlements', v_set, 'expenses', v_exp, 'advances', v_adv);
end;
$function$;

create or replace function public.delete_year_safe(p_branch_id uuid, p_year integer)
returns jsonb language plpgsql security definer set search_path to 'public' as $function$
declare
  v_tx int := 0;
  v_set int := 0;
  v_exp int := 0;
  v_adv int := 0;
  v_months_deleted int;
  v_weeks_deleted int;
begin
  if (select auth_role()) <> 'admin' then
    raise exception 'Solo administradores pueden borrar un año';
  end if;
  if auth.uid() is not null and not public._admin_can_manage_branch(p_branch_id) then
    raise exception 'Sin permisos sobre esta sucursal';
  end if;

  select
    coalesce((select count(*) from transactions t join weeks w on w.id = t.week_id join months m on m.id = w.month_id where m.branch_id = p_branch_id and m.year = p_year), 0),
    coalesce((select count(*) from settlements  s join weeks w on w.id = s.week_id join months m on m.id = w.month_id where m.branch_id = p_branch_id and m.year = p_year), 0),
    coalesce((select count(*) from expenses     e join weeks w on w.id = e.week_id join months m on m.id = w.month_id where m.branch_id = p_branch_id and m.year = p_year), 0),
    coalesce((select count(*) from advances     a join weeks w on (w.id = a.week_id or w.id = a.deducted_in) join months m on m.id = w.month_id where m.branch_id = p_branch_id and m.year = p_year), 0)
  into v_tx, v_set, v_exp, v_adv;

  if v_tx + v_set + v_exp + v_adv > 0 then
    return jsonb_build_object(
      'deleted', false,
      'reason',  'El año tiene meses/semanas con datos',
      'transactions', v_tx, 'settlements', v_set, 'expenses', v_exp, 'advances', v_adv
    );
  end if;

  delete from weeks w using months m where w.month_id = m.id and m.branch_id = p_branch_id and m.year = p_year;
  GET DIAGNOSTICS v_weeks_deleted = ROW_COUNT;
  delete from months where branch_id = p_branch_id and year = p_year;
  GET DIAGNOSTICS v_months_deleted = ROW_COUNT;

  return jsonb_build_object('deleted', true, 'months_deleted', v_months_deleted, 'weeks_deleted', v_weeks_deleted);
end;
$function$;

create or replace function public.create_expense(
  p_branch_id uuid, p_concept text, p_category text, p_amount numeric,
  p_expense_date date, p_week_id uuid default null::uuid, p_notes text default null::text)
returns uuid language plpgsql security definer set search_path to 'public' as $function$
declare
  v_expense_id uuid;
begin
  if auth.uid() is not null and not public._admin_can_manage_branch(p_branch_id) then
    raise exception 'Sin permisos sobre esta sucursal';
  end if;

  insert into expenses (
    branch_id, concept, category, amount, expense_date, week_id, notes, registered_by
  ) values (
    p_branch_id, p_concept, p_category, p_amount, p_expense_date, p_week_id, p_notes, auth.uid()
  )
  returning id into v_expense_id;
  return v_expense_id;
end;
$function$;

-- 4) Funciones de trigger: no tienen por qué poder llamarse a mano -----------

revoke execute on function public.audit_log_trigger()                    from public, anon, authenticated;
revoke execute on function public.set_transaction_snapshots()            from public, anon, authenticated;
revoke execute on function public.transactions_require_lifetime_member() from public, anon, authenticated;

commit;

-- ------------------------------------------------------------
-- VUELTA ATRÁS de las políticas (si algo se rompe):
--   create policy admin_all_advances     on advances        for all using ((select auth_role()) = 'admin');
--   create policy admin_all_expenses     on expenses        for all using (auth_role() = 'admin');
--   create policy admin_all_weeks        on weeks           for all using (auth_role() = 'admin');
--   create policy admin_all_services     on service_catalog for all using (auth_role() = 'admin');
--   create policy admin_all_settlements  on settlements     for all using ((select auth_role()) = 'admin');
--   create policy admin_all_transactions on transactions    for all using ((select auth_role()) = 'admin');
--   create policy admin_all_months       on months          for all using ((select auth_role()) = 'admin');
-- ------------------------------------------------------------
