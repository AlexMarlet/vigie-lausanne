// Vigie — bot Telegram, fonction Supabase (Deno). Telegram y envoie chaque message du groupe (webhook) ; la logique
// est dans bot.mjs. Déployée par .github/workflows/bot.yml, qui ajoute vigie-core.js et data.js (tools/bot_bundle.mjs).
//
// Variables : TELEGRAM_BOT_TOKEN, TG_CHAT_ID (groupe de signalement ; vide pendant l'installation), TG_TEST_CHAT_ID
// (groupes de test, séparés par des virgules), TG_RELAIS (« test » ou « groupe », sinon désactivé), VIGIE_SALT et
// VIGIE_SITE (facultatifs). SUPABASE_URL, la clé secrète et SUPABASE_DB_URL sont fournies par Supabase.
//
// Relais des signalements de l'app (TG_RELAIS) : chaque signalement fait dans l'app (src = 'app') déclenche, dans la
// base, un appel à cette fonction (déclencheur vigie_relais, extension pg_net), signé d'une clé tirée du jeton du bot.
// La fonction publie alors les contrôles et perturbations de l'app pas encore traités (10 minutes au plus) dans le
// groupe de signalement (« groupe ») ou dans le premier groupe de test (« test ») ; bot.mjs décide quoi publier. Un
// « plus là » ne fait rien dans le groupe (ni message, ni suppression). Les signalements venus de Telegram ne
// déclenchent rien : pas de boucle. Table vigie_private.relais : ce que chaque signalement de
// l'app est devenu (message publié, ou raison), gardée 2 jours. Déclencheur posé, ou retiré sans TG_RELAIS, au premier
// appel après chaque démarrage.
//
// Mémoire des suites (« ils montent dans le 8 » après « 3 à Georgette ») : table vigie_private.suites, une ligne par
// auteur (empreinte salée, pas d'identifiant Telegram) avec l'arrêt, la ligne et le sens de son dernier message, effacée
// après 30 minutes (à chaque écriture, et toutes les 5 minutes par la tâche pg_cron « vigie-purge-suites ») ; plus une
// ligne pour le groupe : les arrêts où un contrôle a été signalé ces 15 dernières minutes, sans auteur (« sont montés
// dans le 18 » juste après le signalement d'une autre personne, voir bot.mjs). Table et
// tâche créées ici si elles manquent (mêmes définitions dans supabase/schema.sql et purge.sql). Si la base ne répond
// pas, le bot place quand même chaque message seul.
import postgres from "npm:postgres@3.4.9";
import "./vigie-core.js";
import { LIGNES, STOPS } from "./data.js";
import { createBot, deriveSecrets } from "./bot.mjs";

// deno-lint-ignore no-explicit-any
const C = (globalThis as any).VigieCore;
const TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const API = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/$/, "");

// clé secrète : nouvelles clés (SUPABASE_SECRET_KEYS, « default » ou la première) ou ancienne clé service_role
function secretKey(): string {
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
    const k = keys && (keys.default ?? Object.values(keys)[0]);
    if (typeof k === "string" && k) return k;
  } catch { /* format inattendu : clé historique */ }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
}
const KEY = secretKey();
const DB = Deno.env.get("SUPABASE_DB_URL") ?? "";

// deno-lint-ignore no-explicit-any
let sql: any = null;
let table: Promise<void> | null = null;
async function base() {
  if (!sql) sql = postgres(DB, { prepare: false, max: 1, idle_timeout: 20, connect_timeout: 5, onnotice: () => {} });
  if (!table) {
    table = (async () => {
      await sql.unsafe("create table if not exists vigie_private.suites (auteur text primary key, at timestamptz not null default now(), ctx jsonb not null)");
      await sql.unsafe("create index if not exists suites_at on vigie_private.suites (at)");
      try {                                                     // même nom : remplace la tâche, pas de doublon
        await sql.unsafe("select cron.schedule('vigie-purge-suites', '*/5 * * * *', " +
          "$$delete from vigie_private.suites where at < now() - interval '30 minutes'$$)");
      } catch (e) {
        console.warn("mémoire des suites : effacement planifié impossible, fait à chaque message (" + ((e as Error)?.message ?? e) + ")");
      }
    })().catch((e) => { table = null; throw e; });
  }
  await table;
  return sql;
}
// deno-lint-ignore no-explicit-any
async function avecBase<T>(f: (s: any) => Promise<T>): Promise<T> {
  try {
    return await f(await base());
  } catch (e) {                                                 // connexion perdue : nouveau client au prochain message
    const old = sql;
    sql = null;
    table = null;
    try { await old?.end({ timeout: 1 }); } catch { /* déjà fermé */ }
    throw e;
  }
}
// exportée pour tools/test_suites.ts (CI, vrai PostgreSQL)
export const memoire = DB ? {
  lire: (cle: string) => avecBase(async (s) => {
    const r = await s`select ctx from vigie_private.suites where auteur = ${cle} and at > now() - interval '30 minutes'`;
    return r.length ? r[0].ctx : null;
  }),
  noter: (cle: string, ctx: unknown) => avecBase(async (s) => {
    await s`insert into vigie_private.suites (auteur, at, ctx) values (${cle}, now(), ${s.json(ctx)})
            on conflict (auteur) do update set at = excluded.at, ctx = excluded.ctx`;
    await s`delete from vigie_private.suites where at < now() - interval '30 minutes'`;
  }),
} : null;

