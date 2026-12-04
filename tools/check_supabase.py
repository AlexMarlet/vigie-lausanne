"""
Vérifie que la base Supabase est prête pour l'app, sans rien y écrire.
    python3 tools/check_supabase.py
Lancé à chaque déploiement : signale un schéma manquant au lieu de publier une app muette.
"""
import json
import pathlib
import sys
import urllib.error
import urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from build_app import public_config  # noqa: E402

url, key = public_config()
if not url:
    print("Pas de configuration Supabase : l'app sera publiée en mode local.")
    sys.exit(0)


def call(method, path, body=None, extra=None):
    req = urllib.request.Request(url + path, method=method, headers={"apikey": key, "Content-Type": "application/json", **(extra or {})},
                                 data=json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()
    except Exception as e:  # réseau
        return 0, str(e)


problems = []
status, body = call("GET", "/rest/v1/signalements?select=id&limit=1")
if status == 0:
    print(f"::warning title=Supabase::Supabase injoignable depuis cette machine ({body[:120]})")
    sys.exit(1)
if status == 200:
    print("✓ table signalements lisible avec la clé publishable")
else:
    problems.append(f"table signalements inaccessible (HTTP {status}) : exécute supabase/schema.sql. Détail : {body[:200]}")

# identifiant d'appareil volontairement invalide : la fonction refuse avant toute écriture
status, body = call("POST", "/rest/v1/rpc/signaler", {"p_kind": "controle", "p_stop_id": "flon", "p_device": "verification"})
if "Appareil non reconnu" in body:
    print("✓ fonction signaler() en place (refuse un identifiant invalide)")
else:
    problems.append(f"fonction signaler() absente ou inattendue (HTTP {status}) : exécute supabase/schema.sql. Détail : {body[:200]}")

# version du schéma : sens des signalements et tendances apprises (supabase/schema.sql d'octobre 2026)
s1, _ = call("GET", "/rest/v1/signalements?select=direction&limit=1")
s2, _ = call("GET", "/rest/v1/tendances?select=line&limit=1")
s3, body = call("POST", "/rest/v1/rpc/signaler", {"p_kind": "controle", "p_stop_id": "flon", "p_device": "verification",
                                                   "p_direction": "croisettes", "p_seq": 6})
if s1 == 200 and s2 == 200 and "Appareil non reconnu" in body:
    print("✓ sens des signalements et tendances apprises en place")
elif not problems:
    problems.append("base à mettre à jour pour le sens et l'apprentissage : dans Supabase, relance supabase/schema.sql "
                    "puis supabase/purge.sql (l'app fonctionne en attendant, sans enregistrer le sens)")

# limite par réseau (adresse IP) : la base doit voir la vraie adresse, qu'un en-tête inventé par le client ne change pas
# (l'adresse elle-même n'est jamais écrite dans le journal ni ici)
INVENTEE = "203.0.113.7"
s4, vue = call("POST", "/rest/v1/rpc/mon_reseau", {})
if s4 == 404:
    if not problems:
        problems.append("limites anti-spam (2 par minute, 15 par jour, par réseau) pas encore en place : dans Supabase, "
                        "relance supabase/schema.sql (l'app fonctionne en attendant, avec l'ancienne limite)")
elif s4 != 200:
    problems.append(f"limite par réseau : vérification impossible (HTTP {s4}) {vue[:160]}")
elif not json.loads(vue or "null"):
    problems.append("limite par réseau inactive : la base ne voit pas l'adresse IP des visiteurs (limites par appareil seules)")
else:
    essais, contournable = [], []
    for entete in ("X-Forwarded-For", "CF-Connecting-IP"):
        st, corps = call("POST", "/rest/v1/rpc/mon_reseau", {}, {entete: INVENTEE})
        vu = json.loads(corps or "null") if st == 200 else None
        essais.append(f"{entete} inventé : HTTP {st}" + (", sans effet" if st == 200 and vu != INVENTEE else ""))
        if vu == INVENTEE:
            contournable.append(entete)
    if contournable:
        problems.append("limite par réseau contournable : l'en-tête " + " et ".join(contournable) + " inventé par le client "
                        "change l'adresse vue par la base")
    else:
        print("✓ limites anti-spam en place ; la base voit la vraie adresse (" + " ; ".join(essais) + ")")

for p in problems:
    print(f"::warning title=Supabase::{p}")
sys.exit(1 if problems else 0)
