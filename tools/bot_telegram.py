"""
Vigie — installation du bot Telegram, appelée par .github/workflows/bot.yml (sans dépendance).

    python3 tools/bot_telegram.py check     vérifie le bot et ses groupes ; sans TG_CHAT_ID : trouve les groupes où il est
    python3 tools/bot_telegram.py webhook   branche Telegram sur la fonction Supabase et la teste en ligne

Variables : TELEGRAM_BOT_TOKEN, TG_CHAT_ID (vide pendant l'installation), TG_TEST_CHAT_ID (groupes de test, séparés
par des virgules), TG_RELAIS (« test » ou « groupe » : publier les signalements de l'app ; vide : non), SUPABASE_URL
(sinon vigie.config.json). Un groupe s'écrit avec son identifiant (-100…) ou le lien d'un de ses messages (appui long
sur un message → Copier le lien) : check le traduit en identifiant.
Résultats : annotations GitHub (::notice / ::warning / ::error) ; pour check, mode=off|setup|deploy dans GITHUB_OUTPUT et
les valeurs vérifiées dans GITHUB_ENV (VIGIE_TG_CHAT_ID, VIGIE_TG_TEST_CHAT_ID, VIGIE_TG_RELAIS), que le déploiement
utilise.
TELEGRAM_API remplace https://api.telegram.org (tests).
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import pathlib
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
API = os.environ.get("TELEGRAM_API", "https://api.telegram.org").rstrip("/")
UPDATES = ["message", "edited_message", "my_chat_member"]
FAILED = False


def note(level: str, title: str, msg: str) -> None:
    global FAILED
    FAILED = FAILED or level == "error"
    print(f"::{level} title={title}::{msg}", flush=True)


def webhook_secret(token: str) -> str:
    """Même calcul que deriveSecrets() dans supabase/functions/telegram/bot.mjs."""
    return hmac.new(token.encode(), b"vigie-webhook", hashlib.sha256).hexdigest()[:48]


def supabase_url() -> str:
    url = os.environ.get("SUPABASE_URL", "").strip().rstrip("/")
    if not url:
        url = json.loads((ROOT / "vigie.config.json").read_text(encoding="utf-8")).get("supabaseUrl", "").rstrip("/")
    return url


def tg(token: str, method: str, **params):
    """Appel de l'API Bot ; renvoie result, ou lève RuntimeError avec la description de Telegram."""
    data = json.dumps(params).encode()
    req = urllib.request.Request(f"{API}/bot{token}/{method}", data=data, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            body = json.load(r)
    except urllib.error.HTTPError as e:
        try:
            body = json.load(e)
        except ValueError:
            raise RuntimeError(f"{method} : HTTP {e.code}") from None
    if not body.get("ok"):
        raise RuntimeError(f"{method} : {body.get('description', 'erreur')}")
    return body["result"]


def output(**kv) -> None:
    _append(os.environ.get("GITHUB_OUTPUT"), kv)


def export(**kv) -> None:
    """Variables d'environnement des étapes suivantes du workflow."""
    _append(os.environ.get("GITHUB_ENV"), kv)


def _append(path: str | None, kv: dict) -> None:
    if path:
        with open(path, "a", encoding="utf-8") as f:
            for k, v in kv.items():
                f.write(f"{k}={v}\n")


USERNAME = re.compile(r"[A-Za-z][A-Za-z0-9_]{3,31}")


def chat_ref(value: str) -> tuple[str, str]:
    """Groupe écrit dans TG_CHAT_ID / TG_TEST_CHAT_ID : son identifiant (-100…), le lien d'un de ses messages (appui long
    sur un message → Copier le lien : t.me/c/<numéro>/… si le groupe est privé, t.me/<nom>/… s'il est public) ou son nom
    public (@nom). Renvoie ("id", "-100…"), ("nom", "@nom"), ("invitation", "") ou ("?", "")."""
    v = value.strip().strip("<>\"'").strip()
    if re.fullmatch(r"-\d{5,}", v):
        return "id", v
    if re.fullmatch(r"\d{5,}", v):                  # sans le signe, ou numéro recopié d'un lien t.me/c/<numéro>/…
        return "id", ("-" if len(v) > 11 and v.startswith("100") else "-100") + v
    m = re.match(r"(?i)tg://(privatepost|resolve)\?(.*)", v)
    if m:
        q = urllib.parse.parse_qs(m.group(2))
        channel, domain = q.get("channel", [""])[0], q.get("domain", [""])[0]
        if m.group(1).lower() == "privatepost" and channel.isdigit():
            return "id", "-100" + channel
        return ("nom", "@" + domain) if USERNAME.fullmatch(domain) else ("?", "")
    m = re.match(r"(?i)(?:https?://)?(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)/(.*)", v)
    parts = [p for p in re.split(r"[?#]", m.group(1) if m else v)[0].split("/") if p]
    if not parts:
        return "?", ""
    if parts[0].startswith("+") or parts[0].lower() == "joinchat":
        return "invitation", ""
    if parts[0] == "c":
        return ("id", "-100" + parts[1]) if len(parts) > 1 and parts[1].isdigit() else ("?", "")
    if parts[0] == "s" and len(parts) > 1:          # aperçu web t.me/s/<nom>
        parts = parts[1:]
    name = parts[0][1:] if parts[0].startswith("@") else parts[0]
    if (m or len(parts) == 1) and USERNAME.fullmatch(name):
        return "nom", "@" + name
    return "?", ""


def resolve(token: str, raw: str, var: str, test: bool) -> str:
    """Identifiant du groupe désigné par raw (voir chat_ref), ou "" après une annotation (erreur, ou avertissement pour un
    groupe de test). La valeur du secret n'est jamais affichée."""
    bad = "warning" if test else "error"
    kind, ref = chat_ref(raw)
    if kind == "id":
        return ref
    if kind == "nom":
        try:
            return str(tg(token, "getChat", chat_id=ref)["id"])
        except RuntimeError as e:
            note(bad, var, f"{e} : Telegram ne connaît pas de groupe public à ce nom ; mets plutôt le lien d'un message du "
                 "groupe (appui long sur un message → Copier le lien)")
            return ""
    if kind == "invitation":
        note(bad, var, "c'est un lien d'invitation (t.me/+…), qui ne dit pas de quel groupe il s'agit : mets plutôt le lien "
             "d'un message du groupe (appui long sur un message → Copier le lien)")
    else:
        note(bad, var, "ni un identifiant (-100…) ni un lien Telegram (t.me/…) : mets le lien d'un message du groupe (appui "
             "long sur un message → Copier le lien)")
    return ""


def discover(token: str, tests: set[str]) -> tuple[dict[str, dict], dict[str, int]]:
    """Groupes où se trouve le bot, d'après ce que Telegram lui a envoyé (ajouts au groupe, messages) : les dernières
    24 h, puis jusqu'à une minute d'écoute. Le webhook éventuel est coupé pendant ce temps (le workflow le rebranche).
    Renvoie aussi le nombre de mises à jour reçues par type de discussion (diagnostic)."""
    hook = tg(token, "getWebhookInfo")
    if hook.get("url"):
        ours = hook["url"].endswith("/functions/v1/telegram")
        note("notice" if ours else "warning", "Webhook",
             ("webhook de la fonction coupé pendant la recherche" if ours else
              f"un webhook était branché sur {urllib.parse.urlsplit(hook['url']).netloc} : un autre outil utilise ce bot et "
              "recevait ses messages à la place du workflow ; il est coupé") + f" ({hook.get('pending_update_count', 0)} en attente)")
    tg(token, "deleteWebhook", drop_pending_updates=False)
    found: dict[str, dict] = {}
    seen: dict[str, int] = {}
    channels: set = set()
    offset = None
    deadline = time.time() + 60
    while True:
        params = {"timeout": 0 if offset is None else 20, "limit": 100,
                  "allowed_updates": ["message", "my_chat_member", "channel_post"]}
        if offset is not None:
            params["offset"] = offset
        updates = tg(token, "getUpdates", **params)
        for u in updates:
            offset = max(offset or 0, u["update_id"] + 1)
            m = u.get("my_chat_member")
            c = (m or u.get("message") or u.get("channel_post") or {}).get("chat") or {}
            kind = {"private": "message privé", "channel": "chaîne"}.get(c.get("type"), "groupe" if c else "autre")
            seen[kind] = seen.get(kind, 0) + 1
            if c.get("type") == "channel" and c.get("id") not in channels:
                channels.add(c.get("id"))
                note("warning", "Chaîne", f"« {c.get('title', '?')} » est une chaîne, pas un groupe : le bot n'y lit pas les "
                     "signalements des membres. Il faut l'ajouter à un groupe")
            if c.get("type") not in ("group", "supergroup"):
                continue
            g = found.setdefault(str(c["id"]), {"title": c.get("title", "?"), "status": "membre"})
            if m:
                g["status"] = m.get("new_chat_member", {}).get("status", g["status"])
        if any(cid not in tests for cid in found) or time.time() > deadline:
            return found, seen
        if offset is None:
            offset = 0                 # rien en attente : on écoute (les mises à jour lues ici n'ont pas d'usage)


def check_group(token: str, me: dict, chat: str, reads_all: bool, test: bool) -> None:
    kind = "Groupe de test" if test else "Groupe"
    bad = "warning" if test else "error"        # un groupe de test absent ne bloque pas le déploiement
    try:
        info = tg(token, "getChat", chat_id=chat)
        member = tg(token, "getChatMember", chat_id=chat, user_id=me["id"])
        count = tg(token, "getChatMemberCount", chat_id=chat)
    except RuntimeError as e:
        var = "TG_TEST_CHAT_ID" if test else "TG_CHAT_ID"
        note(bad, kind, f"{e} : le bot n'est pas (ou plus) dans le groupe {chat}, ou {var} est faux")
        return
    status = member.get("status")
    note("notice", kind, f"« {info.get('title')} » · {count} membres · bot : {status}")
    if test and count > 200:
        note("warning", kind, f"{count} membres : le bot répond à chaque signalement dans un groupe de test. Si c'est le "
             "groupe de signalement, retire cet identifiant de TG_TEST_CHAT_ID et mets-le dans TG_CHAT_ID")
    if test and status == "restricted" and member.get("can_send_messages") is False:
        note("warning", kind, "le bot est en lecture seule dans ce groupe : il ne pourra pas répondre. Demande à l'admin de "
             "l'autoriser à envoyer des messages (ou de le passer admin sans aucun droit)")
    if status not in ("administrator", "member", "restricted"):
        note(bad, kind, f"le bot n'est pas membre du groupe (statut : {status}) : demande aux admins de l'ajouter")
    elif status != "administrator" and not reads_all:
        note(bad, "Lecture", "le bot ne reçoit que les commandes : dans @BotFather, /setprivacy → Disable, puis fais-le "
             "retirer et ré-ajouter au groupe ; ou demande aux admins de le passer admin (aucun droit nécessaire)")
    elif status != "administrator" and not test:
        note("warning", "Lecture", "le bot lit les messages des membres, mais pas ceux d'un bot de signalement anonyme : "
             "pour ceux-là, les admins doivent le passer admin (sans aucun droit) et le mode bot-to-bot doit être activé "
             "dans @BotFather")


def can_post(token: str, me: dict, chat: str) -> bool | None:
    """Le bot peut-il écrire dans ce groupe ? None si Telegram ne répond pas."""
    try:
        info = tg(token, "getChat", chat_id=chat)
        member = tg(token, "getChatMember", chat_id=chat, user_id=me["id"])
    except RuntimeError:
        return None
    status = member.get("status")
    if status in ("creator", "administrator"):
        return True                         # un admin écrit toujours dans un groupe (même sans aucun droit)
    if status == "restricted":
        return bool(member.get("can_send_messages"))
    if status == "member":
        return (info.get("permissions") or {}).get("can_send_messages", True) is not False
    return False


def check_relais(token: str, me: dict, chat: str, tests: list[str], raw: str) -> str:
    """TG_RELAIS : « groupe » (publier les signalements de l'app dans le groupe de signalement), « test » (dans le
    premier groupe de test, pour essayer) ou vide. Renvoie la valeur à donner à la fonction (vide si impossible)."""
    mode = raw.strip().lower()
    if not mode:
        note("notice", "Relais", "désactivé : le bot ne publie rien dans les groupes (variable TG_RELAIS : « test » ou « groupe »)")
        return ""
    if mode not in ("test", "groupe"):
        note("warning", "Relais", f"TG_RELAIS = « {raw.strip()} » : écris « test » (essai dans le groupe de test) ou « groupe » "
             "(groupe de signalement), ou supprime la variable. Relais désactivé")
        return ""
    cible = chat if mode == "groupe" else (tests[0] if tests else "")
    if not cible:
        need = "TG_CHAT_ID (groupe de signalement)" if mode == "groupe" else "TG_TEST_CHAT_ID (groupe de test)"
        note("warning", "Relais", f"TG_RELAIS = {mode}, mais il manque {need}. Relais désactivé")
        return ""
    if can_post(token, me, cible) is False:
        note("warning", "Relais", "le bot n'a pas le droit d'écrire dans ce groupe : demande aux admins de l'autoriser "
             "(ou de le passer admin, sans aucun droit). Relais désactivé")
        return ""
    where = "le groupe de signalement" if mode == "groupe" else "le groupe de test"
    note("notice", "Relais", f"actif : les signalements faits dans l'app seront publiés dans {where} (jamais ceux qui "
         "viennent de Telegram)")
    return mode


def check(token: str, chat_raw: str, tests_raw: list[str]) -> None:
    me = tg(token, "getMe")
    reads_all = bool(me.get("can_read_all_group_messages"))
    note("notice", "Bot", f"@{me['username']} ({me['first_name']}) · mode confidentialité "
         + ("désactivé : il lit tous les messages des groupes" if reads_all else "actif : il ne lira tous les messages que s'il est admin du groupe"))
    # groupes écrits en identifiant ou en lien → identifiants, que le déploiement donne à la fonction
    chat = resolve(token, chat_raw, "TG_CHAT_ID", test=False) if chat_raw else ""
    tests = {r for r in (resolve(token, t, "TG_TEST_CHAT_ID", test=True) for t in tests_raw) if r}
    if chat_raw and not chat:
        output(mode="off")
        return
    if chat and chat in tests:
        # un groupe de test pris pour le groupe de signalement : le bot quitterait le vrai groupe dès son premier message
        note("error", "Groupes", "TG_CHAT_ID et TG_TEST_CHAT_ID désignent le même groupe : le groupe de signalement va "
             "seulement dans TG_CHAT_ID, les groupes de test dans TG_TEST_CHAT_ID. Rien n'a été déployé")
        output(mode="off")
        return
    for cid in (chat, *tests):
        if cid:
            print(f"::add-mask::{cid}", flush=True)
    relais = check_relais(token, me, chat, sorted(tests), os.environ.get("TG_RELAIS", ""))
    export(VIGIE_TG_CHAT_ID=chat, VIGIE_TG_TEST_CHAT_ID=",".join(sorted(tests)), VIGIE_TG_RELAIS=relais)
    # déploiement dès qu'il y a un groupe de signalement ou un groupe de test (où le bot répond sans rien enregistrer)
    output(mode="deploy" if chat or tests else "setup")
    for t in sorted(tests):
        check_group(token, me, t, reads_all, test=True)
    if chat:
        check_group(token, me, chat, reads_all, test=False)
        return
    # installation : identifiant du groupe de signalement
    found, seen = discover(token, tests)
    for cid, g in found.items():
        if cid in tests:
            continue
        try:                                     # statut réel (un message ne dit pas si le bot est admin)
            g["status"] = tg(token, "getChatMember", chat_id=cid, user_id=me["id"]).get("status") or g["status"]
        except RuntimeError:
            pass
        note("notice", "Groupe trouvé", f"« {g['title']} » (bot : {g['status']}) → crée le secret TG_CHAT_ID = {cid} si c'est "
             f"le groupe de signalement, ou TG_TEST_CHAT_ID = {cid} si c'est un groupe de test, puis relance ce workflow")
    if not any(cid not in tests for cid in found) and tests:
        # la fonction, branchée pour le groupe de test, reçoit aussi l'arrivée du bot et les messages des autres groupes
        note("notice", "Groupe de signalement", "pas vu pendant la minute d'écoute. Si le bot est déjà dans le groupe : "
             "mets dans le secret TG_CHAT_ID le lien d'un message du groupe (appui long sur un message → Copier le "
             "lien), puis relance ce workflow")
    elif not any(cid not in tests for cid in found):
        recu = ", ".join(f"{n} {k}" for k, n in seen.items()) or "rien"
        note("warning", "Installation", f"aucun nouveau groupe trouvé (reçu de Telegram : {recu}) : le bot doit y avoir été "
             "ajouté il y a moins de 24 h, ou quelqu'un doit y écrire (moins de 24 h avant, ou pendant la minute où le "
             "workflow écoute) ; vérifie aussi que c'est bien ce bot qui est dans le groupe. Autre solution : mettre dans "
             "le secret TG_CHAT_ID le lien d'un message du groupe (appui long sur un message → Copier le lien)")


def call_function(url: str, body: dict | None, secret: str | None) -> tuple[int, str]:
    headers = {"Content-Type": "application/json"}
    if secret:
        headers["X-Telegram-Bot-Api-Secret-Token"] = secret
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, headers=headers, method="POST" if data else "GET")
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")
    except (TimeoutError, urllib.error.URLError, OSError) as e:   # délai dépassé, coupure : statut 0, annoncé par l'appelant
        return 0, f"pas de réponse ({getattr(e, 'reason', e)})"


