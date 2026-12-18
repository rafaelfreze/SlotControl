import type { OperationalV2Input } from './activity-contract.js';
/** Institutional platform only: optional provenance never changes the core envelope or consent. */
export declare function prepareWebsiteTrafficSourceRecord(input: OperationalV2Input, enabled?: boolean, aiEnabled?: boolean): {
    input: {
        version: 2;
        eventId: string;
        occurredAt: string;
        eventName: import("./activity-contract.js").ActivityV2Event;
        pagePath: string;
        detail: string;
        channel: import("./activity-contract.js").ActivityChannel;
        campaign: string;
        device: "mobile" | "tablet" | "desktop" | "unknown";
        consent: import("./activity-contract.js").ActivityConsent;
        identityScope: "tab" | "document";
        sessionToken: string;
        qualification?: import("./activity-contract.js").ActivityQualification;
        slug?: string;
    } | {
        trafficSourceV3: import("./traffic-source.js").TrafficSourceV3;
        version: 2;
        eventId: string;
        occurredAt: string;
        eventName: import("./activity-contract.js").ActivityV2Event;
        pagePath: string;
        detail: string;
        channel: import("./activity-contract.js").ActivityChannel;
        campaign: string;
        device: "mobile" | "tablet" | "desktop" | "unknown";
        consent: import("./activity-contract.js").ActivityConsent;
        identityScope: "tab" | "document";
        sessionToken: string;
        qualification?: import("./activity-contract.js").ActivityQualification;
        slug?: string;
    };
    rpc: "record_marketing_activity_v2" | "record_website_traffic_source_v3";
};
export type WebsiteTrafficSourceDb = {
    rpc(name: string, args: Record<string, unknown>): PromiseLike<{
        data: unknown;
        error: unknown;
    }>;
};
/** Runs after the existing institutional HMAC/nonce exporter authenticated and sanitized V2.
 * Historical core is deliberately unknown. Only a prospective V3 subset establishes source. */
export declare function appendWebsiteTrafficSourceExport(response: Response, db: WebsiteTrafficSourceDb, enabled?: boolean): Promise<Response>;
