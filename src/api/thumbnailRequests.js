import { requireUserSession } from "../security/sessions.js";
import { THUMBNAIL_POLICY } from "../thumbnails/policy.js";
import { notifyNativeControl } from "../realtime/notifyNativeControl.js";

const headers = {
    "Access-Control-Allow-Origin": "https://ligronair.tv",
    "Cache-Control": "no-store"
};

function fail(status, error, extraHeaders = {}) {
    return Response.json({ success: false, error }, {
        status, headers: { ...headers, ...extraHeaders }
    });
}

function normalizeTargets(items) {
    if (!Array.isArray(items) || !items.length || items.length > THUMBNAIL_POLICY.maxTargetsPerRefresh) {
        return null;
    }
    const targets = new Map();
    for (const item of items) {
        if (typeof item?.device_uuid !== "string" || !item.device_uuid.trim()) return null;
        const target = { kind: item.kind, device_uuid: item.device_uuid };
        if (item.kind === "native_box") {
            if (!Number.isSafeInteger(item.source_id) || item.source_id < 0) return null;
            target.source_id = item.source_id;
        } else if (item.kind !== "pi") {
            return null;
        }
        const key = JSON.stringify(target);
        if (targets.has(key)) return null;
        targets.set(key, target);
    }
    return [...targets.keys()].sort().map(key => targets.get(key));
}

const piTypes = "('ligronpi', 'ligronpi native')";
// Se aceptan las dos denominaciones históricas publicadas por Native.
// Excluir "ligronair native" hacía que una Pi ya conectada a una caja BUSY
// se resolviera erróneamente como preview de Pi, que aún no es productor.
const nativeTypes = "('ligronair', 'ligronair native', 'ligronair_native')";
const nativeReservations = `
    FROM srt_destinos AS destination
    JOIN equipos AS native ON native.uuid = destination.equipo_uuid
        AND native.usuario_id = destination.usuario_id AND lower(native.tipo) IN ${nativeTypes}
    WHERE destination.usuario_id = ?1 AND destination.estado = 'BUSY'
      AND native.estado IN ('ONLINE', 'BUSY')
`;

function resolveTarget(db, userId, target) {
    if (target.kind === "pi") {
        return db.prepare(`
            SELECT 'pi_preview' AS producer, pi.uuid AS producer_device_uuid,
                   NULL AS source_id, pi.uuid AS source_device_uuid
            FROM equipos AS pi
            WHERE pi.usuario_id = ?1 AND pi.uuid = ?2 AND lower(pi.tipo) IN ${piTypes}
              AND pi.estado IN ('ONLINE', 'BUSY')
            LIMIT 1
        `).bind(userId, target.device_uuid);
    }
    return db.prepare(`
        SELECT 'native_box' AS producer, destination.equipo_uuid AS producer_device_uuid,
               destination.source_id, destination.reservado_por_uuid AS source_device_uuid
        ${nativeReservations}
          AND destination.equipo_uuid = ?2 AND destination.source_id = ?3
          AND (destination.reservado_por_uuid IS NULL OR EXISTS (
              SELECT 1 FROM equipos AS pi
              WHERE pi.uuid = destination.reservado_por_uuid
                AND pi.usuario_id = ?1 AND lower(pi.tipo) IN ${piTypes}
          ))
        ORDER BY destination.id
        LIMIT 1
    `).bind(userId, target.device_uuid, target.source_id);
}

function findByKey(db, userId, key) {
    return db.prepare(`
        SELECT batch_id, target_signature
        FROM thumbnail_requests
        WHERE usuario_id = ?1 AND idempotency_key = ?2
    `).bind(userId, key);
}

async function replay(db, userId, row, signature) {
    if (row.target_signature !== signature) return fail(409, "Idempotency-Key already used");
    return readBatch(db, userId, row.batch_id);
}

