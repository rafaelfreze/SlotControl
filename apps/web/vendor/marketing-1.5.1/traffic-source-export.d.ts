import { type TrafficSourceV3 } from './traffic-source.js';
export * from './traffic-source.js';
type AttributionCount = {
    channel: 'google_ads' | 'meta' | 'organic' | 'direct' | 'unknown';
    sessions: number;
    intents: number;
};
type OrganicSocialCount = {
    network: 'google' | 'instagram' | 'facebook';
    sessions: number;
    intents: number;
};
export type TrafficSourceCounts = {
    pageviews: number;
    sessions: number;
    intents: number;
    whatsapp: number;
};
export type TrafficSourceRow = TrafficSourceV3 & TrafficSourceCounts & {
    channel: AttributionCount['channel'];
};
export type TrafficSourcePage = TrafficSourceRow & {
    pagePath: string;
};
export type TrafficSourcesDetail = {
    status: 'available';
    coverage: 'partial';
    firstObservedAt: string;
    totals: TrafficSourceCounts;
    rows: TrafficSourceRow[];
    pages: TrafficSourcePage[];
    legacySocial: OrganicSocialCount[];
} | {
    status: 'unavailable';
};
type Scope = {
    epochId: string;
    from: string;
    to: string;
    sessions: number;
    intents: number;
    pageviews?: number | null;
    whatsapp?: number | null;
    channels: AttributionCount[];
};
/** Additive native subset. Missing/invalid detail never invalidates v1 and never
 * turns unavailable historical origin into zero or Google organic. */
export declare function readTrafficSourcesV3(raw: unknown, scope: Scope): TrafficSourcesDetail;
/** All native windows must be available; a missing window is not zero-filled. */
export declare function mergeTrafficSourcesV3(parts: Array<TrafficSourcesDetail | undefined>): TrafficSourcesDetail | undefined;
/** Native HMAC exports use the same bounded decoder as the Central. */
export declare function normalizeTrafficSourceExportV3(raw: unknown, scope: Scope): Record<string, unknown> | null;
