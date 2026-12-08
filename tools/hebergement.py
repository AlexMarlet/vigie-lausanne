"""
État de l'hébergement de vigie-lausanne.ch (Cloudflare Pages, DNS chez Cloudflare). Lecture seule : rien n'est modifié.
    python3 tools/hebergement.py [vigie-lausanne.ch]

Lancé par le workflow « Hébergement », toutes les 6 heures et à la demande (Actions → Hébergement → Run workflow) :
le résumé du run montre les serveurs DNS, DNSSEC, les enregistrements du domaine, l'hébergeur qui répond (avec et
sans cache DNS), les redirections de www et du http, l'adresse technique vigie-lausanne.pages.dev, le compteur de
visites, puis ce qui reste à faire (GitHub Pages ne sert plus le site depuis le 3 décembre 2026). Le run échoue, et GitHub
envoie un e-mail, si le site ne répond plus ou si DNSSEC revient sans correspondre aux serveurs DNS du domaine.
Le DNS est lu en DNS-over-HTTPS (dns.google), comme le verrait n'importe quel visiteur.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

DOMAINE = (sys.argv[1] if len(sys.argv) > 1 else "vigie-lausanne.ch").strip().lower().rstrip(".")
COPIE = os.environ.get("VIGIE_COPIE") or "https://vigie-lausanne.pages.dev/"   # adresse pages.dev du projet
PROPRIO = (os.environ.get("GITHUB_REPOSITORY_OWNER") or "alexmarlet").lower()
UA = "vigie-hebergement (+https://github.com/AlexMarlet/vigie-lausanne)"
TYPES = {"A": 1, "NS": 2, "CNAME": 5, "MX": 15, "TXT": 16, "AAAA": 28, "DS": 43, "CAA": 257}
HEBERGEURS = {"github.com": "GitHub Pages", "cloudflare": "Cloudflare"}
sortie: list[str] = []


def dire(texte=""):
    print(texte, flush=True)
    sortie.append(texte)


def dns(nom, type_):
    """(code de réponse, réponse validée par DNSSEC, valeurs). Code 2 = SERVFAIL, None = requête impossible."""
    url = "https://dns.google/resolve?" + urllib.parse.urlencode({"name": nom, "type": type_})
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": UA}), timeout=20) as r:
            rep = json.load(r)
    except (urllib.error.URLError, OSError, ValueError):
        return None, False, []
    valeurs = [a["data"].rstrip(".").strip('"') for a in rep.get("Answer", []) if a.get("type") == TYPES[type_]]
    return rep.get("Status"), bool(rep.get("AD")), sorted(valeurs)


def http(url):
    """(statut HTTP, hébergeur d'après l'en-tête Server, adresse finale, début du contenu) ; statut None sans réponse."""
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            serveur = (r.headers.get("Server") or "").lower()
            return r.status, HEBERGEURS.get(serveur, serveur or "?"), r.geturl(), r.read(400_000)
    except urllib.error.HTTPError as e:
        serveur = (e.headers.get("Server") or "").lower()
        return e.code, HEBERGEURS.get(serveur, serveur or "?"), e.geturl(), b""
    except (urllib.error.URLError, OSError, ValueError) as e:
        return None, None, None, str(getattr(e, "reason", e)).encode()


# Robots des messageries qui lisent la page pour faire l'aperçu d'un lien partagé (og:image)
ROBOTS_APERCU = {
    "WhatsApp": "WhatsApp/2.24.24.80 A",
    "Telegram": "TelegramBot (like TwitterBot)",
    "Facebook": "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
}


def lire(url, ua):
    """(statut HTTP, type de contenu, contenu) avec ce User-Agent ; statut None sans réponse."""
    req = urllib.request.Request(url, headers={"User-Agent": ua})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, r.headers.get("Content-Type") or "", r.read(2_000_000)
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get("Content-Type") or "", b""
    except (urllib.error.URLError, OSError, ValueError):
        return None, "", b""


def apercu_lien():
    """Ce que voit chaque robot : la page, son og:image, puis l'image (moins de 300 Ko pour WhatsApp)."""
    morceaux = []
    for nom, ua in ROBOTS_APERCU.items():
        st, _, page = lire(f"https://{DOMAINE}/", ua)
        m = re.search(rb'<meta property="og:image" content="([^"]+)"', page)
        if st != 200 or not m:
            morceaux.append(f"{nom} ✗ page {'HTTP ' + str(st) if st else 'sans réponse'}" + ("" if st != 200 else ", sans og:image"))
            continue
        img = m.group(1).decode().replace("&amp;", "&")
        st2, typ, data = lire(img, ua)
        ok = st2 == 200 and typ.startswith("image/") and 0 < len(data) <= 300_000
        morceaux.append(f"{nom} {'✓' if ok else '✗'} `{img.rsplit('/', 1)[-1]}` "
                        f"({'HTTP ' + str(st2) if st2 else 'sans réponse'}, {typ.split(';')[0] or '?'}, {len(data) // 1024} Ko)")
    return " · ".join(morceaux)