async function readTargets(request) {
    const reader = request.body?.getReader();
    if (!reader) return null;
    const buffer = new Uint8Array(8192);
    let size = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (size + value.byteLength > buffer.length) {
                await reader.cancel();
                return null;
            }
            buffer.set(value, size);
            size += value.byteLength;
        }
        const json = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
        return normalizeTargets(JSON.parse(json)?.targets);
    } catch {
        return null;
    } finally {
        reader.releaseLock();
    }
}

export async function createBatch(request, db, userId, env = {}) {
    const key = request.headers.get("Idempotency-Key");
    const targets = await readTargets(request);
    if (!key || key.length > 255 || !/^[!-~]+$/.test(key) || !targets) {
        return fail(400, "Invalid targets or Idempotency-Key");
    }

    const signature = JSON.stringify(targets);
    const now = Date.now();
    const [existing, ...resolved] = await db.batch([
        findByKey(db, userId, key),
        ...targets.map(target => resolveTarget(db, userId, target))
    ]);
    if (existing.results[0]) return replay(db, userId, existing.results[0], signature);
    if (resolved.some(result => !result.results.length)) return fail(404, "Target not found");

    const deadline = now + THUMBNAIL_POLICY.requestLifetimeMs;
    const captures = new Map();
    const mappedTargets = targets.map((target, index) => {
        const source = resolved[index].results[0];
        const origin = JSON.stringify([source.producer, source.producer_device_uuid, source.source_id]);
        let capture = captures.get(origin);
        if (!capture) {
            const captureId = crypto.randomUUID();
            capture = {
                capture_id: captureId,
                ...source,
                state: "PENDING",
                // Una Pi que se previsualiza por sí misma no tiene una
                // generación de enlace Native. Aun así cada encargo debe
                // llevar una generación no nula, que el productor devuelve
                // al subir y que hace idempotente la respuesta tardía.
                generation: source.producer === "pi_preview" ? `pi:${captureId}` : null,
                deadline_ms: deadline
            };
            captures.set(origin, capture);
        }
        return { ...target, capture_id: capture.capture_id };
    });
    const batch = {
        batch_id: crypto.randomUUID(),
        status: "PENDING",
        created_at: new Date(now).toISOString(),
        expires_at: new Date(deadline).toISOString(),
        targets: mappedTargets,
        captures: [...captures.values()]
    };
    const cutoff = now - THUMBNAIL_POLICY.minRefreshIntervalMs;
    // El intervalo es por destino, no por cuenta completa. Así una Pi que
    // acaba de aparecer puede obtener su primera captura aunque otra Pi haya
    // sido actualizada hace unos segundos; el mismo origen sigue limitado.
    const targetClause = firstParameter => targets.map((_, index) => {
        const parameter = firstParameter + index * 3;
        return `(target.kind = ?${parameter} AND target.device_uuid = ?${parameter + 1} AND COALESCE(target.source_id, -1) = ?${parameter + 2})`;
    }).join(" OR ");
    const recentTargetArgs = targets.flatMap(target => [
        target.kind,
        target.device_uuid,
        target.source_id ?? -1
    ]);
    const statements = [
        db.prepare(`
            INSERT INTO thumbnail_requests
                (batch_id, usuario_id, idempotency_key, target_signature, created_at_ms, expires_at_ms, response_json)
            SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
            WHERE NOT EXISTS (
                SELECT 1
                FROM thumbnail_requests AS recent
                JOIN thumbnail_request_targets AS target ON target.batch_id = recent.batch_id
                WHERE recent.usuario_id = ?2 AND recent.created_at_ms > ?8
                  AND (${targetClause(9)})
            )
            ON CONFLICT (usuario_id, idempotency_key) DO NOTHING
        `).bind(batch.batch_id, userId, key, signature, now, deadline, JSON.stringify(batch), cutoff, ...recentTargetArgs),
        ...batch.captures.map(capture => db.prepare(`
            INSERT INTO thumbnail_captures
                (batch_id, capture_id, producer, producer_device_uuid, source_id, source_device_uuid,
                 state, generation, deadline_at)
            SELECT batch_id, ?2, ?3, ?4, ?5, ?6, 'PENDING', ?7, ?8
            FROM thumbnail_requests WHERE batch_id = ?1
        `).bind(batch.batch_id, capture.capture_id, capture.producer, capture.producer_device_uuid,
            capture.source_id, capture.source_device_uuid, capture.generation, deadline)),
        ...mappedTargets.map((target, position) => db.prepare(`
            INSERT INTO thumbnail_request_targets
                (batch_id, position, kind, device_uuid, source_id, capture_id)
            SELECT batch_id, ?2, ?3, ?4, ?5, ?6 FROM thumbnail_requests WHERE batch_id = ?1
        `).bind(batch.batch_id, position, target.kind, target.device_uuid, target.source_id ?? null,
            target.capture_id)),
        findByKey(db, userId, key),
        db.prepare(`
            SELECT MAX(created_at_ms) AS last_refresh
            FROM thumbnail_requests AS recent
            JOIN thumbnail_request_targets AS target ON target.batch_id = recent.batch_id
            WHERE recent.usuario_id = ?1 AND recent.created_at_ms > ?2
              AND (${targetClause(3)})
        `).bind(userId, cutoff, ...recentTargetArgs)
    ];

    let results;
    try {
        results = await db.batch(statements);
    } catch (error) {
        console.error("Failed to persist thumbnail request", error);
        return fail(500, "Could not create thumbnail request");
    }
    const [saved, recent] = results.slice(-2);
    const row = saved.results[0];
    if (row?.batch_id === batch.batch_id) {
        // Native mantiene un WebSocket saliente autenticado. Avisarle evita
        // consultar D1 cada pocos segundos cuando no existe ningún encargo.
        // El productor conserva un sondeo de recuperación por si estaba
        // desconectado justo cuando se emitió este aviso.
        await Promise.all([...new Set(batch.captures
            .filter(capture => capture.producer === "native_box")
            .map(capture => capture.producer_device_uuid))]
            .map(nativeUuid => notifyNativeControl(env, nativeUuid,
                "thumbnail.capture_requested", { batch_id: batch.batch_id })));
        return Response.json(batch, { status: 202, headers });
    }
    if (row) return replay(db, userId, row, signature);
    const retryMs = recent.results[0].last_refresh + THUMBNAIL_POLICY.minRefreshIntervalMs - now;
    return fail(429, "Refresh quota exceeded", { "Retry-After": String(Math.max(1, Math.ceil(retryMs / 1000))) });
}

