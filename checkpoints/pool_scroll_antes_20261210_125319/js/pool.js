// ==========================================================
// LigronLink · Pool
// Snapshot/manual refresh. It deliberately does not poll D1.
// ==========================================================

import { getAccessToken, getUser } from "./session.js";
import { loadDevices } from "./deviceApi.js?v=R09122026_0132";
import { markSnapshotPresence, markHeartbeat, parseLinkTime, receiverLabel } from "./presence.js?v=R09122026_0132";

import { createThumbnails } from "./thumbnails.js?v=R10122026_1242";

const thumbnails = createThumbnails(document.getElementById("thumbnailNotice"));
let thumbnailSignal = thumbnails.begin();
let statusController;
const preview = '<div class="pool-preview">Sin miniatura</div>';
const LIVE_PREVIEW_INTERVAL_MS = 90_000;
let livePreviewTimer;
let lastLivePreviewAt = 0;
let presenceSocket;
let presenceRetryTimer;
let presenceRetryMs = 1000;
let pendingChangedDevice = "";
let pendingChangedTimer;
let presenceExpiryTimer;
let lastDevices = [];
let lastPiRenderSignature = null;
let lastNativeRenderSignature = null;
const PRESENCE_WINDOW_MS = 75_000;
const available = device => ["ONLINE", "BUSY"].includes(String(device.estado).toUpperCase());

const API = "https://api.ligronair.tv/api/v1";
const user = getUser();
const notice = document.getElementById("poolNotice");
const piList = document.getElementById("poolPiList");
const nativeList = document.getElementById("poolNativeList");
const nativeVias = document.getElementById("poolNativeVias");
const selectedNativeLabel = document.getElementById("poolSelectedNative");
const piCount = document.getElementById("poolPiCount");
const nativeCount = document.getElementById("poolNativeCount");
const refreshButton = document.getElementById("poolRefreshButton");
let draggedPi = null;
let selectedNativeUuid = "";

if (!user) window.location.href = "login.html";

function escapeHtml(value) {
    return String(value ?? "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#039;");
}

function isPi(device) {
    return String(device?.tipo || "").toLowerCase().includes("ligronpi");
}

function isNative(device) {
    return String(device?.tipo || "").toLowerCase().includes("ligronair");
}

function present(device) {
    return String(device?.estado || "").toUpperCase() === "ONLINE";
}

function deviceLastSeenMs(device) {
    return Number.isFinite(device?.poolSeenAtMs) ? device.poolSeenAtMs : parseLinkTime(device?.ultima_conexion);
}

function locallyPresent(device, now = Date.now()) {
    if (String(device?.estado || "").toUpperCase() !== "ONLINE") return false;
    const lastSeen = deviceLastSeenMs(device);
    return Number.isFinite(lastSeen) && now >= lastSeen && now - lastSeen <= PRESENCE_WINDOW_MS;
}

function devicesWithCurrentPresence(devices, now = Date.now()) {
    return devices.map(device => locallyPresent(device, now)
        ? device
        : { ...device, estado: "OFFLINE", control_state: "OFFLINE" });
}

function renderCurrentCatalog() {
    const now = Date.now();
    const devices = devicesWithCurrentPresence(lastDevices, now);
    renderPis(devices);
    renderNatives(devices);
    bindThumbnails(devices);
    clearTimeout(presenceExpiryTimer);
    const nextExpiry = lastDevices
        .filter(device => String(device?.estado || "").toUpperCase() === "ONLINE")
        .map(device => deviceLastSeenMs(device) + PRESENCE_WINDOW_MS)
        .filter(expiry => Number.isFinite(expiry) && expiry > now)
        .reduce((earliest, value) => Math.min(earliest, value), Number.POSITIVE_INFINITY);
    if (Number.isFinite(nextExpiry)) {
        presenceExpiryTimer = setTimeout(renderCurrentCatalog, Math.max(250, nextExpiry - Date.now() + 25));
    }
    return devices;
}

function setNotice(text, style = "") {
    notice.textContent = text;
    notice.className = `pool-notice${style ? ` ${style}` : ""}`;
}

function receiverStatus(receiver) {
    return String(receiver?.state || "OFFLINE").toUpperCase();
}

