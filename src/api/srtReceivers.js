// ==========================================================
// LigronLink
// API - Publicar receptores SRT
// ==========================================================

import { findUserByEmail } from "../database/users.js";
import {
    findDeviceByUuid,
    touchDevicePresence
} from "../database/devices.js";
import {
    hasSameSrtReceiverSnapshot,
    replaceSrtDestinations
} from "../database/srtDestinations.js";
import { findLinkedPiStatuses } from "../database/peerStatus.js";
import { findRelaySessionsForNative, relayConfiguration } from "./ligronRelay.js";
import { notifyPoolDeviceAlive, notifyPoolDeviceChanged } from "../realtime/notifyPoolEvents.js";

const corsHeaders = {
    "Access-Control-Allow-Origin": "https://ligronair.tv",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
};

// Protección de borde para binarios anteriores que todavía publican el
// mismo snapshot cada 5 s. No sustituye a la presencia persistida: sólo
// devuelve durante 20 s la última respuesta idéntica de este isolate. Así
// una tormenta de heartbeats no llega a D1 y un cambio real de caja, red o
// estado (firma distinta) pasa inmediatamente.
const HEARTBEAT_DEDUP_MS = 20 * 1000;
const receiverHeartbeatCache = new Map();

function heartbeatSignature(receivers, capabilities) {
    try {
        return JSON.stringify({ receivers, capabilities: capabilities || null });
    } catch {
        return "";
    }
}

function cachedReceiverHeartbeat(email, deviceUuid, signature) {
    if (!signature) return null;
    const key = `${email}:${deviceUuid}`;
    const entry = receiverHeartbeatCache.get(key);
    if (!entry || entry.expiresAt <= Date.now() || entry.signature !== signature) {
        if (entry && entry.expiresAt <= Date.now()) receiverHeartbeatCache.delete(key);
        return null;
    }
    return entry.payload;
}

function cacheReceiverHeartbeat(email, deviceUuid, signature, payload) {
    if (!signature) return;
    const key = `${email}:${deviceUuid}`;
    receiverHeartbeatCache.set(key, {
        signature,
        payload,
        expiresAt: Date.now() + HEARTBEAT_DEDUP_MS
    });
    // El Worker no necesita conservar un historial de equipos en memoria.
    if (receiverHeartbeatCache.size > 128) {
        const oldest = receiverHeartbeatCache.keys().next().value;
        if (oldest) receiverHeartbeatCache.delete(oldest);
    }
}

async function syncNetworkCapabilities(db, deviceUuid, capabilities) {
    if (!capabilities || typeof capabilities !== "object") return false;
    try {
        await db.prepare(`
            INSERT INTO device_network_capabilities
                (device_uuid, capabilities_json, updated_at)
            VALUES (?1, ?2, datetime('now'))
            ON CONFLICT(device_uuid) DO UPDATE SET
                capabilities_json=excluded.capabilities_json,
                updated_at=datetime('now')
            WHERE capabilities_json != excluded.capabilities_json
        `).bind(deviceUuid, JSON.stringify(capabilities)).run();
        return true;
    } catch (error) {
        // La migración puede llegar después del binario Native. El listener
        // no debe quedar inutilizado por faltar sólo el panel de diagnóstico.
        if (String(error?.message || error).toLowerCase().includes("no such table: device_network_capabilities")) {
            return false;
        }
        throw error;
    }
}

// ==========================================================
// POST /api/v1/srt/receivers
// ==========================================================

