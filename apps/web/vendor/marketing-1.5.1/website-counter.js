"use client";
import { useEffect, useRef } from "react";
import { observeOperationalClicks } from "./operational-browser.js";
import { isInternalTraffic } from "./internal-traffic.js";
/** Institutional public templates only. No optional tag or visitor storage. */
export function WebsiteCounter({ preview = false, navigationKey = "", version = 1, captureTrafficSourceV3 = false, captureAiTrafficSourceV1 = false, }) {
    const page = useRef(null);
    useEffect(() => {
        if (preview ||
            isInternalTraffic() ||
            navigator.webdriver ||
            location.protocol !== "https:" ||
            new URLSearchParams(location.search).has("marketing_debug"))
            return;
        if (/^\/(api|auth|login|cadastro|master|painel|dashboard|app|automacao|meu-coinops|alterar-senha|recuperar-senha)(\/|$)/.test(location.pathname))
            return;
        const sendView = page.current !== location.pathname;
        const pathname = location.pathname;
        return observeOperationalClicks({
            endpoint: "/api/marketing/platform",
            version,
            attributionEnabled: version === 2 && captureTrafficSourceV3,
            captureTrafficSourceV3,
            captureAiTrafficSourceV1,
            sendView,
            onView: () => {
                page.current = pathname;
            },
        });
    }, [preview, navigationKey, version, captureTrafficSourceV3, captureAiTrafficSourceV1]);
    return null;
}
