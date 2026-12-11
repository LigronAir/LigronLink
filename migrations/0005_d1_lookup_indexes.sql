-- Indices para localizar reservas y resultados sin recorrer todas las cajas/ordenes.
-- Reversión: DROP INDEX IF EXISTS idx_srt_owner_lookup; DROP INDEX IF EXISTS idx_commands_completed_lookup;
CREATE INDEX IF NOT EXISTS idx_srt_owner_lookup ON srt_destinos(usuario_id, equipo_uuid, reservado_por_uuid, source_id);
CREATE INDEX IF NOT EXISTS idx_commands_completed_lookup ON device_remote_commands(usuario_id, sender_device_uuid, target_device_uuid, completed_at DESC) WHERE state IN ('COMPLETED','FAILED');
