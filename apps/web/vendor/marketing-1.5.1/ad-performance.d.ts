/** Official advertising observations. Site contact actions never populate this DTO. */
export type AdPerformancePlatform = "google_ads" | "meta" | "tiktok" | "shopee" | "mercado_livre" | "amazon" | "magalu";
export type AdClickDefinition = "ad_clicks" | "link_clicks";
/** A proven daily intersection, which may be smaller than either displayed subtotal. */
export type AdCtrBasis = {
    impressions: number;
    clicks: number;
    coveredDays: number;
    expectedDays: number;
};
export type AdPerformanceRow = {
    companyKey: string;
    platform: AdPerformancePlatform;
    accountId: string;
    campaignId: string | null;
    adId: string | null;
    timezone: string;
    impressions: number | null;
    clicks: number | null;
    clickDefinition: AdClickDefinition;
    allClicks: number | null;
    coverage: "complete" | "partial" | "unavailable";
    observedAt: string | null;
    coveredDays: number;
    expectedDays: number;
    latestDayObservedAt: string | null;
    ctrBasis?: AdCtrBasis | null;
};
export type AdPerformanceRead = {
    available: boolean;
    from: string;
    to: string;
    rows: AdPerformanceRow[];
};
export type AdPerformanceGroup = {
    key: string;
    platform: AdPerformancePlatform;
    label: string;
    timezone: string;
    clickDefinition: AdClickDefinition;
    impressions: number | null;
    clicks: number | null;
    allClicks: number | null;
    ctr: number | null;
    coverage: "complete" | "partial" | "unavailable";
    observedAt: string | null;
    scopeCount: number;
    ctrBasis: AdCtrBasis | null;
    ctrPartial: boolean;
};
export declare const adPerformancePlatformNames: Record<AdPerformancePlatform, string>;
export declare const adClickNames: Record<AdClickDefinition, string>;
export declare const AD_PERFORMANCE_NOTICE = "Impress\u00F5es e cliques s\u00E3o informados pela plataforma de an\u00FAncios. Cliques no link da Meta n\u00E3o comprovam carregamento da p\u00E1gina nem acesso qualificado de cinco segundos. N\u00E3o s\u00E3o inten\u00E7\u00F5es de contato, conversas ou vendas do site. CTR = cliques / impress\u00F5es \u00D7 100; n\u00E3o \u00E9 uma m\u00E9dia de percentuais.";
export declare const adPerformanceCount: (value: number | null) => string;
export declare const adPerformancePercent: (value: number | null) => string;
export declare const adPerformanceCtr: (row: Pick<AdPerformanceGroup, "ctr" | "ctrPartial">) => string;
export declare const adCtrBasisLabel: (row: Pick<AdPerformanceGroup, "ctrBasis" | "ctrPartial">) => string;
export declare function validAdCtrBasis(value: unknown, row: Pick<AdPerformanceRow, "impressions" | "clicks" | "expectedDays" | "coveredDays">): value is AdCtrBasis | null | undefined;
/** Same provider, click definition, account-local dates and timezone only. Never
 * derive a metric from spend or combine Meta all-click CTR with link-click CTR. */
export declare function summarizeAdPerformance(data: AdPerformanceRead | undefined, from?: string, to?: string): {
    available: boolean;
    groups: AdPerformanceGroup[];
    message: string;
};
export declare function adPerformanceCsvRows(data: AdPerformanceRead | undefined, from?: string, to?: string): Array<Array<string | number | null>>;
