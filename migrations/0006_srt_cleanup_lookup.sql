-- Sólo las cajas pendientes o reservadas participan en la limpieza.
-- Reversión: DROP INDEX IF EXISTS idx_srt_cleanup_pending;
CREATE INDEX IF NOT EXISTS idx_srt_cleanup_pending
ON srt_destinos(usuario_id, equipo_uuid)
WHERE estado IN ('ARMING','RESERVED');
