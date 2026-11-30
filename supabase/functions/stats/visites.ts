// Vigie — visites du site (Cloudflare Web Analytics) pour le tableau Apprentissage, lues à la demande dans l'API
// GraphQL de Cloudflare avec un jeton en lecture seule (permission « Account Analytics : Read »), jamais stockées.
// Agrégats seulement, sur les 30 derniers jours (de minuit, heure de Zurich, à maintenant) : par heure, origine,
// type d'appareil, système, navigateur et pays. Une requête par jour : sur un jour, Cloudflare compte chaque
// chargement ; sur 30 jours d'un coup, il n'en garde qu'environ 1 sur 10 (échantillonnage adaptatif) et multiplie,
// ce qui rend faux les petits chiffres d'un petit site. Cloudflare ne compte pas les personnes (ni cookie ni empreinte) :
// une visite est une page ouverte depuis l'extérieur du site (lien, recherche, icône de l'écran d'accueil), une page
// vue est tout chargement. Les robots reconnus par Cloudflare sont écartés (bot: 0).
// Pour comparer avec le tableau de bord de Cloudflare, qui montre par défaut les 24 dernières heures, robots compris,
// pour toutes les adresses du site : « comparaison » sépare, sur ces 24 heures, ce que Vigie garde, les robots et les
// autres adresses (vigie-lausanne.pages.dev, la copie technique, et ses aperçus).
// Importé par index.ts ; testé par tools/test_visites.ts ; vérifié au déploiement par tools/visites_cloudflare.ts.

export const HOTE = "vigie-lausanne.ch";
export const JOURS = 30;
export const VISITES_MS = 5 * 60_000;    // Cloudflare a de toute façon quelques minutes de retard
const API = "https://api.cloudflare.com/client/v4/graphql";

export type Ligne = { nom: string; visites: number; pages: number };
export type Heure = { heure: string; visites: number; pages: number };
export type Total = { visites: number; pages: number };
// 24 dernières heures : site = vigie + robots + autres
export type Comparaison = {
  debut: string;
  fin: string;
  site: Total; // toutes les adresses du site, robots compris : l'affichage par défaut de Cloudflare
  vigie: Total; // ce que Vigie garde : vigie-lausanne.ch, sans les robots
  robots: Total | null; // robots sur vigie-lausanne.ch (null : Cloudflare n'a pas su dire qui en est un)
  autres: Ligne[]; // autres adresses du site, robots compris
};
export type Visites =
  | { etat: "absent" }
  | { etat: "erreur"; code: string; message: string }
  | {
    etat: "ok";
    debut: string; // minuit à Zurich, il y a 29 jours
    fin: string; // moment de la lecture
    echantillon: number; // 1 : tout est compté ; 10 : Cloudflare a gardé 1 chargement sur 10 et multiplié (jour très chargé)
    robots: boolean; // true : le filtre des robots a été refusé, ils sont comptés
    tronque: boolean; // true : un jour avait plus de lignes que Cloudflare n'en rend (LIMITE), chiffres incomplets
    heures: Heure[];
    sources: Ligne[];
    appareils: Ligne[];
    systemes: Ligne[];
    navigateurs: Ligne[];
    pays: Ligne[];
    comparaison: Comparaison;
  };
export type Options = {
  jeton: string;
  compte: string;
  maintenant?: Date;
  fetch?: typeof fetch;
  delaiMs?: number;
};

// chaque jour, une ligne par heure et par combinaison d'origine, appareil, système, navigateur et pays ; les totaux par
// heure, origine, appareil… sont faits ici
const DIMS = ["datetimeHour", "refererHost", "deviceType", "userAgentOS", "userAgentBrowser", "countryName"];
export const LIMITE = 10_000; // lignes au plus par jour (le maximum de Cloudflare)
const JOURS_PAR_REQUETE = 10; // 3 requêtes en même temps, de 10 jours chacune

export const COMPARAISON_MS = 24 * 3_600_000;
/** Adresses du site dans Cloudflare : le domaine, www, la copie technique sur pages.dev et ses aperçus. */
export const duSite = (h: string) =>
  h === HOTE || h === "www." + HOTE || h === "vigie-lausanne.pages.dev" || h.endsWith(".vigie-lausanne.pages.dev");

