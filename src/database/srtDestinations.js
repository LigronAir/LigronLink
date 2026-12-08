// ==========================================================
// LigronLink
// database/srtDestinations.js
// Gestión de destinos/receptores SRT en D1
// ==========================================================

// ==========================================================
// Registrar o actualizar receptores SRT de un equipo.
// ==========================================================

export async function replaceSrtDestinations(db, device, receivers, { partial = false } = {}) {

    const snapshot = await db.prepare(`
        SELECT s.source_id, s.nombre, s.host, s.port, s.mode, s.estado,
               s.reservado_por_uuid,
               EXISTS (SELECT 1 FROM equipos AS pi WHERE pi.uuid=s.reservado_por_uuid
                 AND pi.usuario_id=s.usuario_id AND UPPER(pi.estado)='ONLINE'
                 AND datetime(pi.ultima_conexion)>=datetime('now','-75 seconds')) AS owner_live
        FROM srt_destinos AS s WHERE s.equipo_uuid=?1 AND s.usuario_id=?2
        ${partial ? `AND s.source_id IN (${receivers.map((_, i) => `?${i + 3}`).join(',') || 'NULL'})` : ''}
    `).bind(device.uuid, device.usuarioId, ...(partial ? receivers.map(r => r.sourceId) : [])).all();
    const current = new Map((snapshot.results || []).map(row => [Number(row.source_id), row]));

    // ======================================================
    // ### FIX
    // La publicación se trata como una fotografía completa
    // de los receptores del equipo. Los anteriores se ponen
    // OFFLINE antes de actualizar los recibidos.
    // ======================================================

    if (!partial) await db
        .prepare(
            `
            UPDATE srt_destinos
            SET
                -- Una reserva se conserva sólo mientras el Pi que la
                -- solicitó siga presente. Así una reserva legítima soporta
                -- un nuevo snapshot de Native, pero una reserva abandonada
                -- vuelve a quedar disponible al siguiente heartbeat.
                estado = CASE
                    WHEN estado IN ('ARMING', 'RESERVED', 'BUSY')
                     AND ?3 != 'OFFLINE'
                     AND EXISTS (
                        SELECT 1
                        FROM equipos AS pi
                        WHERE pi.uuid = srt_destinos.reservado_por_uuid
                          AND pi.usuario_id = srt_destinos.usuario_id
                          AND UPPER(pi.estado) = 'ONLINE'
                          AND datetime(pi.ultima_conexion) >= datetime('now', '-75 seconds')
                     ) THEN estado
                    ELSE 'OFFLINE'
                END,
                ultima_actualizacion = datetime('now')
            WHERE equipo_uuid = ?1
              AND usuario_id = ?2
              AND ${receivers.length ? `source_id NOT IN (${receivers.map((_, i) => `?${i + 4}`).join(',')})` : '1=1'}
            `
        )
        .bind(
            device.uuid,
            device.usuarioId,
            receivers.some((receiver) => receiver.estado !== 'OFFLINE') ? 'FREE' : 'OFFLINE',
            ...receivers.map(receiver => receiver.sourceId)
        )
        .run();

    const guardados = [];

    for (const receiver of receivers) {

        const row = current.get(Number(receiver.sourceId));
        const state = String(row?.estado || '').toUpperCase();
        const requested = String(receiver.estado || '').toUpperCase();
        const ownerStale = Boolean(row?.reservado_por_uuid) && !Number(row.owner_live);
        const stateMatches = state === requested ||
            (Number(row?.owner_live) && ['RESERVED', 'ARMING'].includes(state) && requested === 'FREE');
        const unchanged = row && !ownerStale && stateMatches &&
            String(row.nombre) === String(receiver.nombre) && String(row.host) === String(receiver.host) &&
            Number(row.port) === Number(receiver.port) && String(row.mode) === String(receiver.mode);
        if (unchanged) {
            guardados.push({ source_id: receiver.sourceId, name: receiver.nombre, host: receiver.host,
                port: receiver.port, mode: receiver.mode, state: receiver.estado });
            continue;
        }

        await db
            .prepare(
                `
                INSERT INTO srt_destinos
                (
                    equipo_uuid,
                    usuario_id,
                    source_id,
                    nombre,
                    host,
                    port,
                    mode,
                    estado,
                    reservado_por_uuid,
                    ultima_actualizacion,
                    fecha_creacion
                )
                VALUES
                (
                    ?1,
                    ?2,
                    ?3,
                    ?4,
                    ?5,
                    ?6,
                    ?7,
                    ?8,
                    NULL,
                    datetime('now'),
                    datetime('now')
                )
                ON CONFLICT(equipo_uuid, source_id)
                DO UPDATE SET
                    usuario_id = excluded.usuario_id,
                    nombre = excluded.nombre,
                    host = excluded.host,
                    port = excluded.port,
                    mode = excluded.mode,
                    -- La reserva pertenece a Link, no al proceso FFmpeg.
                    -- Sobrevive al cambio listener/caller y a sus reintentos
                    -- mientras la Pi continúe con presencia reciente.
                    estado = CASE
                        -- Una liberación voluntaria deja el propietario a
                        -- NULL. El hold local que Native pueda publicar en
                        -- el siguiente heartbeat no debe recrear una reserva.
                        WHEN excluded.estado = 'RESERVED'
                         AND srt_destinos.reservado_por_uuid IS NULL THEN 'FREE'
                        WHEN srt_destinos.estado IN ('ARMING', 'RESERVED', 'BUSY')
                         AND excluded.estado != 'OFFLINE'
                         AND EXISTS (
                            SELECT 1
                            FROM equipos AS pi
                            WHERE pi.uuid = srt_destinos.reservado_por_uuid
                              AND pi.usuario_id = srt_destinos.usuario_id
                              AND UPPER(pi.estado) = 'ONLINE'
                              AND datetime(pi.ultima_conexion) >= datetime('now', '-75 seconds')
                         )
                            THEN CASE
                                -- Link mantiene la propiedad de la caja,
                                -- pero el Native es quien confirma que el
                                -- receptor ya está recibiendo vídeo.
                                WHEN excluded.estado = 'BUSY' THEN 'BUSY'
                                -- ARMING no es una reserva: sólo es la
                                -- ventana corta en la que la Pi recibe la
                                -- orden. Si todavía no hay vídeo se conserva
                                -- como inicio; no se etiqueta RESERVED.
                                WHEN srt_destinos.estado = 'ARMING'
                                  AND excluded.estado = 'FREE' THEN 'ARMING'
                                WHEN excluded.estado = 'FREE' THEN 'RESERVED'
                                -- Si Link ya liberó una cobertura de forma
                                -- voluntaria, un snapshot local tardío de
                                -- Native no puede resucitar un RESERVED sin
                                -- propietario.
                                WHEN excluded.estado = 'RESERVED'
                                  AND srt_destinos.reservado_por_uuid IS NULL THEN 'FREE'
                                ELSE excluded.estado
                            END
                        ELSE excluded.estado
                    END,
                    reservado_por_uuid = CASE
                        WHEN srt_destinos.estado IN ('ARMING', 'RESERVED', 'BUSY')
                         AND excluded.estado != 'OFFLINE'
                         AND EXISTS (
                            SELECT 1
                            FROM equipos AS pi
                            WHERE pi.uuid = srt_destinos.reservado_por_uuid
                              AND pi.usuario_id = srt_destinos.usuario_id
                              AND UPPER(pi.estado) = 'ONLINE'
                              AND datetime(pi.ultima_conexion) >= datetime('now', '-75 seconds')
                         )
                            THEN srt_destinos.reservado_por_uuid
                        ELSE NULL
                    END,
                    -- No se renueva el reloj de un inicio sin vídeo. De ese
                    -- modo un ARming que no llega a señal caduca por sí solo
                    -- y jamás se transforma en una reserva fantasma.
                    ultima_actualizacion = CASE
                        WHEN srt_destinos.estado = 'ARMING'
                         AND excluded.estado = 'FREE'
                            THEN srt_destinos.ultima_actualizacion
                        ELSE datetime('now')
                    END
                `
            )
            .bind(
                device.uuid,
                device.usuarioId,
                receiver.sourceId,
                receiver.nombre,
                receiver.host,
                receiver.port,
                receiver.mode,
                receiver.estado
            )
            .run();

        guardados.push({
            source_id: receiver.sourceId,
            name: receiver.nombre,
            host: receiver.host,
            port: receiver.port,
            mode: receiver.mode,
            state: receiver.estado
        });

    }

    return guardados;

}

