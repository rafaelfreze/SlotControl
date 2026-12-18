import { isAiTrafficSource, normalizeTrafficSourceV3 } from './traffic-source.js';
import { normalizeTrafficSourceExportV3 } from './traffic-source-export.js';
/** Institutional platform only: optional provenance never changes the core envelope or consent. */
export function prepareWebsiteTrafficSourceRecord(input, enabled = false, aiEnabled = false) {
    const { attributionV1, organicSocialNetworkV2, trafficSourceV3, ...core } = input;
    void organicSocialNetworkV2;
    let source = enabled && attributionV1 === true && ['page_view', 'qualified_session', 'contact_intent'].includes(input.eventName) ? normalizeTrafficSourceV3(trafficSourceV3) : null;
    if (source && isAiTrafficSource(source.source)) {
        if (input.channel !== 'other' || organicSocialNetworkV2 !== undefined)
            source = null;
        else if (!aiEnabled)
            source = { source: 'referral', evidence: 'referrer' };
    }
    return { input: source ? { ...core, trafficSourceV3: source } : core, rpc: source ? 'record_website_traffic_source_v3' : 'record_marketing_activity_v2' };
}
const obj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const count = (x) => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
/** Runs after the existing institutional HMAC/nonce exporter authenticated and sanitized V2.
 * Historical core is deliberately unknown. Only a prospective V3 subset establishes source. */
export async function appendWebsiteTrafficSourceExport(response, db, enabled = false) {
    if (!enabled || !response.ok)
        return response;
    try {
        const body = await response.clone().json();
        if (!obj(body) || body.version !== 1 || body.externalTenant !== 'platform' || typeof body.from !== 'string' || typeof body.to !== 'string' || body.timezone !== 'America/Campo_Grande' || !obj(body.measurementEpoch) || typeof body.measurementEpoch.id !== 'string' || typeof body.measurementEpoch.effectiveAt !== 'string' || body.measurementEpoch.instrumentationVersion !== 2 || !obj(body.engagement))
            return response;
        const e = body.engagement;
        if (!count(e.rawPageviews) || !count(e.qualifiedSessions) || !count(e.contactIntents) || !count(e.whatsappClicks))
            return response;
        const { data, error } = await db.rpc('get_website_traffic_sources_v3', { p_external_tenant: 'platform', p_from: body.from, p_to: body.to, p_epoch_id: body.measurementEpoch.id, p_effective_at: body.measurementEpoch.effectiveAt, p_instrumentation_version: 2 });
        if (error)
            return response;
        const source = normalizeTrafficSourceExportV3(data, { epochId: body.measurementEpoch.id, from: body.from, to: body.to, pageviews: e.rawPageviews, sessions: e.qualifiedSessions, intents: e.contactIntents, whatsapp: e.whatsappClicks, channels: [{ channel: 'unknown', sessions: e.qualifiedSessions, intents: e.contactIntents }] });
        if (!source)
            return response;
        const attributionV1 = { version: 1, epochId: body.measurementEpoch.id, from: body.from, to: body.to, timezone: 'America/Campo_Grande', firstObservedAt: source.firstObservedAt, totals: { sessions: e.qualifiedSessions, intents: e.contactIntents }, rows: [{ channel: 'other', campaign: '', sessions: e.qualifiedSessions, intents: e.contactIntents }], trafficSourcesV3: source };
        const headers = new Headers(response.headers);
        headers.delete('content-length');
        headers.set('Cache-Control', 'private, no-store');
        return Response.json({ ...body, attributionV1 }, { status: response.status, headers });
    }
    catch {
        return response;
    }
}
