"""
Test de la page privée « Apprentissage » (dist/apprentissage/), dans Chromium, avec des données fictives :
aucune donnée réelle, aucune requête vers Supabase (fonction « stats » et temps réel simulés).
    python3 tools/build_app.py && python3 tools/test_tableau.py

Vérifie : accès refusé sans clé, lien personnel (#cle=… gardée puis effacée de l'adresse), clé envoyée à la
fonction, chiffres et graphiques remplis, aucun texte qui en chevauche un autre (téléphone, tablette,
ordinateur, clair et sombre), mise à jour après un signalement annoncé en temps réel (couple surligné),
clé refusée (retour à l'accès privé), aucune erreur JavaScript ; depuis l'app : accès discret par la légende ;
visites de l'app (Cloudflare) : chiffres, graphiques, et messages quand elles manquent ou que Cloudflare refuse.
"""
import asyncio
import copy
import datetime as dt
import functools
import http.server
import json
import pathlib
import re
import sys
import threading
from zoneinfo import ZoneInfo

from playwright.async_api import async_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
CLE = "0123456789abcdef0123456789abcdef0123456789abcdef"
results = []


def check(cond, label):
    results.append(bool(cond))
    print(("✓ " if cond else "✗ ") + label, flush=True)


def fixture(nb_jours: int = 9) -> dict:
    """Statistiques fictives au format de la fonction « stats », sur des arrêts réels de M1 et M2 ; messages Telegram
    heure par heure sur `nb_jours` jours."""
    net = json.loads((DIST / "apprentissage/reseau.json").read_text(encoding="utf-8"))
    m1, m2 = net["sens"]["M1"], net["sens"]["M2"]
    d1, d2 = sorted(m1)[0], sorted(m2)[0]
    a1, a2 = m1[d1], m2[d2]
    t0 = dt.datetime(2026, 11, 9, 7, 0, tzinfo=dt.timezone.utc)
    iso = lambda t: t.isoformat().replace("+00:00", "Z")
    telegram = []
    for h in range(0, 24 * nb_jours):
        t = t0 + dt.timedelta(hours=h)
        n = (h * 7) % 5 if 6 <= (t.hour + 1) % 24 <= 21 else 0
        if n:
            telegram.append({"heure": iso(t), "kind": "controle", "n": n})
        if n >= 3:
            telegram.append({"heure": iso(t), "kind": "fin", "n": 1})
    ctl = sum(r["n"] for r in telegram if r["kind"] == "controle")
    fin = sum(r["n"] for r in telegram if r["kind"] == "fin")
    last = iso(t0 + dt.timedelta(hours=24 * nb_jours - 2))
    jours = {}
    for r in telegram:
        j = r["heure"][:10]
        jours.setdefault((j, r["kind"]), 0)
        jours[(j, r["kind"])] += r["n"]
    paires = []
    for i in range(12):
        t = t0 + dt.timedelta(days=1 + i % 7, hours=3 + i)
        seq = i % (len(a1) - 4)
        paires.append({"line": "M1", "direction": d1, "seq": seq, "seq2": seq + (i % 4) - (1 if i == 5 else 0),
                       "at": iso(t), "k": (i % 4) - (1 if i == 5 else 0), "dt": [1.5, 4, 7.5, 12, 33, 45][i % 6]})
    paires.append({"line": "M2", "direction": d2, "seq": 2, "seq2": 5, "at": iso(t0 + dt.timedelta(days=3, hours=5)), "k": 3, "dt": 9})
    paires.sort(key=lambda p: p["at"])
    stops = [a1[0], a1[3], a1[5], a1[-1], a2[0], a2[4], a2[-1], a1[8]]
    return {
        "genere": iso(t0 + dt.timedelta(days=nb_jours)),
        "totaux": [
            {"src": "telegram", "kind": "controle", "of_kind": "", "n": ctl, "premier": iso(t0), "dernier": last},
            {"src": "telegram", "kind": "fin", "of_kind": "controle", "n": fin, "premier": iso(t0), "dernier": last},
            {"src": "app", "kind": "controle", "of_kind": "", "n": 9, "premier": iso(t0 + dt.timedelta(days=2)), "dernier": last},
        ],
        "jours": [{"jour": j, "src": "telegram", "kind": k, "n": n} for (j, k), n in sorted(jours.items())]
                 + [{"jour": "2026-11-12", "src": "app", "kind": "controle", "n": 9}],
        "heures": [],
        "arrets": [{"stop_id": s, "src": "telegram", "kind": "controle", "n": 20 - 2 * i, "jours": 3, "dernier": last}
                   for i, s in enumerate(stops)] + [{"stop_id": stops[1], "src": "app", "kind": "controle", "n": 9, "jours": 1, "dernier": last}],
        "lignes": [{"line": "M1", "src": "telegram", "kind": "controle", "n": 60, "avec_sens": 40, "avec_rang": 40},
                   {"line": "M2", "src": "telegram", "kind": "controle", "n": 45, "avec_sens": 20, "avec_rang": 20},
                   {"line": "", "src": "telegram", "kind": "controle", "n": ctl - 105, "avec_sens": 0, "avec_rang": 0},
                   {"line": "M1", "src": "app", "kind": "controle", "n": 9, "avec_sens": 9, "avec_rang": 9}],
        "sousTypes": [],
        "paires": paires,
        "tendances": [{"line": "M1", "direction": d1, "paires": 5, "arrets": 9, "minutes": 41.5, "maj": iso(t0 + dt.timedelta(days=8, hours=23))},
                      {"line": "M2", "direction": d2, "paires": 1, "arrets": 3, "minutes": 9, "maj": iso(t0 + dt.timedelta(days=8, hours=23))}],
        "presence": [{"stop_id": stops[0], "src": "telegram", "at": last, "depuis_premier": 12, "depuis_dernier": 4, "n": 2}],
        "confirmations": [{"src": "telegram", "n": ctl, "confirment": 11}, {"src": "app", "n": 9, "confirment": 2}],
        "telegram": telegram,
        "visites": visites(t0 + dt.timedelta(days=9)),
    }