def version(base):
    """Version de l'app servie (VERSION du service worker), ou None."""
    statut, _, _, corps = http(base + "sw.js")
    m = re.search(rb'const VERSION = "([0-9a-f]{6,})"', corps) if statut == 200 else None
    return m.group(1).decode() if m else None


def fournisseur(serveurs):
    noms = {("Infomaniak" if re.search(r"infomaniak\.(ch|com)$", s) else
             "Cloudflare" if s.endswith(".ns.cloudflare.com") else s) for s in serveurs}
    return noms.pop() if len(noms) == 1 else ("mélange (changement en cours)" if noms else "aucun")


def liste(valeurs):
    return ", ".join(f"`{v}`" for v in valeurs) if valeurs else "—"


def dig_lignes(serveur, fqdn, type_, garder=None):
    """Réponses d'un serveur précis, sans récursion : lignes « nom TTL IN TYPE données » ([] si rien ou sans dig).
    garder="RRSIG" demande aussi les signatures DNSSEC et ne garde qu'elles."""
    options = ["+dnssec"] if garder else []
    try:
        rep = subprocess.run(["dig", "+noall", "+answer", "+norecurse", *options, f"@{serveur}", fqdn, type_],
                             capture_output=True, text=True, timeout=30).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    return [ligne.rstrip() for ligne in rep.splitlines()
            if len(ligne.split()) > 4 and ligne.split()[0].lower() == fqdn.lower()
            and ligne.split()[3] == (garder or type_)]


def direct(url, serveur):
    """Ce que reçoit un nouveau visiteur, sans aucun cache DNS : l'adresse vient du serveur DNS du domaine lui-même,
    puis une requête sur cette adresse, sans suivre les redirections. → (adresse, statut HTTP, hébergeur, redirection) ;
    adresse None si le serveur ne donne pas d'adresse (CNAME vers l'extérieur, par exemple)."""
    morceaux = urllib.parse.urlsplit(url)
    hote, port = morceaux.hostname, 443 if morceaux.scheme == "https" else 80
    ips = [ligne.split()[4] for ligne in dig_lignes(serveur, hote + ".", "A")]
    if not ips:
        return None, None, None, None
    try:
        entetes = subprocess.run(["curl", "-sS", "-o", "/dev/null", "-D", "-", "--max-time", "20", "-A", UA,
                                  "--resolve", f"{hote}:{port}:{ips[0]}", url],
                                 capture_output=True, text=True, timeout=30).stdout
    except (OSError, subprocess.SubprocessError):
        return ips[0], None, None, None
    statut = re.search(r"^HTTP/\S+ (\d{3})", entetes, re.M)
    nom = re.search(r"^server:\s*(.+?)\s*$", entetes, re.M | re.I)
    lieu = re.search(r"^location:\s*(\S+)", entetes, re.M | re.I)
    nom = nom.group(1).lower() if nom else ""
    return (ips[0], int(statut.group(1)) if statut else None, HEBERGEURS.get(nom, nom or "?"),
            lieu.group(1) if lieu else None)




def resume_ds(lignes):
    """« 2371 13 2 52C35EDF… » (clé, algorithme, type de hash, début du hash) pour chaque ligne DS ou CDS."""
    vus = []
    for ligne in lignes:
        p = ligne.split()
        if len(p) >= 8:
            r = f"{p[4]} {p[5]} {p[6]} {''.join(p[7:]).upper()[:8]}…"
            if r not in vus:
                vus.append(r)
    return ", ".join(f"`{r}`" for r in vus)