const MSG_JETON = "Cloudflare refuse le jeton : il lui faut la permission « Account Analytics : Read » sur le compte du " +
  "site (secret CLOUDFLARE_ANALYTICS_TOKEN, puis workflow Bot Telegram).";

const ZURICH = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Zurich", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
});
function zurich(t: Date): Record<string, string> {
  const p: Record<string, string> = {};
  for (const x of ZURICH.formatToParts(t)) p[x.type] = x.value;
  return p;
}

/** Minuit, heure de Zurich, du jour de `t` (à Zurich) moins `jours` jours. */
export function minuitZurich(t: Date, jours = 0): Date {
  const p = zurich(t);
  const minuitUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day) - jours);
  // Zurich a 1 h (hiver) ou 2 h (été) d'avance sur UTC : minuit à Zurich tombe 1 ou 2 h avant minuit UTC.
  // Les changements d'heure ont lieu à 1 h UTC, après minuit : un seul des deux candidats est à 0 h.
  for (const h of [1, 2]) {
    const c = new Date(minuitUtc - h * 3_600_000);
    if (zurich(c).hour === "00") return c;
  }
  return new Date(minuitUtc - 3_600_000);
}

const iso = (t: Date) => t.toISOString().replace(/\.\d{3}Z$/, "Z");

/** Les 30 jours de Lausanne, de minuit à minuit, le dernier jusqu'à `fin`. */
export function tranches(fin: Date): [Date, Date][] {
  const out: [Date, Date][] = [];
  for (let k = JOURS - 1; k >= 0; k--) out.push([minuitZurich(fin, k), k === 0 ? fin : minuitZurich(fin, k - 1)]);
  return out;
}

/** Texte d'une requête GraphQL : un jour par nœud (j0, j1…), plus la comparaison sur 24 h si demandée. Valeurs fixes ou
 *  tirées des secrets, jamais de la requête HTTP reçue. */
export function requete(compte: string, jours: [Date, Date][], fin: Date, robots: boolean, comparaison: boolean): string {
  const parties = jours.map(([a, b], i) =>
    `j${i}: rumPageloadEventsAdaptiveGroups(filter: { datetime_geq: ${JSON.stringify(iso(a))}, datetime_lt: ${JSON.stringify(iso(b))}, ` +
    `requestHost: ${JSON.stringify(HOTE)}${robots ? "" : ", bot: 0"} }, limit: ${LIMITE}, orderBy: [count_DESC]) ` +
    `{ count sum { visits } avg { sampleInterval } dimensions { ${DIMS.join(" ")} } }`
  );
  // comparaison : 24 dernières heures, sans filtre (tout le compte), par adresse et robot ou non
  if (comparaison) {
    parties.push(
      `ecarts: rumPageloadEventsAdaptiveGroups(filter: { datetime_geq: ${JSON.stringify(iso(new Date(fin.getTime() - COMPARAISON_MS)))}, ` +
        `datetime_leq: ${JSON.stringify(iso(fin))} }, limit: 1000, orderBy: [count_DESC]) ` +
        `{ count sum { visits } dimensions { requestHost${robots ? "" : " bot"} } }`,
    );
  }
  return `query { viewer { accounts(filter: { accountTag: ${JSON.stringify(compte)} }) { ${parties.join(" ")} } } }`;
}

type Reponse =
  | { ok: true; compte: Record<string, unknown> }
  | { ok: false; code: string; message: string; erreurs?: string[] };

const refus = (m: string) => /authenticat|authoriz|permission|forbidden|access denied|not allowed|invalid.*token/i.test(m);

