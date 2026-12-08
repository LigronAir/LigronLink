import { DurableObject } from "cloudflare:workers";

// Un canal persistente por Native. D1 conserva el estado; este objeto sólo
// entrega avisos después de que ese estado haya sido confirmado.
export class NativeControlHub extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
    }

    async fetch(request) {
        if (request.headers.get("Upgrade") !== "websocket") {
            return new Response("Expected WebSocket upgrade", { status: 426 });
        }
        const nativeUuid = String(request.headers.get("X-Ligron-Native") || "").trim();
        if (!nativeUuid) return new Response("Missing Native identity", { status: 400 });
        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair);
        this.ctx.acceptWebSocket(server, [nativeUuid]);
        server.send(JSON.stringify({ type: "control.connected", native_uuid: nativeUuid }));
        return new Response(null, { status: 101, webSocket: client });
    }

    async notify(event) {
        const payload = JSON.stringify({
            type: String(event?.type || "control.sync"),
            data: event?.data && typeof event.data === "object" ? event.data : {},
            at: new Date().toISOString()
        });
        for (const socket of this.ctx.getWebSockets()) {
            try { socket.send(payload); } catch { socket.close(1011, "send failed"); }
        }
    }

    webSocketMessage(socket, message) {
        // No se aceptan órdenes por socket: las mutaciones se validan por las
        // APIs HTTPS y quedan registradas en D1.
        if (String(message) === "ping") socket.send("pong");
    }
}

