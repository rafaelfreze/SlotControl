export const adPerformancePlatformNames = {
    google_ads: "Google Ads", meta: "Meta Ads", tiktok: "TikTok Ads", shopee: "Shopee Ads",
    mercado_livre: "Mercado Livre Ads", amazon: "Amazon Ads", magalu: "Magalu Ads",
};
export const adClickNames = { ad_clicks: "Cliques no anúncio", link_clicks: "Cliques no link" };
export const AD_PERFORMANCE_NOTICE = "Impressões e cliques são informados pela plataforma de anúncios. Cliques no link da Meta não comprovam carregamento da página nem acesso qualificado de cinco segundos. Não são intenções de contato, conversas ou vendas do site. CTR = cliques / impressões × 100; não é uma média de percentuais.";
export const adPerformanceCount = (value) => value === null ? "Sem dados" : value.toLocaleString("pt-BR");
export const adPerformancePercent = (value) => value === null ? "Sem base" : value.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + "%";
export const adPerformanceCtr = (row) => adPerformancePercent(row.ctr) + (row.ctr !== null && row.ctrPartial ? "*" : "");
export const adCtrBasisLabel = (row) => row.ctrBasis
    ? "Base conferida: " + adPerformanceCount(row.ctrBasis.clicks) + " cliques / " + adPerformanceCount(row.ctrBasis.impressions) + " impressões" + (row.ctrPartial ? "; cobertura parcial" : "; período coberto")
    : "Sem base pareada de cliques e impressões para calcular o CTR.";
const count = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const nullableCount = (value) => value === null || count(value);
const timestamp = (value) => value === null || typeof value === "string" && Number.isFinite(Date.parse(value));
export function validAdCtrBasis(value, row) {
    if (value === null || value === undefined)
        return true;
    if (!value || typeof value !== "object" || Array.isArray(value))
        return false;
    const basis = value;
    return count(basis.impressions) && count(basis.clicks) && count(basis.coveredDays) && basis.coveredDays > 0 && count(basis.expectedDays) && basis.expectedDays === row.expectedDays && basis.coveredDays <= basis.expectedDays && basis.coveredDays <= row.coveredDays
        && row.impressions !== null && basis.impressions <= row.impressions && row.clicks !== null && basis.clicks <= row.clicks;
}
const legacyBasis = (row) => row.impressions !== null && row.clicks !== null && row.coveredDays > 0
    ? { impressions: row.impressions, clicks: row.clicks, coveredDays: row.coveredDays, expectedDays: row.expectedDays } : null;
const sumKnown = (rows, field) => {
    const values = rows.map(row => row[field]).filter((value) => value !== null);
    const value = values.reduce((total, item) => total + item, 0);
    return values.length && Number.isSafeInteger(value) ? value : null;
};
/** Same provider, click definition, account-local dates and timezone only. Never
 * derive a metric from spend or combine Meta all-click CTR with link-click CTR. */
