// Visites du site pour le tableau Apprentissage (supabase/functions/stats/visites.ts), avec un faux Cloudflare :
// minuit à Zurich (heure d'été, d'hiver, jours de changement), texte de la requête GraphQL, lecture et mise en forme
// de la réponse, comparaison avec l'affichage par défaut de Cloudflare (24 h, robots et autres adresses), jeton refusé, compte mal formé, filtre des robots refusé, erreurs, délai dépassé, résultat gardé
// 5 minutes (pas une erreur). Aucun appel réseau. Lancé par la CI :
//   npx deno@2.9.6 run --node-modules-dir=none tools/test_visites.ts
import { duSite, HOTE, lireVisites, minuitZurich, oublierVisites, requete, visitesEnCache } from "../supabase/functions/stats/visites.ts";

let ok = 0, bad = 0;
const check = (cond: boolean, m: string) => {
  if (cond) ok++;
  else bad++;
  console.log((cond ? "✓ " : "✗ ") + m);
};
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------- minuit à Zurich
const m = (t: string, j: number) => minuitZurich(new Date(t), j).toISOString();
check(m("2026-11-30T18:52:00Z", 0) === "2026-11-29T23:00:00.000Z", "hiver : minuit à Zurich = 23 h UTC la veille");
check(m("2026-07-15T10:00:00Z", 0) === "2026-07-14T22:00:00.000Z", "été : minuit à Zurich = 22 h UTC la veille");
check(m("2026-11-30T23:30:00Z", 0) === "2026-11-30T23:00:00.000Z", "23 h 30 UTC : déjà le lendemain à Zurich");
check(m("2026-11-30T18:52:00Z", 29) === "2026-10-31T23:00:00.000Z", "30 jours : du 1er novembre (minuit) au 30");
check(m("2026-11-30T18:52:00Z", 40) === "2026-10-20T22:00:00.000Z", "40 jours en arrière : avant le passage à l'heure d'hiver");
check(m("2026-10-25T12:00:00Z", 0) === "2026-10-24T22:00:00.000Z", "jour du passage à l'heure d'hiver : minuit encore en été");
check(m("2026-03-29T12:00:00Z", 0) === "2026-03-28T23:00:00.000Z", "jour du passage à l'heure d'été : minuit encore en hiver");
check(m("2027-01-01T05:00:00Z", 1) === "2026-12-30T23:00:00.000Z", "changement d'année");

// ---------------------------------------------------------------- requête
const COMPTE = "0123456789abcdef0123456789abcdef";
const q = requete(COMPTE, new Date("2026-10-31T23:00:00.123Z"), new Date("2026-11-30T18:52:07.456Z"), false);
check(q.includes(`accountTag: "${COMPTE}"`), "requête : compte");
check(q.includes(`datetime_geq: "2026-10-31T23:00:00Z"`) && q.includes(`datetime_leq: "2026-11-30T18:52:07Z"`), "requête : période, sans millisecondes");
check(q.includes(`requestHost: "${HOTE}"`) && q.includes("bot: 0"), "requête : le domaine seulement, sans les robots");
for (const [nom, dim] of [["heures", "datetimeHour"], ["sources", "refererHost"], ["appareils", "deviceType"], ["systemes", "userAgentOS"],
  ["navigateurs", "userAgentBrowser"], ["pays", "countryName"]]) {
  check(new RegExp(`${nom}: rumPageloadEventsAdaptiveGroups\\(.*?\\) \\{ count sum \\{ visits \\} avg \\{ sampleInterval \\} dimensions \\{ ${dim} \\} \\}`).test(q),
    `requête : ${nom} par ${dim}`);
}
check(/ecarts: rumPageloadEventsAdaptiveGroups\(filter: \{ datetime_geq: "2026-11-29T18:52:07Z", datetime_leq: "2026-11-30T18:52:07Z" \}, limit: 1000, orderBy: \[count_DESC\]\) \{ count sum \{ visits \} dimensions \{ requestHost bot \} \}/.test(q),
  "requête : comparaison sur les 24 dernières heures, sans filtre, par adresse et robot");
