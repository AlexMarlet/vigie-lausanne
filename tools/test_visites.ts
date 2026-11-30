// Visites du site pour le tableau Apprentissage (supabase/functions/stats/visites.ts), avec un faux Cloudflare qui
// répond selon les jours demandés : minuit à Zurich (heure d'été, d'hiver, jours de changement), les 30 jours de
// Lausanne, texte des requêtes (un jour par nœud, 3 requêtes), totaux par heure, origine, appareil…, comparaison avec
// l'affichage par défaut de Cloudflare (24 h, robots et autres adresses), jeton refusé, compte mal formé, filtre des
// robots refusé, erreurs, délai dépassé, jour tronqué, résultat gardé 5 minutes (pas une erreur). Aucun appel réseau.
// Lancé par la CI :
//   npx deno@2.9.6 run --node-modules-dir=none tools/test_visites.ts
import {
  duSite,
  HOTE,
  LIMITE,
  lireVisites,
  minuitZurich,
  oublierVisites,
  requete,
  tranches,
  visitesEnCache,
} from "../supabase/functions/stats/visites.ts";

let ok = 0, bad = 0;
const check = (cond: boolean, m: string) => {
  if (cond) ok++;
  else bad++;
  console.log((cond ? "✓ " : "✗ ") + m);
};
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const H = 3_600_000;

// ---------------------------------------------------------------- minuit à Zurich, les 30 jours
const m = (t: string, j: number) => minuitZurich(new Date(t), j).toISOString();
check(m("2026-11-30T18:52:00Z", 0) === "2026-11-29T23:00:00.000Z", "hiver : minuit à Zurich = 23 h UTC la veille");
check(m("2026-07-15T10:00:00Z", 0) === "2026-07-14T22:00:00.000Z", "été : minuit à Zurich = 22 h UTC la veille");
check(m("2026-11-30T23:30:00Z", 0) === "2026-11-30T23:00:00.000Z", "23 h 30 UTC : déjà le lendemain à Zurich");
check(m("2026-11-30T18:52:00Z", 29) === "2026-10-31T23:00:00.000Z", "30 jours : du 1er novembre (minuit) au 30");
check(m("2026-11-30T18:52:00Z", 40) === "2026-10-20T22:00:00.000Z", "40 jours en arrière : avant le passage à l'heure d'hiver");
check(m("2026-10-25T12:00:00Z", 0) === "2026-10-24T22:00:00.000Z", "jour du passage à l'heure d'hiver : minuit encore en été");
check(m("2026-03-29T12:00:00Z", 0) === "2026-03-28T23:00:00.000Z", "jour du passage à l'heure d'été : minuit encore en hiver");
check(m("2027-01-01T05:00:00Z", 1) === "2026-12-30T23:00:00.000Z", "changement d'année");

const MAINTENANT = new Date("2026-11-30T18:52:00Z");
{
  const t = tranches(MAINTENANT);
  check(t.length === 30 && t[0][0].toISOString() === "2026-10-31T23:00:00.000Z" && t[29][1].getTime() === MAINTENANT.getTime(),
    "30 jours de Lausanne, du 1er novembre à maintenant");
  check(t.every(([a, b], i) => b > a && (i === 29 || b.getTime() === t[i + 1][0].getTime())), "jours bout à bout, sans trou ni chevauchement");
  const dst = tranches(new Date("2026-10-30T12:00:00Z")).find(([a]) => a.toISOString() === "2026-10-24T22:00:00.000Z");
  check(!!dst && dst[1].getTime() - dst[0].getTime() === 25 * H, "jour du passage à l'heure d'hiver : 25 heures");
}