// ==========================================================
// Comparar la fotografía que Native quiere publicar con la ya
// almacenada. Un heartbeat no debe reescribir cincuenta filas
// si los listeners siguen exactamente igual.
// ==========================================================

export async function hasSameSrtReceiverSnapshot(db, device, receivers) {

    const current = await db.prepare(`
        SELECT source_id, nombre, host, port, mode, estado
        FROM srt_destinos
        WHERE equipo_uuid = ?1 AND usuario_id = ?2
        ORDER BY source_id
    `).bind(device.uuid, device.usuarioId).all();

    const rows = current.results || [];
    if (rows.length !== receivers.length) return false;

    const bySourceId = new Map(rows.map((row) => [Number(row.source_id), row]));
    return receivers.every((receiver) => {
        const row = bySourceId.get(Number(receiver.sourceId));
        if (!row) return false;
        const persistedState = String(row.estado || "").toUpperCase();
        const requestedState = String(receiver.estado || "").toUpperCase();
        // RESERVED es una decisión de Link. Native sigue publicando FREE
        // mientras su listener está preparado y no debe borrar la reserva.
        const compatibleState = persistedState === requestedState
            || (persistedState === "RESERVED" && requestedState === "FREE");
        return String(row.nombre) === String(receiver.nombre)
            && String(row.host) === String(receiver.host)
            && Number(row.port) === Number(receiver.port)
            && String(row.mode) === String(receiver.mode)
            && compatibleState;
    });

}