function piTelemetry(device) {
    const telemetry = device.runtime_status?.telemetry || {};
    const system = telemetry.system || {};
    const network = telemetry.network || {};
    const parts = [];
    if (system.cpu_percent != null) parts.push(`CPU ${system.cpu_percent}%`);
    if (system.ram_percent != null) parts.push(`RAM ${system.ram_percent}%`);
    if (system.temperature_c != null) parts.push(`${system.temperature_c} °C`);
    if (network.upload_kbps != null) parts.push(`↑ ${network.upload_kbps} kb/s`);
    if (telemetry.sampled_at) parts.push(`Muestra ${telemetry.sampled_at}`);
    if (device.runtime_status?.runtime_state) parts.push(device.runtime_status.runtime_state);
    return parts.length ? parts.join(" · ") : "Telemetría pendiente de la próxima presencia.";
}

function piRoute(device) {
    const runtime = device.runtime_status;
    if (!runtime?.target_label) return "Disponible para ser reclamada desde Pool.";
    const targetUuid = String(runtime.target_device_uuid || "").trim();
    const target = targetUuid
        ? lastDevices.find(candidate => String(candidate?.uuid || "") === targetUuid)
        : null;
    // La Pi puede mantener su emisor vivo mientras Native se reinicia. Eso
    // conserva la ruta para una recuperación breve, pero Pool no puede
    // presentarlo como si el receptor siguiera activo.
    if (target && !locallyPresent(target)) {
        return `Receptor sin presencia: ${runtime.target_label}. Emisión en espera de recuperación.`;
    }
    return runtime.streaming
        ? `Emitiendo hacia ${runtime.target_label}`
        : `Asignada a ${runtime.target_label}`;
}

function renderPis(devices) {
    const pis = devices.filter(isPi);
    const signature = JSON.stringify(pis.map(pi => [pi.uuid, pi.alias, present(pi), piRoute(pi), piTelemetry(pi)]));
    if (signature === lastPiRenderSignature) return;
    lastPiRenderSignature = signature;
    piCount.textContent = String(pis.length);
    if (!pis.length) {
        piList.innerHTML = '<div class="pool-empty">No hay LigronPi registradas en esta cuenta.</div>';
        return;
    }
    piList.innerHTML = pis.map((pi) => {
        const online = present(pi);
        const alias = escapeHtml(pi.alias || "LigronPi");
        return `
            <article class="pool-pi ${online ? "" : "offline"}" data-pi-uuid="${escapeHtml(pi.uuid)}" draggable="${online ? "true" : "false"}">
                ${preview}
                <div>
                    <div class="pool-pi-title">${alias}</div>
                    <div class="pool-pi-detail">${escapeHtml(piRoute(pi))}</div>
                    <span class="pool-state ${online ? "online" : "offline"}">${online ? "PRESENTE · RECLAMABLE" : "SIN PRESENCIA"}</span>
                    <div class="pool-pi-telemetry">${escapeHtml(piTelemetry(pi))}</div>
                </div>
            </article>`;
    }).join("");

    piList.querySelectorAll("[draggable='true']").forEach((card) => {
        card.addEventListener("dragstart", (event) => {
            draggedPi = devicesWithCurrentPresence(lastDevices).find((pi) => pi.uuid === card.dataset.piUuid && present(pi)) || null;
            if (!draggedPi) return;
            card.classList.add("dragging");
            event.dataTransfer.effectAllowed = "copy";
            event.dataTransfer.setData("text/plain", draggedPi.uuid);
        });
        card.addEventListener("dragend", () => {
            card.classList.remove("dragging");
            draggedPi = null;
        });
    });
}

function receiverOwner(receiver, status) {
    if (receiver.reserved_by_alias && (status === "RESERVED" || status === "BUSY")) {
        return `${status === "BUSY" ? "En uso" : "Reservada"} por ${receiver.reserved_by_alias}`;
    }
    if (status === "BUSY") return "Origen externo o local · no sustituible desde Pool";
    if (status === "RESERVED") return "Reserva Link sin alias · requiere revisión";
    return "";
}

