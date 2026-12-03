// Relais des signalements de l'app vers le groupe Telegram (supabase/functions/telegram/index.ts) sur un vrai
// PostgreSQL : préparation (tables, fonction du déclencheur ; pg_net n'existe pas ici : une fausse net.http_post note
// les appels), seul un signalement de l'app déclenche un appel, publication, regroupement, « plus là » (rien dans le groupe),
// réservation (jamais deux fois), erreurs de Telegram, signalements trop anciens. Lancé par la CI après
// supabase/test_schema.py et node tools/bot_bundle.mjs :
//   SUPABASE_DB_URL=postgres://postgres:postgres@localhost:5432/postgres \
//     npx deno@2.9.6 run --allow-env --allow-net --allow-read --node-modules-dir=none tools/test_relais.ts
import postgres from "npm:postgres@3.4.9";

const DB = Deno.env.get("SUPABASE_DB_URL") ?? "";
if (!DB) {
  console.error("SUPABASE_DB_URL manquant");
  Deno.exit(2);
}
Deno.env.set("TELEGRAM_BOT_TOKEN", "123456789:AA-jeton-de-test");
Deno.env.set("TG_RELAIS", "test");
Deno.env.set("TG_TEST_CHAT_ID", "-100777");
Deno.env.set("SUPABASE_URL", "https://exemple.supabase.co");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "cle-de-test");
// la fonction démarre son serveur à l'import : pas ici
// deno-lint-ignore no-explicit-any
(Deno as any).serve = () => ({ finished: Promise.resolve(), shutdown: async () => {} });

const admin = postgres(DB, { max: 1, onnotice: () => {} });
let ok = 0, bad = 0;
const check = (cond: boolean, m: string) => {
  if (cond) ok++;
  else bad++;
  console.log((cond ? "✓ " : "✗ ") + m);
};

// état de départ, et fausse extension pg_net
await admin.unsafe("drop trigger if exists vigie_relais on public.signalements");
await admin.unsafe("drop table if exists vigie_private.relais, vigie_private.relais_config");
await admin.unsafe("delete from public.signalements");
await admin.unsafe("delete from vigie_private.appareils");
await admin.unsafe("create schema if not exists net");
await admin.unsafe("create table if not exists net.appels (id serial primary key, url text, body jsonb, headers jsonb)");
await admin.unsafe("truncate net.appels");
await admin.unsafe(`create or replace function net.http_post(url text, body jsonb default '{}', params jsonb default '{}',
  headers jsonb default '{}', timeout_milliseconds int default 5000) returns bigint language sql as
  $$ insert into net.appels (url, body, headers) values (url, body, headers) returning id::bigint $$`);

const mod = await import("../supabase/functions/telegram/index.ts");
const etat = await mod.preparerRelais();
check(/pg_net indisponible/.test(etat), "préparation sans l'extension pg_net : relais impossible, dit clairement (" + etat + ")");
const conf = await admin`select url, cle from vigie_private.relais_config`;
check(conf.length === 1 && conf[0].url === "https://exemple.supabase.co/functions/v1/telegram" && /^[0-9a-f]{48}$/.test(conf[0].cle),
  "réglages du déclencheur : adresse de la fonction et clé tirée du jeton");
check((await admin.unsafe(mod.RELAIS_SQL.present)).length === 0, "sans pg_net : pas de déclencheur");
await admin.unsafe(mod.RELAIS_SQL.declencheur);                      // ce que fait la préparation avec pg_net

// le déclencheur : un appel par signalement de l'app, aucun pour Telegram
let dev = 0;
const device = () => (++dev).toString(16).padStart(16, "0");
const signaler = async (kind: string, stop: string, o: { line?: string; dir?: string; seq?: number; of?: string } = {}) =>
  Number((await admin`select public.signaler(${kind}, ${stop}, ${device()}, ${o.line ?? null}, null, ${o.of ?? null},
    ${o.dir ?? null}, ${o.seq ?? null}) as id`)[0].id);
const id1 = await signaler("controle", "flon", { line: "M2", dir: "croisettes", seq: 4 });
await admin`insert into public.signalements (kind, stop_id, line, src, ext_id) values ('controle', 'riponne', 'M2', 'telegram', 'tg-1')`;
const appels = await admin`select url, body, headers from net.appels order by id`;
check(appels.length === 1 && Number(appels[0].body.relais) === id1 && appels[0].headers["x-vigie-relais"] === conf[0].cle &&
  appels[0].url === conf[0].url, "nouveau signalement de l'app : un appel signé à la fonction ; signalement Telegram : aucun");