// ==========================================================
// ### FIX
// Resumen de receptores SRT por equipo para el dashboard web.
// ==========================================================

export async function findSrtReceiverSummaryByUser(db, usuarioId) {

    const resultado = await db
        .prepare(
            `
            SELECT
                equipo_uuid,
                COUNT(*) AS total,
                SUM(CASE WHEN estado = 'FREE' THEN 1 ELSE 0 END) AS free,
                SUM(CASE WHEN estado = 'BUSY' THEN 1 ELSE 0 END) AS busy,
                SUM(CASE WHEN estado = 'RESERVED' THEN 1 ELSE 0 END) AS reserved,
                SUM(CASE WHEN estado = 'OFFLINE' THEN 1 ELSE 0 END) AS offline,
                MAX(ultima_actualizacion) AS last_update
            FROM srt_destinos
            WHERE usuario_id = ?1
            GROUP BY equipo_uuid
            `
        )
        .bind(usuarioId)
        .all();

    return resultado.results;

}

// ==========================================================
// ### FIX
// Lista completa de receptores SRT por usuario para desplegable web.
// ==========================================================

export async function findSrtReceiversByUser(db, usuarioId) {

    const resultado = await db
        .prepare(
            `
            SELECT
                s.id,
                s.equipo_uuid,
                s.source_id,
                s.nombre,
                s.host,
                s.port,
                s.mode,
                s.estado,
                s.reservado_por_uuid,
                pi.alias AS reserved_by_alias,
                s.ultima_actualizacion
            FROM srt_destinos AS s
            LEFT JOIN equipos AS pi
                ON pi.uuid = s.reservado_por_uuid
               AND pi.usuario_id = s.usuario_id
            WHERE s.usuario_id = ?1
            ORDER BY
                s.equipo_uuid ASC,
                s.source_id ASC
            `
        )
        .bind(usuarioId)
        .all();

    return resultado.results;

}