check(!requete(COMPTE, new Date(), new Date(), true).includes("bot"), "requête sans le filtre des robots, si Cloudflare le refuse");
check(duSite(HOTE) && duSite("www." + HOTE) && duSite("vigie-lausanne.pages.dev") && duSite("e4c740c.vigie-lausanne.pages.dev") &&
  !duSite("autre-site.ch") && !duSite("faux-vigie-lausanne.pages.dev"), "adresses du site : domaine, www, copie technique et aperçus");

// ---------------------------------------------------------------- faux Cloudflare
type Appel = { url: string; init: RequestInit; query: string };
function faux(reponses: (Response | Error | "pend")[]) {
  const appels: Appel[] = [];
  const f = ((url: string, init: RequestInit) => {
    appels.push({ url, init, query: JSON.parse(String(init.body)).query });
    const r = reponses.shift() ?? new Response("{}", { status: 500 });
    if (r === "pend") {   // ne répond jamais : seul le délai l'arrête
      return new Promise((_, rej) => init.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
    }
    return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
  }) as unknown as typeof fetch;
  return { f, appels };
}
const json = (corps: unknown, status = 200) => new Response(JSON.stringify(corps), { status, headers: { "content-type": "application/json" } });
const g = (dims: Record<string, string>, visits: number, count: number, sampleInterval = 1) =>
  ({ count, sum: { visits }, avg: { sampleInterval }, dimensions: dims });
const DONNEES = {
  data: {
    viewer: {
      accounts: [{
        heures: [
          g({ datetimeHour: "2026-11-30T17:00:00Z" }, 4, 6),
          g({ datetimeHour: "2026-11-30T16:00:00Z" }, 3, 3, 1),
          g({ datetimeHour: "2026-11-30T18:00:00Z" }, 1, 2, 10),
        ],
        sources: [g({ refererHost: "t.me" }, 2, 2), g({ refererHost: "" }, 5, 7), g({ refererHost: "vigie-lausanne.ch" }, 0, 2)],
        appareils: [g({ deviceType: "desktop" }, 1, 2), g({ deviceType: "mobile" }, 7, 9)],
        systemes: [g({ userAgentOS: "iOS" }, 5, 6), g({ userAgentOS: "Android" }, 2, 3), g({ userAgentOS: "Windows" }, 1, 2)],
        navigateurs: [g({ userAgentBrowser: "Mobile Safari" }, 5, 6), g({ userAgentBrowser: "Chrome Mobile" }, 3, 5)],
        pays: [g({ countryName: "CH" }, 7, 10), g({ countryName: "FR" }, 1, 1)],
        ecarts: [
          g({ requestHost: "vigie-lausanne.ch", bot: 0 as unknown as string }, 8, 12),
          g({ requestHost: "vigie-lausanne.ch", bot: 1 as unknown as string }, 2, 3),
          g({ requestHost: "vigie-lausanne.pages.dev", bot: 0 as unknown as string }, 3, 3),
          g({ requestHost: "e4c740c.vigie-lausanne.pages.dev", bot: 1 as unknown as string }, 1, 1),
          g({ requestHost: "autre-site.example", bot: 0 as unknown as string }, 50, 60),
        ],
      }],
    },
  },
  errors: null,
};
const MAINTENANT = new Date("2026-11-30T18:52:00Z");
const opts = (f: typeof fetch, extra: Record<string, unknown> = {}) => ({ jeton: "jeton-de-test", compte: COMPTE, maintenant: MAINTENANT, fetch: f, ...extra });

// absent, compte mal formé : aucun appel
{
  const { f, appels } = faux([]);
  check(eq(await lireVisites({ jeton: "", compte: COMPTE, fetch: f }), { etat: "absent" }), "sans jeton : « absent »");
  const v = await lireVisites({ jeton: "x", compte: "pas-un-compte", fetch: f });
  check(v.etat === "erreur" && v.code === "compte", "compte mal formé : erreur « compte »");
  check(appels.length === 0, "sans jeton ou sans compte valable : Cloudflare n'est pas appelé");
}

// réponse normale
{
  const { f, appels } = faux([json(DONNEES)]);
  const v = await lireVisites(opts(f, { compte: " " + COMPTE.toUpperCase() + "\n" }));
  check(appels.length === 1 && appels[0].url === "https://api.cloudflare.com/client/v4/graphql" && appels[0].init.method === "POST",
    "un seul appel, en POST à l'API GraphQL de Cloudflare");
  const h = new Headers(appels[0].init.headers);
  check(h.get("authorization") === "Bearer jeton-de-test" && h.get("content-type") === "application/json", "jeton dans l'en-tête Authorization");
  check(appels[0].query.includes(`accountTag: "${COMPTE}"`), "compte nettoyé (espaces, majuscules)");
  check(v.etat === "ok", "réponse lue : « ok »");
  if (v.etat === "ok") {
    check(v.debut === "2026-10-31T23:00:00Z" && v.fin === "2026-11-30T18:52:00Z", "période : 30 jours de Zurich, jusqu'à maintenant");
    check(eq(v.heures.map((x) => x.heure), ["2026-11-30T16:00:00Z", "2026-11-30T17:00:00Z", "2026-11-30T18:00:00Z"]), "heures dans l'ordre");
    check(eq(v.heures[1], { heure: "2026-11-30T17:00:00Z", visites: 4, pages: 6 }), "heure : visites et pages vues");
    check(v.echantillon === 10, "échantillonnage signalé (le plus fort)");
    check(v.robots === false, "robots écartés");
    check(eq(v.sources.map((x) => x.nom), ["", "t.me", "vigie-lausanne.ch"]), "sources : de la plus fréquente à la moins fréquente");
    check(eq(v.appareils[0], { nom: "mobile", visites: 7, pages: 9 }), "appareils");
    check(v.systemes.length === 3 && v.navigateurs.length === 2 && v.pays[0].nom === "CH", "systèmes, navigateurs, pays");
    const c = v.comparaison;
    check(c.debut === "2026-11-29T18:52:00Z" && c.fin === "2026-11-30T18:52:00Z", "comparaison : les 24 dernières heures");
    check(eq(c.site, { visites: 14, pages: 19 }), "comparaison : tout le site, robots compris, sans l'autre site du compte");
    check(eq(c.vigie, { visites: 8, pages: 12 }) && eq(c.robots, { visites: 2, pages: 3 }), "comparaison : ce que Vigie garde, les robots écartés");
    check(eq(c.autres.map((x) => [x.nom, x.visites]), [["vigie-lausanne.pages.dev", 3], ["e4c740c.vigie-lausanne.pages.dev", 1]]),
      "comparaison : autres adresses du site");
    check(c.site.visites === c.vigie.visites + (c.robots?.visites ?? 0) + c.autres.reduce((n, x) => n + x.visites, 0), "comparaison : site = Vigie + robots + autres");
  }
}

// lignes en double (même valeur) additionnées, valeurs manquantes à 0
{
  const d = structuredClone(DONNEES);
  d.data.viewer.accounts[0].pays = [g({ countryName: "CH" }, 2, 3), g({ countryName: "CH" }, 1, 1), { dimensions: { countryName: "DE" } } as unknown as ReturnType<typeof g>];
  const { f } = faux([json(d)]);
  const v = await lireVisites(opts(f));
  check(v.etat === "ok" && eq(v.pays, [{ nom: "CH", visites: 3, pages: 4 }, { nom: "DE", visites: 0, pages: 0 }]), "doublons additionnés, champs manquants à 0");
}

// filtre des robots refusé : nouvel essai sans lui
{
  const { f, appels } = faux([json({ data: null, errors: [{ message: "unknown filter field 'bot'" }] }), json(DONNEES)]);
  const v = await lireVisites(opts(f));
  check(appels.length === 2 && appels[0].query.includes("bot: 0") && !appels[1].query.includes("bot"), "filtre des robots refusé : nouvel essai sans lui");
  check(v.etat === "ok" && v.robots === true, "… et la réponse le dit");
  check(v.etat === "ok" && v.comparaison.robots === null && v.comparaison.vigie.visites === 10, "… et la comparaison ne sépare plus les robots");
}

// erreurs
const erreur = async (r: (Response | Error | "pend")[], extra: Record<string, unknown> = {}) => {
  const { f, appels } = faux(r);
  const v = await lireVisites(opts(f, extra));
  return { v: v as { etat: string; code?: string; message?: string }, appels };
};
{
  let { v } = await erreur([json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, 403)]);
  check(v.etat === "erreur" && v.code === "jeton" && /Account Analytics/.test(v.message ?? ""), "HTTP 403 : jeton refusé, avec la permission à donner");
  ({ v } = await erreur([json({ data: null, errors: [{ message: "not authorized for that account", extensions: { code: "authz" } }] })]));
  check(v.code === "jeton", "GraphQL « not authorized » : jeton refusé");
  ({ v } = await erreur([json({ data: { viewer: { accounts: [] } }, errors: null })]));
  check(v.code === "jeton" && /CLOUDFLARE_ACCOUNT_ID/.test(v.message ?? ""), "compte invisible avec ce jeton : erreur claire");
  const r = await erreur([json({ data: null, errors: [{ message: "unknown field \"datetimeHour\"" }] })]);
  check(r.v.code === "requete" && (r.v.message ?? "").includes("datetimeHour") && r.appels.length === 1, "requête refusée : message de Cloudflare, sans nouvel essai");
  ({ v } = await erreur([new Response("<html>Bad gateway</html>", { status: 502 })]));
  check(v.code === "requete" && (v.message ?? "").includes("502"), "page d'erreur HTTP 502");
  ({ v } = await erreur([new TypeError("dns error")]));
  check(v.code === "reseau" && (v.message ?? "").includes("dns error"), "réseau coupé");
  const t0 = Date.now();
  ({ v } = await erreur(["pend"], { delaiMs: 50 }));
  check(v.code === "reseau" && (v.message ?? "").includes("ne répond pas") && Date.now() - t0 < 2000, "délai dépassé : abandon");
  check(!JSON.stringify(v).includes("jeton-de-test"), "le jeton n'apparaît jamais dans la réponse");
}

// résultat gardé 5 minutes, pas une erreur
{
  oublierVisites();
  const { f, appels } = faux([json(DONNEES), json(DONNEES)]);
  const t = 1_000_000;
  const a = await visitesEnCache(opts(f), t);
  const b = await visitesEnCache(opts(f), t + 60_000);
  check(a.etat === "ok" && a === b && appels.length === 1, "gardé : un seul appel en 1 minute");
  await visitesEnCache(opts(f), t + 5 * 60_000 + 1);
  check(appels.length === 2, "relu après 5 minutes");
  oublierVisites();
  const e = faux([json({}, 500), json(DONNEES)]);
  const x = await visitesEnCache(opts(e.f), t);
  await new Promise((r) => setTimeout(r, 0));
  const y = await visitesEnCache(opts(e.f), t + 1000);
  check(x.etat === "erreur" && y.etat === "ok" && e.appels.length === 2, "une erreur n'est pas gardée : nouvel essai aussitôt");
  check(eq(await visitesEnCache({ jeton: " ", compte: COMPTE }), { etat: "absent" }), "sans jeton : « absent », sans appel");
  oublierVisites();
}

console.log(`\n${ok}/${ok + bad} vérifications réussies`);
Deno.exit(bad ? 1 : 0);
