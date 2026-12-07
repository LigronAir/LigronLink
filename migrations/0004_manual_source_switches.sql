-- Bloqueo explícito de una caja durante una sustitución ordenada por Native.
-- La fila permanece hasta la confirmación final; ni una foto tardía ni un
-- timeout liberan una vía cuyo estado real todavía se desconoce.
CREATE TABLE IF NOT EXISTS manual_source_switches (
    id TEXT PRIMARY KEY,
    usuario_id INTEGER NOT NULL,
    native_device_uuid TEXT NOT NULL,
    source_id INTEGER NOT NULL,
    outgoing_pi_uuid TEXT,
    stop_command_id TEXT,
    state TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_manual_source_switch_active
    ON manual_source_switches(usuario_id, native_device_uuid, source_id)
    WHERE state IN ('STOPPING', 'READY', 'APPLYING', 'UNKNOWN');
