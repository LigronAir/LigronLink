import test from "node:test";
import assert from "node:assert/strict";
import { ligronTailBootstrap } from "../src/api/ligronTailBootstrap.js";
import { credentialHash } from "../src/security/deviceCredentials.js";

test("temporary Tail key is explicit, authorized and preserves the default", async () => {
    const token = "p".repeat(40);
    const hash = await credentialHash(token);
    const uuid = "test-pi";
    const db = {
        prepare(sql) {
            return { bind(...args) { return {
                async first() {
                    if (sql.includes("FROM device_credentials"))
                        return args[0] === uuid && args[1] === hash ? { device_uuid: uuid } : null;
                    if (sql.includes("FROM equipos")) return args[0] === uuid ? { uuid, tipo: "LigronPi" } : null;
                    throw new Error("unexpected query");
                },
                async run() { return { success: true }; }
            }; } };
        }
    };
    const env = { DB: db, LIGRONTAIL_OAUTH_CLIENT_ID: "id", LIGRONTAIL_OAUTH_CLIENT_SECRET: "secret",
        LIGRONTAIL_TAILNET: "test", LIGRONTAIL_DEVICE_TAG: "tag:test" };
    const originalFetch = globalThis.fetch;
    const requests = [];
    globalThis.fetch = async (url, options) => {
        if (url.endsWith("/oauth/token")) return Response.json({ access_token: "tskey-test" });
        requests.push(JSON.parse(options.body));
        return Response.json({ key: "tskey-auth-test" });
    };
    const request = (body, credential = token) => new Request("https://example.test/bootstrap", {
        method: "POST", headers: { Authorization: `Device ${credential}`, "Content-Type": "application/json" },
        body: JSON.stringify(body)
    });
    try {
        for (const [value, expected] of [[undefined, false], [true, true], ["true", false]]) {
            const response = await ligronTailBootstrap(request({ device_uuid: uuid, ephemeral: value }), env);
            assert.equal(response.status, 200);
            assert.equal((await response.json()).ephemeral, expected);
            assert.equal(requests.at(-1).capabilities.devices.create.ephemeral, expected);
        }
        const before = requests.length;
        assert.equal((await ligronTailBootstrap(request({ device_uuid: uuid, ephemeral: true }, "x".repeat(40)), env)).status, 401);
        assert.equal(requests.length, before);
    } finally { globalThis.fetch = originalFetch; }
});