// publication
// deno-lint-ignore no-explicit-any
const envois: any[] = [];
let prochain = 1000;
// deno-lint-ignore no-explicit-any
const telegram = async (method: string, params: any) => {
  envois.push({ method, ...params });
  return { ok: true, result: method === "sendMessage" ? { message_id: ++prochain } : true };
};
const log1 = await mod.relayer(telegram, "-100777");
check(envois.length === 1 && envois[0].method === "sendMessage" && envois[0].chat_id === "-100777" &&
  envois[0].text.startsWith("🚨 Contrôle à Lausanne-Flon, ligne M2, direction Croisettes") && /app Vigie/.test(envois[0].text),
  "signalement de l'app publié dans le groupe : " + JSON.stringify(envois[0]?.text));
check(envois[0].entities?.length === 1 && envois[0].entities[0].type === "text_link" && envois[0].entities[0].url === "https://vigie-lausanne.ch" &&
  envois[0].text.slice(envois[0].entities[0].offset, envois[0].entities[0].offset + envois[0].entities[0].length) === "Vigie Lausanne" &&
  envois[0].link_preview_options?.is_disabled === true, "« Vigie Lausanne » en lien vers l'app, sans aperçu : " + JSON.stringify(envois[0]?.entities));
check(!envois.some((e) => /Riponne/.test(e.text)), "signalement venu de Telegram : jamais publié");
check(log1.every((l) => !/Lausanne-Flon|Contrôle/.test(l)), "journal sans le texte du message");
const r1 = await admin`select etat, message_id, chat, kind, stop_id from vigie_private.relais where signalement = ${id1}`;
check(r1.length === 1 && r1[0].etat === "envoye" && Number(r1[0].message_id) === 1001 && r1[0].chat === "-100777",
  "relais noté : signalement → message publié");
await mod.relayer(telegram, "-100777");
check(envois.length === 1, "deuxième appel : rien de plus (déjà publié)");

// regroupement : même arrêt, même type, quelques minutes après
const id2 = await signaler("controle", "flon");
await mod.relayer(telegram, "-100777");
const r2 = await admin`select etat, raison from vigie_private.relais where signalement = ${id2}`;
check(envois.length === 1 && r2[0]?.etat === "ignore" && /15 minutes/.test(r2[0]?.raison), "même arrêt peu après : regroupé, pas republié");

// « plus là » dans l'app : rien dans le groupe, ni message ni suppression (le relais ne le lit même pas)
const id3 = await signaler("fin", "flon", { of: "controle" });
const log3 = await mod.relayer(telegram, "-100777");
check(envois.length === 1 && log3.length === 0 && (await admin`select 1 from vigie_private.relais where signalement = ${id3}`).length === 0,
  "« plus là » : rien dans le groupe, ni message ni suppression (" + log3.join(" ; ") + ")");
const id3b = await signaler("controle", "flon");
await mod.relayer(telegram, "-100777");
check(envois.length === 1 && (await admin`select etat from vigie_private.relais where signalement = ${id3b}`)[0]?.etat === "ignore",
  "contrôle revu à Flon après le « plus là », dans les 15 minutes : le message déjà publié suffit");
const id3c = await signaler("controle", "flon");
await mod.relayer(telegram, "-100888");
check(envois.length === 2 && envois[1].chat_id === "-100888" &&
  (await admin`select etat from vigie_private.relais where signalement = ${id3c}`)[0]?.etat === "envoye",
  "autre groupe cible (passage du groupe de test au vrai groupe) : les messages de l'ancien groupe ne comptent pas");

// deux appels qui se croisent : un seul envoi
const id4 = await signaler("perturbation", "chauderon", { line: "9" });
await Promise.all([mod.relayer(telegram, "-100777"), mod.relayer(telegram, "-100777")]);
check(envois.filter((e) => /Chauderon/.test(e.text)).length === 1, "deux appels en même temps : publié une seule fois");
check((await admin`select etat from vigie_private.relais where signalement = ${id4}`)[0]?.etat === "envoye", "perturbation publiée");

