-- El heartbeat Native consulta únicamente vías reservadas u ocupadas.
-- Reversión: DROP INDEX IF EXISTS idx_srt_active_native;
CREATE INDEX IF NOT EXISTS idx_srt_active_native
ON srt_destinos(usuario_id, equipo_uuid, source_id)
WHERE estado IN ('RESERVED','BUSY');
