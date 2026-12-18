/** Bounded, categorical acquisition evidence. Never contains a referrer, URL,
 * query, visitor identifier, search term, campaign or click identifier. */
export const TRAFFIC_SOURCES_V3 = ["google_organic", "other_search_organic", "instagram_organic", "facebook_organic", "other_social_organic", "paid", "referral", "direct", "unknown", "chatgpt_referral", "perplexity_referral", "copilot_referral"];
/** Explicit provider referrals, not impressions/citations or provider conversions. */
export const AI_TRAFFIC_SOURCES_V1 = ["chatgpt_referral", "perplexity_referral", "copilot_referral"];
export const isAiTrafficSource = (source) => AI_TRAFFIC_SOURCES_V1.includes(source);
const searchSources = new Set(["bing", "duckduckgo", "yahoo", "yandex", "ecosia", "brave", "startpage", "qwant", "baidu"]);
const socialSources = new Set(["twitter", "x", "linkedin", "pinterest", "tiktok", "threads", "youtube", "reddit", "bluesky", "mastodon"]);
const paidMedia = new Set(["cpc", "ppc", "paid", "paid_search", "paidsearch", "paid_social", "paidsocial", "display", "cpm", "retargeting", "remarketing"]);
const organicMedia = new Set(["organic", "organic_search", "organic_social", "social"]);
const clickKeys = ["gclid", "gbraid", "wbraid", "fbclid", "msclkid", "ttclid", "dclid", "yclid", "li_fat_id"];
// Exact known suffixes, not a substring match such as google.attacker.example.
const googleDomains = ["google.com", "google.com.br", "google.co.uk", "google.com.au", "google.ca", "google.de", "google.fr", "google.es", "google.it", "google.pt", "google.co.jp", "google.co.in", "google.com.mx", "google.com.ar", "google.cl", "google.com.co", "google.com.pe", "google.com.uy", "google.com.ec", "google.com.py", "google.com.bo", "google.co.nz", "google.co.za", "google.ie", "google.nl", "google.be", "google.ch", "google.at", "google.dk", "google.se", "google.no", "google.fi", "google.pl", "google.cz", "google.gr", "google.com.tr", "google.co.id", "google.com.sg", "google.com.hk", "google.com.tw", "google.co.kr", "google.co.th", "google.com.vn", "google.com.ph", "google.com.my"];
// Exact service hosts only: do not trust arbitrary subdomains/user-hosted pages.
export const AI_REFERRER_HOSTS_V1 = {
    "chatgpt.com": "chatgpt_referral", "www.chatgpt.com": "chatgpt_referral", "chat.openai.com": "chatgpt_referral",
    "perplexity.ai": "perplexity_referral", "www.perplexity.ai": "perplexity_referral",
    "copilot.microsoft.com": "copilot_referral",
};
const otherSearchDomains = ["bing.com", "duckduckgo.com", "search.yahoo.com", "yandex.com", "yandex.ru", "ecosia.org", "search.brave.com", "startpage.com", "qwant.com", "baidu.com"];
const otherSocialDomains = ["twitter.com", "x.com", "t.co", "linkedin.com", "lnkd.in", "pinterest.com", "pin.it", "tiktok.com", "threads.net", "threads.com", "youtube.com", "youtu.be", "reddit.com", "bsky.app", "mastodon.social"];
const matches = (host, domains) => domains.some(domain => host === domain || host.endsWith("." + domain));
const unknown = (evidence = "none") => ({ source: "unknown", evidence });
/** Strict decoder for storage, event envelopes and authenticated exports. */
export function normalizeTrafficSourceV3(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return null;
    const input = raw;
    if (Object.keys(input).length !== 2 || !TRAFFIC_SOURCES_V3.includes(input.source)
        || !["utm", "referrer", "none", "conflict", "internal"].includes(String(input.evidence)))
        return null;
    const source = input.source, evidence = input.evidence;
    if (isAiTrafficSource(source) ? evidence !== "referrer" : source === "direct" ? evidence !== "none" : source === "unknown" ? evidence === "referrer"
        : source === "paid" ? evidence !== "utm" : !["utm", "referrer"].includes(evidence))
        return null;
    return { source, evidence };
}
/** Classification describes the observed arrival, never a Google/provider
 * conversion. Missing/conflicting evidence stays unknown. Values are read only
 * in the current document and are discarded after producing the two enums. */
export function classifyTrafficSourceV3(input) {
    const search = input.search ?? "", referrer = input.referrer ?? "";
    if (search.length > 8192 || referrer.length > 4096 || /[\u0000-\u001f]/u.test(search + referrer))
        return unknown("conflict");
    const params = new URLSearchParams(search), sources = params.getAll("utm_source"), media = params.getAll("utm_medium");
    const marked = sources.length > 0 || media.length > 0;
    if (sources.length > 1 || media.length > 1 || marked && (sources.length !== 1 || media.length !== 1))
        return unknown("conflict");
    const source = sources[0]?.trim().toLowerCase() ?? "", medium = media[0]?.trim().toLowerCase() ?? "";
    if (marked && (!/^[a-z][a-z0-9_.-]{0,63}$/u.test(source) || !/^[a-z][a-z0-9_-]{0,39}$/u.test(medium)))
        return unknown("conflict");
    // A complete explicit paid UTM is sufficient. An isolated click ID is not.
    if (marked && paidMedia.has(medium))
        return { source: "paid", evidence: "utm" };
    if (clickKeys.some(key => params.has(key)))
        return unknown("conflict");
    if (marked) {
        if (medium === "referral")
            return { source: "referral", evidence: "utm" };
        if (!organicMedia.has(medium))
            return unknown("utm");
        if (source === "google")
            return { source: "google_organic", evidence: "utm" };
        if (searchSources.has(source))
            return { source: "other_search_organic", evidence: "utm" };
        if (["instagram", "ig"].includes(source))
            return { source: "instagram_organic", evidence: "utm" };
        if (["facebook", "fb"].includes(source))
            return { source: "facebook_organic", evidence: "utm" };
        if (socialSources.has(source))
            return { source: "other_social_organic", evidence: "utm" };
        return unknown("utm");
    }
    if (!referrer)
        return { source: "direct", evidence: "none" };
    let url;
    try {
        url = new URL(referrer);
    }
    catch {
        return unknown("conflict");
    }
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password)
        return unknown("conflict");
    if (url.origin === input.currentOrigin)
        return unknown("internal");
    const host = url.hostname.toLowerCase().replace(/\.$/u, "");
    if (!host.includes(".") || host === "localhost" || /^(?:\d{1,3}\.){3}\d{1,3}$/u.test(host) || host.includes(":") || /\.(?:local|localhost|internal|test|invalid)$/u.test(host))
        return unknown("internal");
    if (input.captureAiTrafficSourceV1 === true && Object.hasOwn(AI_REFERRER_HOSTS_V1, host)) {
        return { source: AI_REFERRER_HOSTS_V1[host], evidence: "referrer" };
    }
    if (matches(host, googleDomains))
        return { source: "google_organic", evidence: "referrer" };
    if (matches(host, otherSearchDomains))
        return { source: "other_search_organic", evidence: "referrer" };
    if (matches(host, ["instagram.com"]))
        return { source: "instagram_organic", evidence: "referrer" };
    if (matches(host, ["facebook.com", "fb.com", "fb.me"]))
        return { source: "facebook_organic", evidence: "referrer" };
    if (matches(host, otherSocialDomains))
        return { source: "other_social_organic", evidence: "referrer" };
    return { source: "referral", evidence: "referrer" };
}