const GROUPE = (Deno.env.get("TG_CHAT_ID") ?? "").trim();
const TESTS = Deno.env.get("TG_TEST_CHAT_ID") ?? "";
const MODE = (Deno.env.get("TG_RELAIS") ?? "").trim().toLowerCase();
const RELAIS = MODE === "groupe" || MODE === "test" ? MODE : "";
// où publier : le groupe de signalement, ou le premier groupe de test pour essayer
const CIBLE = RELAIS === "groupe" ? GROUPE : RELAIS === "test" ? (TESTS.split(/[\s,;]+/).find(Boolean) ?? "") : "";

const ready = TOKEN ? deriveSecrets(TOKEN, Deno.env.get("VIGIE_SALT") ?? "") : Promise.resolve(null);
const botP = ready.then((s) => s && createBot({
  C, stops: STOPS, lignes: LIGNES, chatId: GROUPE, testIds: TESTS, salt: s.salt, site: Deno.env.get("VIGIE_SITE") ?? "",
  botId: TOKEN.split(":")[0], relais: CIBLE ? RELAIS : "",
}));

// ---------------------------------------------------------------- relais des signalements de l'app
const msgErr = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 200);
// Tables du relais, et déclencheur : à chaque signalement de l'app, un appel à la fonction (pg_net, sans attendre). Il
// ne bloque jamais le signalement : en cas d'erreur, il ne fait rien. Exporté pour tools/test_relais.ts.
export const RELAIS_SQL = {
  tables: [
    `create table if not exists vigie_private.relais (
       signalement bigint primary key,            -- signalement de l'app (public.signalements.id)
       at          timestamptz not null,          -- heure du signalement
       stop_id     text not null,
       kind        text not null,                 -- controle ou perturbation
       etat        text not null,                 -- en_cours, envoye, ignore, erreur
       raison      text,
       chat        text,
       message_id  bigint,                        -- message publié dans le groupe
       fin         boolean not null default false -- plus utilisé (un « plus là » ne touche plus au groupe)
     )`,
    "create index if not exists relais_at on vigie_private.relais (at)",
    // appareil de chaque signalement de l'app (journal anti-spam, aussi créé par supabase/schema.sql) : plafond par appareil
    "alter table vigie_private.appareils add column if not exists signalement bigint",
    `create table if not exists vigie_private.relais_config (
       id  int primary key default 1 check (id = 1),
       url text not null,
       cle text not null
     )`,
  ],
  fonction: `create or replace function vigie_private.relayer() returns trigger
    language plpgsql security definer set search_path = '' as $f$
    declare c record;
    begin
      select url, cle into c from vigie_private.relais_config where id = 1;
      if c.url is not null then
        perform net.http_post(url := c.url, body := jsonb_build_object('relais', new.id),
          headers := jsonb_build_object('Content-Type', 'application/json', 'x-vigie-relais', c.cle),
          timeout_milliseconds := 10000);
      end if;
      return null;
    exception when others then
      return null;   -- le signalement est déjà enregistré : un relais en panne ne le bloque jamais
    end $f$`,
  declencheur: "create trigger vigie_relais after insert on public.signalements for each row " +
    "when (new.src = 'app') execute function vigie_private.relayer()",
  present: "select 1 from pg_trigger where tgname = 'vigie_relais' and tgrelid = 'public.signalements'::regclass",
};