// ==========================================================
// ### FIX
// Obtener equipos LigronAir con receptores libres agrupados.
// ==========================================================

export async function findAvailableSrtDevices(db, usuarioId) {

    const resultado = await db
        .prepare(
            `
            SELECT
                s.equipo_uuid,
                e.alias AS device_alias,
                COUNT(*) AS available_receivers
            FROM srt_destinos AS s
            INNER JOIN equipos AS e
                ON e.uuid = s.equipo_uuid
            WHERE s.usuario_id = ?1
              AND s.estado = 'FREE'
              AND e.usuario_id = ?1
              AND UPPER(e.estado) = 'ONLINE'
              AND datetime(e.ultima_conexion) >= datetime('now', '-75 seconds')
              AND LOWER(TRIM(e.tipo)) IN (
                  'ligronair',
                  'ligronair native',
                  'ligronair_native'
              )
              AND s.port BETWEEN 1 AND 65535
            GROUP BY
                s.equipo_uuid,
                e.alias
            HAVING COUNT(*) > 0
            ORDER BY
                e.alias ASC
            `
        )
        .bind(usuarioId)
        .all();

    return resultado.results;

}

// ==========================================================
// Obtener destinos SRT utilizables por un usuario.
// ==========================================================

export async function findAvailableSrtDestinations(db, usuarioId) {

    const resultado = await db
        .prepare(
            `
            SELECT
                s.id,
                s.equipo_uuid,
                e.alias AS device_alias,
                s.source_id,
                s.nombre,
                s.host,
                s.port,
                s.mode,
                s.estado,
                s.reservado_por_uuid,
                s.ultima_actualizacion
            FROM srt_destinos AS s
            INNER JOIN equipos AS e
                ON e.uuid = s.equipo_uuid
            WHERE s.usuario_id = ?1
              AND s.estado = 'FREE'
              AND e.usuario_id = ?1
              AND UPPER(e.estado) = 'ONLINE'
              AND datetime(e.ultima_conexion) >= datetime('now', '-75 seconds')
              AND LOWER(TRIM(e.tipo)) IN (
                  'ligronair',
                  'ligronair native',
                  'ligronair_native'
              )
              AND s.port BETWEEN 1 AND 65535
            ORDER BY
                e.alias ASC,
                s.source_id ASC
            `
        )
        .bind(usuarioId)
        .all();

    return resultado.results;

}

// ==========================================================
// ### FIX
// Reservar atómicamente un receptor FREE de un LigronAir.
// ==========================================================