function renderNatives(devices) {
    const natives = devices.filter(isNative);
    if (selectedNativeUuid && !natives.some(native => native.uuid === selectedNativeUuid)) selectedNativeUuid = "";
    const signature = JSON.stringify([selectedNativeUuid, natives.map(native => [native.uuid, native.alias, present(native),
        native.srt_receivers?.free, (Array.isArray(native.srt_receiver_list) ? native.srt_receiver_list : []).map(receiver => [
            receiver.source_id, receiver.name, receiver.state, receiver.port, receiver.mode,
            receiver.reserved_by_alias, receiver.reserved_by, receiver.host
        ])])]);
    if (signature === lastNativeRenderSignature) return;
    lastNativeRenderSignature = signature;
    nativeCount.textContent = String(natives.length);
    if (!natives.length) {
        nativeList.innerHTML = '<div class="pool-empty">No hay LigronAir Native registrados en esta cuenta.</div>';
        nativeVias.innerHTML = '<div class="pool-empty">No hay receptores disponibles.</div>';
        selectedNativeLabel.textContent = "Selecciona un Native";
        return;
    }
    nativeList.innerHTML = natives.map((native) => {
        const online = present(native);
        const receivers = Array.isArray(native.srt_receiver_list) ? native.srt_receiver_list : [];
        const summary = online
            ? `${receivers.length} vía(s) publicadas · ${Number(native.srt_receivers?.free || 0)} libre(s)`
            : "Sin presencia: las vías no son operativas";
        return `
            <article class="pool-native ${selectedNativeUuid === native.uuid ? "selected" : ""} ${online ? "" : "offline"}">
                <button class="pool-native-toggle" type="button" data-native-select="${escapeHtml(native.uuid)}" aria-pressed="${selectedNativeUuid === native.uuid}">
                    <span><span class="pool-native-name">${escapeHtml(native.alias || "LigronAir Native")}</span><span class="pool-native-detail">${escapeHtml(summary)}</span></span>
                    <span class="pool-native-chevron">›</span>
                </button>
            </article>`;
    }).join("");
    nativeList.querySelectorAll("[data-native-select]").forEach(button => {
        button.addEventListener("click", () => {
            selectedNativeUuid = button.dataset.nativeSelect;
            renderCurrentCatalog();
            refresh(false, false, selectedNativeUuid);
        });
    });

    const native = natives.find(item => item.uuid === selectedNativeUuid);
    selectedNativeLabel.textContent = native?.alias || (native ? "LigronAir Native" : "Selecciona un Native");
    if (!native) {
        nativeVias.innerHTML = '<div class="pool-empty">Elige un Native a la derecha para ver sus cajas.</div>';
        return;
    }
    const online = present(native);
    const receivers = Array.isArray(native.srt_receiver_list) ? native.srt_receiver_list : [];
    nativeVias.innerHTML = receivers.map((receiver) => {
            const state = receiverStatus(receiver);
            const canDrop = online && (state === "FREE" || state === "RESERVED");
            const owner = receiverOwner(receiver, state);
            return `
                <div class="pool-via ${state.toLowerCase()}" data-native-uuid="${escapeHtml(native.uuid)}" data-source-id="${Number(receiver.source_id)}" data-droppable="${canDrop ? "true" : "false"}">
                    <div class="pool-via-title"><span>${escapeHtml(receiver.name || `VÍA ${receiver.source_id}`)}</span><span class="pool-state ${state.toLowerCase()}">${escapeHtml(receiverLabel(state))}</span></div>
                    ${preview}
                    <div class="pool-via-status">Puerto ${escapeHtml(receiver.port)} · ${escapeHtml(receiver.mode || "listener")}</div>
                    ${owner ? `<div class="pool-via-owner">${escapeHtml(owner)}</div>` : ""}
                    <div class="pool-via-endpoint">${escapeHtml(receiver.host || "endpoint pendiente")}:${escapeHtml(receiver.port || "—")}</div>
                </div>`;
        }).join("") || '<div class="pool-empty">Este Native todavía no ha publicado vías SRT.</div>';
    nativeVias.querySelectorAll("[data-droppable='true']").forEach((via) => {
        via.addEventListener("dragover", (event) => {
            if (!draggedPi) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
            via.classList.add("drop-target");
        });
        via.addEventListener("dragleave", () => via.classList.remove("drop-target"));
        via.addEventListener("drop", async (event) => {
            event.preventDefault();
            via.classList.remove("drop-target");
            const pi = draggedPi;
            if (!pi) return;
            const native = devicesWithCurrentPresence(lastDevices).find((item) => item.uuid === via.dataset.nativeUuid);
            const receiver = (native?.srt_receiver_list || []).find(
                (item) => Number(item.source_id) === Number(via.dataset.sourceId)
            );
            await requestClaim(pi, native, receiver);
        });
    });
}

