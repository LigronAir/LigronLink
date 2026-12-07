import assert from "node:assert/strict";
import test from "node:test";
import { deviceCommands } from "../src/api/deviceCommands.js";

test("Native sólo consulta el resultado de sus propias órdenes", async () => {
    const token = "x".repeat(32);
    const db = { prepare(sql) { return { bind(...args) { return { async first() {
        if (sql.includes("FROM device_credentials")) return { device_uuid: args[0] };
        if (sql.includes("FROM equipos")) return { uuid: args[0], usuario_id: 1, tipo: "ligronair" };
        if (sql.includes("FROM usuarios")) return { id: 1, estado: "ACTIVO" };
        if (sql.includes("FROM device_remote_commands")) {
            return args[0] === "cmd-1" && args[2] === "native-1"
                ? { id: "cmd-1", command: "stream_stop", state: "COMPLETED" } : null;
        }
        throw new Error("Consulta no prevista");
    } }; } }; } };
    const query = native => new Request(`https://example.test/api/v1/device/commands?device_uuid=${native}&command_id=cmd-1`,
        { headers: { Authorization: `Device ${token}` } });
    const allowed = await deviceCommands(query("native-1"), { DB: db });
    assert.equal(allowed.status, 200);
    assert.equal((await allowed.json()).command.state, "COMPLETED");
    assert.equal((await deviceCommands(query("native-2"), { DB: db })).status, 404);
});
