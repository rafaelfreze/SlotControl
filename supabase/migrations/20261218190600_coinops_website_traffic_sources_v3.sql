begin;
set local lock_timeout='3s';
-- CoinOps institutional platform only / otdfpmsegjxpqrzisfmi / coinops.
-- Existing core/epoch/receipts/history stay untouched. No trading, financial or user data.
create table coinops.website_traffic_sources_daily_v3(
 epoch_id uuid not null references coinops.marketing_measurement_epochs(id),day date not null,
 page_path text not null check(length(page_path) between 1 and 300 and page_path ~ '^/[A-Za-z0-9/_-]*$'),
 event_name text not null check(event_name in ('page_view','qualified_session','contact_intent')),
 detail text not null check(detail in ('','whatsapp','phone','form')),
 source text not null check(source in ('google_organic','other_search_organic','instagram_organic','facebook_organic','other_social_organic','paid','referral','direct','unknown','chatgpt_referral','perplexity_referral','copilot_referral')),
 evidence text not null check(evidence in ('utm','referrer','none','conflict','internal')),
 events bigint not null check(events>0),first_observed_at timestamptz not null,last_observed_at timestamptz not null,
 primary key(epoch_id,day,page_path,event_name,detail,source,evidence),
 check((event_name='contact_intent' and detail in ('whatsapp','phone','form')) or(event_name<>'contact_intent' and detail='')),
 check(case when source in ('chatgpt_referral','perplexity_referral','copilot_referral') then evidence='referrer' when source='direct' then evidence='none' when source='unknown' then evidence in ('utm','none','conflict','internal') when source='paid' then evidence='utm' else evidence in ('utm','referrer') end)
);
create index website_traffic_sources_daily_v3_retention on coinops.website_traffic_sources_daily_v3(day);
alter table coinops.website_traffic_sources_daily_v3 enable row level security;
revoke all on coinops.website_traffic_sources_daily_v3 from public,anon,authenticated,service_role;
grant select,insert,update,delete on coinops.website_traffic_sources_daily_v3 to service_role;

create function coinops.capture_website_traffic_source_v3() returns trigger language plpgsql security invoker set search_path='' as $$
declare tag jsonb;delta bigint;
begin
 if new.event_name not in ('page_view','qualified_session','contact_intent') then return new;end if;
 begin tag:=nullif(current_setting('onplay.website_source_v3',true),'')::jsonb;exception when others then return new;end;
 if tag is null or tag->>'product' is distinct from 'coinops' then return new;end if;
 if not exists(select 1 from coinops.marketing_measurement_epochs where id=new.epoch_id and external_tenant='platform') then return new;end if;
 delta:=case when tg_op='INSERT' then new.events else new.events-old.events end;
 if delta>0 then
  insert into coinops.website_traffic_sources_daily_v3 values(new.epoch_id,new.day,new.page_path,new.event_name,new.detail,tag->>'source',tag->>'evidence',delta,statement_timestamp(),statement_timestamp())
  on conflict(epoch_id,day,page_path,event_name,detail,source,evidence) do update set events=coinops.website_traffic_sources_daily_v3.events+excluded.events,last_observed_at=excluded.last_observed_at;
 end if;
 return new;
end $$;
revoke all on function coinops.capture_website_traffic_source_v3() from public,anon,authenticated,service_role;
grant execute on function coinops.capture_website_traffic_source_v3() to service_role;
create trigger capture_website_traffic_source_v3 after insert or update on coinops.marketing_activity_v2_daily for each row execute function coinops.capture_website_traffic_source_v3();

create function coinops.record_website_traffic_source_v3(p_external_tenant text,p_input jsonb) returns boolean language plpgsql security invoker set search_path='' as $$
declare previous text:=current_setting('onplay.website_source_v3',true);v jsonb;source text;evidence text;accepted boolean;
begin
 if p_external_tenant is distinct from 'platform' or p_input is null or jsonb_typeof(p_input)<>'object' or p_input->>'eventName' is null or p_input->>'eventName' not in ('page_view','qualified_session','contact_intent') then return false;end if;
 v:=p_input->'trafficSourceV3';
 if v is null or jsonb_typeof(v)<>'object' or exists(select 1 from jsonb_object_keys(v) k where k not in ('source','evidence')) then return false;end if;
 source:=v->>'source';evidence:=v->>'evidence';
 if source is null or source not in ('google_organic','other_search_organic','instagram_organic','facebook_organic','other_social_organic','paid','referral','direct','unknown','chatgpt_referral','perplexity_referral','copilot_referral') or evidence is null
  or not(case when source in ('chatgpt_referral','perplexity_referral','copilot_referral') then evidence='referrer' and p_input->>'channel'='other' when source='direct' then evidence='none' when source='unknown' then evidence in ('utm','none','conflict','internal') when source='paid' then evidence='utm' else evidence in ('utm','referrer') end) then return false;end if;
 begin
  perform set_config('onplay.website_source_v3',jsonb_build_object('product','coinops','source',source,'evidence',evidence)::text,true);
  accepted:=coinops.record_marketing_activity_v2(p_external_tenant,p_input-'trafficSourceV3');
 exception when others then perform set_config('onplay.website_source_v3',coalesce(previous,''),true);raise;
 end;
 perform set_config('onplay.website_source_v3',coalesce(previous,''),true);
 delete from coinops.website_traffic_sources_daily_v3 where ctid in(select ctid from coinops.website_traffic_sources_daily_v3 where day<(statement_timestamp() at time zone 'America/Campo_Grande')::date-395 limit 100);
 return accepted;