async function interroger(f: typeof fetch, jeton: string, query: string, delaiMs: number): Promise<Reponse> {
  const ctl = new AbortController();
  const minuteur = setTimeout(() => ctl.abort(), delaiMs);
  try {
    const res = await f(API, {
      method: "POST",
      headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
      body: JSON.stringify({ query }),
      signal: ctl.signal,
    });
    const texte = await res.text();
    let corps: { data?: unknown; errors?: unknown } | null = null;
    try {
      corps = JSON.parse(texte);
    } catch { /* pas du JSON : page d'erreur */ }
    const errs = Array.isArray(corps?.errors) ? corps.errors as { message?: unknown; extensions?: { code?: unknown } }[] : [];
    const messages = errs.map((e) => String(e?.message ?? e)).filter(Boolean);
    const codes = errs.map((e) => String(e?.extensions?.code ?? ""));
    if (res.status === 401 || res.status === 403 || messages.some(refus) || codes.some((c) => /^auth[nz]?$/i.test(c))) {
      return { ok: false, code: "jeton", message: MSG_JETON };
    }
    if (!res.ok) {
      return { ok: false, code: "requete", message: `Cloudflare répond HTTP ${res.status}` + (messages[0] ? ` : ${messages[0].slice(0, 200)}` : "") };
    }
    if (messages.length) {
      return { ok: false, code: "requete", message: "Cloudflare refuse la requête : " + messages[0].slice(0, 200), erreurs: messages };
    }
    // deno-lint-ignore no-explicit-any
    const compte = (corps?.data as any)?.viewer?.accounts?.[0];
    if (!compte || typeof compte !== "object") {
      return { ok: false, code: "jeton", message: "Cloudflare ne montre pas ce compte avec ce jeton : vérifie CLOUDFLARE_ACCOUNT_ID " +
        "et la permission « Account Analytics : Read »." };
    }
    return { ok: true, compte };
  } catch (e) {
    const err = e as Error;
    return {
      ok: false,
      code: "reseau",
      message: err?.name === "AbortError"
        ? `Cloudflare ne répond pas (plus de ${Math.round(delaiMs / 1000)} s)`
        : "Cloudflare injoignable : " + String(err?.message ?? e).slice(0, 200),
    };
  } finally {
    clearTimeout(minuteur);
  }
}

const nombre = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
type Groupe = { count?: unknown; sum?: { visits?: unknown }; avg?: { sampleInterval?: unknown }; dimensions?: Record<string, unknown> };
const groupes = (compte: Record<string, unknown>, nom: string) => (Array.isArray(compte[nom]) ? compte[nom] as Groupe[] : []);

function lignes(rows: Groupe[], dim: string): Ligne[] {
  const par = new Map<string, Ligne>();
  for (const r of rows) {
    const nom = String(r?.dimensions?.[dim] ?? "");
    const x = par.get(nom) ?? { nom, visites: 0, pages: 0 };
    x.visites += nombre(r?.sum?.visits);
    x.pages += nombre(r?.count);
    par.set(nom, x);
  }
  return [...par.values()].sort((a, b) => b.visites - a.visites || b.pages - a.pages || (a.nom < b.nom ? -1 : a.nom > b.nom ? 1 : 0));
}

/** Sur 24 heures : ce que Vigie garde, les robots, les autres adresses du site ; les autres sites du compte sont ignorés. */
export function comparer(rows: Groupe[], fin: Date, avecRobots: boolean): Comparaison {
  const site = { visites: 0, pages: 0 }, vigie = { visites: 0, pages: 0 }, robots = { visites: 0, pages: 0 };
  const autres = new Map<string, Ligne>();
  for (const r of rows) {
    const h = String(r?.dimensions?.requestHost ?? "").trim().toLowerCase();
    if (!duSite(h)) continue;
    const v = nombre(r?.sum?.visits), p = nombre(r?.count);
    site.visites += v;
    site.pages += p;
    if (h !== HOTE) {
      const x = autres.get(h) ?? { nom: h, visites: 0, pages: 0 };
      x.visites += v;
      x.pages += p;
      autres.set(h, x);
    } else if (avecRobots && Number(r?.dimensions?.bot ?? 0) === 1) {
      robots.visites += v;
      robots.pages += p;
    } else {
      vigie.visites += v;
      vigie.pages += p;
    }
  }
  return {
    debut: iso(new Date(fin.getTime() - COMPARAISON_MS)),
    fin: iso(fin),
    site,
    vigie,
    robots: avecRobots ? robots : null,
    autres: [...autres.values()].sort((a, b) => b.visites - a.visites || b.pages - a.pages || (a.nom < b.nom ? -1 : 1)),
  };
}

