"""
Où en est le passage de GitHub Pages à Cloudflare Pages ? Lecture seule : rien n'est modifié.
    python3 tools/hebergement.py [vigie-lausanne.ch]

Lancé à la demande par le workflow « Hébergement » (Actions → Hébergement → Run workflow) : le résumé du run
montre les serveurs DNS, DNSSEC, les enregistrements du domaine, l'hébergeur qui répond, les redirections de www
et du http, la copie Cloudflare (vigie-lausanne.pages.dev), puis l'étape suivante du plan de migration.
Le DNS est lu en DNS-over-HTTPS (dns.google), comme le verrait n'importe quel visiteur.

Tant que le DNS est chez Infomaniak, il écrit aussi zone-cloudflare.txt : la zone recopiée telle quelle depuis le
serveur DNS d'Infomaniak (dig), au format à importer dans Cloudflare (DNS → Records → Import and Export), toutes
les entrées en « DNS only ». Le workflow la joint au run (artefact « zone-cloudflare »).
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
# Entrées de la zone chez Infomaniak (capture du 23.11.2026), hors NS du domaine que Cloudflare remplace par les
# siens : site (GitHub), e-mail Infomaniak (MX, SPF, DKIM, DMARC, SRV, configuration auto), vérification GitHub.
ZONE = [("@", ("A", "AAAA", "MX", "TXT")), ("www", ("CNAME",)), ("autoconfig", ("CNAME",)),
        ("autodiscover", ("CNAME",)), ("_dmarc", ("TXT",)), ("20261024._domainkey", ("TXT",)),
        (f"_github-pages-challenge-{PROPRIO}", ("TXT",))] + [
        (f"_{s}._tcp", ("SRV",)) for s in ("imap", "imaps", "pop3", "pop3s", "submission", "submissions")]
FICHIER_ZONE = "zone-cloudflare.txt"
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


def zone_cloudflare(serveur):
    """Lignes de la zone au format BIND, lues sur le serveur qui fait autorité (valeurs exactes, TXT longs compris).
    A, AAAA et CNAME sont marqués « DNS only » : ils pointent encore vers GitHub jusqu'à la bascule."""
    lignes = []
    for nom, types in ZONE:
        fqdn = f"{DOMAINE}." if nom == "@" else f"{nom}.{DOMAINE}."
        for type_ in types:
            suffixe = " ; cf_tags=cf-proxied:false" if type_ in ("A", "AAAA", "CNAME") else ""
            lignes += [ligne + suffixe for ligne in dig_lignes(serveur, fqdn, type_)]
    return lignes