def webhook(token: str) -> None:
    secret = webhook_secret(token)
    print(f"::add-mask::{secret}", flush=True)
    url = supabase_url() + "/functions/v1/telegram"
    # 1) la fonction répond et refuse les appels sans le secret (quelques secondes après le déploiement)
    status, body = 0, ""
    for _ in range(12):
        status, body = call_function(url, None, None)
        if status == 200:
            break
        time.sleep(5)
    if status != 200:
        note("error", "Fonction", f"{url} ne répond pas (HTTP {status})")
        return
    # état du relais des signalements de l'app (déclencheur posé dans la base, ou pourquoi pas)
    etat = next((ligne for ligne in body.splitlines() if ligne.startswith("relais")), "")
    if "impossible" in etat or "injoignable" in etat:
        note("warning", "Relais", etat + " : rien ne sera publié tant que ce n'est pas réglé")
    elif "actif" in etat or "en cours" in etat:
        note("notice", "Relais", etat)
    status, _body = call_function(url, {"update_id": 1}, None)
    if status != 401:
        note("error", "Fonction", f"appel sans secret : HTTP {status} au lieu de 401")
    test = {"update_id": 2, "message": {"message_id": 1, "date": int(time.time()), "chat": {"id": 1, "type": "private"},
                                        "from": {"id": 1, "is_bot": False, "first_name": "test"},
                                        "text": "Contrôleurs à Flon M2 direction Croisettes"}}
    status, body = call_function(url, test, secret)
    try:
        answer = json.loads(body).get("text", "")
    except ValueError:
        answer = ""
    if status == 200 and "Lausanne-Flon" in answer:
        note("notice", "Fonction", "message de test compris : " + answer.split("\n")[0])
    else:
        note("error", "Fonction", f"message de test : HTTP {status} {body[:200]}")
        return
    # mémoire des suites (base de données) : le message suivant de la même personne complète le premier
    test["update_id"], test["message"]["message_id"], test["message"]["text"] = 3, 2, "Finalement direction Ouchy"
    status, body = call_function(url, test, secret)
    try:
        answer = json.loads(body).get("text", "")
    except ValueError:
        answer = ""
    if status == 200 and "complète le signalement d'avant" in answer:
        note("notice", "Fonction", "suite comprise : " + answer.split("\n")[0])
    else:
        note("warning", "Mémoire des suites", "indisponible : chaque message est placé seul (« ils montent dans le 8 » "
             f"ne complète pas le message d'avant). Réponse : HTTP {status} {answer[:160] or body[:160]}")
    # suite du signalement d'une autre personne (mémoire du groupe) : deux messages simulés dans le premier groupe de
    # test, où le bot n'enregistre rien ; sa réponse revient ici (appel direct de la fonction : rien n'est envoyé).
    # Deux auteurs inventés propres à ce passage : relancé dans le quart d'heure, le même auteur répéterait « montés
    # dans le 18 » sans rien de neuf, et le bot, à raison, ne répondrait rien
    essai = next((t for t in re.split(r"[\s,;]+", os.environ.get("VIGIE_TG_TEST_CHAT_ID", "")) if t), "")
    if re.fullmatch(r"-?\d+", essai):
        now = int(time.time())
        auteur = 9_000_000_000 + (now % 100_000_000) * 2

        def dans_le_groupe(qui: int, n: int, text: str, date: int) -> dict:
            return {"update_id": 10 + n, "message": {"message_id": now * 10 + n, "date": date,
                    "chat": {"id": int(essai), "type": "supergroup", "title": "test"},
                    "from": {"id": qui, "is_bot": False, "first_name": "test"}, "text": text}}
        call_function(url, dans_le_groupe(auteur, 1, "Contrôleurs à la Borde", now - 60), secret)
        status, body = call_function(url, dans_le_groupe(auteur + 1, 2, "Sont montés dans le 18 direction centre", now), secret)
        try:
            answer = json.loads(body).get("text", "")
        except ValueError:
            answer = ""
        if status == 200 and "Grande-Borde, ligne 18" in answer and "à la suite du signalement de" in answer:
            note("notice", "Fonction", "suite d'une autre personne comprise : " + answer.split("\n")[0])
        else:
            note("warning", "Mémoire du groupe", "« sont montés dans le 18 » après le signalement d'une autre personne "
                 f"n'est pas rattaché. Réponse : HTTP {status} {answer[:160] or body[:160]}")
    # 2) Telegram envoie désormais chaque message du groupe à la fonction
    tg(token, "setWebhook", url=url, secret_token=secret, allowed_updates=UPDATES, max_connections=1, drop_pending_updates=False)
    info = tg(token, "getWebhookInfo")
    msg = f"Telegram → {info.get('url')} · {info.get('pending_update_count', 0)} message(s) en attente"
    err = info.get("last_error_date")
    if err and time.time() - err < 15 * 60:
        note("warning", "Webhook", msg + f" · dernière erreur : {info.get('last_error_message')}")
    else:
        note("notice", "Webhook", msg)


def main() -> None:
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    if not token:
        note("notice", "Bot Telegram", "non configuré : ajoute le secret TELEGRAM_BOT_TOKEN (voir README, « Bot Telegram »)")
        output(mode="off")
        return
    try:
        if sys.argv[1:] == ["check"]:
            tests = sorted({t for t in re.split(r"[\s,;]+", os.environ.get("TG_TEST_CHAT_ID", "")) if t})
            check(token, os.environ.get("TG_CHAT_ID", "").strip(), tests)
        elif sys.argv[1:] == ["webhook"]:
            webhook(token)
        else:
            raise SystemExit(__doc__)
    except RuntimeError as e:
        note("error", "Telegram", str(e))
    except urllib.error.URLError as e:
        note("error", "Réseau", str(e.reason))
    sys.exit(1 if FAILED else 0)


if __name__ == "__main__":
    main()