async function postClaim(pi, native, receiver, replace = false) {
    const response = await fetch(`${API}/pool/claim`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${getAccessToken()}`
        },
        body: JSON.stringify({
            pi_uuid: pi.uuid,
            native_uuid: native.uuid,
            source_id: Number(receiver.source_id),
            replace
        })
    });
    let payload;
    try { payload = await response.json(); } catch { payload = {}; }
    return { response, payload };
}

async function requestClaim(pi, native, receiver) {
    if (!native || !receiver) return;
    setNotice(`Solicitando ${pi.alias || "LigronPi"} → ${native.alias || "LigronAir"} · vía ${receiver.source_id}…`);
    try {
        let { response, payload } = await postClaim(pi, native, receiver);
        if (payload.approval_required) {
            const current = payload.current_owner_alias || "la fuente actual";
            const accepted = window.confirm(
                `La vía está reservada por ${current}.\n\nAl confirmar, Link ordenará detener esa Pi y sólo después reclamará la vía para ${pi.alias || "la nueva Pi"}. ¿Autorizar sustitución?`
            );
            if (!accepted) {
                setNotice("Sustitución cancelada: la fuente actual conserva su vía.");
                return;
            }
            ({ response, payload } = await postClaim(pi, native, receiver, true));
        }
        if (!response.ok || !payload.success) throw new Error(payload.error || "Pool no pudo crear la operación.");
        setNotice(payload.message || "Operación Pool solicitada; esperando ACK de las Pi.", "success");
        // The server snapshot is refreshed only after an operator action.
        // There is no automatic progress polling against D1.
    } catch (error) {
        setNotice(String(error?.message || error), "error");
    }
}

function bindThumbnails(devices) {
    const catalog = new Map(devices.map(device => [device.uuid, device]));
    const entries = [];
    for (const card of piList.querySelectorAll("[data-pi-uuid]")) {
        const uuid = card.dataset.piUuid;
        entries.push({ target: { kind: "pi", device_uuid: uuid }, alias: catalog.get(uuid)?.alias || "LigronPi", node: card.querySelector(".pool-preview"),
            eligible: available(catalog.get(uuid)) });
    }
    for (const via of nativeVias.querySelectorAll("[data-source-id]")) {
        const uuid = via.dataset.nativeUuid;
        const source = Number(via.dataset.sourceId);
        if (!Number.isSafeInteger(source) || source < 0) continue;
        const device = catalog.get(uuid);
        const receiver = (device?.srt_receiver_list || []).find(item => Number(item.source_id) === source);
        const boxAlias = String(receiver?.name || `VÍA ${source}`).trim();
        entries.push({ target: { kind: "native_box", device_uuid: uuid, source_id: source }, alias: `${device?.alias || "LigronAir Native"} · ${boxAlias}`,
            node: via.querySelector(".pool-preview"), eligible: available(catalog.get(uuid)) && via.classList.contains("busy") });
    }
    thumbnails.bind(entries);
}

function stopLivePreview() {
    clearTimeout(livePreviewTimer);
    livePreviewTimer = undefined;
}

function stopPresenceEvents() {
    clearTimeout(presenceRetryTimer);
    presenceRetryTimer = undefined;
    if (presenceSocket) {
        presenceSocket.onclose = null;
        presenceSocket.close();
        presenceSocket = undefined;
    }
    clearTimeout(presenceExpiryTimer);
}

function queueStatusRefresh(deviceUuid) {
    pendingChangedDevice = deviceUuid || "";
    clearTimeout(pendingChangedTimer);
    pendingChangedTimer = setTimeout(() => {
        const changed = pendingChangedDevice;
        pendingChangedDevice = "";
        if (changed && document.visibilityState === "visible") refresh(false, false, changed);
    }, 250);
}

function connectPresenceEvents() {
    if (presenceSocket || document.visibilityState !== "visible") return;
    const token = getAccessToken();
    if (!token) return;
    const url = "wss://api.ligronair.tv/api/v1/pool/events";
    try {
        presenceSocket = new WebSocket(url, ["ligron-pool-v1", token]);
    } catch {
        presenceSocket = undefined;
        return;
    }
    presenceSocket.onopen = () => { presenceRetryMs = 1000; };
    presenceSocket.onmessage = event => {
        try {
            const message = JSON.parse(event.data);
            if (message.type === "pool.device.changed") queueStatusRefresh(message.data?.device_uuid);
            if (message.type === "pool.device.alive") {
                const device = lastDevices.find(item => item.uuid === message.data?.device_uuid);
                const wasOffline = device && !locallyPresent(device);
                if (device) markHeartbeat(device);
                renderCurrentCatalog();
                // Tras una desconexión física la firma puede ser igual a la
                // anterior. El regreso se reconcilia una vez, sin esperar al
                // temporizador ni convertir cada heartbeat en lectura D1.
                if (wasOffline) queueStatusRefresh(message.data?.device_uuid);
            }
        } catch { /* mensaje inválido: se reconcilia con el ciclo de 90 s */ }
    };
    presenceSocket.onclose = () => {
        presenceSocket = undefined;
        if (document.visibilityState !== "visible") return;
        const delay = presenceRetryMs;
        presenceRetryMs = Math.min(30_000, presenceRetryMs * 2);
        presenceRetryTimer = setTimeout(connectPresenceEvents, delay);
    };
}

function scheduleLivePreview() {
    stopLivePreview();
    if (document.visibilityState !== "visible") return;
    // Los destinos pendientes reciben turnos sucesivos, manteniendo el
    // intervalo mínimo por destino y el máximo de diez por solicitud.
    const delay = thumbnails.nextDelayMs();
    livePreviewTimer = setTimeout(() => {
        if (document.visibilityState === "visible") refresh(true, true);
    }, delay);
}

async function refresh(manual = false, live = false, changedDeviceUuid = "") {
    statusController?.abort();
    statusController = new AbortController();
    const signal = statusController.signal;
    refreshButton.disabled = true;
    try {
        setNotice("Leyendo una fotografía actual de Link…");
        const { devices, serverTimeMs } = await loadDevices();
        if (signal.aborted) return;
        lastDevices = markSnapshotPresence(devices, serverTimeMs);
        renderCurrentCatalog();
        if (manual) {
            lastLivePreviewAt = Date.now();
            await thumbnails.refresh(thumbnailSignal);
        }
        else if (changedDeviceUuid) {
            // Es un cambio confirmado por el productor. Sólo se encarga la
            // miniatura de ese equipo; el resto no consume R2 ni D1 extra.
            await thumbnails.refresh(thumbnailSignal, false, changedDeviceUuid);
        }
        else {
            // Una recarga recupera el lote existente. Conservamos su hora
            // real para no solicitar otro antes del límite del Worker.
            const resumed = await thumbnails.resume(thumbnailSignal);
            if (resumed?.createdAtMs) lastLivePreviewAt = resumed.createdAtMs;
            else if (resumed?.missing) {
                // Primera entrada al Pool: pedir una única fotografía. Si no
                // hay Pi presente, el WebSocket despertará esta vista cuando
                // una Pi confirme su estado; el ciclo de 90 s es respaldo.
                lastLivePreviewAt = Date.now();
                await thumbnails.refresh(thumbnailSignal);
            }
        }
        setNotice(live
            ? `Vista en directo activa · siguiente miniatura en 90 s · ${devices.length} equipos.`
            : `Fotografía cargada: ${devices.length} equipos. Vista en directo cada 90 s mientras Pool esté visible.`, "success");
    } catch (error) {
        if (signal.aborted) return;
        thumbnails.redraw();
        setNotice(String(error?.message || error), "error");
    } finally {
        if (!signal.aborted) {
            refreshButton.disabled = false;
            scheduleLivePreview();
        }
    }
}

refreshButton?.addEventListener("click", () => refresh(true));
window.addEventListener("pagehide", () => {
    stopLivePreview();
    stopPresenceEvents();
    thumbnails.dispose();
});
window.addEventListener("pageshow", event => { if (event.persisted) { thumbnailSignal = thumbnails.begin(); refresh(); } });
document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
        scheduleLivePreview();
        connectPresenceEvents();
    } else {
        stopLivePreview();
        stopPresenceEvents();
    }
});
window.addEventListener("storage", event => {
    if (!event.key || event.key === "ligronUser") {
        thumbnails.dispose();
        window.location.reload();
    }
});
document.addEventListener("click", event => {
    if (event.target.closest?.("#logoutButton")) thumbnails.dispose();
}, true);
connectPresenceEvents();
refresh();