/** Les visites des 30 derniers jours ; ne lève jamais d'exception (état « erreur » à la place). */
export async function lireVisites(o: Options): Promise<Visites> {
  const jeton = (o.jeton ?? "").trim(), compte = (o.compte ?? "").trim().toLowerCase();
  if (!jeton) return { etat: "absent" };
  if (!/^[0-9a-f]{32}$/.test(compte)) {
    return { etat: "erreur", code: "compte", message: "Identifiant du compte Cloudflare absent ou mal formé (secret " +
      "CLOUDFLARE_ACCOUNT_ID : les 32 caractères qui suivent dash.cloudflare.com/ dans l'adresse du tableau de bord)." };
  }
  const f = o.fetch ?? fetch, delai = o.delaiMs ?? 10_000;
  const fin = o.maintenant ?? new Date();
  const jours = tranches(fin);
  const paquets: [Date, Date][][] = [];
  for (let i = 0; i < jours.length; i += JOURS_PAR_REQUETE) paquets.push(jours.slice(i, i + JOURS_PAR_REQUETE));
  const lire = (robots: boolean) =>
    Promise.all(paquets.map((p, i) => interroger(f, jeton, requete(compte, p, fin, robots, i === paquets.length - 1), delai)));
  let robots = false;
  let rs = await lire(false);
  if (rs.some((r) => !r.ok && r.erreurs?.some((m) => /\bbot\b/i.test(m)))) {   // filtre des robots refusé : sans lui, et on le dit
    robots = true;
    rs = await lire(true);
  }
  const echec = rs.find((r) => !r.ok);
  if (echec && !echec.ok) return { etat: "erreur", code: echec.code, message: echec.message };

  const rows: Groupe[] = [];
  let tronque = false;
  for (const r of rs) {
    if (!r.ok) continue;
    for (const [nom, val] of Object.entries(r.compte)) {
      if (!/^j\d+$/.test(nom) || !Array.isArray(val)) continue;
      rows.push(...val as Groupe[]);
      if (val.length >= LIMITE) tronque = true;
    }
  }
  const dernier = rs[rs.length - 1];
  const heures = lignes(rows, "datetimeHour")
    .map((l) => ({ heure: l.nom, visites: l.visites, pages: l.pages }))
    .filter((h) => !Number.isNaN(Date.parse(h.heure)))
    .sort((a, b) => Date.parse(a.heure) - Date.parse(b.heure));
  const echantillon = rows.reduce((m, g) => Math.max(m, nombre(g?.avg?.sampleInterval)), 1);
  return {
    etat: "ok",
    debut: iso(jours[0][0]),
    fin: iso(fin),
    echantillon: Math.round(echantillon * 10) / 10,
    robots,
    tronque,
    heures,
    sources: lignes(rows, "refererHost"),
    appareils: lignes(rows, "deviceType"),
    systemes: lignes(rows, "userAgentOS"),
    navigateurs: lignes(rows, "userAgentBrowser"),
    pays: lignes(rows, "countryName"),
    comparaison: comparer(dernier && dernier.ok ? groupes(dernier.compte, "ecarts") : [], fin, !robots),
  };
}

// même résultat servi pendant 5 minutes ; une erreur n'est pas gardée
let memo: { at: number; val: Promise<Visites> } | null = null;
export function visitesEnCache(o: Options, now = Date.now()): Promise<Visites> {
  if (!(o.jeton ?? "").trim()) return Promise.resolve({ etat: "absent" });
  if (memo && now - memo.at < VISITES_MS) return memo.val;
  const val = lireVisites(o).catch((e): Visites => ({ etat: "erreur", code: "interne", message: String((e as Error)?.message ?? e).slice(0, 200) }));
  const m = memo = { at: now, val };
  val.then((v) => {
    if (v.etat !== "ok" && memo === m) memo = null;
  });
  return val;
}
export function oublierVisites() {
  memo = null;
}
