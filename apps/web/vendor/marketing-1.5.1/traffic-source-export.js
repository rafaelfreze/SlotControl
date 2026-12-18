import { normalizeTrafficSourceV3, isAiTrafficSource } from './traffic-source.js';
export * from './traffic-source.js';
const object = (v) => v && typeof v === 'object' && !Array.isArray(v) ? v : null;
const keys = (v, allow) => Object.keys(v).every(key => allow.includes(key));
const count = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const zero = () => ({ pageviews: 0, sessions: 0, intents: 0, whatsapp: 0 });
const fields = ['pageviews', 'sessions', 'intents', 'whatsapp'];
const add = (to, from) => { for (const key of fields) {
    to[key] += from[key];
    if (!Number.isSafeInteger(to[key]))
        throw Error('invalid_source_count');
} };
const rowKey = (row) => [row.source, row.evidence, row.channel].join('\0');
const pageKey = (row) => row.pagePath + '\0' + rowKey(row);
const counts = (row) => fields.every(key => count(row[key])) && Number(row.whatsapp) <= Number(row.intents) ? Object.fromEntries(fields.map(key => [key, row[key]])) : null;
const validPath = (path) => typeof path === 'string' && /^\/[A-Za-z0-9/_-]{0,299}$/u.test(path) && !/^\/(?:api|auth|master|painel|dashboard|app|login|cadastro|alterar-senha|recuperar-senha|preview|previa)(?:\/|$)/u.test(path) && !/\/[a-f0-9]{8}-[a-f0-9-]{27}(?:\/|$)/iu.test(path);
/** Additive native subset. Missing/invalid detail never invalidates v1 and never
 * turns unavailable historical origin into zero or Google organic. */
