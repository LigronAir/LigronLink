export async function notifyNativeControl(env, nativeUuid, type, data = {}) {
    if (!env.NATIVE_CONTROL_HUB || !nativeUuid) return;
    try {
        await env.NATIVE_CONTROL_HUB.getByName(String(nativeUuid)).notify({ type, data });
    } catch (error) {
        // El estado ya está persistido; el cliente conserva un sondeo de respaldo.
        console.warn("Native control notification deferred:", error?.message || error);
    }
}