async function readBatch(db, userId, batchId) {
    const [result, , captures] = await db.batch([
        db.prepare(`
            SELECT response_json, expires_at_ms FROM thumbnail_requests
            WHERE usuario_id = ?1 AND batch_id = ?2
        `).bind(userId, batchId),
        db.prepare(`
            UPDATE thumbnail_captures SET state = 'EXPIRED'
            WHERE batch_id = ?2 AND ((state='PENDING' AND deadline_at <= ?3)
              OR (state='READY' AND COALESCE(ready_at_ms,received_at_ms,0) + ?4 <= ?3))
              AND EXISTS (SELECT 1 FROM thumbnail_requests WHERE usuario_id = ?1 AND batch_id = ?2)
        `).bind(userId, batchId, Date.now(), THUMBNAIL_POLICY.minRefreshIntervalMs),
        db.prepare(`
            SELECT capture.capture_id, capture.producer, capture.producer_device_uuid,
                   capture.source_id, capture.source_device_uuid, capture.state,
                   capture.generation, capture.deadline_at AS deadline_ms,
                   capture.failure_code, capture.captured_at_ms, capture.received_at_ms
            FROM thumbnail_captures AS capture
            JOIN thumbnail_requests AS request ON request.batch_id = capture.batch_id
            WHERE request.usuario_id = ?1 AND capture.batch_id = ?2
            ORDER BY (
                SELECT MIN(target.position) FROM thumbnail_request_targets AS target
                WHERE target.batch_id = capture.batch_id AND target.capture_id = capture.capture_id
            ), capture.capture_id
        `).bind(userId, batchId)
    ]);
    const row = result.results[0];
    if (!row) return fail(404, "Batch not found");
    const batch = JSON.parse(row.response_json);
    batch.expires_at = new Date(row.expires_at_ms).toISOString();
    batch.captures = captures.results.map(({ failure_code, captured_at_ms, received_at_ms, ...capture }) => ({
        ...capture,
        ...(failure_code && { failure_code }),
        ...(captured_at_ms != null && { captured_at_ms }),
        ...(received_at_ms != null && { received_at_ms })
    }));
    const states = new Set(batch.captures.map(capture => capture.state));
    if (states.size === 1) batch.status = batch.captures[0].state;
    else if (!states.has("PENDING")) batch.status = "COMPLETE";
    return Response.json(batch, { headers });
}