export async function allocateSrtDestination(db, usuarioId, piUuid, deviceUuid, sourceId = null) {

    // Pool reserva primero la vía y después ordena a la Pi que la prepare.
    // Cuando la Pi recibe la orden, su llamada normal a /srt/allocate debe
    // recuperar *esa misma* reserva, no buscar una caja libre distinta ni
    // tratar la operación como un fallo. Esta comprobación es idempotente y
    // no concede acceso a reservas de otra Pi.
    if (sourceId !== null) {
        const existing = await db.prepare(`
            SELECT
                s.id, s.equipo_uuid, s.source_id, s.nombre, s.host, s.port,
                s.mode, s.estado, s.reservado_por_uuid
            FROM srt_destinos AS s
            INNER JOIN equipos AS e ON e.uuid = s.equipo_uuid
            WHERE s.usuario_id = ?1
              AND s.equipo_uuid = ?3
              AND s.source_id = ?4
              AND s.estado IN ('ARMING', 'RESERVED')
              AND s.reservado_por_uuid = ?2
              AND NOT EXISTS (
                  SELECT 1 FROM manual_source_switches AS ms
                  WHERE ms.usuario_id=s.usuario_id AND ms.native_device_uuid=s.equipo_uuid
                    AND ms.source_id=s.source_id AND ms.state IN ('STOPPING','READY','APPLYING','UNKNOWN')
              )
              AND e.usuario_id = ?1
              AND UPPER(e.estado) = 'ONLINE'
              AND datetime(e.ultima_conexion) >= datetime('now', '-75 seconds')
              AND s.port BETWEEN 1 AND 65535
            LIMIT 1
        `).bind(usuarioId, piUuid, deviceUuid, sourceId).first();
        if (existing) return existing;
    }

    const resultado = await db
        .prepare(
            `
            UPDATE srt_destinos
            SET
                -- La elección no toma una caja: abre un ARming efímero. La
                -- caja será BUSY al llegar vídeo; RESERVED sólo existe tras
                -- una caída de una señal que ya estuvo activa.
                estado = 'ARMING',
                reservado_por_uuid = ?2,
                ultima_actualizacion = datetime('now')
            WHERE id = (
                SELECT
                    s.id
                FROM srt_destinos AS s
                INNER JOIN equipos AS e
                    ON e.uuid = s.equipo_uuid
                WHERE s.usuario_id = ?1
                  AND s.equipo_uuid = ?3
                  AND (?4 IS NULL OR s.source_id = ?4)
                  AND s.estado = 'FREE'
                  AND NOT EXISTS (
                      SELECT 1 FROM manual_source_switches AS ms
                      WHERE ms.usuario_id=s.usuario_id AND ms.native_device_uuid=s.equipo_uuid
                        AND ms.source_id=s.source_id AND ms.state IN ('STOPPING','READY','APPLYING','UNKNOWN')
                  )
                  AND e.usuario_id = ?1
                  AND UPPER(e.estado) = 'ONLINE'
                  AND datetime(e.ultima_conexion) >= datetime('now', '-75 seconds')
                  AND LOWER(TRIM(e.tipo)) IN (
                      'ligronair',
                      'ligronair native',
                      'ligronair_native'
                  )
                  AND s.port BETWEEN 1 AND 65535
                ORDER BY
                    s.source_id ASC
                LIMIT 1
            )
              AND estado = 'FREE'
            RETURNING
                id,
                equipo_uuid,
                source_id,
                nombre,
                host,
                port,
                mode,
                estado,
                reservado_por_uuid
            `
        )
        .bind(
            usuarioId,
            piUuid,
            deviceUuid,
            sourceId
        )
        .first();

    return resultado;

}

// ==========================================================
// ### FIX
// Liberar de forma idempotente las reservas de una Pi.
// ==========================================================

export async function releaseSrtDestination(db, usuarioId, piUuid, deviceUuid) {

    const resultado = await db
        .prepare(
            `
            UPDATE srt_destinos
            SET
                -- La Pi sólo libera su propiedad: no puede asegurar que
                -- Native haya dejado de recibir otra fuente en esa caja.
                -- BUSY se conserva hasta que Native publique su estado.
                estado = CASE WHEN estado = 'BUSY' THEN 'BUSY' ELSE 'FREE' END,
                reservado_por_uuid = NULL,
                ultima_actualizacion = datetime('now')
            WHERE usuario_id = ?1
              AND reservado_por_uuid = ?2
              AND equipo_uuid = ?3
              -- Un stop voluntario también libera una vía que ya estaba
              -- BUSY. El siguiente heartbeat Native no puede reanimarla:
              -- su propietario ya será NULL en el conflicto de snapshot.
              AND estado IN ('ARMING', 'RESERVED', 'BUSY')
            `
        )
        .bind(
            usuarioId,
            piUuid,
            deviceUuid
        )
        .run();

    return resultado.meta?.changes || 0;

}