// ---------------------------------------------------------------- requêtes
const COMPTE = "0123456789abcdef0123456789abcdef";
{
  const jours = tranches(new Date("2026-11-30T18:52:07.456Z")).slice(20);
  const q = requete(COMPTE, jours, new Date("2026-11-30T18:52:07.456Z"), false, true);
  check(q.includes(`accountTag: "${COMPTE}"`), "requête : compte");
  check(/j0: rumPageloadEventsAdaptiveGroups\(filter: \{ datetime_geq: "2026-11-20T23:00:00Z", datetime_lt: "2026-11-21T23:00:00Z", requestHost: "vigie-lausanne\.ch", bot: 0 \}, limit: 10000, orderBy: \[count_DESC\]\) \{ count sum \{ visits \} avg \{ sampleInterval \} dimensions \{ datetimeHour refererHost deviceType userAgentOS userAgentBrowser countryName \} \}/.test(q),
    "requête : un jour de Lausanne par nœud, le domaine seulement, sans les robots, tous les détails");
  check(q.includes(`j9: rumPageloadEventsAdaptiveGroups(filter: { datetime_geq: "2026-11-29T23:00:00Z", datetime_lt: "2026-11-30T18:52:07Z"`),
    "requête : le dernier jour s'arrête à maintenant, sans millisecondes");
  check(/ecarts: rumPageloadEventsAdaptiveGroups\(filter: \{ datetime_geq: "2026-11-29T18:52:07Z", datetime_leq: "2026-11-30T18:52:07Z" \}, limit: 1000, orderBy: \[count_DESC\]\) \{ count sum \{ visits \} dimensions \{ requestHost bot \} \}/.test(q),
    "requête : comparaison sur les 24 dernières heures, sans filtre, par adresse et robot");
  check(!requete(COMPTE, jours, new Date(), false, false).includes("ecarts"), "requête sans comparaison quand elle n'est pas demandée");
  check(!requete(COMPTE, jours, new Date(), true, true).includes("bot"), "requête sans le filtre des robots, si Cloudflare le refuse");
}
check(duSite(HOTE) && duSite("www." + HOTE) && duSite("vigie-lausanne.pages.dev") && duSite("e4c740c.vigie-lausanne.pages.dev") &&
  !duSite("autre-site.ch") && !duSite("faux-vigie-lausanne.pages.dev"), "adresses du site : domaine, www, copie technique et aperçus");

// ---------------------------------------------------------------- faux Cloudflare : répond selon les jours demandés
type Ev = { h: string; ref: string; dev: string; os: string; nav: string; pays: string; v: number; p: number; si?: number };
const ev = (h: string, ref: string, dev: string, os: string, nav: string, pays: string, v: number, p: number, si = 1): Ev =>
  ({ h, ref, dev, os, nav, pays, v, p, si });