export function readTrafficSourcesV3(raw, scope) {
    const unavailable = { status: 'unavailable' };
    try {
        const input = object(raw);
        if (!input || !keys(input, ['version', 'epochId', 'from', 'to', 'timezone', 'firstObservedAt', 'totals', 'rows', 'pages', 'legacySocial']) || input.version !== 3 || input.epochId !== scope.epochId || input.from !== scope.from || input.to !== scope.to || input.timezone !== 'America/Campo_Grande' || typeof input.firstObservedAt !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/u.test(input.firstObservedAt) || !Number.isFinite(Date.parse(input.firstObservedAt)) || !Array.isArray(input.rows) || input.rows.length > 225 || !Array.isArray(input.pages) || input.pages.length > 5000 || !Array.isArray(input.legacySocial) || input.legacySocial.length > 3)
            return unavailable;
        const totalsRaw = object(input.totals), totals = totalsRaw && keys(totalsRaw, [...fields]) ? counts(totalsRaw) : null;
        if (!totals || !count(scope.sessions) || !count(scope.intents) || totals.sessions > scope.sessions || totals.intents > scope.intents || scope.pageviews != null && totals.pageviews > scope.pageviews || scope.whatsapp != null && totals.whatsapp > scope.whatsapp)
            return unavailable;
        const parseRow = (value, page = false) => {
            const row = object(value);
            if (!row || !keys(row, ['source', 'evidence', 'channel', ...fields, ...(page ? ['pagePath'] : [])]))
                return null;
            const source = normalizeTrafficSourceV3({ source: row.source, evidence: row.evidence }), values = counts(row);
            if (!source || !values || isAiTrafficSource(source.source) && row.channel !== 'unknown' || !['google_ads', 'meta', 'organic', 'direct', 'unknown'].includes(String(row.channel)) || page && !validPath(row.pagePath))
                return null;
            return { ...source, ...values, channel: row.channel, ...(page ? { pagePath: String(row.pagePath) } : {}) };
        };
        const rows = [], pages = [], seen = new Set(), sums = zero(), byChannel = new Map();
        for (const value of input.rows) {
            const row = parseRow(value);
            if (!row || seen.has(rowKey(row)))
                return unavailable;
            seen.add(rowKey(row));
            rows.push(row);
            add(sums, row);
            const bucket = byChannel.get(row.channel) ?? zero();
            add(bucket, row);
            byChannel.set(row.channel, bucket);
        }
        if (fields.some(key => sums[key] !== totals[key]))
            return unavailable;
        for (const [channel, bucket] of byChannel) {
            const native = scope.channels.find(row => row.channel === channel);
            if (bucket.sessions > (native?.sessions ?? 0) || bucket.intents > (native?.intents ?? 0))
                return unavailable;
        }
        const pageSums = new Map();
        seen.clear();
        for (const value of input.pages) {
            const row = parseRow(value, true);
            if (!row || seen.has(pageKey(row)))
                return unavailable;
            seen.add(pageKey(row));
            pages.push(row);
            const bucket = pageSums.get(rowKey(row)) ?? zero();
            add(bucket, row);
            pageSums.set(rowKey(row), bucket);
        }
        if (pageSums.size !== rows.length || rows.some(row => fields.some(key => pageSums.get(rowKey(row))?.[key] !== row[key])))
            return unavailable;
        const legacySocial = [];
        seen.clear();
        for (const value of input.legacySocial) {
            const row = object(value);
            if (!row || !keys(row, ['network', 'sessions', 'intents']) || !['google', 'instagram', 'facebook'].includes(String(row.network)) || seen.has(String(row.network)) || !count(row.sessions) || !count(row.intents))
                return unavailable;
            seen.add(String(row.network));
            const cohort = rows.filter(x => x.source === row.network + '_organic' && x.channel === 'organic');
            if (row.sessions > cohort.reduce((n, x) => n + x.sessions, 0) || row.intents > cohort.reduce((n, x) => n + x.intents, 0))
                return unavailable;
            legacySocial.push({ network: row.network, sessions: row.sessions, intents: row.intents });
        }
        return { status: 'available', coverage: 'partial', firstObservedAt: input.firstObservedAt, totals, rows, pages, legacySocial };
    }
    catch {
        return unavailable;
    }
}
/** All native windows must be available; a missing window is not zero-filled. */
export function mergeTrafficSourcesV3(parts) {
    if (parts.every(part => part === undefined))
        return undefined;
    if (parts.some(part => !part || part.status !== 'available'))
        return { status: 'unavailable' };
    try {
        const rows = new Map(), pages = new Map(), legacy = new Map(), totals = zero(), observed = [];
        for (const part of parts) {
            if (!part || part.status !== 'available')
                return { status: 'unavailable' };
            observed.push(part.firstObservedAt);
            add(totals, part.totals);
            for (const row of part.rows) {
                const key = rowKey(row), prior = rows.get(key);
                if (prior)
                    add(prior, row);
                else
                    rows.set(key, { ...row });
            }
            for (const row of part.pages) {
                const key = pageKey(row), prior = pages.get(key);
                if (prior)
                    add(prior, row);
                else
                    pages.set(key, { ...row });
            }
            for (const row of part.legacySocial) {
                const prior = legacy.get(row.network);
                if (prior) {
                    prior.sessions += row.sessions;
                    prior.intents += row.intents;
                    if (!count(prior.sessions) || !count(prior.intents))
                        throw Error('invalid_source_count');
                }
                else
                    legacy.set(row.network, { ...row });
            }
        }
        if (pages.size > 5000)
            return { status: 'unavailable' };
        return { status: 'available', coverage: 'partial', firstObservedAt: observed.sort((a, b) => Date.parse(a) - Date.parse(b))[0], totals, rows: [...rows.values()], pages: [...pages.values()], legacySocial: [...legacy.values()] };
    }
    catch {
        return { status: 'unavailable' };
    }
}
/** Native HMAC exports use the same bounded decoder as the Central. */
export function normalizeTrafficSourceExportV3(raw, scope) {
    const detail = readTrafficSourcesV3(raw, scope);
    if (detail.status !== 'available')
        return null;
    return { version: 3, epochId: scope.epochId, from: scope.from, to: scope.to, timezone: 'America/Campo_Grande', firstObservedAt: detail.firstObservedAt, totals: detail.totals, rows: detail.rows, pages: detail.pages, legacySocial: detail.legacySocial };
}