def dnssec_detail(serveurs):
    """DNSSEC vu de près : DS au registre (serveur de .ch) et, chez les serveurs du domaine, clés et CDS publiés.
    Le registre .ch (Switch) relit chaque jour les CDS et active tout seul un DS publié de façon stable plus de trois
    jours : tant que les serveurs du domaine publient un CDS, désactiver DNSSEC chez le registraire ne tient pas."""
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
    cds_actif = False
    ds_reg, cles = [], []
    if shutil.which("dig") and ns:
        ds_reg, ttl, cles, cds, suppression, debut = dnssec_detail(ns)
        cds_actif = bool(cds) and not suppression
        signe = f", signé depuis le {debut}" if debut else ""
        dire(f"| DNSSEC en détail | registre .{DOMAINE.rsplit('.', 1)[-1]} : "
             f"{f'DS ×{len(ds_reg)} (durée en cache {ttl} s{signe})' if ds_reg else 'aucun DS'} · {ns[0]} : "
             f"{f'zone signée (DNSKEY ×{len(cles)})' if cles else 'zone non signée'}, "
             f"{'CDS de suppression' if suppression else f'CDS ×{len(cds)} publié' if cds else 'aucun CDS'} |")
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
    dire(f"| Copie Cloudflare {COPIE} | {'✓ en ligne' if statut_copie == 200 else '✗ ' + (f'HTTP {statut_copie}' if statut_copie else 'pas encore déployée')} |")
    if v_site and v_copie:
        meme = "✓ même version" if v_site == v_copie else "≠ versions différentes (relance Déploiement)"
        dire(f"| Version de l'app (site / copie) | `{v_site}` / `{v_copie}` · {meme} |")
    if statut == 200 and servi == "Cloudflare":
        # Web Analytics : Cloudflare ajoute son code de comptage (beacon) dans la page d'accueil quand il est activé
        compteur = b"cloudflareinsights.com" in accueil or b"/cdn-cgi/rum" in accueil
        dire(f"| Statistiques de visite (Web Analytics) | {'✓ code de comptage présent dans la page' if compteur else '✗ pas de code de comptage dans la page (Workers & Pages → vigie-lausanne → Metrics → Web Analytics)'} |")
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

    if casse:
        suite = ("⚠️ Le domaine ne répond plus : DNSSEC est encore actif alors que les serveurs DNS ont changé. "
                 "Désactive DNSSEC tout de suite dans le tableau de bord du domaine chez Infomaniak.")
    elif servi == "Cloudflare":
        if not www_ok:
            suite = "Étape 8 (fin) : fais renvoyer www vers le domaine principal (redirection dans Cloudflare)."
        elif not https_ok:
            suite = "Active « Always Use HTTPS » dans Cloudflare (SSL/TLS → Edge Certificates)."
        elif not ds:
            suite = ("Étapes 9 et 10 : trois jours après la bascule, demande à Claude de retirer GitHub Pages du "
                     "déploiement, puis réactive DNSSEC (dans Cloudflare, puis l'enregistrement DS chez Infomaniak).")
        else:
            suite = "Migration terminée : le site est servi par Cloudflare et DNSSEC est actif. ✓"
    elif servi == "GitHub Pages":
        if prov == "Cloudflare":
            suite = ("Étapes 7 et 8 : attends que Cloudflare affiche le domaine actif et le certificat Universal SSL "
                     "actif (SSL/TLS → Edge Certificates), puis fais la bascule à une heure creuse.")
        elif prov.startswith("mélange"):
            suite = "Changement de serveurs DNS en cours (jusqu'à 24 h). Relance ce contrôle plus tard."
        else:
            restes = []
            if ds:
                restes.append("étape 1 : désactive DNSSEC chez Infomaniak, puis attends au moins 24 h"
                              + (" (Infomaniak publie un CDS : le registre .ch remet DNSSEC tout seul après 3 jours, "
                                 "le jour J doit donc venir avant)" if cds_actif else ""))
            if statut_copie != 200:
                restes.append("étape 3 : prépare Cloudflare (compte, jeton, 2 secrets GitHub), puis relance Déploiement")
            suite = ("À faire avant le jour J — " + " ; ".join(restes) + "." if restes else
                     "Prêt pour le jour J (étapes 5 à 8), à condition que DNSSEC soit désactivé depuis au moins 24 h"
                     + (" et au plus 2 jours : Infomaniak publie un CDS, le registre .ch remet DNSSEC tout seul après "
                        "3 jours" if cds_actif else "") + ".")
    else:
        suite = "Le site ne répond pas en HTTPS : vérifie les derniers changements DNS (ou attends le certificat)."
    dire(f"**Étape suivante :** {suite}")
    if mx and prov != "Infomaniak":
        dire()
        dire("Le domaine reçoit des e-mails (MX) : vérifie que les entrées MX et TXT ci-dessus existent aussi dans Cloudflare.")
    if prov == "Infomaniak" and ns and shutil.which("dig"):
        lignes = zone_cloudflare(ns[0])
        # en-tête en ASCII : l'importeur de Cloudflare n'a besoin que des lignes, autant ne lui donner rien d'exotique
        entete = [f"; Zone {DOMAINE} lue sur {ns[0]} : {len(lignes)} entrees a importer dans Cloudflare",
                  "; (DNS > Records > Import and Export). A, AAAA et CNAME en DNS only (cf_tags)."]
        with open(FICHIER_ZONE, "w", encoding="utf-8") as f:
            f.write("\n".join(entete + lignes) + "\n")
        dire()
        dire(f"### Zone à importer dans Cloudflare ({len(lignes)} entrées, fichier joint « zone-cloudflare »)")
        dire()
        dire("```text")
        for ligne in entete + lignes:
            dire(ligne)
        dire("```")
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