export async function srtReceivers(request, env) {

    try {

        // --------------------------------------------------
        // Solo POST
        // --------------------------------------------------

        if (request.method !== "POST") {

            return Response.json(
                {
                    success: false,
                    error: "Método no permitido."
                },
                {
                    status: 405,
                    headers: corsHeaders
                }
            );

        }

        // --------------------------------------------------
        // Leer JSON
        // --------------------------------------------------

        const body = await request.json();

        const email =
            body.email?.trim().toLowerCase() || "";

        const deviceUuid =
            body.device_uuid?.trim() || "";

        const receivers =
            Array.isArray(body.receivers)
                ? body.receivers
                : null;
        const partial = body.snapshot_mode === "partial";

        const networkCapabilities =
            body.network_capabilities && typeof body.network_capabilities === "object"
                ? body.network_capabilities
                : null;

        // --------------------------------------------------
        // Validaciones generales
        // --------------------------------------------------

        if (!email) {

            return Response.json(
                {
                    success: false,
                    error: "Debe indicar el correo."
                },
                {
                    status: 400,
                    headers: corsHeaders
                }
            );

        }

        if (!deviceUuid) {

            return Response.json(
                {
                    success: false,
                    error: "Debe indicar el UUID del equipo."
                },
                {
                    status: 400,
                    headers: corsHeaders
                }
            );

        }

        if (!receivers) {

            return Response.json(
                {
                    success: false,
                    error: "Debe indicar la lista de receptores."
                },
                {
                    status: 400,
                    headers: corsHeaders
                }
            );

        }

        const heartbeatSnapshot = heartbeatSignature(
            receivers,
            { ...networkCapabilities, snapshot_mode: partial ? "partial" : "full" }
        );
        const cachedHeartbeat = cachedReceiverHeartbeat(
            email,
            deviceUuid,
            heartbeatSnapshot
        );
        if (cachedHeartbeat) {
            return Response.json(
                { ...cachedHeartbeat, heartbeat_cached: true },
                { headers: corsHeaders }
            );
        }

        // --------------------------------------------------
        // Resolver usuario
        // --------------------------------------------------

        const usuario =
            await findUserByEmail(
                env.DB,
                email
            );

        if (!usuario) {

            return Response.json(
                {
                    success: false,
                    error: "Usuario no encontrado."
                },
                {
                    status: 404,
                    headers: corsHeaders
                }
            );

        }

        // --------------------------------------------------
        // Resolver equipo y comprobar pertenencia
        // --------------------------------------------------

        const device =
            await findDeviceByUuid(
                env.DB,
                deviceUuid
            );

        if (!device) {

            return Response.json(
                {
                    success: false,
                    error: "Equipo no encontrado."
                },
                {
                    status: 404,
                    headers: corsHeaders
                }
            );

        }

        if (device.usuario_id !== usuario.id) {

            return Response.json(
                {
                    success: false,
                    error: "El equipo no pertenece al usuario indicado."
                },
                {
                    status: 403,
                    headers: corsHeaders
                }
            );

        }

        // --------------------------------------------------
        // ### FIX
        // V1 solo acepta equipos receptores LigronAir.
        // --------------------------------------------------

        const tipo =
            String(device.tipo || "")
                .trim()
                .toLowerCase();

        if (
            ![
                "ligronair",
                "ligronair native",
                "ligronair_native"
            ].includes(tipo)
        ) {

            return Response.json(
                {
                    success: false,
                    error: "El equipo no es un receptor LigronAir compatible."
                },
                {
                    status: 400,
                    headers: corsHeaders
                }
            );

        }

        // --------------------------------------------------
        // Normalizar y validar receptores
        // --------------------------------------------------

        const normalizados = [];
        const sourceIds = new Set();

        for (let index = 0; index < receivers.length; index += 1) {

            const receiver = receivers[index] || {};

            const sourceId = Number(receiver.source_id);

            const nombre =
                receiver.name?.trim()
                || `MOCHILA ${String(sourceId).padStart(2, "0")}`;

            const mode =
                receiver.mode?.trim().toLowerCase()
                || "listener";

            const estado =
                String(receiver.state || "FREE")
                    .trim()
                    .toUpperCase();

            const hostRecibido =
                receiver.host?.trim() || "";

            // Native es la única autoridad del endpoint audiovisual.
            // No combinar la IP observada de una petición HTTP (que puede
            // salir por VPN) con un puerto abierto en otra interfaz/router.
            const host = hostRecibido;

            const port = Number(receiver.port);

            if (!Number.isInteger(sourceId) || sourceId < 1 || sourceId > 50) {

                return Response.json(
                    {
                        success: false,
                        error: `source_id inválido en el receptor ${index + 1}. Debe estar entre 1 y 50.`
                    },
                    {
                        status: 400,
                        headers: corsHeaders
                    }
                );

            }

            if (sourceIds.has(sourceId)) {

                return Response.json(
                    {
                        success: false,
                        error: `source_id duplicado: ${sourceId}.`
                    },
                    {
                        status: 400,
                        headers: corsHeaders
                    }
                );

            }

            sourceIds.add(sourceId);

            if (!nombre) {

                return Response.json(
                    {
                        success: false,
                        error: `Debe indicar un nombre para el receptor ${sourceId}.`
                    },
                    {
                        status: 400,
                        headers: corsHeaders
                    }
                );

            }

            if (!["listener", "rendezvous"].includes(mode)) {

                return Response.json(
                    {
                        success: false,
                    error: `Modo SRT no compatible para source_id ${sourceId}.`
                    },
                    {
                        status: 400,
                        headers: corsHeaders
                    }
                );

            }

            // ### FIX
            // RESERVED permite distinguir en LigronLink un receptor
            // retenido para reenganche de una Pi frente a uno libre,
            // ocupado o apagado.
            if (!["FREE", "BUSY", "RESERVED", "OFFLINE"].includes(estado)) {

                return Response.json(
                    {
                        success: false,
                        error: `Estado SRT inválido para source_id ${sourceId}.`
                    },
                    {
                        status: 400,
                        headers: corsHeaders
                    }
                );

            }

            const ipv4Parts = host.split(".");
            const validIpv4 =
                ipv4Parts.length === 4 &&
                ipv4Parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
            const validIpv6 = host.includes(":") && /^[0-9a-f:]+$/i.test(host);

            // Relay is now the primary route, so a Native behind CGNAT or a
            // desktop VPN can publish available boxes without inventing a
            // public host. A non-empty direct endpoint remains validated.
            if (host && !validIpv4 && !validIpv6) {
                return Response.json(
                    {
                        success: false,
                        error: `Dirección SRT exterior inválida para source_id ${sourceId}.`
                    },
                    {
                        status: 400,
                        headers: corsHeaders
                    }
                );
            }

            if (!Number.isInteger(port) || port < 1 || port > 65535) {

                return Response.json(
                    {
                        success: false,
                        error: `Puerto inválido para source_id ${sourceId}.`
                    },
                    {
                        status: 400,
                        headers: corsHeaders
                    }
                );

            }

            normalizados.push({
                sourceId,
                nombre,
                host,
                port,
                mode,
                estado
            });

        }

        // --------------------------------------------------
        // ### FIX
        // Publicar receptores y refrescar presencia del equipo.
        // --------------------------------------------------

        const snapshotDevice = {
            uuid: device.uuid,
            usuarioId: usuario.id
        };

        const unchanged = !partial && await hasSameSrtReceiverSnapshot(
            env.DB,
            snapshotDevice,
            normalizados
        );

        const guardados = unchanged
            ? normalizados.map((receiver) => ({
                source_id: receiver.sourceId,
                name: receiver.nombre,
                host: receiver.host,
                port: receiver.port,
                mode: receiver.mode,
                state: receiver.estado
            }))
            : normalizados.length || !partial
                ? await replaceSrtDestinations(env.DB, snapshotDevice, normalizados, { partial })
                : [];

        await touchDevicePresence(
            env.DB,
            device.uuid,
            usuario.id
        );

        // El pulso actualiza la presencia de las pestañas conectadas sin
        // pedir otra fotografía de las 50 vías ni generar lecturas D1 en Pool.
        await notifyPoolDeviceAlive(env, usuario.id, device.uuid);
        if (!unchanged && (!partial || normalizados.length)) {
            await notifyPoolDeviceChanged(env, usuario.id, {
                device_uuid: device.uuid,
                signature: JSON.stringify({ partial, receivers: normalizados })
            });
        }

        // Native renueva esta fotografía con su heartbeat de listeners. Así
        // Link puede comparar Pi y Native sin que el operador abra Tailscale.
        const networkStatusAvailable = await syncNetworkCapabilities(
            env.DB,
            device.uuid,
            networkCapabilities
        );

        // RESERVED es exclusivamente el hold posterior a una señal perdida.
        // ARMING es sólo un inicio sin vídeo y caduca a los 60 s incluso si
        // la Pi sigue presente: no puede convertirse en una caja bloqueada.
        await env.DB.prepare(`
            UPDATE srt_destinos
            SET estado='FREE', reservado_por_uuid=NULL,
                ultima_actualizacion=datetime('now')
            WHERE equipo_uuid=?1 AND usuario_id=?2
              AND estado IN ('ARMING','RESERVED') AND (
                (estado='ARMING' AND datetime(ultima_actualizacion)<=datetime('now','-60 seconds'))
                OR (
                    estado='RESERVED' AND NOT EXISTS (
                        SELECT 1 FROM equipos AS pi
                        WHERE pi.uuid=srt_destinos.reservado_por_uuid
                          AND pi.usuario_id=srt_destinos.usuario_id
                          AND UPPER(pi.estado)='ONLINE'
                          AND datetime(pi.ultima_conexion)>=datetime('now','-45 seconds')
                    )
                )
            )
        `).bind(device.uuid, usuario.id).run();

        // --------------------------------------------------
        // OK
        // --------------------------------------------------

        const responsePayload = {
                success: true,
                device_uuid: device.uuid,
                device_alias: device.alias,
                host_default: normalizados[0]?.host || null,
                receivers: guardados,
                count: guardados.length,
                network_status_available: networkStatusAvailable,
                snapshot_changed: !unchanged,
                supports_receiver_partial: true,
                linked_pis: await findLinkedPiStatuses(env.DB, usuario.id, device.uuid),
                // Native receives this response reliably on every snapshot.
                // Carry the control-plane request in the same authenticated
                // response instead of making Pi wait for a second poll path.
                connection_requests: (await env.DB.prepare(`
                    SELECT request.request_id, request.source_id, request.host, request.port, request.state
                    FROM connection_requests AS request
                    JOIN equipos AS pi
                      ON pi.uuid=request.pi_device_uuid
                     AND pi.usuario_id=request.usuario_id
                    WHERE request.usuario_id=?1 AND request.native_device_uuid=?2
                      AND datetime(request.expires_at)>datetime('now')
                      AND UPPER(pi.estado)='ONLINE'
                      AND datetime(pi.ultima_conexion)>=datetime('now','-45 seconds')
                      AND request.state IN ('PENDING','PI_READY','BOX_READY','CALLER_REQUIRED')
                    ORDER BY request.created_at ASC
                `).bind(usuario.id, device.uuid).all()).results || [],
                relay_sessions: await findRelaySessionsForNative(
                    env.DB,
                    usuario.id,
                    device.uuid,
                    relayConfiguration(env),
                )
            };
        cacheReceiverHeartbeat(
            email,
            deviceUuid,
            heartbeatSnapshot,
            responsePayload
        );
        return Response.json(responsePayload, { headers: corsHeaders });

    }
    catch (error) {

        console.error(error);

        return Response.json(
            {
                success: false,
                error: error.message
            },
            {
                status: 500,
                headers: corsHeaders
            }
        );

    }

}
