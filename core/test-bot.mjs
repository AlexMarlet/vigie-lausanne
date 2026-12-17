// node core/test-bot.mjs — vérifie la logique du bot Telegram (supabase/functions/telegram/bot.mjs)
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { createBot, deriveSecrets } from "../supabase/functions/telegram/bot.mjs";

const require = createRequire(import.meta.url);
const C = require("./vigie-core.js");
const stops = require("../collector/stops.json");
const lignes = require("../collector/lignes.json");

let ok = 0, bad = 0;
const assert = (cond, m) => { if (cond) ok++; else { bad++; console.log("✗", m); } };

const GROUP = -1001234567890;
const bot = createBot({ C, stops, lignes, chatId: String(GROUP), salt: "sel-de-test", site: "https://vigie-lausanne.ch" });
const t0 = Math.floor(Date.UTC(2026, 9, 27, 10, 0, 0) / 1000);
let mid = 100;
const msg = (text, o = {}) => Object.assign({ message_id: ++mid, date: t0, chat: { id: GROUP, type: "supergroup", title: "Contrôleurs Lausanne" },
  from: { id: 42, is_bot: false, first_name: "A" }, text }, o);
const up = (m, edited) => (edited ? { update_id: mid, edited_message: m } : { update_id: mid, message: m });

// ---- message du groupe
const m1 = msg("Contrôleurs à Flon M2 direction Croisettes");
const r1 = await bot.handle(up(m1));
const row = r1.rows[0];
assert(r1.rows.length === 1 && row.kind === "controle" && row.stop_id === "flon" && row.line === "M2", "message du groupe : contrôle à Flon, M2");
assert(row.direction === "croisettes" && row.seq === lignes.find((l) => l.id === "M2").dirs.find((d) => d.id === "croisettes").stops.indexOf("flon"),
  "sens et rang déduits de « direction Croisettes »");
assert(row.src === "telegram" && /^[0-9a-f]{24}$/.test(row.ext_id) && /^[0-9a-f]{32}$/.test(row.voter) && row.at === new Date(t0 * 1000).toISOString(),
  "source, empreintes et heure du message");
assert(!JSON.stringify(r1).includes("Contrôleurs à Flon") && Object.values(row).every((x) => x !== 42 && x !== "42") &&
  Object.keys(row).sort().join() === "at,direction,ext_id,kind,line,of_kind,seq,src,stop_id,sub,voter", "ni le texte ni l'auteur ne sont enregistrés ou journalisés");
assert(r1.reply === null && !r1.merge, "rien n'est posté dans le groupe");

// ---- une voix par personne, par arrêt et par jour
const v = async (text, from, date) => (await bot.handle(up(msg(text, { from, date: date || t0 })))).rows[0].voter;
const A = { id: 42, is_bot: false }, B = { id: 43, is_bot: false };
assert((await v("controle flon", A)) === row.voter, "même personne, même arrêt, même jour : même voix");
assert((await v("controle flon", B)) !== row.voter, "autre personne : autre voix");
assert((await v("controle chauderon", A)) !== row.voter, "même personne, autre arrêt : autre voix");
assert((await v("controle flon", A, t0 + 86400)) !== row.voter, "même personne, le lendemain : autre voix");
const again = await bot.handle(up(m1));
assert(again.rows[0].ext_id === row.ext_id, "même message reçu deux fois : même empreinte (pas de doublon en base)");

// ---- réponses à un signalement
const reply = async (text, to) => (await bot.handle(up(msg(text, { reply_to_message: to })))).rows;
const gone = await reply("Ils sont partis 👍", m1);
assert(gone.length === 1 && gone[0].kind === "fin" && gone[0].of_kind === "controle" && gone[0].stop_id === "flon", "« partis » en réponse : fin du contrôle à Flon");
const stillThere = await reply("toujours là", m1);
assert(stillThere.length === 1 && stillThere[0].kind === "controle" && stillThere[0].stop_id === "flon" && stillThere[0].line === "M2", "« toujours là » en réponse : confirmation à Flon");
for (const t of ["merci !", "ok", "c'est bon merci", "toujours là ?", "pas encore partis", "lol"]) {
  assert((await reply(t, m1)).length === 0, `« ${t} » en réponse : rien`);
}
const panne = msg("Panne ligne 9 à Chauderon");
assert((await bot.handle(up(panne))).rows[0].kind === "perturbation", "perturbation");
const back = await reply("c'est rétabli", panne);
assert(back.length === 1 && back[0].kind === "fin" && back[0].of_kind === "perturbation" && back[0].stop_id === "chauderon", "« rétabli » en réponse à une panne : fin de perturbation");
assert((await reply("partis", panne)).length === 0, "« partis » en réponse à une panne : rien");
assert((await reply("partis", msg("quelqu'un a vu des contrôleurs ?"))).length === 0, "réponse à un message sans arrêt : rien");

// ---- cas particuliers du groupe
const edit = await bot.handle(up(msg("controleurs a Bessieres"), true));
assert(edit.rows.length === 1 && edit.merge, "message modifié : mise à jour du signalement");
assert((await bot.handle(up(msg("salut tout le monde")))).rows.length === 0, "message sans arrêt : rien");
const TPL = (stop, dir, lines) => `👋 A l'arrêt\n\n🚏 ${stop}\n➡️ ${dir}\n🚌 ${lines}\n📝 \n\nArrêt, Direction, Lignes concernées, Remarques`;
const anonBot = { id: 7, is_bot: true, first_name: "Signalement anonyme" };
const tb = await bot.handle(up(msg(TPL("EPFL", "Renens", "👋 à l'arrêt"), { from: anonBot })));
assert(tb.rows.length === 1 && tb.rows[0].stop_id === "epfl" && tb.rows[0].line === "M1" && tb.rows[0].direction === "renens" && tb.rows[0].voter === null,
  "message du bot de signalement anonyme : EPFL, M1 direction Renens (sans voix personnelle)");
