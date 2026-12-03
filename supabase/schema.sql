-- Vigie — schéma Supabase. À coller dans SQL Editor > New query, puis Run.
-- Peut être relancé sans risque : aucune donnée n'est supprimée (mise à jour d'une version précédente comprise).
--
-- Ce que voit le public (clé publishable) : les signalements des 4 dernières heures, sans identifiant d'appareil,
-- et les tendances apprises (vitesse des contrôles par ligne).
-- Ce qu'il peut faire : signaler via la fonction public.signaler(), limitée à 6 signalements par appareil et par 10 minutes.
-- Après 48 heures, un signalement passe dans une archive privée et anonyme (sans empreinte), qui sert à apprendre.

-- ---------------------------------------------------------------- signalements (publics)
create table if not exists public.signalements (
  id        bigint generated always as identity primary key,
  kind      text not null check (kind in ('controle', 'perturbation', 'fin')),
  sub       text check (sub in ('retard', 'panne', 'deviation', 'accident', 'bonde', 'autre')),
  of_kind   text check (of_kind in ('controle', 'perturbation')),   -- pour kind = 'fin' : ce qui est terminé
  stop_id   text not null check (char_length(stop_id) between 1 and 80),
  line      text check (char_length(line) between 1 and 4),
  src       text not null check (src in ('app', 'telegram')),
  voter     text,      -- empreinte anonyme : même appareil, même arrêt, même jour = une seule voix
  ext_id    text,      -- empreinte du message Telegram (anti-doublon)
  at        timestamptz not null default now()
);
-- sens de circulation (identifiant de l'arrêt terminus) et rang de l'arrêt dans ce sens (0 = départ)
alter table public.signalements add column if not exists direction text check (char_length(direction) between 1 and 80);
alter table public.signalements add column if not exists seq smallint check (seq between 0 and 199);
-- noms de ligne jusqu'à 12 caractères (« Bus-LEB », lignes de nuit…)
alter table public.signalements drop constraint if exists signalements_line_check;
alter table public.signalements add constraint signalements_line_check check (char_length(line) between 1 and 12);

-- Anti-doublon des messages Telegram (les signalements de l'app ont ext_id vide : jamais en conflit).
create unique index if not exists signalements_src_ext_id on public.signalements (src, ext_id);
create index if not exists signalements_at on public.signalements (at desc);

alter table public.signalements enable row level security;
revoke all on public.signalements from anon, authenticated;
grant select on public.signalements to anon, authenticated;
grant all on public.signalements to service_role;

-- ---------------------------------------------------------------- schéma privé
-- Non exposé par l'API : journal anti-spam et archive, jamais lisibles depuis l'app.
create schema if not exists vigie_private;
revoke all on schema vigie_private from public, anon, authenticated;

-- Journal anti-spam : chaque signalement de l'app, avec l'identifiant de l'appareil (gardé 24 h), l'empreinte salée
-- de l'adresse IP (effacée après 1 h, jamais l'adresse elle-même) et le signalement (pour plafonner le relais).
create table if not exists vigie_private.appareils (
  device  text not null,
  at      timestamptz not null default now()
);
alter table vigie_private.appareils add column if not exists reseau text;
alter table vigie_private.appareils add column if not exists signalement bigint;
create index if not exists appareils_device_at on vigie_private.appareils (device, at desc);
create index if not exists appareils_reseau_at on vigie_private.appareils (reseau, at desc) where reseau is not null;
create index if not exists appareils_signalement on vigie_private.appareils (signalement) where signalement is not null;

-- Sel secret des empreintes d'adresse IP : tiré au hasard à la première installation, jamais lisible par l'app.
create table if not exists vigie_private.reglages (
  cle     text primary key,
  valeur  text not null
);
insert into vigie_private.reglages (cle, valeur)
values ('sel_reseau', md5(gen_random_uuid()::text || clock_timestamp()::text))
on conflict (cle) do nothing;

-- Archive anonyme : ni empreinte, ni identifiant de message, heure arrondie à la minute.
-- Mémoire des suites du bot Telegram (« ils montent dans le 8 » après « 3 à Georgette ») : une ligne par auteur,
-- empreinte salée (jamais l'identifiant Telegram), avec l'arrêt, la ligne et le sens de son dernier message ; effacée
-- après 30 minutes (par le bot et par la tâche « vigie-purge-suites » de purge.sql). La fonction telegram la crée
-- aussi si elle manque. Illisible pour l'app (schéma vigie_private).
-- Relais des signalements de l'app vers le groupe Telegram (TG_RELAIS) : tables vigie_private.relais (ce que chaque
-- signalement de l'app est devenu : message publié ou raison, gardé 2 jours) et relais_config, fonction
-- vigie_private.relayer() et déclencheur vigie_relais (extension pg_net) : créés ou retirés par la fonction telegram
-- elle-même selon TG_RELAIS (supabase/functions/telegram/index.ts), rien à faire ici.
create table if not exists vigie_private.suites (
  auteur text primary key,
  at timestamptz not null default now(),
  ctx jsonb not null
);
create index if not exists suites_at on vigie_private.suites (at);

create table if not exists vigie_private.archive (
  id        bigint generated always as identity primary key,
  kind      text not null,
  sub       text,
  of_kind   text,
  stop_id   text not null,
  line      text,
  direction text,
  seq       smallint,
  src       text not null,
  at        timestamptz not null
);
create index if not exists archive_ligne_at on vigie_private.archive (line, direction, at);
-- archive créée par une version intermédiaire de ce script (clé sans numérotation automatique) : on l'ajoute
do $$
begin
  if exists (select 1 from information_schema.columns
             where table_schema = 'vigie_private' and table_name = 'archive' and column_name = 'id' and is_identity = 'NO') then
    alter table vigie_private.archive alter column id add generated always as identity;
    perform setval(pg_get_serial_sequence('vigie_private.archive', 'id'),
                   coalesce((select max(id) from vigie_private.archive), 0) + 1, false);
  end if;
end $$;

-- ---------------------------------------------------------------- tendances apprises (publiques)
-- Pour chaque ligne et chaque sens : couples de signalements de contrôle successifs (même ligne, même sens,
-- 2 à 40 min d'écart, 0 à 10 arrêts plus loin). arrets / minutes = vitesse moyenne des contrôleurs.
create table if not exists public.tendances (
  line      text not null,
  direction text not null,
  paires    int not null,
  arrets    int not null,
  minutes   numeric not null,
  maj       timestamptz not null default now(),
  primary key (line, direction)
);
alter table public.tendances enable row level security;
revoke all on public.tendances from anon, authenticated;
grant select on public.tendances to anon, authenticated;
grant all on public.tendances to service_role;

-- ---------------------------------------------------------------- règles d'accès et temps réel
do $$
begin
  -- Tout le monde lit les signalements des 4 dernières heures, rien de plus ancien.
  if not exists (select 1 from pg_policies
                 where schemaname = 'public' and tablename = 'signalements' and policyname = 'lecture recente') then
    create policy "lecture recente" on public.signalements
      for select to anon, authenticated
      using (at > now() - interval '4 hours');
  end if;

  if not exists (select 1 from pg_policies
                 where schemaname = 'public' and tablename = 'tendances' and policyname = 'lecture') then
    create policy "lecture" on public.tendances for select to anon, authenticated using (true);
  end if;

  -- Temps réel : l'app reçoit les nouveaux signalements sans recharger.
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'signalements') then
    alter publication supabase_realtime add table public.signalements;
  end if;
end $$;

-- ---------------------------------------------------------------- signaler depuis l'app
-- Adresse du visiteur vue par la base, pour la limite par réseau : cf-connecting-ip, posée par Cloudflare (devant
-- Supabase) qui écrase toute valeur envoyée par le client ; sinon la dernière adresse de x-forwarded-for (la première
-- peut être inventée par le client). En IPv6, le préfixe /64 : un même abonné peut changer d'adresse à volonté à
-- l'intérieur. Null hors d'une requête de l'API (SQL direct, tests) : pas de limite par réseau.
create or replace function vigie_private.reseau_client() returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  h json;
  brut text;
  ip inet;
begin
  begin
    h := nullif(current_setting('request.headers', true), '')::json;
  exception when others then
    return null;
  end;
  brut := coalesce(nullif(btrim(h->>'cf-connecting-ip'), ''),
                   nullif(btrim(regexp_replace(coalesce(h->>'x-forwarded-for', ''), '^.*,', '')), ''));
  if brut is null then
    return null;
  end if;
  begin
    ip := brut::inet;
  exception when others then
    return null;
  end;
  if family(ip) = 6 then
    return host(network(set_masklen(ip, 64))) || '/64';
  end if;
  return host(ip);
end $$;
revoke all on function vigie_private.reseau_client() from public, anon, authenticated;

-- Ce que la base voit de l'adresse de celui qui appelle (la sienne, rien d'autre) : sert à vérifier en ligne que la
-- limite par réseau ne se contourne pas avec un en-tête inventé (tools/check_supabase.py).
create or replace function public.mon_reseau() returns text
language sql
stable
security definer
set search_path = ''
as $$ select vigie_private.reseau_client() $$;
revoke all on function public.mon_reseau() from public;
grant execute on function public.mon_reseau() to anon, authenticated;

-- Ancienne version (sans le sens) remplacée ; les appels sans p_direction / p_seq restent valables.
drop function if exists public.signaler(text, text, text, text, text, text);

create or replace function public.signaler(
  p_kind      text,
  p_stop_id   text,
  p_device    text,
  p_line      text default null,
  p_sub       text default null,
  p_of_kind   text default null,
  p_direction text default null,
  p_seq       int  default null
) returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  par_minute int;
  par_jour int;
  reseau_10 int;
  reseau_h int;
  v_reseau text := vigie_private.reseau_client();
  v_empreinte text;
  new_id bigint;
  v_direction text := case when p_line is not null and char_length(p_direction) between 1 and 80 then p_direction end;
  v_seq smallint := case when p_line is not null and p_direction is not null and p_seq between 0 and 199 then p_seq end;
begin
  if p_device is null or p_device !~ '^[0-9a-f]{16,64}$' then
    raise exception 'Appareil non reconnu.';
  end if;

  -- un appareil à la fois : deux envois simultanés ne passent pas tous deux sous la limite
  perform pg_advisory_xact_lock(hashtext('vigie-appareil:' || p_device));

  -- par appareil : 2 par minute, 15 en 24 heures (les messages commencent tous par « Trop de signalements » :
  -- l'app les affiche tels quels et ne garde pas le signalement pour un nouvel essai)
  select count(*) filter (where at > now() - interval '1 minute'), count(*)
    into par_minute, par_jour
    from vigie_private.appareils
   where device = p_device and at > now() - interval '24 hours';
  if par_minute >= 2 then
    raise exception 'Trop de signalements d''affilée : 2 par minute au plus. Réessaie dans un instant.';
  end if;
  if par_jour >= 15 then
    raise exception 'Trop de signalements aujourd''hui : 15 en 24 heures au plus depuis cet appareil.';
  end if;

  -- par réseau (adresse IP) : 10 en 10 minutes, 30 par heure. Large : le WiFi d'une haute école ou un opérateur
  -- mobile mettent beaucoup de monde derrière la même adresse. Arrête surtout un script qui change d'appareil.
  if v_reseau is not null then
    v_empreinte := md5(coalesce((select valeur from vigie_private.reglages where cle = 'sel_reseau'), '') || ':' || v_reseau);
    perform pg_advisory_xact_lock(hashtext('vigie-reseau:' || v_empreinte));
    select count(*) filter (where at > now() - interval '10 minutes'), count(*)
      into reseau_10, reseau_h
      from vigie_private.appareils
     where reseau = v_empreinte and at > now() - interval '1 hour';
    if reseau_10 >= 10 or reseau_h >= 30 then
      raise exception 'Trop de signalements depuis ce réseau : réessaie dans quelques minutes.';
    end if;
  end if;

  insert into public.signalements (kind, sub, of_kind, stop_id, line, direction, seq, src, voter)
  values (p_kind, p_sub, p_of_kind, p_stop_id, p_line, v_direction, case when v_direction is not null then v_seq end, 'app',
          md5(p_device || ':' || p_stop_id || ':' || to_char(now() at time zone 'Europe/Zurich', 'YYYY-MM-DD')))
  returning id into new_id;

  insert into vigie_private.appareils (device, reseau, signalement) values (p_device, v_empreinte, new_id);

  return new_id;
end $$;

revoke all on function public.signaler(text, text, text, text, text, text, text, int) from public;
grant execute on function public.signaler(text, text, text, text, text, text, text, int) to anon, authenticated;

-- ---------------------------------------------------------------- tâches planifiées (voir purge.sql)
-- Signalements de plus de 48 h : déplacés dans l'archive anonyme.
create or replace function vigie_private.archiver() returns int
language sql
security definer
set search_path = ''
as $$
  -- une seule instruction : chaque ligne supprimée est archivée, ou rien ne change
  with moved as (
    delete from public.signalements where at < now() - interval '48 hours'
    returning kind, sub, of_kind, stop_id, line, direction, seq, src, at
  ), kept as (
    insert into vigie_private.archive (kind, sub, of_kind, stop_id, line, direction, seq, src, at)
    select kind, sub, of_kind, stop_id, line, direction, seq, src, date_trunc('minute', at) from moved
    returning 1
  )
  select count(*)::int from kept;
$$;

-- Tendances : recalculées sur tout l'historique (archive + signalements récents).
-- Garde-fous contre des signalements fabriqués (sens et rang viennent de l'app) : un couple plus rapide que
-- 1,5 arrêt par minute est ignoré, et au plus 20 couples par ligne, sens et jour sont comptés.
create or replace function vigie_private.apprendre() returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  n int;
begin
  delete from public.tendances;
  insert into public.tendances (line, direction, paires, arrets, minutes)
  with ctl as (
    select line, direction, seq, at from vigie_private.archive
     where kind = 'controle' and line is not null and direction is not null and seq is not null
    union all
    select line, direction, seq, at from public.signalements
     where kind = 'controle' and line is not null and direction is not null and seq is not null
  ), suite as (
    select line, direction, seq, at,
           lead(seq) over w as seq2, lead(at) over w as at2
      from ctl
    window w as (partition by line, direction order by at)
  ), paires as (
    select line, direction, at, seq2 - seq as k, extract(epoch from at2 - at) / 60.0 as dt
      from suite
     where at2 > at + interval '2 minutes' and at2 <= at + interval '40 minutes'
       and seq2 between seq and seq + 10
  ), plausibles as (
    select line, direction, k, dt,
           row_number() over (partition by line, direction, (at at time zone 'Europe/Zurich')::date order by at) as rang
      from paires
     where k <= 1.5 * dt
  )
  select line, direction, count(*), sum(k), round(sum(dt), 1)
    from plausibles
   where rang <= 20
   group by line, direction;
  get diagnostics n = row_count;
  return n;
end $$;

-- Journal anti-spam : lignes de plus de 24 h effacées, empreinte de l'adresse IP retirée après 1 h.
create or replace function vigie_private.purger_appareils() returns void
language sql
security definer
set search_path = ''
as $$
  delete from vigie_private.appareils where at < now() - interval '24 hours';
  update vigie_private.appareils set reseau = null where reseau is not null and at < now() - interval '1 hour';
$$;

revoke all on function vigie_private.purger_appareils() from public, anon, authenticated;
revoke all on function vigie_private.archiver() from public, anon, authenticated;
revoke all on function vigie_private.apprendre() from public, anon, authenticated;

-- ---------------------------------------------------------------- tâches planifiées d'une base existante
-- Si pg_cron est déjà installé (purge.sql exécuté une fois), les tâches suivent aussitôt cette version :
-- l'ancienne tâche qui effaçait les signalements archive désormais. Sans pg_cron (première installation,
-- tests), rien ne se passe ici : c'est purge.sql qui crée les tâches.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('vigie-purge-signalements', '17 * * * *', $job$select vigie_private.archiver()$job$);
    perform cron.schedule('vigie-purge-appareils', '*/15 * * * *', $job$select vigie_private.purger_appareils()$job$);
    perform cron.schedule('vigie-apprendre', '23 * * * *', $job$select vigie_private.apprendre()$job$);
  end if;
end $$;