end $$;
revoke all on function coinops.record_website_traffic_source_v3(text,jsonb) from public,anon,authenticated,service_role;
grant execute on function coinops.record_website_traffic_source_v3(text,jsonb) to service_role;

create function coinops.get_website_traffic_sources_v3(p_external_tenant text,p_from date,p_to date,p_epoch_id uuid,p_effective_at timestamptz,p_instrumentation_version integer) returns jsonb language plpgsql stable security invoker set search_path='' as $$
declare base jsonb;first_at timestamptz;totals jsonb;rows_json jsonb;pages_json jsonb;start_day date;
begin
 -- Reuse the exact existing institutional tenant/epoch/range guard; no new activation.
 base:=coinops.marketing_measurement_snapshot_v2(p_external_tenant,p_from,p_to,p_epoch_id,p_effective_at,p_instrumentation_version);
 -- NULL/missing native counters are unavailable, never a permissive SQL comparison.
 if jsonb_typeof(base->'engagement'->'rawPageviews') is distinct from 'number'
  or jsonb_typeof(base->'engagement'->'qualifiedSessions') is distinct from 'number'
  or jsonb_typeof(base->'engagement'->'contactIntents') is distinct from 'number'
  or jsonb_typeof(base->'engagement'->'whatsappClicks') is distinct from 'number' then return null;end if;
 start_day:=greatest(p_from,(p_effective_at at time zone 'America/Campo_Grande')::date,(statement_timestamp() at time zone 'America/Campo_Grande')::date-395);
 select min(first_observed_at),jsonb_build_object('pageviews',coalesce(sum(events) filter(where event_name='page_view'),0),'sessions',coalesce(sum(events) filter(where event_name='qualified_session'),0),'intents',coalesce(sum(events) filter(where event_name='contact_intent'),0),'whatsapp',coalesce(sum(events) filter(where event_name='contact_intent' and detail='whatsapp'),0)) into first_at,totals from coinops.website_traffic_sources_daily_v3 where epoch_id=p_epoch_id and day between start_day and p_to;
 if first_at is null then return null;end if;
 if (totals->>'pageviews')::bigint>(base->'engagement'->>'rawPageviews')::bigint or(totals->>'sessions')::bigint>(base->'engagement'->>'qualifiedSessions')::bigint or(totals->>'intents')::bigint>(base->'engagement'->>'contactIntents')::bigint or(totals->>'whatsapp')::bigint>(base->'engagement'->>'whatsappClicks')::bigint then raise exception 'website_source_exceeds_native';end if;
 select coalesce(jsonb_agg(jsonb_build_object('source',source,'evidence',evidence,'channel','unknown','pageviews',pageviews,'sessions',sessions,'intents',intents,'whatsapp',whatsapp) order by source,evidence),'[]'::jsonb) into rows_json from(
  select source,evidence,coalesce(sum(events) filter(where event_name='page_view'),0) pageviews,coalesce(sum(events) filter(where event_name='qualified_session'),0) sessions,coalesce(sum(events) filter(where event_name='contact_intent'),0) intents,coalesce(sum(events) filter(where event_name='contact_intent' and detail='whatsapp'),0) whatsapp from coinops.website_traffic_sources_daily_v3 where epoch_id=p_epoch_id and day between start_day and p_to group by source,evidence
 ) t;
 select coalesce(jsonb_agg(jsonb_build_object('pagePath',page_path,'source',source,'evidence',evidence,'channel','unknown','pageviews',pageviews,'sessions',sessions,'intents',intents,'whatsapp',whatsapp) order by page_path,source,evidence),'[]'::jsonb) into pages_json from(
  select page_path,source,evidence,coalesce(sum(events) filter(where event_name='page_view'),0) pageviews,coalesce(sum(events) filter(where event_name='qualified_session'),0) sessions,coalesce(sum(events) filter(where event_name='contact_intent'),0) intents,coalesce(sum(events) filter(where event_name='contact_intent' and detail='whatsapp'),0) whatsapp from coinops.website_traffic_sources_daily_v3 where epoch_id=p_epoch_id and day between start_day and p_to group by page_path,source,evidence limit 5001
 ) t;
 if jsonb_array_length(pages_json)>5000 or jsonb_array_length(rows_json)>225 then raise exception 'website_source_too_many_rows';end if;
 return jsonb_build_object('version',3,'epochId',p_epoch_id,'from',p_from,'to',p_to,'timezone','America/Campo_Grande','firstObservedAt',first_at,'totals',totals,'rows',rows_json,'pages',pages_json,'legacySocial','[]'::jsonb);
end $$;
revoke all on function coinops.get_website_traffic_sources_v3(text,date,date,uuid,timestamptz,integer) from public,anon,authenticated,service_role;
grant execute on function coinops.get_website_traffic_sources_v3(text,date,date,uuid,timestamptz,integer) to service_role;
notify pgrst,'reload schema';
commit;
