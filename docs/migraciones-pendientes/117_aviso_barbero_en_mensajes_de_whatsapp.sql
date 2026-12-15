-- ============================================================
-- 117 — whatsapp_messages acepta el tipo 'aviso_barbero'
--
-- PREPARADA, NO APLICADA. Es la parte de base de datos de la mejora "el barbero
-- avisa por WhatsApp al cliente que no vino" (botón "Avisar al cliente",
-- app/api/turnos/mensaje). Mientras ese botón siga en modo prueba
-- (TURNERO_AVISOS_BARBERO sin definir) no hace falta aplicarla.
--
-- Por qué: el código anota cada aviso con kind = 'aviso_barbero' y usa esa
-- anotación para dejar UN solo aviso por turno. La base solo acepta
-- confirmacion / recordatorio / cancelacion / difusion, así que hoy la anotación
-- se rechazaría en silencio y el barbero podría mandar el mismo aviso varias
-- veces. Esta migración agrega el tipo a la lista permitida; no toca datos.
--
-- Para activar la mejora completa, además: plantillas aviso_espera_turno_v1 y
-- aviso_demora_turno_v1 aprobadas en Meta, y TURNERO_AVISOS_BARBERO=real.
--
-- Vuelta atrás (solo si no hay filas con ese tipo):
--   alter table whatsapp_messages drop constraint whatsapp_messages_kind_check;
--   alter table whatsapp_messages add constraint whatsapp_messages_kind_check
--     check (kind in ('confirmacion','recordatorio','cancelacion','difusion'));
-- ============================================================

alter table whatsapp_messages drop constraint if exists whatsapp_messages_kind_check;
alter table whatsapp_messages add constraint whatsapp_messages_kind_check
  check (kind in ('confirmacion', 'recordatorio', 'cancelacion', 'difusion', 'aviso_barbero'));