const tl = (await bot.handle(up(msg(TPL("Chauderon", "Bel-Air", "9"), { from: anonBot })))).rows[0];
assert(tl.stop_id === "chauderon" && tl.line === "9" && tl.direction, "modèle avec ligne : 🚌 9");
const tl2 = (await bot.handle(up(msg(TPL("Ours", "Chailly", "6, 7 et M2"), { from: anonBot })))).rows[0];
assert(tl2.line === "7" && tl2.direction === "val-vert", "modèle avec plusieurs lignes : le sens choisit");
assert((await bot.handle(up(msg("controle Flon", { from: anonBot, reply_to_message: msg("x") })))).rows.length === 0, "réponse d'un bot à un message : ignorée");
const anon = await bot.handle(up(msg("controle Flon", { from: { id: 1087968824, is_bot: true }, sender_chat: { id: GROUP, type: "supergroup" } })));
assert(anon.rows.length === 1 && anon.rows[0].voter === null, "admin anonyme : pris en compte, sans voix personnelle");
assert((await bot.handle(up(msg(null, { caption: "contrôleurs à Chauderon", photo: [{}] })))).rows[0]?.stop_id === "chauderon", "photo avec légende");

// ---- autres groupes : le bot en sort
const other = await bot.handle(up(msg("controle Flon", { chat: { id: -100999, type: "supergroup", title: "autre" } })));
assert(other.rows.length === 0 && other.reply && other.reply.method === "leaveChat" && other.reply.chat_id === -100999, "message d'un autre groupe : le bot en sort");
const added = await bot.handle({ update_id: 1, my_chat_member: { chat: { id: -100999, type: "supergroup", title: "autre" }, new_chat_member: { status: "member" } } });
assert(added.reply && added.reply.method === "leaveChat", "ajouté à un autre groupe : le bot en sort");
const ours = await bot.handle({ update_id: 1, my_chat_member: { chat: { id: GROUP, type: "supergroup", title: "x" }, new_chat_member: { status: "administrator" } } });
assert(ours.reply === null && ours.log.length === 1, "ajouté au groupe configuré : il reste");

// ---- installation (pas encore de TG_CHAT_ID) : rien n'est enregistré, l'identifiant du groupe est noté
const setup = createBot({ C, stops, lignes, chatId: "", salt: "s" });
const s1 = await setup.handle(up(msg("controle Flon")));
assert(s1.rows.length === 0 && s1.reply === null && s1.log[0].includes(String(GROUP)), "installation : identifiant du groupe noté, rien d'enregistré");

