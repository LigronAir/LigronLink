export async function notifyPoolDeviceChanged(env, accountId, event) {
    if (!env.POOL_EVENT_HUB || !accountId) return;
    try {
        await env.POOL_EVENT_HUB.getByName(`account:${accountId}`).notify(event);
    } catch (error) {
        console.warn("Pool presence notification deferred:", error?.message || error);
    }
}

export async function notifyPoolDeviceAlive(env, accountId, deviceUuid) {
    if (!env.POOL_EVENT_HUB || !accountId || !deviceUuid) return;
    try {
        await env.POOL_EVENT_HUB.getByName(`account:${accountId}`).heartbeat(deviceUuid);
    } catch (error) {
        console.warn("Pool heartbeat notification deferred:", error?.message || error);
    }
}