def dnssec_detail(serveurs):
    """DNSSEC vu de près : DS au registre (serveur de .ch) et, chez les serveurs du domaine, clés et CDS publiés.
    Le registre .ch (Switch) relit chaque jour les CDS et active tout seul le DS : dès le relevé suivant si l'hébergeur
    DNS confirme le CDS par un signal signé (RFC 9615, `_dsboot`, ce que fait Cloudflare), sinon après plus de trois
    jours sans changement. Tant que les serveurs du domaine publient un CDS, désactiver DNSSEC chez le registraire ne
    tient pas."""
    fqdn = DOMAINE + "."
    parents = dns(DOMAINE.rsplit(".", 1)[-1], "NS")[2]
    ds = dig_lignes(parents[0], fqdn, "DS") if parents else []
    cles = dig_lignes(serveurs[0], fqdn, "DNSKEY") if serveurs else []
    cds = dig_lignes(serveurs[0], fqdn, "CDS") if serveurs else []
    suppression = bool(cds) and all(ligne.split()[4] == "0" for ligne in cds)   # CDS « 0 0 0 00 » : retirer le DS
    ttl = ds[0].split()[1] if ds else None
    # début de validité de la signature du DS par le registre : le DS existe au moins depuis ce moment
    sig = dig_lignes(parents[0], fqdn, "DS", garder="RRSIG") if ds and parents else []
    debut = None
    if sig and len(sig[0].split()) > 9 and re.fullmatch(r"\d{14}", sig[0].split()[9]):
        d = sig[0].split()[9]
        debut = f"{d[6:8]}.{d[4:6]}.{d[0:4]} {d[8:10]}:{d[10:12]} UTC"
    return ds, ttl, cles, cds, suppression, debut