ZURICH = ZoneInfo("Europe/Zurich")


def visites(fin: dt.datetime) -> dict:
    """Visites fictives au format de supabase/functions/stats/visites.ts : comptage depuis le 6 novembre (minuit à
    Lausanne), fenêtre de 30 jours jusqu'à `fin`, répartitions cohérentes avec le total."""
    iso = lambda t: t.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z")
    debut = (fin.astimezone(ZURICH).replace(hour=0, minute=0, second=0, microsecond=0) - dt.timedelta(days=29))
    heures, t = [], dt.datetime(2026, 11, 5, 23, 0, tzinfo=dt.timezone.utc)
    while t < fin:
        loc = t.astimezone(ZURICH)
        n = (loc.day * 7 + loc.hour * 5) % 9 if 7 <= loc.hour <= 22 else (1 if loc.hour == 23 and loc.day % 2 else 0)
        if n:
            heures.append({"heure": iso(t), "visites": n, "pages": n + (1 if loc.hour % 4 == 0 else 0)})
        t += dt.timedelta(hours=1)
    total = sum(h["visites"] for h in heures)

    def repartir(parts):                  # le premier prend le reste
        out, reste = [], total
        for nom, p in parts[1:]:
            v = max(1, round(total * p))
            out.append({"nom": nom, "visites": v, "pages": v + v // 5})
            reste -= v
        return [{"nom": parts[0][0], "visites": reste, "pages": reste + reste // 4}] + out

    sources = repartir([("", 0), ("t.me", .18), ("org.telegram.messenger", .05), ("www.google.ch", .08), ("l.instagram.com", .04),
                        ("lematin.ch", .02), ("com.whatsapp", .01), ("duckduckgo.com", .005), ("www.bing.com", .005),
                        ("un-site-au-nom-vraiment-tres-long-pour-voir-la-coupure.example.org", .03)])
    return {
        "etat": "ok", "debut": iso(debut), "fin": iso(fin), "echantillon": 1, "robots": False, "tronque": False, "heures": heures,
        "sources": sources + [{"nom": "vigie-lausanne.ch", "visites": 0, "pages": 37}],
        "appareils": repartir([("mobile", 0), ("desktop", .14), ("tablet", .03)]),
        "systemes": repartir([("iOS", 0), ("Android", .33), ("Windows", .08), ("Mac OS X", .05), ("Linux", .01), ("", .005)]),
        "navigateurs": repartir([("Mobile Safari", 0), ("Chrome Mobile", .3), ("Chrome", .1), ("Samsung Internet", .04),
                                 ("Firefox", .02), ("Instagram", .01), ("Edge", .01)]),
        "pays": repartir([("CH", 0), ("FR", .06), ("DE", .01), ("IT", .01), ("US", .005), ("GB", .004), ("ES", .003),
                          ("PT", .003), ("BE", .002), ("XX", .002)]),
        "comparaison": {"debut": iso(fin - dt.timedelta(hours=24)), "fin": iso(fin),
                        "site": {"visites": 40, "pages": 55}, "vigie": {"visites": 20, "pages": 25},
                        "robots": {"visites": 10, "pages": 20},
                        "autres": [{"nom": "vigie-lausanne.pages.dev", "visites": 10, "pages": 10}]},
    }


def attendu_visites(v: dict) -> dict:
    """Ce que la page doit afficher : visites d'aujourd'hui, des 7 et des 30 derniers jours (jours de Lausanne)."""
    par = {}
    for h in v["heures"]:
        j = dt.datetime.fromisoformat(h["heure"].replace("Z", "+00:00")).astimezone(ZURICH).date()
        par[j] = par.get(j, 0) + h["visites"]
    auj = dt.datetime.fromisoformat(v["fin"].replace("Z", "+00:00")).astimezone(ZURICH).date()
    mobile = next(a["visites"] for a in v["appareils"] if a["nom"] == "mobile")
    return {"auj": par.get(auj, 0), "sept": sum(n for j, n in par.items() if j >= auj - dt.timedelta(days=6)),
            "trente": sum(par.values()), "mobile": round(100 * mobile / sum(a["visites"] for a in v["appareils"]))}


FAUX_SUPABASE = """
window.supabase = { createClient() { return {
  channel() { const ch = { on(type, filtre, cb) { window.__signalement = cb; return ch; },
                           subscribe(cb) { setTimeout(() => cb && cb('SUBSCRIBED'), 0); return ch; } }; return ch; },
  removeChannel() {} }; } };
"""

CHEVAUCHEMENTS = """() => {
  const out = [];
  for (const el of document.querySelectorAll('[data-draw^="chart-"]')) {
    if (el.closest('[hidden]')) continue;                 // partie masquée (visites pas branchées)
    const svg = el.querySelector('svg'); if (!svg) { out.push([el.dataset.draw, 'sans graphique']); continue; }
    const sb = svg.getBoundingClientRect();
    const t = [...svg.querySelectorAll('text')].filter((n) => n.textContent.trim()).map((n) => ({ s: n.textContent, b: n.getBoundingClientRect() }));
    for (let i = 0; i < t.length; i++) {
      const a = t[i].b;
      if (a.left < sb.left - 0.5 || a.right > sb.right + 0.5) out.push([el.dataset.draw, 'déborde : ' + t[i].s]);
      for (let j = i + 1; j < t.length; j++) {
        const b = t[j].b, w = Math.min(a.right, b.right) - Math.max(a.left, b.left), h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (w > 0.5 && h > 0.5) out.push([el.dataset.draw, t[i].s + ' / ' + t[j].s]);
      }
    }
  }
  if (document.documentElement.scrollWidth > window.innerWidth + 1) out.push(['page', 'défilement horizontal']);
  return out;
}"""


# chiffres restés « — » (graphiques et chiffres des parties masquées exceptés)
VIDES = "[...document.querySelectorAll('#tableau [data-draw]')].filter((e) => !e.closest('[hidden]') && e.textContent.trim() === '—').map((e) => e.dataset.draw)"


def nombre(texte) -> str:
    """« 1’234 », « 86 % » -> « 1234 », « 86 »."""
    return re.sub(r"[\s’'%\u00a0\u202f]", "", texte or "")


class Silencieux(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def serve() -> str:
    handler = functools.partial(Silencieux, directory=str(DIST))
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{httpd.server_address[1]}/apprentissage/"


async def attendre(page, js, timeout=12.0):
    """Attend qu'une expression soit vraie (sans wait_for_function : la page interdit l'évaluation de texte)."""
    fin = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < fin:
        if await page.evaluate(js):
            return True
        await asyncio.sleep(0.25)
    return False


async def main():
    if not (DIST / "apprentissage/index.html").exists():
        sys.exit("dist/apprentissage/ absent : lance d'abord python3 tools/build_app.py")
    config = json.loads((DIST / "apprentissage/index.html").read_text(encoding="utf-8")
                        .split('id="vigie-config">', 1)[1].split("</script>", 1)[0])
    stats_url = (config.get("supabaseUrl") or "https://exemple.supabase.co").rstrip("/") + "/functions/v1/stats"
    url = serve()
    state = {"data": fixture(), "status": 200, "keys": [], "calls": 0}
    page_html = (DIST / "apprentissage/index.html").read_text(encoding="utf-8")
    versions = re.findall(r'(?:src|href)="(tableau\.css|d3\.min\.js|tableau\.js)\?v=[0-9a-f]{10}"', page_html)
    check(sorted(versions) == ["d3.min.js", "tableau.css", "tableau.js"], f"fichiers de la page appelés avec leur empreinte {versions}")

    async def fake_stats(route):
        req = route.request
        cors = {"access-control-allow-origin": "*", "access-control-allow-headers": "x-vigie-cle",
                "access-control-allow-methods": "GET, OPTIONS"}
        if req.method == "OPTIONS":
            return await route.fulfill(status=204, headers=cors)
        state["calls"] += 1
        state["keys"].append(req.headers.get("x-vigie-cle"))
        if state["status"] != 200:
            return await route.fulfill(status=state["status"], headers=cors, body="non autorisé")
        await route.fulfill(status=200, headers={**cors, "content-type": "application/json"}, body=json.dumps(state["data"]))

    async with async_playwright() as p:
        browser = await p.chromium.launch()

        async def new_page(width, scheme="light"):
            ctx = await browser.new_context(viewport={"width": width, "height": 900}, color_scheme=scheme)
            await ctx.route(stats_url, fake_stats)
            await ctx.route("**/vendor/supabase.js", lambda r: r.fulfill(status=200, content_type="text/javascript", body=FAUX_SUPABASE))
            page = await ctx.new_page()
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
            return ctx, page, errors

        # 1. sans clé : accès privé
        ctx, page, errors = await new_page(390)
        await page.goto(url)
        await page.wait_for_selector("#porte:not([hidden])")
        check(await page.is_hidden("#tableau"), "sans clé : tableau caché, accès privé affiché")
        check(state["calls"] == 0, "sans clé : aucune requête aux statistiques")
        await page.fill("#porte-cle", "pas-une-cle")
        await page.click("#porte-form button")
        check("format" in (await page.text_content("#porte-erreur") or ""), "clé mal formée : message d'erreur")
        check(not errors, "sans clé : aucune erreur JavaScript " + "; ".join(errors[:3]))
        await ctx.close()

        # 2. lien personnel, rendu à plusieurs largeurs et thèmes
        for width, scheme in ((360, "light"), (390, "dark"), (820, "light"), (1280, "dark")):
            ctx, page, errors = await new_page(width, scheme)
            await page.goto(url + "#cle=" + CLE.upper())
            await page.wait_for_selector("#tableau:not([hidden]) [data-draw='chart-carte'] svg", timeout=15000)
            await page.wait_for_timeout(300)
            tag = f"{width} px {scheme}"
            check("#" not in page.url, f"{tag} : clé effacée de l'adresse")
            check(await page.evaluate("localStorage.getItem('vigie.tableau.cle')") == CLE, f"{tag} : clé gardée sur l'appareil")
            check(state["keys"] and state["keys"][-1] == CLE, f"{tag} : clé envoyée à la fonction")
            empty = await page.evaluate(VIDES)
            check(not empty, f"{tag} : tous les chiffres remplis {empty}")
            expected = sum(r["n"] for r in state["data"]["totaux"] if r["src"] == "telegram")
            shown = nombre(await page.text_content("[data-draw='tg-messages']"))
            check(shown == str(expected), f"{tag} : total Telegram affiché ({shown} = {expected})")
            check(await page.evaluate("document.querySelectorAll('[data-draw^=\"chart-\"] svg').length") == 13, f"{tag} : 13 graphiques (6 + 7 de visites)")
            check("direct" in (await page.text_content("#etat-texte") or "").lower(), f"{tag} : état « en direct »")
            # visites de l'app : chiffres d'aujourd'hui, des 7 et des 30 derniers jours, part sur téléphone, en-tête
            att = attendu_visites(state["data"]["visites"])
            vu = {k: nombre(await page.text_content(f"#visites-contenu [data-draw='{d}']")) for k, d in
                  (("auj", "v-auj"), ("sept", "v-7j"), ("trente", "v-30j"), ("mobile", "v-mobile"))}
            check(vu == {k: str(v) for k, v in att.items()}, f"{tag} : visites affichées {vu} = {att}")
            check(await page.get_attribute("#visites", "data-etat") == "ok" and await page.is_visible("#visites-resume")
                  and nombre(await page.text_content("#visites-resume [data-draw='v-7j']")) == str(att["sept"]),
                  f"{tag} : visites résumées en tête de page")
            check("depuis le 6 novembre" in (await page.text_content("[data-draw='v-30j-sub']") or ""), f"{tag} : début du comptage indiqué")
            noms = await page.eval_on_selector_all("[data-draw='chart-visites-sources'] text.vg-lbl", "els => els.map(e => e.textContent)")
            check(noms[:2] == ["Accès direct", "Telegram"] and "Google" in noms and not any("vigie-lausanne" in n for n in noms)
                  and noms[-1].endswith("autres sites") and any(n.endswith("…") for n in noms),
                  f"{tag} : origines regroupées, nom long coupé, le site lui-même exclu {noms}")
            appareils = await page.eval_on_selector_all("[data-draw='chart-visites-appareils'] text.vg-lbl", "els => els.map(e => e.textContent)")
            check(appareils == ["Téléphone", "Ordinateur", "Tablette"], f"{tag} : appareils {appareils}")
            pays = await page.eval_on_selector_all("[data-draw='chart-visites-pays'] text.vg-lbl", "els => els.map(e => e.textContent)")
            check(pays[:2] == ["Suisse", "France"] and pays[-1].endswith("autres pays"), f"{tag} : pays en français {pays[:3]}")
            comp = await page.text_content("[data-draw='v-comparaison']") or ""
            check(await page.is_visible("#fig-visites-cloudflare") and "Cloudflare compte 40 visites (55 pages vues)" in comp
                  and "Vigie en garde 20 visites (25 pages vues)" in comp and "10 visites (20 pages vues) de robots" in comp
                  and "vigie-lausanne.pages.dev, la copie technique" in comp, f"{tag} : comparaison avec Cloudflare « {comp[:60]}… »")
            overlaps = await page.evaluate(CHEVAUCHEMENTS)
            check(not overlaps, f"{tag} : aucun texte qui en chevauche un autre {overlaps[:4]}")
            check(not errors, f"{tag} : aucune erreur JavaScript " + "; ".join(errors[:3]))
            if width == 390:
                (ROOT / "build").mkdir(exist_ok=True)
                await page.screenshot(path=str(ROOT / "build/tableau-390.png"), full_page=True)
            await ctx.close()

        # 2 bis. longue période (messages Telegram sur 200 jours), sur téléphone : les noms de jour du graphique des
        # heures s'espacent (par semaines entières) au lieu de se chevaucher
        court, state["data"] = state["data"], fixture(200)
        for width in (360, 390):
            ctx, page, errors = await new_page(width)
            await page.goto(url + "#cle=" + CLE)
            await page.wait_for_selector("#tableau:not([hidden]) [data-draw='chart-heures'] svg", timeout=15000)
            await page.wait_for_timeout(300)
            overlaps = await page.evaluate(CHEVAUCHEMENTS)
            jours = await page.eval_on_selector_all("[data-draw='chart-heures'] .vg-axis text[text-anchor='start']", "els => els.length")
            check(not overlaps and jours >= 3, f"{width} px, 200 jours : {jours} noms de jour, aucun texte qui en chevauche un autre {overlaps[:4]}")
            check(not errors, f"{width} px, 200 jours : aucune erreur JavaScript " + "; ".join(errors[:3]))
            await ctx.close()
        state["data"] = court

        # 3. mise à jour en direct : un signalement annoncé, un nouveau couple apparaît, surligné
        ctx, page, errors = await new_page(820)
        await page.goto(url + "#cle=" + CLE)
        await page.wait_for_selector("#tableau:not([hidden]) tbody[data-draw='table-paires'] tr", timeout=15000)
        rows_before = await page.evaluate("document.querySelectorAll(\"tbody[data-draw='table-paires'] tr\").length")
        nouveau = copy.deepcopy(state["data"])
        nouveau["totaux"][0]["n"] += 1
        nouveau["totaux"][0]["dernier"] = "2026-11-18T08:30:00Z"
        p0 = nouveau["paires"][-1]
        nouveau["paires"].append({**p0, "at": "2026-11-18T08:20:00Z", "seq": 1, "seq2": 3, "k": 2, "dt": 6})
        state["data"] = nouveau
        await page.evaluate("window.__signalement({ new: { at: '2026-11-18T08:30:00Z' } })")
        await attendre(page, "document.querySelectorAll(\"tbody[data-draw='table-paires'] tr.vg-nouveau\").length === 1")
        rows_after = await page.evaluate("document.querySelectorAll(\"tbody[data-draw='table-paires'] tr\").length")
        check(rows_after == rows_before + 1, f"temps réel : nouveau couple affiché ({rows_before} → {rows_after}) et surligné")
        check(not errors, "temps réel : aucune erreur JavaScript " + "; ".join(errors[:3]))

        # 4. clé refusée : retour à l'accès privé, clé oubliée
        state["status"] = 401
        await page.evaluate("window.__signalement({ new: { at: '2026-11-18T08:31:00Z' } })")
        await page.wait_for_selector("#porte:not([hidden])", timeout=12000)
        check("refusée" in (await page.text_content("#porte-erreur") or ""), "clé refusée : message et accès privé")
        check(await page.evaluate("localStorage.getItem('vigie.tableau.cle')") is None, "clé refusée : clé oubliée sur l'appareil")
        await ctx.close()

        # 5. visites de l'app pas branchées, refusées par Cloudflare, fonction pas encore à jour, aucune visite : un
        #    message, le reste du tableau intact, rien de masqué compté comme vide
        complet, state["status"] = state["data"], 200
        # fonction « stats » plus ancienne que la page : visites sans comparaison, qui se cache sans laisser de vide
        state["data"] = {**complet, "visites": {k: v for k, v in complet["visites"].items() if k != "comparaison"}}
        ctx, page, errors = await new_page(390)
        await page.goto(url + "#cle=" + CLE)
        await page.wait_for_selector("[data-draw='chart-visites-pays'] svg", timeout=15000)
        empty = await page.evaluate(VIDES)
        check(await page.is_hidden("#fig-visites-cloudflare") and await page.is_visible("#visites-contenu") and not empty and not errors,
              f"visites sans comparaison : partie masquée, rien de vide {empty}")
        await ctx.close()
        for cas, visites_cas, attendu in (
            ("absentes", {"etat": "absent"}, "CLOUDFLARE_ANALYTICS_TOKEN"),
            ("refusées", {"etat": "erreur", "code": "jeton", "message": "Cloudflare refuse le jeton : il lui faut la permission « Account Analytics : Read »."}, "Account Analytics"),
            ("fonction ancienne", None, "Bot Telegram"),
            ("aucune visite", {**complet["visites"], "heures": []}, "Aucune visite"),
        ):
            state["data"] = {k: v for k, v in complet.items() if k != "visites"}
            if visites_cas is not None:
                state["data"]["visites"] = visites_cas
            ctx, page, errors = await new_page(390)
            await page.goto(url + "#cle=" + CLE)
            await page.wait_for_selector("#tableau:not([hidden]) [data-draw='chart-carte'] svg", timeout=15000)
            await page.wait_for_timeout(300)
            msg = await page.text_content("[data-draw='visites-etat']") or ""
            check(attendu in msg and await page.is_visible("[data-draw='visites-etat']"), f"visites {cas} : message « {msg[:70]}… »")
            check(await page.is_hidden("#visites-contenu") and await page.is_hidden("#visites-resume"), f"visites {cas} : chiffres et graphiques masqués")
            check(await page.evaluate("document.querySelectorAll('[data-draw^=\"chart-\"] svg').length") == 6, f"visites {cas} : les 6 autres graphiques")
            empty = await page.evaluate(VIDES)
            check(not empty and not await page.evaluate(CHEVAUCHEMENTS), f"visites {cas} : rien de vide ni de chevauché {empty}")
            check(not errors, f"visites {cas} : aucune erreur JavaScript " + "; ".join(errors[:3]))
            await ctx.close()
        state["data"] = complet

        # statistiques impossibles à charger dès l'ouverture : la partie Visites dit pourquoi, pas « Chargement… »
        state["status"] = 500
        ctx, page, errors = await new_page(390)
        await page.goto(url + "#cle=" + CLE)
        ok = await attendre(page, "document.querySelector('#etat').dataset.etat === 'erreur'")
        msg = await page.text_content("[data-draw='visites-etat']") or ""
        check(ok and "pas encore chargées (serveur 500)" in msg and await page.is_visible("[data-draw='visites-etat']"),
              f"statistiques en erreur : la partie Visites le dit « {msg} »")
        await ctx.close()
        state["status"] = 200

        # 6. accès depuis l'app : rien de visible sans clé, cinq appuis sur le titre de la vitesse apprise ouvrent la
        #    page ; avec une clé gardée sur l'appareil, un lien « Apprentissage » en bas de la légende
        ctx = await browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
        await ctx.route(re.compile(r"^https?://(?!127\.0\.0\.1[:/])"), lambda r: r.abort())   # app hors ligne : rien ne sort
        page = await ctx.new_page()
        app = url.rsplit("apprentissage/", 1)[0]
        await page.goto(app)
        await page.click("#btnLegend")
        await page.wait_for_selector("#titreVitesse", timeout=15000)
        check(await page.locator("#lienApprentissage").count() == 0, "app sans clé : aucun lien vers l'apprentissage")
        for _ in range(4):
            await page.click("#titreVitesse")
        await page.wait_for_timeout(300)
        check("apprentissage" not in page.url, "app : quatre appuis ne suffisent pas")
        await page.click("#titreVitesse")
        await page.wait_for_url("**/apprentissage/", timeout=10000)
        await page.wait_for_selector("#porte:not([hidden])", timeout=10000)
        check(True, "app : cinq appuis ouvrent la page, qui demande la clé")
        await page.evaluate(f"localStorage.setItem('vigie.tableau.cle', '{CLE}')")
        await page.goto(app)
        await page.click("#btnLegend")
        await page.wait_for_selector("#titreVitesse", timeout=15000)
        href = await page.get_attribute("#lienApprentissage", "href") if await page.locator("#lienApprentissage").count() else None
        check(href == "apprentissage/", "app avec clé : lien « Apprentissage » dans la légende")
        await ctx.close()
        await browser.close()

    print(f"{sum(results)}/{len(results)} vérifications réussies")
    sys.exit(0 if all(results) else 1)


asyncio.run(main())