// ---- groupe de test (ex. « devgroup3 ») : le bot répond ce qu'il comprend, rien n'est enregistré
const TEST = -100777;
const inTest = (text, o = {}) => up(msg(text, Object.assign({ chat: { id: TEST, type: "supergroup", title: "devgroup3" } }, o)));
for (const [label, b] of [["avant l'installation", createBot({ C, stops, lignes, chatId: "", testIds: String(TEST), salt: "s" })],
                          ["avec le groupe de signalement", createBot({ C, stops, lignes, chatId: String(GROUP), testIds: `${TEST}, -100888`, salt: "s" })]]) {
  const t1 = await b.handle(inTest("Contrôleurs à Flon M2 direction Croisettes"));
  assert(t1.rows.length === 0 && t1.reply && t1.reply.method === "sendMessage" && t1.reply.chat_id === TEST &&
    /Compris : contrôle à Lausanne-Flon, ligne M2, direction Croisettes/.test(t1.reply.text) && /rien n'est enregistré/.test(t1.reply.text) &&
    t1.reply.reply_parameters.message_id === mid, `groupe de test (${label}) : réponse au message, rien d'enregistré`);
  const t2 = await b.handle(inTest("salut, on teste le bot"));
  assert(t2.reply === null && t2.rows.length === 0, `groupe de test (${label}) : bavardage, pas de réponse`);
  const t3 = await b.handle(inTest("contrôleurs dans le bus"));
  assert(t3.reply && /ne trouve pas d'arrêt/.test(t3.reply.text), `groupe de test (${label}) : signalement sans arrêt reconnu, le bot le dit`);
  const t4 = await b.handle(inTest("partis", { reply_to_message: msg("controle a Chauderon") }));
  assert(t4.reply && /fin de contrôle .* Chauderon/.test(t4.reply.text), `groupe de test (${label}) : réponse « partis » comprise`);
  const t5 = await b.handle(inTest("/start@VigieLausanneBot"));
  assert(t5.reply && /Groupe de test/.test(t5.reply.text), `groupe de test (${label}) : /start`);
  const viaBot = await b.handle(inTest(TPL("EPFL", "Renens", "👋 à l'arrêt"), { from: { id: 9, is_bot: true } }));
  assert(viaBot.reply && /EPFL, ligne M1, direction Renens-Gare/.test(viaBot.reply.text), `groupe de test (${label}) : message du bot anonyme compris`);
  assert((await b.handle(inTest("salut", { from: { id: 9, is_bot: true } }))).reply === null &&
    (await b.handle(inTest("controle Flon", { from: { id: 9, is_bot: true }, reply_to_message: msg("x") }))).reply === null,
    `groupe de test (${label}) : pas de conversation avec les autres bots`);
  const t6 = await b.handle({ update_id: 1, my_chat_member: { chat: { id: TEST, type: "supergroup", title: "devgroup3" }, new_chat_member: { status: "member" } } });
  assert(t6.reply === null, `groupe de test (${label}) : le bot y reste`);
}
const both = createBot({ C, stops, lignes, chatId: String(GROUP), testIds: `${TEST},${GROUP}`, salt: "s" });
const b1 = await both.handle(up(msg("Contrôleurs à Flon M2 direction Croisettes")));
assert(b1.reply === null && b1.rows.length === 1, "groupe de signalement mis par erreur dans les groupes de test : le bot y reste muet et enregistre");
const pre = createBot({ C, stops, lignes, chatId: "", testIds: String(TEST), salt: "s" });
const main = await pre.handle(up(msg("controle Flon")));
assert(main.rows.length === 0 && main.reply === null && main.log[0].includes(String(GROUP)), "groupe de test configuré, signalement pas encore : le bot reste muet ailleurs et note l'identifiant");

// ---- ligne et sens mal écrits (messages réels du groupe)
const priv0 = (text) => ({ update_id: 1, message: { message_id: 1, date: t0, chat: { id: 5, type: "private" }, from: { id: 5, is_bot: false }, text } });
const L = async (text) => (await bot.handle(up(msg(text)))).rows[0];
let r = await L("2 à ours ligne 6 et 7 et m2, côté direction chailly, en attente");
assert(r.stop_id === "ours" && r.line === "7" && r.direction === "val-vert", "plusieurs lignes citées : le sens (Chailly) choisit la ligne 7");
r = await L("Dans le 6 direction Lausanne centre, on est à ours");
assert(r.line === "6" && r.direction === "maladiere", "« direction Lausanne centre » : le sens qui va vers le centre");
r = await L("M2 direction Renens gare depuis EPFL");
assert(r.stop_id === "epfl" && r.line === "M1" && r.direction === "renens", "ligne citée qui ne passe pas à l'arrêt : corrigée par le sens");

// ---- LEB (train Lausanne-Echallens-Bercher, R20 dans l'horaire)
r = await L("Contrôleurs dans le LEB à Union-Prilly direction Echallens");
assert(r.stop_id === "union-prilly" && r.line === "LEB" && r.direction === "echallens", "LEB : gare, ligne et sens (train qui finit à Echallens)");
r = await L("Controle dans le LEB à Chauderon direction Cheseaux");
assert(r.stop_id === "chauderon" && r.line === "LEB" && r.direction === "bercher", "LEB : sens par une gare intermédiaire, le plus fréquent (Bercher)");
r = await L("contrôle à Chauderon direction Echallens");
assert(r.line === "LEB" && r.direction === "echallens", "LEB : seule ligne qui va de Chauderon à Echallens, même sans « LEB »");
r = await L("Contrôle LEB Bel-Air direction Flon");
assert(r.stop_id === "bel-air-leb" && r.direction === "flon", "LEB : « Bel-Air » est la gare du LEB, pas Bel-Air à Lausanne");
r = await L("👋 A l'arrêt\n\n🚏 Union-Prilly\n➡️ Bercher\n🚌 R20\n📝 \n\nArrêt, Direction, Lignes concernées, Remarques");
assert(r.line === "LEB" && r.direction === "bercher", "LEB : modèle du bot anonyme, ligne écrite « R20 »");
r = await L("controle EPFL");
assert(r.line === "M1" && r.direction === null, "arrêt d'une seule ligne : cette ligne");
r = await L("contrôle à Ours ligne 6 et 7");
assert(r.line === null && r.direction === null, "deux lignes possibles sans sens : ligne inconnue");
r = await L("4 bleus à Ours");
assert(r.line === null, "« 4 bleus » n'est pas une ligne");
r = await L("contrôle M1 Malley direction Lausanne");
assert(r.line === "M1" && r.direction === "flon", "« direction Lausanne » : vers le centre");
r = await L("2 contrôleurs à Bel-Air direction ville");
assert(r.direction === null, "déjà au centre : « direction ville » ne donne pas de sens");
r = await L("Bel air montés dans le 7 direction saint François");
assert(r.line === "7" && r.direction === "val-vert", "« direction St-François » sur la 7 (qui n'y passe pas) : le sens qui s'en approche (Val-Vert, par Riponne)");
r = await L("Le 4 à bel air direction ouchy");
assert(r.line === "4" && r.direction === null, "ligne citée qui passe à l'arrêt : gardée, même si une autre ligne va vers Ouchy");
r = await L("A Belmont direction pully val vert");
assert(r.stop_id === "belmont-centre" && r.line === "47" && r.direction === "port", "« A Belmont » : Belmont, Centre ; la 47 vers Pully (Val-Vert)");
r = await L("Ils sont à l'arrêt grande borde direction riponne");
assert(r.stop_id === "grande-borde" && r.line === null, "trois lignes vont de Grande-Borde à Riponne : ligne inconnue");
r = await L("contrôle à Chauderon direction Croisettes");
assert(r.line === null && r.direction === null, "en journée, pas de ligne de nuit pour deviner le sens");
const dm = msg("2 équipes arrêt vieux moulin et grande borde direction le mont sur Lausanne");
const deux = await bot.handle(up(dm));
const [d1, d2] = deux.rows;
assert(deux.rows.length === 2 && d1.stop_id === "vieux-moulin" && d2.stop_id === "grande-borde" && d1.line === "8" && d2.line === "8" &&
  d1.direction === "lemont" && d2.direction === "lemont", "deux arrêts reliés par « et » : un signalement à chacun, ligne 8 vers Le Mont");
assert(d1.ext_id !== d2.ext_id && d1.voter !== d2.voter && d1.at === d2.at, "… chacun son empreinte et sa voix, même heure");
const deuxBis = await bot.handle(up(dm));
assert(deuxBis.rows.map((x) => x.ext_id).join() === deux.rows.map((x) => x.ext_id).join(), "même message reçu deux fois : mêmes empreintes");
const deuxPriv = await bot.handle(priv0("2 équipes arrêt vieux moulin et grande borde direction le mont sur Lausanne"));
assert(/Vieux-Moulin, ligne 8, direction Le Mont, Grand-Mont ; aussi à Grande-Borde, ligne 8/.test(deuxPriv.reply.text), "réponse : les deux arrêts");
const vers = await bot.handle(priv0("Bel air montés dans le 7 direction saint François"));
assert(/ligne 7, direction Pully, Val-Vert \(vers St-François\)/.test(vers.reply.text), "réponse : sens approché, avec l'arrêt visé");
const sens = await bot.handle(priv0("2 à ours ligne 6 et 7 et m2, côté direction chailly"));
assert(/ligne 7, direction Pully, Val-Vert \(par Chailly-Village\)/.test(sens.reply.text), "réponse : terminus et arrêt cité");

// ---- messages privés : explication, ou test sans rien enregistrer
const priv = (text) => ({ update_id: 1, message: { message_id: 1, date: t0, chat: { id: 5, type: "private" }, from: { id: 5, is_bot: false }, text } });
const start = await bot.handle(priv("/start"));
assert(start.reply.method === "sendMessage" && start.reply.chat_id === 5 && start.reply.text.includes("https://vigie-lausanne.ch/confidentialite.html"), "/start : présentation du bot");
const test = await bot.handle(priv("Contrôleurs à Flon M2 direction Croisettes"));
assert(test.rows.length === 0 && /Compris : contrôle à Lausanne-Flon, ligne M2, direction Croisettes/.test(test.reply.text), "test en privé : interprétation, rien d'enregistré");
assert(/ne trouve pas d'arrêt/.test((await bot.handle(priv("bonjour"))).reply.text), "test en privé : message sans arrêt");
assert(/question/.test((await bot.handle(priv("des contrôleurs à Flon ?"))).reply.text), "test en privé : question");

// ---- suites : le message suivant de la même personne complète son signalement (mémoire des suites)
const mem = new Map();
const memoire = { lire: async (k) => (mem.has(k) ? JSON.parse(mem.get(k)) : null), noter: async (k, c) => { mem.set(k, JSON.stringify(c)); } };
const P = { id: 77, is_bot: false, first_name: "P" }, Q = { id: 78, is_bot: false, first_name: "Q" };
let tS = t0;
const say = async (text, o = {}, commit = true) => {
  const out = await bot.handle(up(msg(text, Object.assign({ from: P, date: tS }, o)), o.edited), { memoire });
  if (commit && out.commit) await out.commit();
  return out;
};
const later = (min) => { tS += min * 60; };
const next = () => later(20);                    // nouvelle situation : le contexte d'avant n'est plus frais

const g1 = await say("3 a l'arret Georgette, direction saint François");
const base1 = g1.rows[0];
assert(base1.stop_id === "georgette" && base1.line === null, "suite : à Georgette vers St-François, plusieurs lignes possibles (ligne inconnue)");
later(2);
const g2 = await say("Ils montent dans le 8");
const c2 = g2.rows[0];
assert(g2.merge && g2.rows.length === 1 && c2.ext_id === base1.ext_id && c2.at === base1.at && c2.voter === base1.voter,
  "« Ils montent dans le 8 » : met à jour le signalement d'avant (même empreinte, même heure, même voix)");
assert(c2.stop_id === "georgette" && c2.line === "8" && c2.direction === "lemont", "… qui passe à la ligne 8, direction Le Mont");
later(1);
assert((await say("Ils montent dans le 8")).rows.length === 0, "même précision une 2e fois : rien de neuf");
// mémoire : une entrée par auteur, et une pour le groupe (arrêts signalés, sans auteur : { recents })
const auteurs = () => [...mem.keys()].filter((k) => !("recents" in JSON.parse(mem.get(k))));
const groupe = () => [...mem.keys()].filter((k) => "recents" in JSON.parse(mem.get(k)));
const keys = auteurs();
const ctx = JSON.parse(mem.get(keys[0]));
assert(keys.length === 1 && /^[0-9a-f]{32}$/.test(keys[0]), "mémoire : une empreinte par auteur, pas son identifiant");
assert(Object.keys(ctx).every((k) => ["stop", "kind", "sub", "of", "lines", "cible", "line", "dir", "seq", "at", "ext", "voter"].includes(k)) &&
  !JSON.stringify(ctx).includes("montent") && !Object.values(ctx).some((x) => x === 77 || x === "77"), "mémoire : ni le texte ni l'auteur");
const gm = groupe().map((k) => JSON.parse(mem.get(k)));
assert(groupe().length === 1 && /^[0-9a-f]{32}$/.test(groupe()[0]) && gm[0].recents.length === 1 &&
  gm[0].recents.every((e) => Object.keys(e).sort().join() === "at,dir,kind,line,stop") && gm[0].recents[0].stop === "georgette" &&
  gm[0].recents[0].line === "8", "mémoire du groupe : l'arrêt, la ligne, le sens et l'heure, mis à jour par la suite ; ni auteur ni texte");

next();
await say("3 à Chauderon");
later(1);
let s2 = await say("Sont monté dans le bus 7 direction prilly Marley");
assert(s2.merge && s2.rows[0].stop_id === "chauderon" && s2.rows[0].line === "7" && s2.rows[0].direction === "gare-arena",
  "« montés dans le bus 7 direction prilly Marley » après « 3 à Chauderon » : 7 vers Prilly-Malley");

later(1);
const o3 = await say("3 m2 dir croisettes");
assert(o3.rows.length === 0 && auteurs().length === 1, "juste après « 3 à Chauderon », « m2 dir croisettes » (le M2 n'y passe pas) : " +
  "pas une précision de Chauderon, rien d'enregistré, gardé pour la suite");
later(2);
s2 = await say("A la riponne");
assert(!s2.merge && s2.rows[0].stop_id === "riponne" && s2.rows[0].line === "M2" && s2.rows[0].direction === "croisettes",
  "« A la riponne » ensuite : nouveau signalement avec la ligne et le sens d'avant");

next();
await say("M2 grancy direction ouchy");
later(4);
s2 = await say("Descendu à délices");
assert(s2.rows[0].stop_id === "delices" && s2.rows[0].line === "M2" && s2.rows[0].direction === "ouchy" && !s2.merge,
  "« Descendu à délices » : nouvel arrêt, ligne et sens du message d'avant");

next();
const rec = msg("du monde à recordon direction centre ville (7,8,19)", { from: P, date: tS });
const recRow = (await bot.handle(up(rec), { memoire })).rows[0];
later(1);
const byQ = await say("sont montés dans le 18 direction clochatte", { from: Q, reply_to_message: rec });
assert(byQ.merge && byQ.rows[0].ext_id === recRow.ext_id && byQ.rows[0].voter === recRow.voter && byQ.rows[0].line === "18" &&
  byQ.rows[0].direction === "clochatte", "réponse d'une autre personne avec ligne et sens : complète le signalement auquel elle répond");

next();
const geo = (await say("3 à Georgette")).rows[0];
later(1);
const autre = await say("Ils montent dans le 8", { from: Q });
assert(autre.rows.length === 1 && !autre.merge && autre.rows[0].stop_id === "georgette" && autre.rows[0].line === "8" &&
  autre.rows[0].ext_id !== geo.ext_id && autre.rows[0].voter !== geo.voter && autre.rows[0].at === new Date(tS * 1000).toISOString(),
  "« Ils montent dans le 8 » d'une autre personne (sans réponse) : son propre signalement à Georgette, ligne 8 (celui d'avant ne change pas)");
later(16);
assert((await say("Ils montent dans le 8")).rows.length === 0, "plus de 15 minutes après : ne complète plus");

// ---- tram (ligne 5, Flon – Renens, depuis le 13 décembre 2026) : « le tram » sans numéro, arrêts et sens
next();
const tram = (await say("contrôleurs dans le tram à Sébeillon direction Renens")).rows[0];
assert(tram && tram.stop_id === "halle-de-sebeillon" && tram.line === "5" && tram.direction === "renens",
  "« dans le tram à Sébeillon direction Renens » : Halle de Sébeillon, ligne 5 vers Renens");
next();
const tramC = (await say("contrôle tram à Port-Franc direction centre")).rows[0];
assert(tramC && tramC.stop_id === "port-franc" && tramC.line === "5" && tramC.direction === "flon",
  "« tram à Port-Franc direction centre » : ligne 5 vers le Flon");
next();
const tramM = (await say("5 contrôleurs à Galicien")).rows[0];
assert(tramM && tramM.stop_id === "galicien" && tramM.line === null, "« 5 contrôleurs à Galicien » : un nombre, pas la ligne 5");

// ---- suite du signalement d'une autre personne : « sont montés dans le 18 », sans arrêt ni sujet, juste après
const R = { id: 81, is_bot: false, first_name: "R" }, S = { id: 82, is_bot: false, first_name: "S" }, T = { id: 83, is_bot: false, first_name: "T" };
next();
const borde = (await say("4 agents à pied le long de la Borde", { from: R })).rows[0];
assert(borde.stop_id === "grande-borde" && borde.line === null, "« le long de la Borde » : Grande-Borde");
later(3);
const monte = await say("Sont monter dans le 18 direction centre", { from: S });
const m18 = monte.rows[0];
assert(monte.rows.length === 1 && !monte.merge && m18.stop_id === "grande-borde" && m18.line === "18" && m18.direction === "timonet" &&
  m18.ext_id !== borde.ext_id && m18.voter && m18.voter !== borde.voter && m18.at === new Date(tS * 1000).toISOString() &&
  monte.log.some((l) => l.includes("suite : rattache")),
  "« Sont monter dans le 18 direction centre » d'une autre personne : Grande-Borde, ligne 18 vers le centre, à son heure et avec sa voix");
later(4);
const desc = await say("descendus à bel air", { from: S });
assert(desc.rows[0].stop_id === "belair" && desc.rows[0].line === "18" && desc.rows[0].direction === "timonet",
  "… et son message suivant garde la ligne et le sens (« descendus à Bel-Air » : 18 vers Timonet)");
for (const [txt, why] of [["2 contrôleurs dans le 18 direction centre", "avec un sujet : d'autres contrôleurs, position inconnue"],
                          ["une équipe dans le 18", "« une équipe » : d'autres contrôleurs"],
                          ["j'ai pris le 18 direction centre", "à la première personne"],
                          ["dans le 18 direction centre", "sans verbe : on ne sait pas si ce sont les mêmes"],
                          ["sont montés dans le m2", "le M2 ne passe pas à Grande-Borde"]]) {
  assert((await say(txt, { from: T })).rows.length === 0, `« ${txt} » juste après : rien (${why})`);
}
later(11);
assert((await say("ils sont montés dans le 16", { from: T })).rows.length === 0, "plus de 10 minutes après le signalement : rien");
next();
await say("contrôle à Flon", { from: S });
later(1);
await say("4 agents à pied le long de la Borde", { from: R });
later(1);
assert((await say("ils sont montés dans le 18", { from: S })).rows.length === 0,
  "son propre signalement juste avant (Flon, où le 18 ne passe pas) : rien, pas celui d'une autre personne");
next();
const rb = msg("contrôleurs à la borde", { from: R, date: tS });
const rbOut = await bot.handle(up(rb), { memoire });
if (rbOut.commit) await rbOut.commit();
later(1);
await say("partis", { from: T, reply_to_message: rb });
later(1);
assert((await say("ils sont montés dans le 18", { from: S })).rows.length === 0,
  "« partis » (réponse d'une autre personne) juste avant : plus rien à rattacher à Grande-Borde");
next();
await say("contrôle au Tunnel", { from: R });
later(2);
await say("controleurs à Bel-Air", { from: T });
later(1);
const recent = (await say("ils sont montés dans le 18", { from: S })).rows[0];
assert(recent && recent.stop_id === "belair" && recent.line === "18", "deux arrêts de la ligne signalés : le plus récent (Bel-Air)");
next();
await say(TPL("Grande-Borde", "Clochatte", "18"), { from: anonBot });
later(2);
const viaAnon = (await say("Ils ont pris le 18", { from: S })).rows[0];
assert(viaAnon && viaAnon.stop_id === "grande-borde" && viaAnon.line === "18",
  "après un message du bot de signalement anonyme : rattaché aussi (Grande-Borde, ligne 18)");
const gm2 = groupe().map((k) => JSON.parse(mem.get(k)))[0];
assert(gm2.recents.length <= 12 && gm2.recents.every((e) => Date.parse(gm2.recents[0].at) - Date.parse(e.at) <= 15 * 60000) &&
  new Set(gm2.recents.map((e) => e.stop)).size === gm2.recents.length, "mémoire du groupe : 15 minutes, 12 arrêts au plus, un arrêt une fois");
const tg = createBot({ C, stops, lignes, chatId: String(GROUP), testIds: String(-100777), salt: "s" });
const tmem = new Map(), tmemoire = { lire: async (k) => (tmem.has(k) ? JSON.parse(tmem.get(k)) : null), noter: async (k, c) => { tmem.set(k, JSON.stringify(c)); } };
const inT = (text, from, date) => up(msg(text, { from, date, chat: { id: -100777, type: "supergroup", title: "devgroup3" } }));
const tb1 = await tg.handle(inT("controleurs à la borde", R, tS), { memoire: tmemoire });
if (tb1.commit) await tb1.commit();
const tb2 = await tg.handle(inT("sont montés dans le 18 direction centre", S, tS + 120), { memoire: tmemoire });
assert(tb2.rows.length === 0 && tb2.reply && /Grande-Borde, ligne 18, direction .*à la suite du signalement de \d\d:\d\d à cet arrêt/.test(tb2.reply.text),
  "groupe de test : le bot dit à quel signalement il rattache le message, rien d'enregistré");

next();
await say("3 à Georgette");
later(1);
const qq = await say("il y en a encore dans le 8 ?");
assert(qq.rows.length === 0, "question : rien d'enregistré");
later(1);
s2 = await say("Ils montent dans le 8");
assert(s2.merge && s2.rows[0].stop_id === "georgette" && s2.rows[0].line === "8", "une question entre les deux ne fait pas perdre le fil");
later(1);
s2 = await say("partis");
assert(s2.rows.length === 1 && s2.rows[0].kind === "fin" && s2.rows[0].of_kind === "controle" && s2.rows[0].stop_id === "georgette",
  "« partis » à la suite de son signalement : fin du contrôle à Georgette");
later(1);
assert((await say("Ils montent dans le 8")).rows.length === 0, "après « partis » : plus rien à compléter");

next();
await say("3 à Georgette");
later(1);
const ed = await say("Ils montent dans le 8", { edited: true });
assert(ed.rows.length === 0, "message modifié : sans la mémoire des suites");
later(1);
const nc = await say("4 à Bellevaux", {}, false);
assert(nc.rows[0].stop_id === "bellevaux" && typeof nc.commit === "function", "contexte noté seulement une fois le signalement enregistré (commit)");
later(1);
s2 = await say("Ils montent dans le 8");
assert(s2.merge && s2.rows[0].stop_id === "georgette", "… sans commit (enregistrement raté, Telegram renverra), le contexte reste celui d'avant");

const broken = { lire: async () => { throw new Error("base injoignable"); }, noter: async () => { throw new Error("base injoignable"); } };
const slow = { lire: () => new Promise(() => {}), noter: () => new Promise(() => {}) };
for (const [label, mm] of [["en panne", broken], ["trop lente", slow]]) {
  const out = await bot.handle(up(msg("3 à Georgette", { from: P, date: tS })), { memoire: mm, delai: 50 });
  if (out.commit) await out.commit();
  assert(out.rows.length === 1 && out.rows[0].stop_id === "georgette" && out.log.some((l) => l.includes("mémoire des suites")),
    `mémoire des suites ${label} : le signalement passe quand même, et c'est journalisé`);
}

// ---- secrets dérivés : même calcul en JavaScript (fonction) et en Python (installation)
const sec = await deriveSecrets("123456:ABC-test");
const py = execFileSync("python3", ["-c", "import sys; sys.path.insert(0, 'tools'); import bot_telegram as b; print(b.webhook_secret('123456:ABC-test'))"],
  { cwd: new URL("..", import.meta.url).pathname }).toString().trim();
assert(/^[0-9a-f]{48}$/.test(sec.webhook) && sec.webhook === py, "secret du webhook identique en JS et en Python");
assert(sec.salt !== sec.webhook && (await deriveSecrets("123456:ABC-test", "mon-sel")).salt === "mon-sel", "sel : dérivé du jeton, ou VIGIE_SALT");

// ---- installation : TG_CHAT_ID donné en identifiant ou en lien d'un message du groupe (tools/bot_telegram.py)
const refs = {
  "-1003185301812": ["id", "-1003185301812"],
  " -1003185301812\n": ["id", "-1003185301812"],
  "1003185301812": ["id", "-1003185301812"],                                   // signe oublié
  "3185301812": ["id", "-1003185301812"],                                      // numéro d'un lien t.me/c/…
  "https://t.me/c/3185301812/4521": ["id", "-1003185301812"],                  // message d'un groupe privé
  "t.me/c/3185301812/12/4521?thread=12": ["id", "-1003185301812"],             // … dans un sujet
  "tg://privatepost?channel=3185301812&post=4521": ["id", "-1003185301812"],
  "https://t.me/ControleursLausanne/88123": ["nom", "@ControleursLausanne"],   // message d'un groupe public
  "https://t.me/ControleursLausanne/88123?single": ["nom", "@ControleursLausanne"],
  "https://t.me/s/ControleursLausanne": ["nom", "@ControleursLausanne"],
  "@ControleursLausanne": ["nom", "@ControleursLausanne"],
  "ControleursLausanne": ["nom", "@ControleursLausanne"],
  "https://t.me/+AbCdEf123": ["invitation", ""],
  "https://t.me/joinchat/AbCdEf123": ["invitation", ""],
  "Contrôleurs Lausanne": ["?", ""],
  "https://t.me/c/abc": ["?", ""],
  "https://example.com/x": ["?", ""],
};
const gotRefs = JSON.parse(execFileSync("python3", ["-c",
  "import json, sys; sys.path.insert(0, 'tools'); import bot_telegram as b; print(json.dumps({v: b.chat_ref(v) for v in json.load(sys.stdin)}))"],
  { cwd: new URL("..", import.meta.url).pathname, input: JSON.stringify(Object.keys(refs)) }).toString());
for (const [v, want] of Object.entries(refs))
  assert(JSON.stringify(gotRefs[v]) === JSON.stringify(want), `TG_CHAT_ID « ${v.trim()} » → ${want.join(" ") || "?"} (obtenu : ${gotRefs[v]})`);

{ // portée à part : noms propres aux tests du relais
// ---- relais des signalements de l'app dans le groupe (TG_RELAIS) : jamais de boucle
const BOT_ID = 7777777;
const rb = createBot({ C, stops, lignes, chatId: String(GROUP), testIds: String(TEST), salt: "s", botId: String(BOT_ID), relais: "groupe" });
const app = (o) => Object.assign({ id: 1, kind: "controle", sub: null, of_kind: null, stop_id: "flon", line: "M2", direction: "croisettes",
  src: "app", at: new Date(t0 * 1000).toISOString() }, o);
const txt = rb.relayText(app());
assert(txt === "🚨 Contrôle à Lausanne-Flon, ligne M2, direction Croisettes\n📱 Signalé dans l’app Vigie Lausanne", "texte du relais, nom complet, sans heure : " + txt);
const pt = rb.relayText(app({ kind: "perturbation", sub: "retard", stop_id: "chauderon", line: "9", direction: null }));
assert(pt === "⚠️ Perturbation (retard) à Chauderon, ligne 9\n📱 Signalé dans l’app Vigie Lausanne", "texte d'une perturbation : " + pt);
assert(rb.relayText(app(), t0 * 1000 + 90000) === txt, "publié 1 min 30 après : toujours sans heure (Telegram affiche la sienne)");
const tard = rb.relayText(app(), t0 * 1000 + 5 * 60000);
assert(tard === "🚨 Contrôle à Lausanne-Flon, ligne M2, direction Croisettes\n📱 Signalé dans l’app Vigie Lausanne à 11:00",
  "publié 5 min après (Telegram indisponible) : l'heure du signalement est écrite (" + tard + ")");
const G = C.buildGazetteer(stops);
for (const s of [app(), app({ kind: "perturbation", sub: "panne", stop_id: "chauderon", line: "9", direction: null }),
  app({ stop_id: "malley", line: "7", direction: "val-vert" }), app({ stop_id: "bessieres", line: null, direction: null })]) {
  const p = C.parseMessage(rb.relayText(s), G);
  assert(p.usable && p.kind === s.kind && p.stopId === s.stop_id && (p.line || null) === s.line && (p.dirStopId || null) === s.direction,
    `relais relu tel quel par le parseur (réponses dans le groupe) : ${s.kind} à ${s.stop_id}`);
}

const relayMsg = msg(txt, { from: { id: BOT_ID, is_bot: true, first_name: "Vigie Lausanne" } });
const self1 = await rb.handle(up(relayMsg));
assert(self1.rows.length === 0 && self1.reply === null && /lui-même/.test(self1.log.join()), "message du bot lui-même : jamais relu");
const fwd = await rb.handle(up(msg(txt, { forward_origin: { type: "user", sender_user: { id: BOT_ID, is_bot: true }, date: t0 } })));
assert(fwd.rows.length === 0 && /transféré/.test(fwd.log.join()), "message du bot transféré par quelqu'un : pas relu");
assert((await rb.handle(up(msg(txt, { forward_from: { id: BOT_ID, is_bot: true } })))).rows.length === 0, "transfert (ancien format) : pas relu");
const copie = await rb.handle(up(msg("🚨 Contrôle à Lausanne-Flon, ligne M2\nSignalé dans l'app Vigie à 11:00")));
assert(copie.rows.length === 0 && /copie/.test(copie.log.join()), "relais recopié à la main : pas relu");
assert((await rb.handle(up(msg(txt, { from: { id: BOT_ID, is_bot: true } }), true))).rows.length === 0, "relais modifié : pas relu");
const selfT = await rb.handle(inTest(txt, { from: { id: BOT_ID, is_bot: true } }));
assert(selfT.rows.length === 0 && selfT.reply === null, "groupe de test : relais du bot ni relu ni commenté");
const rep1 = (await rb.handle(up(msg("partis", { reply_to_message: relayMsg })))).rows;
assert(rep1.length === 1 && rep1[0].kind === "fin" && rep1[0].of_kind === "controle" && rep1[0].stop_id === "flon" && rep1[0].src === "telegram",
  "« partis » d'une personne en réponse à un relais : fin du contrôle à Flon (information nouvelle)");
const rep2 = (await rb.handle(up(msg("toujours là", { reply_to_message: relayMsg })))).rows;
assert(rep2.length === 1 && rep2[0].kind === "controle" && rep2[0].line === "M2" && rep2[0].direction === "croisettes",
  "« toujours là » en réponse à un relais : confirmation à Flon, M2 direction Croisettes");
assert((await rb.handle(up(msg("controle flon")))).rows.length === 1, "message d'une personne : toujours lu, relais actif");
const pv = await rb.handle({ update_id: 1, message: { message_id: 9, date: t0, chat: { id: 5, type: "private" }, from: { id: 5, is_bot: false },
  text: txt, forward_origin: { type: "user", sender_user: { id: BOT_ID, is_bot: true }, date: t0 } } });
assert(pv.rows.length === 0 && pv.reply && /déjà sur la carte/.test(pv.reply.text), "relais transféré au bot en privé : déjà sur la carte");
assert(/publie aussi les signalements faits dans l'app Vigie/.test((await rb.handle(priv0("/start"))).reply.text), "accueil : le relais est annoncé");
assert(/Je ne poste rien dans le groupe/.test((await bot.handle(priv0("/start"))).reply.text), "accueil sans relais : « je ne poste rien »");

// ---- relais : quoi publier
const T = t0 * 1000, min = 60000;
const apres = (m, o) => app(Object.assign({ id: 2, at: new Date(T + m * min).toISOString() }, o));
const sent = [{ signalement: 1, stop_id: "flon", kind: "controle", message_id: 501, at: app().at }];
const d1 = rb.decideRelais(app(), [], T + min);
assert(d1.action === "envoyer" && d1.text === txt, "signalement de l'app : publié");
// lien : « Vigie Lausanne » cliquable vers l'app (entité text_link). Position en unités UTF-16 comme Telegram : 82, chaque
// emoji (🚨, 📱) compte pour 2 (80 en caractères)
const lien = (d) => d.entities.length === 1 && d.entities[0].type === "text_link" && d.entities[0].url === "https://vigie-lausanne.ch" &&
  d.entities[0].length === 14 && d.text.slice(d.entities[0].offset, d.entities[0].offset + 14) === "Vigie Lausanne" &&
  d.entities[0].offset + 14 === d.text.length;
assert(lien(d1) && d1.entities[0].offset === 82, "relais : « Vigie Lausanne » en lien vers l'app " + JSON.stringify(d1.entities));
assert(rb.decideRelais(app({ src: "telegram" }), [], T + min).action === "ignorer", "signalement venu de Telegram : jamais republié");
assert(rb.decideRelais(app(), [], T + 11 * min).action === "ignorer", "plus de 10 minutes après : pas publié");
assert(rb.decideRelais(app({ stop_id: "inconnu" }), [], T + min).action === "ignorer", "arrêt inconnu : pas publié");
assert(rb.decideRelais(apres(5), sent, T + 6 * min).action === "ignorer", "même arrêt et même type 5 min après : regroupé");
assert(rb.decideRelais(apres(5, { stop_id: "chauderon" }), sent, T + 6 * min).action === "envoyer", "autre arrêt : publié");
assert(rb.decideRelais(apres(5, { kind: "perturbation", sub: "retard" }), sent, T + 6 * min).action === "envoyer", "perturbation au même arrêt : publiée");
assert(rb.decideRelais(apres(16), sent, T + 17 * min).action === "envoyer", "même arrêt 16 min après : publié");
// « plus là » dans l'app : rien dans le groupe, ni message ni suppression
for (const [label, f] of [["contrôle à Flon (publié)", apres(20, { kind: "fin", of_kind: "controle", line: null, direction: null })],
  ["perturbation", apres(20, { kind: "fin", of_kind: "perturbation" })], ["arrêt sans message", apres(20, { kind: "fin", stop_id: "chauderon" })]]) {
  const d = rb.decideRelais(f, sent, T + 21 * min);
  assert(d.action === "ignorer" && !d.text && !d.messages && /plus là/.test(d.raison), "« plus là » (" + label + ") : rien dans le groupe " + JSON.stringify(d));
}
assert(rb.decideRelais(apres(10), sent, T + 11 * min).action === "ignorer",
  "nouveau contrôle à Flon 10 min après (même après un « plus là ») : le message déjà publié suffit");
// plafonds : 10 messages en 30 min dans le groupe, 2 en 15 min par appareil
const arrets = ["chauderon", "bel-air", "riponne", "stfrancois", "georgette", "ours", "sallaz", "bessieres", "gare", "ouchy", "malley"];
const publie = (i, m, o) => Object.assign({ signalement: 100 + i, stop_id: arrets[i], kind: "controle", message_id: 600 + i,
  at: new Date(T + m * min).toISOString(), device: "d" + i }, o);
const neuf = arrets.slice(0, 9).map((_, i) => publie(i, 5 + i));
const nouveau = (o) => app(Object.assign({ stop_id: "malley", line: null, direction: null, at: new Date(T + 20 * min).toISOString(), device: "dx" }, o));
assert(rb.decideRelais(nouveau(), neuf, T + 20 * min).action === "envoyer", "9 messages en 30 min : le 10e passe");
const dix = neuf.concat([publie(9, 14)]);
const plaf = rb.decideRelais(nouveau(), dix, T + 20 * min);
assert(plaf.action === "ignorer" && /plafond du groupe/.test(plaf.raison), "10 messages en 30 min : le 11e reste sur la carte, pas dans le groupe");
assert(rb.decideRelais(nouveau({ at: new Date(T + 36 * min).toISOString() }), dix, T + 36 * min).action === "envoyer",
  "les plus anciens ont plus de 30 min : le groupe reçoit à nouveau");
const deuxDuMeme = [publie(0, 10, { device: "dx" }), publie(1, 12, { device: "dx" })];
const parApp = rb.decideRelais(nouveau(), deuxDuMeme, T + 20 * min);
assert(parApp.action === "ignorer" && /par appareil/.test(parApp.raison), "même appareil, 3e message en 15 min : pas dans le groupe");
assert(rb.decideRelais(nouveau({ device: "dy" }), deuxDuMeme, T + 20 * min).action === "envoyer", "un autre appareil : publié");
assert(rb.decideRelais(nouveau({ at: new Date(T + 26 * min).toISOString() }), deuxDuMeme, T + 26 * min).action === "envoyer",
  "même appareil, 16 min après son premier message : publié");
assert(rb.decideRelais(nouveau({ device: null }), deuxDuMeme, T + 20 * min).action === "envoyer",
  "appareil inconnu (signalement d'avant la mise à jour) : seul le plafond du groupe s'applique");
}

console.log(bad ? `bot : ${bad} échec(s), ${ok} OK` : `bot : ${ok} tests OK`);
process.exit(bad ? 1 : 0);