// Reuse an account's recent captures across Pool clients without producing
// another image. The image endpoint repeats account and assignment checks.
export async function latestThumbnails(request, env) {
    if (![true, "true"].includes(env.THUMBNAILS_ENABLED)) return fail(503, "Thumbnails disabled");
    const user = await requireUserSession(request, env.DB);
    if (!user) return fail(401, "Authentication required");
    const targets = await readTargets(request);
    if (!targets) return fail(400, "Invalid targets");
    const now = Date.now();
    const rows = await env.DB.batch(targets.map(target => env.DB.prepare(`
        SELECT c.capture_id, c.state, c.producer, c.producer_device_uuid, c.source_id,
               c.source_device_uuid, c.captured_at_ms, c.received_at_ms
        FROM thumbnail_request_targets t
        JOIN thumbnail_requests r ON r.batch_id=t.batch_id
        JOIN thumbnail_captures c ON c.capture_id=t.capture_id
        JOIN equipos e ON e.uuid=c.producer_device_uuid AND e.usuario_id=r.usuario_id
        WHERE r.usuario_id=?1 AND t.kind=?2 AND t.device_uuid=?3
          AND COALESCE(t.source_id,-1)=?4 AND upper(e.estado) IN ('ONLINE','BUSY')
          AND ((c.state='PENDING' AND c.deadline_at>?5) OR
               (c.state='READY' AND COALESCE(c.ready_at_ms,c.received_at_ms,0)>?6))
          AND (c.producer='pi_preview' OR (c.producer='native_box' AND EXISTS (
            SELECT 1 FROM srt_destinos d WHERE d.usuario_id=r.usuario_id
             AND d.equipo_uuid=c.producer_device_uuid AND d.source_id=c.source_id
             AND d.estado='BUSY' AND d.reservado_por_uuid IS c.source_device_uuid)))
        ORDER BY r.created_at_ms DESC LIMIT 1
    `).bind(user.id, target.kind, target.device_uuid, target.source_id ?? -1,
        now, now - THUMBNAIL_POLICY.minRefreshIntervalMs)));
    const mapped = [], captures = [];
    targets.forEach((target, index) => {
        const capture = rows[index].results[0];
        if (capture) { mapped.push({ ...target, capture_id: capture.capture_id }); captures.push(capture); }
    });
    return Response.json({ targets: mapped, captures }, { headers });
}

export async function thumbnailRequests(request, env, batchId) {
    if (env.THUMBNAILS_ENABLED !== true && env.THUMBNAILS_ENABLED !== "true") {
        return fail(503, "Thumbnails disabled");
    }
    const db = env.DB;
    const user = await requireUserSession(request, db);
    if (!user) return fail(401, "Authentication required");
    if (request.method === "POST") return createBatch(request, db, user.id, env);
    if (request.method !== "GET" || !batchId) return fail(405, "Method not allowed");

    return readBatch(db, user.id, batchId);
}
