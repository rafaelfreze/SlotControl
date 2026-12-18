/** Bounded, categorical acquisition evidence. Never contains a referrer, URL,
 * query, visitor identifier, search term, campaign or click identifier. */
export declare const TRAFFIC_SOURCES_V3: readonly ["google_organic", "other_search_organic", "instagram_organic", "facebook_organic", "other_social_organic", "paid", "referral", "direct", "unknown", "chatgpt_referral", "perplexity_referral", "copilot_referral"];
/** Explicit provider referrals, not impressions/citations or provider conversions. */
export declare const AI_TRAFFIC_SOURCES_V1: readonly ["chatgpt_referral", "perplexity_referral", "copilot_referral"];
export type AiTrafficSourceV1 = typeof AI_TRAFFIC_SOURCES_V1[number];
export declare const isAiTrafficSource: (source: unknown) => source is AiTrafficSourceV1;
export type TrafficSource = typeof TRAFFIC_SOURCES_V3[number];
export type TrafficEvidence = "utm" | "referrer" | "none" | "conflict" | "internal";
export type TrafficSourceV3 = {
    source: TrafficSource;
    evidence: TrafficEvidence;
};
export declare const AI_REFERRER_HOSTS_V1: {
    readonly "chatgpt.com": "chatgpt_referral";
    readonly "www.chatgpt.com": "chatgpt_referral";
    readonly "chat.openai.com": "chatgpt_referral";
    readonly "perplexity.ai": "perplexity_referral";
    readonly "www.perplexity.ai": "perplexity_referral";
    readonly "copilot.microsoft.com": "copilot_referral";
};
/** Strict decoder for storage, event envelopes and authenticated exports. */
export declare function normalizeTrafficSourceV3(raw: unknown): TrafficSourceV3 | null;
/** Classification describes the observed arrival, never a Google/provider
 * conversion. Missing/conflicting evidence stays unknown. Values are read only
 * in the current document and are discarded after producing the two enums. */
export declare function classifyTrafficSourceV3(input: {
    search?: string;
    referrer?: string;
    currentOrigin?: string;
    captureAiTrafficSourceV1?: boolean;
}): TrafficSourceV3;
