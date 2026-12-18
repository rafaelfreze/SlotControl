import { isInternalTraffic } from "./internal-traffic.js";
import { classifyTrafficSourceV3 } from "./traffic-source.js";
// Weak references disappear with the DOM event. No clock-based suppression of
// legitimate repeated clicks, visitor storage or cross-page identity.
const handledEvents = new WeakMap();
export function claimOperationalEvent(event, scope) {
    const scopes = handledEvents.get(event) ?? new Set();
    if (scopes.has(scope))
        return false;
    scopes.add(scope);
    handledEvents.set(event, scopes);
    return true;
}
/** One ephemeral transport receipt, reused on a single bounded retry. Never a visitor ID. */
export function sendOperational(endpoint, payload) {
    if (isInternalTraffic())
        return;
    const body = JSON.stringify(payload);
    const options = {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        credentials: "omit",
        referrerPolicy: "no-referrer",
        keepalive: true,
    };
    const send = async () => {
        if (isInternalTraffic())
            return null;
        try {
            return await fetch(endpoint, options);
        }
        catch {
            return null;
        }
    };
    void send().then((response) => {
        if (response === null || response.status >= 500)
            setTimeout(() => {
                void send();
            }, 700);
    });
}
export function operationalChannel(search, referrer, currentOrigin) {
    const classified = classifyTrafficSourceV3({ search, referrer, currentOrigin });
    if (classified.source === "paid") {
        // The shared classifier already proved a single, complete, valid UTM pair.
        const source = new URLSearchParams(search).get("utm_source").trim().toLowerCase();
        if (["google", "google_ads", "adwords"].includes(source))
            return "google_ads";
        if (["meta", "facebook", "instagram", "fb", "ig"].includes(source))
            return "meta";
        return "unknown";
    }
    if (classified.source.endsWith("_organic"))
        return "organic";
    return classified.source === "direct" ? "direct" : "unknown";
}