let relaisPret: Promise<string> | null = null;
let relaisEchec = 0;
// Pose (TG_RELAIS) ou retire le déclencheur, une fois par démarrage. Ne lève jamais : renvoie ce qui a été fait.
// Base injoignable : nouvel essai 5 minutes plus tard (pas de délai ajouté à chaque message entre-temps).
export function preparerRelais(): Promise<string> {
  if (!DB) return Promise.resolve("pas de base");
  if (!relaisPret && Date.now() - relaisEchec < 5 * 60000) return Promise.resolve("relais : base injoignable, nouvel essai bientôt");
  if (!relaisPret) {
    relaisPret = (async () => {
      const secrets = await ready;
      return await avecBase(async (s) => await s.begin(async (t: typeof s) => {
        await t`select pg_advisory_xact_lock(hashtext('vigie-relais'))`;
        const present = (await t.unsafe(RELAIS_SQL.present)).length > 0;
        if (!CIBLE || !secrets) {
          if (present) await t.unsafe("drop trigger vigie_relais on public.signalements");
          return present ? "relais désactivé : déclencheur retiré" : "relais désactivé";
        }
        for (const q of RELAIS_SQL.tables) await t.unsafe(q);
        await t`insert into vigie_private.relais_config (id, url, cle) values (1, ${API + "/functions/v1/telegram"}, ${secrets.relais})
                on conflict (id) do update set url = excluded.url, cle = excluded.cle`;
        await t.unsafe(RELAIS_SQL.fonction);
        await t.unsafe("revoke all on function vigie_private.relayer() from public");
        try {
          await t.savepoint((sp: typeof s) => sp.unsafe("create extension if not exists pg_net with schema extensions"));
        } catch (e) {
          if (present) await t.unsafe("drop trigger vigie_relais on public.signalements");
          return "relais impossible : extension pg_net indisponible (" + msgErr(e) + ")";
        }
        if (!present) await t.unsafe(RELAIS_SQL.declencheur);
        return `relais actif vers le ${RELAIS === "test" ? "groupe de test" : "groupe de signalement"}`;
      }));
    })().catch((e) => {
      relaisPret = null;
      relaisEchec = Date.now();
      return "relais : préparation impossible (" + msgErr(e) + ")";
    });
  }
  return relaisPret;
}

// deno-lint-ignore no-explicit-any
type Envoi = (method: string, params: Record<string, unknown>) => Promise<any>;
const telegram: Envoi = async (method, params) => {
  try {
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(params),
    });
    return await r.json();
  } catch (e) {
    return { ok: false, description: "réseau : " + msgErr(e) };
  }
};

// Publie les contrôles et perturbations de l'app en attente (10 minutes au plus, 10 par appel) ; les « plus là » ne
// sont même pas lus (rien dans le groupe). Chacun est d'abord réservé dans vigie_private.relais : deux appels qui se
// croisent ne le publient jamais deux fois. Renvoie le journal, sans texte.
export async function relayer(envoyer: Envoi = telegram, cible: string = CIBLE): Promise<string[]> {
  const bot = await botP;
  if (!bot || !cible || !DB) return ["relais désactivé"];
  const log: string[] = [];
  await avecBase(async (s) => {
    await s`delete from vigie_private.relais where at < now() - interval '2 days'`;
    // avec l'appareil de chaque signalement (journal anti-spam privé), pour le plafond par appareil
    const attente = await s`select g.id, g.kind, g.sub, g.of_kind, g.stop_id, g.line, g.direction, g.src, g.at, a.device
      from public.signalements g left join vigie_private.appareils a on a.signalement = g.id
      where g.src = 'app' and g.kind in ('controle', 'perturbation') and g.at > now() - interval '10 minutes'
        and not exists (select 1 from vigie_private.relais r where r.signalement = g.id)
      order by g.at, g.id limit 10`;
    // messages publiés dans le groupe cible : un seul par arrêt et par type en 15 minutes, et plafonds du relais
    // deno-lint-ignore no-explicit-any
    const sent = (await s`select r.signalement, r.stop_id, r.kind, r.message_id, r.at, a.device from vigie_private.relais r
      left join vigie_private.appareils a on a.signalement = r.signalement
      where r.etat = 'envoye' and r.message_id is not null and r.chat = ${String(cible)}
        and r.at > now() - interval '1 hour'`).map((m: any) =>
      ({ signalement: Number(m.signalement), stop_id: m.stop_id, kind: m.kind, message_id: Number(m.message_id),
        at: new Date(m.at).toISOString(), device: m.device ?? null }));
    for (const g of attente) {
      const r = { ...g, id: Number(g.id), at: new Date(g.at).toISOString() };
      const kind = r.kind;
      const pris = await s`insert into vigie_private.relais (signalement, at, stop_id, kind, etat)
        values (${r.id}, ${r.at}, ${r.stop_id}, ${kind}, 'en_cours') on conflict do nothing returning signalement`;
      if (!pris.length) continue;                                  // un autre appel s'en occupe
      const d = bot.decideRelais(r, sent, Date.now());
      if (d.action === "ignorer") {
        await s`update vigie_private.relais set etat = 'ignore', raison = ${d.raison} where signalement = ${r.id}`;
        log.push(`${r.id} ${kind} · ${r.stop_id} : pas publié (${d.raison})`);
        continue;
      }
      const params: Record<string, unknown> = { chat_id: cible, text: d.text, link_preview_options: { is_disabled: true } };
      if (d.entities?.length) params.entities = d.entities;   // « Vigie Lausanne » en lien vers l'app
      const res = await envoyer("sendMessage", params);
      if (!res?.ok) {
        const code = Number(res?.error_code) || 0;
        if (!code || code === 429 || code >= 500) {                // passager : repris au prochain signalement de l'app
          await s`delete from vigie_private.relais where signalement = ${r.id}`;
          log.push(`${r.id} : Telegram indisponible (${code || "réseau"}), repris plus tard`);
          break;
        }
        const why = `${code} ${res?.description ?? ""}`.trim().slice(0, 200);
        await s`update vigie_private.relais set etat = 'erreur', raison = ${why} where signalement = ${r.id}`;
        log.push(`${r.id} : refusé par Telegram (${why})`);
        continue;
      }
      const mid = Number(res.result?.message_id) || null;
      await s`update vigie_private.relais set etat = 'envoye', chat = ${String(cible)}, message_id = ${mid} where signalement = ${r.id}`;
      sent.push({ signalement: r.id, stop_id: r.stop_id, kind, message_id: mid ?? 0, at: r.at, device: r.device ?? null });
      log.push(`${r.id} ${kind} · ${r.stop_id} : publié`);
    }
  });
  return log;
}