def main():
    dire(f"## Hébergement de {DOMAINE}")
    dire()
    _, _, ns = dns(DOMAINE, "NS")
    statut_a, valide, a = dns(DOMAINE, "A")
    _, _, aaaa = dns(DOMAINE, "AAAA")
    statut_ds, _, ds = dns(DOMAINE, "DS")
    _, _, www_cname = dns("www." + DOMAINE, "CNAME")
    _, _, www_a = dns("www." + DOMAINE, "A")
    _, _, mx = dns(DOMAINE, "MX")
    _, _, txt = dns(DOMAINE, "TXT")
    _, _, caa = dns(DOMAINE, "CAA")
    _, _, defi = dns(f"_github-pages-challenge-{PROPRIO}.{DOMAINE}", "TXT")
    prov = fournisseur(ns)
    casse = statut_a == 2 and bool(ds)

    dire("| | |")
    dire("|---|---|")
    dire(f"| Serveurs DNS | **{prov}** ({liste(ns)}) |")
    etat_dnssec = ("✗ **cassé** : le domaine ne se résout plus (SERVFAIL)" if casse else
                   f"activé{' et validé' if valide else ''} (enregistrement DS au registre)" if ds else
                   "inconnu (lecture impossible)" if statut_ds is None else "désactivé")
    dire(f"| DNSSEC | {etat_dnssec} |")
    ds_reg, cles, cds = [], [], []
    if shutil.which("dig") and ns:
        ds_reg, ttl, cles, cds, suppression, debut = dnssec_detail(ns)
        signe = f", signé depuis le {debut}" if debut else ""
        dire(f"| DNSSEC en détail | registre .{DOMAINE.rsplit('.', 1)[-1]} : "
             f"{f'DS {resume_ds(ds_reg)} (durée en cache {ttl} s{signe})' if ds_reg else 'aucun DS'} · {ns[0]} : "
             f"{f'zone signée (DNSKEY ×{len(cles)})' if cles else 'zone non signée'}, "
             f"{'CDS de suppression' if suppression else f'CDS {resume_ds(cds)} publié' if cds else 'aucun CDS'} |")
        if ds_reg and cds and not suppression and resume_ds(ds_reg) != resume_ds(cds):
            dire(f"| DS et CDS | ≠ le DS du registre ne correspond pas à celui que publie {ns[0]} |")
    dire(f"| A / AAAA | {liste(a)} / {liste(aaaa)} |")
    dire(f"| www | {'CNAME ' + liste(www_cname) if www_cname else liste(www_a)} |")
    dire(f"| MX (e-mail) | {liste(mx)} |")
    dire(f"| TXT | {liste(txt)} |")
    if caa:
        dire(f"| CAA | {liste(caa)} |")
    dire(f"| Vérification GitHub (TXT `_github-pages-challenge-{PROPRIO}`) | {'✓ présente' if defi else '✗ absente'} |")
    autres = []                                # sous-domaines courants (e-mail…) à recopier aussi dans Cloudflare
    for sous in ("autoconfig", "autodiscover", "_dmarc", "mail", "webmail", "ftp"):
        for type_ in ("CNAME", "A", "TXT"):
            _, _, vals = dns(f"{sous}.{DOMAINE}", type_)
            if vals:
                autres.append(f"`{sous}` {type_} {liste(vals)}")
                break
    if autres:
        dire(f"| Autres entrées | {' · '.join(autres)} |")

    statut, servi, _, accueil = http(f"https://{DOMAINE}/")
    _, _, www_fin, _ = http(f"https://www.{DOMAINE}/")
    _, _, http_fin, _ = http(f"http://{DOMAINE}/")
    www_ok = bool(www_fin) and urllib.parse.urlsplit(www_fin).hostname == DOMAINE
    https_ok = bool(http_fin) and http_fin.startswith("https://")
    statut_copie, _, _, _ = http(COPIE)
    v_site, v_copie = version(f"https://{DOMAINE}/"), version(COPIE)
    dire(f"| Site https://{DOMAINE}/ | {'HTTP ' + str(statut) + ' · servi par **' + str(servi) + '**' if statut else '✗ pas de réponse'} |")
    dire(f"| www → {DOMAINE} | {'✓' if www_ok else '✗ ' + (www_fin or 'pas de réponse')} |")
    dire(f"| http → https | {'✓' if https_ok else '✗ ' + (http_fin or 'pas de réponse')} |")
    dire(f"| Adresse technique {COPIE} | {'✓ en ligne' if statut_copie == 200 else '✗ ' + (f'HTTP {statut_copie}' if statut_copie else 'pas de réponse')} |")
    if v_site and v_copie:
        meme = "✓ même version" if v_site == v_copie else "≠ versions différentes (relance Déploiement)"
        dire(f"| Version de l'app (domaine / adresse technique) | `{v_site}` / `{v_copie}` · {meme} |")
    if statut == 200 and servi == "Cloudflare":
        # Web Analytics : Cloudflare ajoute son code de comptage (beacon) dans la page d'accueil quand il est activé
        compteur = b"cloudflareinsights.com" in accueil or b"/cdn-cgi/rum" in accueil
        dire(f"| Statistiques de visite (Web Analytics) | {'✓ code de comptage présent dans la page' if compteur else '✗ pas de code de comptage dans la page (Workers & Pages → vigie-lausanne → Metrics → Web Analytics)'} |")
    if statut == 200:
        dire(f"| Aperçu du lien, vu par les messageries | {apercu_lien()} |")
    # Les lignes ci-dessus passent par des résolveurs qui gardent les adresses en cache (jusqu'à 1 h après un
    # changement). Celle-ci demande l'adresse au serveur DNS du domaine : c'est ce que voit un nouveau visiteur.
    cache, d_statut = None, None
    sans_cache = bool(ns) and bool(shutil.which("dig")) and bool(shutil.which("curl"))
    if sans_cache:
        d_ip, d_statut, d_servi, _ = direct(f"https://{DOMAINE}/", ns[0])
        w_ip, w_statut, _, w_lieu = direct(f"https://www.{DOMAINE}/", ns[0])
        h_ip, h_statut, _, h_lieu = direct(f"http://{DOMAINE}/", ns[0])
        morceaux = [f"site : {'HTTP ' + str(d_statut) + ' · servi par **' + str(d_servi) + '**' if d_statut else '✗ pas de réponse'} ({d_ip})"
                    if d_ip else "site : pas d'adresse"]
        if w_ip:
            www_direct = bool(w_lieu) and urllib.parse.urlsplit(w_lieu).hostname == DOMAINE
            morceaux.append(f"www : {'✓ renvoie vers ' + DOMAINE if www_direct else '✗ ' + (f'HTTP {w_statut}' if w_statut else 'pas de réponse')}")
            www_ok = www_direct
        if h_ip:
            https_direct = bool(h_lieu) and h_lieu.startswith("https://")
            morceaux.append(f"http → https : {'✓' if https_direct else '✗ ' + (f'HTTP {h_statut}' if h_statut else 'pas de réponse')}")
            https_ok = https_direct
        dire(f"| Sans cache (adresses de `{ns[0]}`) | {' · '.join(morceaux)} |")
        if d_statut and d_servi != servi:
            cache, servi = servi, d_servi
    dire()
    if cache:
        dire(f"Changement en cours : les nouveaux visiteurs arrivent chez **{servi}**, ceux dont le résolveur garde encore "
             f"l'ancienne adresse chez **{cache}** (une heure au plus).")
        dire()

    repond = statut == 200 or d_statut == 200
    if casse or (ds_reg and not cles):
        suite = ("⚠️ DNSSEC est actif au registre .ch mais la zone n'est pas signée par les serveurs DNS du domaine : "
                 "le domaine ne répond plus pour une partie des visiteurs. Désactive DNSSEC tout de suite chez Infomaniak "
                 "(page du domaine → Options → DNSSEC). Pour l'étape 10, l'ordre est : Cloudflare d'abord, Infomaniak ensuite.")
    elif not repond:
        suite = (f"⚠️ Le site ne répond pas correctement ({'HTTP ' + str(statut) if statut else 'pas de réponse'}) : regarde "
                 "Cloudflare Workers & Pages → vigie-lausanne → Deployments, et le dernier run du workflow Déploiement.")
    elif servi == "Cloudflare":
        if not www_ok:
            suite = "Fais renvoyer www vers le domaine principal (règle de redirection dans Cloudflare)."
        elif not https_ok:
            suite = "Active « Always Use HTTPS » dans Cloudflare (SSL/TLS → Edge Certificates)."
        elif not ds and cles:
            suite = ("Étape 10 (suite) : Cloudflare signe la zone"
                     + (" et publie un CDS : le registre .ch ajoutera l'enregistrement DS tout seul (en général dès le lendemain)" if cds else "")
                     + ". Pour aller plus vite, recopie l'enregistrement DS de Cloudflare chez Infomaniak (page du domaine "
                     "→ DNSSEC) et envoie une capture à Claude avant de valider.")
        elif not ds:
            suite = ("Étape 10 : réactive DNSSEC, dans Cloudflare d'abord (DNS → Settings → Enable DNSSEC), puis "
                     "recopie l'enregistrement DS chez Infomaniak. Envoie une capture à Claude avant de valider.")
        else:
            suite = "Migration terminée : le site est servi par Cloudflare et DNSSEC est actif. ✓"
    elif statut:
        suite = (f"Le site n'est pas servi par Cloudflare ({servi}) : vérifie dans Cloudflare Workers & Pages → "
                 "vigie-lausanne → Custom domains, et DNS → Records.")
    else:
        suite = "Le site ne répond pas en HTTPS : vérifie les derniers changements dans Cloudflare (DNS, domaine du projet)."
    dire(f"**Étape suivante :** {suite}")
    print(f"::notice title=Étape suivante::{suite}", flush=True)

    # Surveillance (toutes les 6 h) : le run échoue, et GitHub envoie un e-mail, si le site ne répond plus ou si
    # DNSSEC est revenu sans correspondre aux serveurs DNS du domaine.
    alertes = []
    site_ok = statut == 200 or d_statut == 200
    if not site_ok:
        time.sleep(30)                         # une coupure de quelques secondes ne doit réveiller personne
        site_ok = http(f"https://{DOMAINE}/")[0] == 200 or (sans_cache and direct(f"https://{DOMAINE}/", ns[0])[1] == 200)
    if not site_ok:
        alertes.append(f"le site https://{DOMAINE}/ ne répond plus (deux essais à 30 s d'intervalle)")
    if casse or (ds_reg and not cles):
        alertes.append("DNSSEC est revenu au registre .ch sans correspondre aux serveurs DNS du domaine : le domaine "
                       "ne répond plus pour une partie des visiteurs (et des e-mails). Désactive DNSSEC tout de suite "
                       "chez Infomaniak (page du domaine → Options → DNSSEC)")
    if alertes:
        dire()
        dire("## ⚠️ Alerte")
        for a in alertes:
            dire(f"- {a}")
            print(f"::error title=Vigie : alerte hébergement::{a}", flush=True)

    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as f:
            f.write("\n".join(sortie) + "\n")
    if alertes:
        sys.exit(1)


if __name__ == "__main__":
    main()