const EVENEMENTS: Ev[] = [
  ev("2026-10-31T22:00:00Z", "", "mobile", "iOS", "Mobile Safari", "CH", 9, 9),        // avant la fenêtre : jamais demandé
  ev("2026-10-31T23:00:00Z", "", "mobile", "iOS", "Mobile Safari", "CH", 1, 1),        // 1er novembre, 0 h à Lausanne
  ev("2026-11-15T10:00:00Z", "www.google.ch", "desktop", "Mac OS X", "Safari", "FR", 2, 2),
  ev("2026-11-30T15:00:00Z", "", "desktop", "Windows", "Edge", "US", 1, 1),
  ev("2026-11-30T17:00:00Z", "t.me", "mobile", "iOS", "Mobile Safari", "CH", 4, 6),
  ev("2026-11-30T17:00:00Z", "", "mobile", "Android", "Chrome Mobile", "CH", 3, 3, 10),
  ev("2026-11-30T18:00:00Z", "", "mobile", "Android", "Chrome Mobile", "CH", 1, 1),
];
const ECARTS = [
  { requestHost: "vigie-lausanne.ch", bot: 0, v: 8, p: 12 },
  { requestHost: "vigie-lausanne.ch", bot: 1, v: 2, p: 3 },
  { requestHost: "vigie-lausanne.pages.dev", bot: 0, v: 3, p: 3 },
  { requestHost: "e4c740c.vigie-lausanne.pages.dev", bot: 1, v: 1, p: 1 },
  { requestHost: "autre-site.example", bot: 0, v: 50, p: 60 },
];
type Faux = { refuserBot?: boolean; echec?: (i: number) => Response | Error | "pend" | null; lignes?: (alias: string) => unknown[] | null };
function cloudflare(o: Faux = {}) {
  const appels: { url: string; init: RequestInit; query: string }[] = [];
  const f = ((url: string, init: RequestInit) => {
    const query = JSON.parse(String(init.body)).query as string;
    appels.push({ url, init, query });
    const e = o.echec?.(appels.length - 1);
    if (e === "pend") return new Promise((_, rej) => init.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
    if (e instanceof Error) return Promise.reject(e);
    if (e) return Promise.resolve(e);
    if (o.refuserBot && query.includes("bot: 0")) return Promise.resolve(json({ data: null, errors: [{ message: "unknown filter field 'bot'" }] }));
    const compte: Record<string, unknown> = {};
    for (const x of query.matchAll(/(j\d+): rumPageloadEventsAdaptiveGroups\(filter: \{ datetime_geq: "([^"]+)", datetime_lt: "([^"]+)"/g)) {
      const [, alias, a, b] = x;
      compte[alias] = o.lignes?.(alias) ?? EVENEMENTS.filter((e) => e.h >= a && e.h < b).map((e) => ({
        count: e.p, sum: { visits: e.v }, avg: { sampleInterval: e.si },
        dimensions: { datetimeHour: e.h, refererHost: e.ref, deviceType: e.dev, userAgentOS: e.os, userAgentBrowser: e.nav, countryName: e.pays },
      }));
    }
    if (query.includes("ecarts:")) {
      const avecBot = /requestHost bot \}/.test(query);
      compte.ecarts = ECARTS.map((r) => ({ count: r.p, sum: { visits: r.v }, dimensions: avecBot ? { requestHost: r.requestHost, bot: r.bot } : { requestHost: r.requestHost } }));
    }
    return Promise.resolve(json({ data: { viewer: { accounts: [compte] } }, errors: null }));
  }) as unknown as typeof fetch;
  return { f, appels };
}
const json = (corps: unknown, status = 200) => new Response(JSON.stringify(corps), { status, headers: { "content-type": "application/json" } });
const opts = (f: typeof fetch, extra: Record<string, unknown> = {}) => ({ jeton: "jeton-de-test", compte: COMPTE, maintenant: MAINTENANT, fetch: f, ...extra });

// absent, compte mal formé : aucun appel
{
  const { f, appels } = cloudflare();
  check(eq(await lireVisites({ jeton: "", compte: COMPTE, fetch: f }), { etat: "absent" }), "sans jeton : « absent »");
  const v = await lireVisites({ jeton: "x", compte: "pas-un-compte", fetch: f });
  check(v.etat === "erreur" && v.code === "compte", "compte mal formé : erreur « compte »");
  check(appels.length === 0, "sans jeton ou sans compte valable : Cloudflare n'est pas appelé");
}

// réponse normale
{
  const { f, appels } = cloudflare();
  const v = await lireVisites(opts(f, { compte: " " + COMPTE.toUpperCase() + "\n" }));
  check(appels.length === 3 && appels.every((a) => a.url === "https://api.cloudflare.com/client/v4/graphql" && a.init.method === "POST"),
    "trois requêtes, en POST à l'API GraphQL de Cloudflare");
  check(appels.every((a) => (a.query.match(/j\d+: /g) ?? []).length === 10) && appels.filter((a) => a.query.includes("ecarts:")).length === 1,
    "dix jours par requête, la comparaison dans une seule");
  const h = new Headers(appels[0].init.headers);
  check(h.get("authorization") === "Bearer jeton-de-test" && h.get("content-type") === "application/json", "jeton dans l'en-tête Authorization");
  check(appels[0].query.includes(`accountTag: "${COMPTE}"`), "compte nettoyé (espaces, majuscules)");
  check(v.etat === "ok", "réponse lue : « ok »");
  if (v.etat === "ok") {
    check(v.debut === "2026-10-31T23:00:00Z" && v.fin === "2026-11-30T18:52:00Z", "période : 30 jours de Lausanne, jusqu'à maintenant");
    check(eq(v.heures, [
      { heure: "2026-10-31T23:00:00Z", visites: 1, pages: 1 },
      { heure: "2026-11-15T10:00:00Z", visites: 2, pages: 2 },
      { heure: "2026-11-30T15:00:00Z", visites: 1, pages: 1 },
      { heure: "2026-11-30T17:00:00Z", visites: 7, pages: 9 },
      { heure: "2026-11-30T18:00:00Z", visites: 1, pages: 1 },
    ]), "heures : dans l'ordre, additionnées, rien d'avant la fenêtre");
    check(v.echantillon === 10 && v.robots === false && v.tronque === false, "échantillonnage signalé (le plus fort), robots écartés, rien de tronqué");
    check(eq(v.sources.map((x) => [x.nom, x.visites]), [["", 6], ["t.me", 4], ["www.google.ch", 2]]), "origines additionnées sur tous les jours");
    check(eq(v.appareils, [{ nom: "mobile", visites: 9, pages: 11 }, { nom: "desktop", visites: 3, pages: 3 }]), "appareils");
    check(eq(v.systemes.map((x) => x.nom), ["iOS", "Android", "Mac OS X", "Windows"]) && eq(v.navigateurs.map((x) => x.nom),
      ["Mobile Safari", "Chrome Mobile", "Safari", "Edge"]) && eq(v.pays.map((x) => [x.nom, x.visites]), [["CH", 9], ["FR", 2], ["US", 1]]),
      "systèmes, navigateurs, pays");
    const c = v.comparaison;
    check(c.debut === "2026-11-29T18:52:00Z" && c.fin === "2026-11-30T18:52:00Z", "comparaison : les 24 dernières heures");
    check(eq(c.site, { visites: 14, pages: 19 }), "comparaison : tout le site, robots compris, sans l'autre site du compte");
    check(eq(c.vigie, { visites: 8, pages: 12 }) && eq(c.robots, { visites: 2, pages: 3 }), "comparaison : ce que Vigie garde, les robots écartés");
    check(eq(c.autres.map((x) => [x.nom, x.visites]), [["vigie-lausanne.pages.dev", 3], ["e4c740c.vigie-lausanne.pages.dev", 1]]),
      "comparaison : autres adresses du site");
    check(c.site.visites === c.vigie.visites + (c.robots?.visites ?? 0) + c.autres.reduce((n, x) => n + x.visites, 0), "comparaison : site = Vigie + robots + autres");
  }
}

// filtre des robots refusé : nouvel essai sans lui, pour les trois requêtes
{
  const { f, appels } = cloudflare({ refuserBot: true });
  const v = await lireVisites(opts(f));
  check(appels.length === 6 && appels.slice(3).every((a) => !a.query.includes("bot")), "filtre des robots refusé : nouvel essai sans lui");
  check(v.etat === "ok" && v.robots === true, "… et la réponse le dit");
  check(v.etat === "ok" && v.comparaison.robots === null && v.comparaison.vigie.visites === 10, "… et la comparaison ne sépare plus les robots");
}

// un jour avec autant de lignes que Cloudflare en rend au plus : signalé
{
  const plein = Array.from({ length: LIMITE }, (_, i) => ({ count: 1, sum: { visits: 1 }, avg: { sampleInterval: 1 },
    dimensions: { datetimeHour: "2026-11-30T12:00:00Z", refererHost: "site" + i + ".example", deviceType: "mobile", userAgentOS: "iOS",
      userAgentBrowser: "Mobile Safari", countryName: "CH" } }));
  const { f } = cloudflare({ lignes: (alias) => (alias === "j9" ? plein : null) });
  const v = await lireVisites(opts(f));
  check(v.etat === "ok" && v.tronque === true, "jour tronqué par Cloudflare : signalé");
}

// erreurs
const erreur = async (o: Faux, extra: Record<string, unknown> = {}) => {
  const { f, appels } = cloudflare(o);
  const v = await lireVisites(opts(f, extra));
  return { v: v as { etat: string; code?: string; message?: string }, appels };
};
{
  let { v } = await erreur({ echec: () => json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, 403) });
  check(v.etat === "erreur" && v.code === "jeton" && /Account Analytics/.test(v.message ?? ""), "HTTP 403 : jeton refusé, avec la permission à donner");
  ({ v } = await erreur({ echec: () => json({ data: null, errors: [{ message: "not authorized for that account", extensions: { code: "authz" } }] }) }));
  check(v.code === "jeton", "GraphQL « not authorized » : jeton refusé");
  ({ v } = await erreur({ echec: () => json({ data: { viewer: { accounts: [] } }, errors: null }) }));
  check(v.code === "jeton" && /CLOUDFLARE_ACCOUNT_ID/.test(v.message ?? ""), "compte invisible avec ce jeton : erreur claire");
  const r = await erreur({ echec: () => json({ data: null, errors: [{ message: "unknown field \"datetimeHour\"" }] }) });
  check(r.v.code === "requete" && (r.v.message ?? "").includes("datetimeHour") && r.appels.length === 3, "requête refusée : message de Cloudflare, sans nouvel essai");
  ({ v } = await erreur({ echec: (i) => (i === 1 ? new Response("<html>Bad gateway</html>", { status: 502 }) : null) }));
  check(v.code === "requete" && (v.message ?? "").includes("502"), "une des trois requêtes en échec (HTTP 502) : erreur, pas de chiffres incomplets");
  ({ v } = await erreur({ echec: () => new TypeError("dns error") }));
  check(v.code === "reseau" && (v.message ?? "").includes("dns error"), "réseau coupé");
  const t0 = Date.now();
  ({ v } = await erreur({ echec: () => "pend" }, { delaiMs: 50 }));
  check(v.code === "reseau" && (v.message ?? "").includes("ne répond pas") && Date.now() - t0 < 2000, "délai dépassé : abandon");
  check(!JSON.stringify(v).includes("jeton-de-test"), "le jeton n'apparaît jamais dans la réponse");
}

// résultat gardé 5 minutes, pas une erreur
{
  oublierVisites();
  const { f, appels } = cloudflare();
  const t = 1_000_000;
  const a = await visitesEnCache(opts(f), t);
  const b = await visitesEnCache(opts(f), t + 60_000);
  check(a.etat === "ok" && a === b && appels.length === 3, "gardé : une seule lecture en 1 minute");
  await visitesEnCache(opts(f), t + 5 * 60_000 + 1);
  check(appels.length === 6, "relu après 5 minutes");
  oublierVisites();
  let rate = true;
  const e = cloudflare({ echec: () => (rate ? json({}, 500) : null) });
  const x = await visitesEnCache(opts(e.f), t);
  rate = false;
  await new Promise((r) => setTimeout(r, 0));
  const y = await visitesEnCache(opts(e.f), t + 1000);
  check(x.etat === "erreur" && y.etat === "ok" && e.appels.length === 6, "une erreur n'est pas gardée : nouvel essai aussitôt");
  check(eq(await visitesEnCache({ jeton: " ", compte: COMPTE }), { etat: "absent" }), "sans jeton : « absent », sans appel");
  oublierVisites();
}

console.log(`\n${ok}/${ok + bad} vérifications réussies`);
Deno.exit(bad ? 1 : 0);