function same(a: string, b: string): boolean {               // comparaison à temps constant
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// Enregistre les signalements. true : fait, ou erreur définitive (inutile de réessayer) ; false : Telegram réessaiera.
// deno-lint-ignore no-explicit-any
async function save(rows: any[], merge: boolean): Promise<boolean> {
  const headers: Record<string, string> = {
    apikey: KEY, "Content-Type": "application/json",
    Prefer: `resolution=${merge ? "merge" : "ignore"}-duplicates,return=minimal`,
  };
  if (KEY.startsWith("eyJ")) headers.Authorization = `Bearer ${KEY}`;   // ancienne clé (JWT)
  const url = `${API}/rest/v1/signalements?on_conflict=src,ext_id`;
  let res = await fetch(url, { method: "POST", headers, body: JSON.stringify(rows) });
  let txt = res.ok ? "" : await res.text();
  if (!res.ok && /direction|'seq'|PGRST204/.test(txt)) {      // base pas encore mise à jour (schema.sql) : sans le sens
    console.warn("base sans colonne direction : relance supabase/schema.sql");
    const slim = rows.map(({ direction: _d, seq: _s, ...r }) => r);
    res = await fetch(url, { method: "POST", headers, body: JSON.stringify(slim) });
    txt = res.ok ? "" : await res.text();
  }
  if (res.ok) return true;
  console.error(`Supabase ${res.status} : ${txt.slice(0, 300)}`);
  return res.status < 500;
}

// déclencheur du relais posé ou retiré selon TG_RELAIS (une fois par démarrage ; 4 s d'attente au plus, une erreur ne
// bloque rien) ; l'état est écrit une fois dans le journal
let relaisAnnonce = false;
async function etatRelais(): Promise<string> {
  let minuterie: ReturnType<typeof setTimeout> | undefined;
  const etat = await Promise.race([preparerRelais(),
    new Promise<string>((ok) => { minuterie = setTimeout(() => ok("relais : préparation en cours"), 4000); })]);
  clearTimeout(minuterie);
  if (!relaisAnnonce && !etat.endsWith("en cours")) { relaisAnnonce = true; console.log(etat); }
  return etat;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") {                                 // état, lu par tools/bot_telegram.py après déploiement
    const pret = TOKEN && KEY && API ? await etatRelais() : "";
    return new Response("Vigie : bot Telegram en ligne\n" + (pret ? pret + "\n" : ""));
  }
  const [secrets, bot] = await Promise.all([ready, botP]);
  if (!secrets || !bot || !KEY || !API) return new Response("bot non configuré", { status: 503 });
  await etatRelais();
  // nouveau signalement de l'app (déclencheur de la base) : publier ce qui attend
  const cle = req.headers.get("x-vigie-relais");
  if (cle !== null) {
    if (!same(cle, secrets.relais)) return new Response("interdit", { status: 401 });
    try {
      for (const line of await relayer()) console.log("relais : " + line);
      return new Response(null, { status: 200 });
    } catch (e) {
      console.error("relais : " + msgErr(e));
      return new Response("erreur", { status: 500 });
    }
  }
  if (!same(req.headers.get("x-telegram-bot-api-secret-token") ?? "", secrets.webhook)) return new Response("interdit", { status: 401 });
  let update;
  try { update = await req.json(); } catch { return new Response("requête invalide", { status: 400 }); }
  const out = await bot.handle(update, { memoire });
  if (out.rows.length && !(await save(out.rows, out.merge))) {
    for (const line of out.log) console.log(line);
    return new Response("réessayer", { status: 503 });
  }
  if (out.commit) await out.commit();                          // contexte pour le message suivant de la même personne
  for (const line of out.log) console.log(line);
  return out.reply ? Response.json(out.reply) : new Response(null, { status: 200 });
});