export function summarizeAdPerformance(data, from, to) {
    const missing = { available: false, groups: [], message: "Métricas oficiais ainda não disponíveis para este período." };
    if (!data?.available || !Array.isArray(data.rows) || data.rows.length > 1000 || from !== undefined && data.from !== from || to !== undefined && data.to !== to)
        return missing;
    const groups = new Map(), seen = new Set();
    for (const row of data.rows) {
        if (!row || !Object.hasOwn(adPerformancePlatformNames, row.platform) || !Object.hasOwn(adClickNames, row.clickDefinition) || !nullableCount(row.impressions) || !nullableCount(row.clicks) || !nullableCount(row.allClicks) || !count(row.coveredDays) || !count(row.expectedDays) || row.coveredDays > row.expectedDays || !timestamp(row.observedAt) || !timestamp(row.latestDayObservedAt) || !["complete", "partial", "unavailable"].includes(row.coverage) || !validAdCtrBasis(row.ctrBasis, row))
            return missing;
        try {
            new Intl.DateTimeFormat("en", { timeZone: row.timezone });
        }
        catch {
            return missing;
        }
        const scope = [row.companyKey, row.platform, row.accountId, row.campaignId ?? "", row.adId ?? ""].join(":");
        if (seen.has(scope))
            return { ...missing, message: "Cobertura publicitária inconsistente; métricas duplicadas não foram somadas." };
        seen.add(scope);
        const group = [row.platform, row.clickDefinition, row.timezone].join(":");
        groups.set(group, [...(groups.get(group) ?? []), row]);
    }
    // A whole account or campaign cannot be added to its descendants.
    for (const a of data.rows)
        for (const b of data.rows) {
            if (a === b || a.platform !== b.platform || a.accountId !== b.accountId)
                continue;
            if (a.campaignId === null || a.campaignId === b.campaignId && a.adId === null && b.adId !== null)
                return { ...missing, message: "Escopos publicitários sobrepostos não foram somados." };
        }
    const values = [...groups].map(([key, rows]) => {
        const first = rows[0], impressions = sumKnown(rows, "impressions"), clicks = sumKnown(rows, "clicks"), paired = rows.every(row => row.impressions !== null && row.clicks !== null);
        const explicitBasis = rows.some(row => row.ctrBasis !== undefined);
        // Old DTOs had nullable whole-cohort totals. Preserve their fail-closed rule;
        // new DTOs can prove a smaller daily intersection without inventing blanks.
        const bases = explicitBasis ? rows.flatMap(row => { const basis = row.ctrBasis === undefined ? legacyBasis(row) : row.ctrBasis; return basis ? [basis] : []; }) : paired ? rows.flatMap(row => { const basis = legacyBasis(row); return basis ? [basis] : []; }) : [];
        const expectedDays = rows.reduce((sum, row) => sum + row.expectedDays, 0), pairedDays = bases.reduce((sum, basis) => sum + basis.coveredDays, 0);
        const pairedImpressions = bases.reduce((sum, basis) => sum + basis.impressions, 0), pairedClicks = bases.reduce((sum, basis) => sum + basis.clicks, 0);
        const ctrBasis = bases.length && [expectedDays, pairedDays, pairedImpressions, pairedClicks].every(Number.isSafeInteger)
            ? { impressions: pairedImpressions, clicks: pairedClicks, coveredDays: pairedDays, expectedDays } : null;
        const observed = rows.flatMap(row => row.observedAt ? [row.observedAt] : []).sort();
        const complete = paired && !!ctrBasis && ctrBasis.coveredDays === ctrBasis.expectedDays && rows.every(row => row.coverage === "complete" && row.coveredDays === row.expectedDays && row.expectedDays > 0);
        return { key, platform: first.platform, label: adPerformancePlatformNames[first.platform], timezone: first.timezone, clickDefinition: first.clickDefinition,
            impressions, clicks, allClicks: sumKnown(rows, "allClicks"), ctr: ctrBasis && ctrBasis.impressions > 0 ? ctrBasis.clicks / ctrBasis.impressions * 100 : null,
            ctrBasis, ctrPartial: !complete || !ctrBasis || ctrBasis.coveredDays < ctrBasis.expectedDays,
            coverage: impressions === null && clicks === null ? "unavailable" : complete ? "complete" : "partial", observedAt: observed[0] ?? null, scopeCount: rows.length };
    });
    return { available: true, groups: values, message: values.length ? AD_PERFORMANCE_NOTICE : "Nenhuma fonte publicitária vinculada com métricas neste período. Ausência de dados não significa zero." };
}
export function adPerformanceCsvRows(data, from, to) {
    if (!data)
        return [];
    const result = summarizeAdPerformance(data, from, to);
    return [[], ["Desempenho dos anúncios"], ["Plataforma", "Fuso da conta", "Impressões observadas", "Definição dos cliques", "Cliques observados", "CTR (%)", "Cliques da base CTR", "Impressões da base CTR", "Dias conferidos da base CTR", "Dias esperados da base CTR", "Cobertura do CTR", "Cobertura", "Observação mais antiga"],
        ...result.groups.map(row => [row.label, row.timezone, row.impressions, adClickNames[row.clickDefinition], row.clicks, row.ctr, row.ctrBasis?.clicks ?? null, row.ctrBasis?.impressions ?? null, row.ctrBasis?.coveredDays ?? null, row.ctrBasis?.expectedDays ?? null, row.ctrPartial ? "Parcial / observada" : "Período coberto", row.coverage === "complete" ? "Período coberto" : row.coverage === "partial" ? "Parcial / observado" : "Sem dados", row.observedAt]),
        ["Definição", result.message], ["Cálculo", AD_PERFORMANCE_NOTICE]];
}