// Telegram indisponible : repris au signalement suivant ; refus définitif : noté
const id5 = await signaler("controle", "bessieres");
await mod.relayer(async () => ({ ok: false, error_code: 429, parameters: { retry_after: 3 } }), "-100777");
check((await admin`select 1 from vigie_private.relais where signalement = ${id5}`).length === 0, "Telegram saturé (429) : rien de noté, repris plus tard");
await mod.relayer(telegram, "-100777");
check(envois.some((e) => /Bessières/.test(e.text)), "repris au passage suivant : publié");
const id6 = await signaler("controle", "riponne");
await mod.relayer(async () => ({ ok: false, error_code: 403, description: "Forbidden: bot was kicked from the supergroup chat" }), "-100777");
const r6 = await admin`select etat, raison from vigie_private.relais where signalement = ${id6}`;
check(r6[0]?.etat === "erreur" && /kicked/.test(r6[0]?.raison), "bot retiré du groupe (403) : erreur notée, pas de nouvel essai");

// plafonds du relais : 2 messages en 15 minutes pour un même appareil, 10 en 30 minutes dans le groupe
const signalerDe = async (stop: string, dv: string) => Number((await admin`select public.signaler('controle', ${stop}, ${dv}) as id`)[0].id);
const vieillir = (dv: string) => admin`update vigie_private.appareils set at = at - interval '2 minutes' where device = ${dv}`;
const meme = "dddd000000000001";
const p1 = await signalerDe("ours", meme);
await vieillir(meme);
const p2 = await signalerDe("tunnel", meme);
await vieillir(meme);
const p3 = await signalerDe("belair", meme);
await mod.relayer(telegram, "-100777");
const etatDe = async (id: number) => (await admin`select etat, raison from vigie_private.relais where signalement = ${id}`)[0] ?? {};
const [e1, e2, e3] = [await etatDe(p1), await etatDe(p2), await etatDe(p3)];
check(e1.etat === "envoye" && e2.etat === "envoye" && e3.etat === "ignore" && /par appareil/.test(e3.raison),
  "même appareil, 3 contrôles en 15 minutes à 3 arrêts : 2 messages dans le groupe, le 3e reste sur la carte (" + e3.raison + ")");
const deja = Number((await admin`select count(*) as n from vigie_private.relais where etat = 'envoye' and chat = '-100777'
  and at > now() - interval '30 minutes'`)[0].n);
await admin`insert into vigie_private.relais (signalement, at, stop_id, kind, etat, chat, message_id)
  select -100 - g, now(), 'x' || g, 'controle', 'envoye', '-100777', 9000 + g from generate_series(1, ${Math.max(0, 10 - deja)}) g`;
const p4 = await signalerDe("sallaz", "eeee000000000001");
const nEnvois = envois.length;
await mod.relayer(telegram, "-100777");
const e4 = await etatDe(p4);
check(envois.length === nEnvois && e4.etat === "ignore" && /plafond du groupe/.test(e4.raison),
  "10 messages du bot en 30 minutes : le suivant n'est pas publié (" + e4.raison + ")");
await admin`delete from vigie_private.relais where signalement <= -101`;

await admin`insert into public.signalements (kind, stop_id, src, at) values ('controle', 'ours', 'app', now() - interval '11 minutes')`;
const avant = envois.length;
await mod.relayer(telegram, "-100777");
check(envois.length === avant, "signalement de l'app de plus de 10 minutes : pas publié");

// ménage et relais désactivé
await admin`insert into vigie_private.relais (signalement, at, stop_id, kind, etat) values (-1, now() - interval '3 days', 'x', 'controle', 'envoye')`;
await mod.relayer(telegram, "-100777");
check((await admin`select 1 from vigie_private.relais where signalement = -1`).length === 0, "relais de plus de 2 jours : effacés");
check((await mod.relayer(telegram, "")).join() === "relais désactivé", "sans groupe cible : rien n'est publié");
const cols = (await admin`select column_name from information_schema.columns where table_schema = 'vigie_private' and table_name = 'relais'
  order by column_name`).map((c) => c.column_name).join();
check(cols === "at,chat,etat,fin,kind,message_id,raison,signalement,stop_id", "table du relais : ni texte, ni appareil, ni auteur (" + cols + ")");

await admin.unsafe("drop trigger if exists vigie_relais on public.signalements");
await admin.unsafe("drop schema net cascade");
await admin.end();
console.log(bad ? `relais : ${bad} échec(s), ${ok} OK` : `relais : ${ok} tests OK`);
Deno.exit(bad ? 1 : 0);
