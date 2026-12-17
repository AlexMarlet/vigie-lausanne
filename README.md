# Vigie Lausanne

[![Tests](https://github.com/AlexMarlet/vigie-lausanne/actions/workflows/ci.yml/badge.svg)](https://github.com/AlexMarlet/vigie-lausanne/actions/workflows/ci.yml)
[![Déploiement](https://github.com/AlexMarlet/vigie-lausanne/actions/workflows/pages.yml/badge.svg)](https://github.com/AlexMarlet/vigie-lausanne/actions/workflows/pages.yml)

Carte communautaire des **contrôles** et **perturbations** sur le réseau de transports du Grand Lausanne, un peu comme Waze.
Chacun signale en deux gestes ce qu'il voit à un arrêt, avec la ligne et le sens s'il les connaît ; la carte affiche chaque signalement avec un **indice de confiance** : plus il y a de signalements récents au même endroit, plus le point est gros et rouge ; plus ils vieillissent, plus il pâlit.
Avec la ligne et le sens, la carte montre aussi **où les contrôleurs sont probablement maintenant**, à partir de leur vitesse habituelle sur cette ligne, **apprise** sur tous les signalements.

**App : https://vigie-lausanne.ch**

Projet personnel et non officiel, sans lien avec les transports publics de la région lausannoise (tl).

## Installer l'app

Vigie est une app web installable (PWA) : pas besoin de store.

- **Android (Chrome)** : ouvrir le site, puis toucher « Installer » dans le bandeau ou dans le menu ⋮.
- **iPhone (Safari)** : ouvrir le site, puis Partager → « Sur l'écran d'accueil » → Ajouter.

L'app s'ouvre ensuite en plein écran avec son icône, comme une app classique.

## Utiliser l'app

- **Signaler** : toucher un arrêt (ou son nom ; un appui jusqu'à 22 px du point suffit) ou le bouton Signaler, puis la ligne et le sens si on les connaît. Quand une fiche est ouverte, un appui à côté des arrêts la ferme.
- **Position estimée** : toucher un anneau pointillé, puis « Je les vois ici » (confirme et relance l'estimation depuis cet arrêt) ou « Pas ici ».
- **Filtres** Contrôles / Perturbations / Estimations sous la barre du haut ; **thème** clair ou sombre avec le bouton lune / soleil (la légende permet de revenir au réglage du téléphone).

## Indice de confiance

Pour chaque arrêt et chaque type (contrôle / perturbation) :

```
poids d'un signalement   w = base × 0,5^(âge / demi-vie)
« plus là » postérieur    w ← w × (1 − 0,75)
confiance                C = 1 − (1 − w1)(1 − w2)…(1 − wn)
```

| Paramètre | Valeur |
|---|---|
| base app / Telegram | 0,60 / 0,45 |
| demi-vie contrôle / perturbation | 20 / 45 min |
| durée maximale | 2 h / 4 h |
| seuil d'affichage | 8 % |
| niveaux | faible < 35 % ≤ moyenne < 65 % ≤ forte |

Une même personne ne compte qu'une fois par arrêt. Réglages : `CFG` en haut de `core/vigie-core.js`.

## Position estimée

Pour un contrôle signalé à un arrêt avec sa ligne (et, mieux, son sens), il y a `a` minutes :

```
arrêts parcourus depuis     k ~ Poisson(λ × a)        λ = arrêts par minute sur cette ligne
restés sur la ligne/le sens × 0,85 par arrêt           sinon : autre ligne, demi-tour, fin du contrôle
présence à k arrêts plus loin  p = w × part × P(k) × 0,85^k   w = poids du signalement (ci-dessus)
```

| Sens | `part` de l'estimation |
|---|---|
| signalé | 85 % dans ce sens, 15 % dans l'autre (demi-tour) |
| confirmé (revus plus loin dans ce sens) | 100 % dans ce sens ; sur un tronc commun à deux branches, chacune selon sa part des courses |
| inconnu | moitié par sens de circulation ; dans un sens à deux branches, chaque branche selon sa part des courses |

**Revus plus loin.** Un nouveau contrôle sur la même ligne, 1 à 45 min plus tard, plus loin dans un sens possible
(le sens signalé ou déjà confirmé s'il est connu ; au plus 12 arrêts et 1,5 arrêt/min), par exemple avec « Je les vois
ici » sur une estimation, signifie qu'ils se sont déplacés : le signalement d'origine perd 75 % de son poids (point
réduit) et ne projette plus rien ; l'estimation repart du nouvel arrêt (à sa position dans le parcours, utile sur les
boucles), dans le sens confirmé (`linkMovements`). Un déplacement possible dans les deux sens (boucle parcourue dans les
deux sens) donne la position mais pas le sens. Un signalement daté dans le futur (horloge du téléphone) n'est relié
qu'une fois l'heure atteinte.

Plusieurs signalements se combinent comme pour la confiance (1 − Π(1 − p)). Un « pas ici » / « plus là » à un arrêt
estimé y divise l'estimation par 4 ; à l'arrêt du signalement, il ne l'arrête pas (ils en sont repartis). La carte
trace le trajet probable (plus pâle dans le sens le moins probable) et entoure les arrêts de la zone la plus probable
(au moins la moitié du maximum de ce signalement, donc pas dans l'autre sens). Plus d'estimation après 45 min.

**Apprentissage.** Chaque heure, la base (`vigie_private.apprendre()`) relit tous les signalements depuis le lancement :
deux contrôles signalés à la suite sur la même ligne, dans le même sens, à 2–40 min d'écart et 0–10 arrêts plus loin,
donnent un couple (arrêts, minutes). Garde-fous, puisque ces signalements sont publics : un couple plus rapide que
1,5 arrêt/min est ignoré, et au plus 20 couples par ligne, sens et jour sont comptés ; l'app borne aussi la vitesse
entre 1 et 15 min par arrêt. La table publique `tendances` en garde les totaux par ligne et par sens. L'app en
tire la vitesse : a priori 1 arrêt / 3 min (poids : 30 min d'observation), puis
`λ_réseau = (10 + Σarrêts) / (30 + Σminutes)` et `λ_ligne = (30 × λ_réseau + arrêts) / (30 + minutes)`.
Une ligne peu observée suit donc la moyenne du réseau. La légende de l'app affiche ces vitesses.

## Structure

| Dossier | Contenu |
|---|---|
| `web/` | L'app : gabarit HTML, service worker, manifest, icônes, page Confidentialité, en-têtes Cloudflare (`_headers`) ; page privée du tableau d'apprentissage (`apprentissage/`) |
| `core/` | Moteur partagé : parseur de messages, confiance, sens, position estimée, vitesse apprise ; tests |
| `supabase/` | Schéma de la base (`schema.sql`), tâches horaires : archive anonyme et apprentissage (`purge.sql`), tests ; bot Telegram (`functions/telegram/`), statistiques d'apprentissage et visites du site (`functions/stats/`) |
| `tools/` | Réseau tl depuis l'horaire officiel (`fetch_gtfs.py`, `build_network.py` → `reseau.json`), arrêts historiques et alias (`arrets.json`), construction du site (`build_app.py`), installation du bot (`bot_telegram.py`, `bot_bundle.mjs`), vérifications, état de l'hébergement (`hebergement.py`) |
| `collector/` | Liste d'arrêts et de lignes partagée ; variante du bot avec un compte Telegram ordinaire (`collector.py`) |

## Réseau (horaire officiel)

`tools/reseau.json` contient les 460+ arrêts et les 47 lignes : celles des tl (métro, tram, bus, lignes de nuit) et le
**LEB** (train Lausanne-Flon – Echallens – Bercher, « R20 » dans l'horaire), avec, pour chaque sens, l'ordre des arrêts.
Il est produit à partir de l'horaire officiel suisse au format GTFS
([opentransportdata.swiss](https://opentransportdata.swiss)) par le workflow **Réseau tl**, chaque lundi : il télécharge
le dernier fichier, extrait les lignes circulant les 14 prochains jours, et ne fait un commit (puis un redéploiement)
que si les arrêts ou les lignes ont changé.

- Sens d'une ligne = un terminus des parcours réguliers (au moins 10 % des courses). Les courses partielles comptent pour le parcours complet (un terminus intermédiaire n'est proposé que s'il reçoit au moins 35 % des courses), une rallonge rare (dépôt, moins de 15 %) est ignorée, une branche devient un sens à part. Un arrêt liste les lignes qui y proposent un sens (sinon toutes celles qui y passent).
- `tools/arrets.json` garde les identifiants des arrêts historiques (retrouvés par position) et les alias du groupe (« st f », « poly »…). Pour ajouter un alias : une entrée `{"id": …, "alias": […]}`.
- Tram : la ligne 5 (Lausanne-Flon – Renens-Gare, 10 arrêts, depuis le 13 décembre 2026) est tracée sur la carte
  comme le métro et le LEB, avec ses stations marquées : l'app traite « sur rail » les lignes de type métro, tram ou
  train dans l'horaire (pas d'après leur numéro : les tl réservent 1 à 4 aux métros et 5-6 aux trams dans leur future
  numérotation). Couleur prune (`COLORS` dans `tools/build_network.py`, plus claire en thème sombre), choisie loin du
  jaune-orange-rouge des signalements et distincte de M1, M2 et LEB, aussi pour les daltoniens. « Le tram » sans
  numéro, dans un message, désigne la ligne 5 ; « Sébeillon », « la Croisée », « ECAL » ou « Hôtel-de-Ville » (Renens)
  désignent ses arrêts (`tools/arrets.json`).
- LEB : ses trains forment une seule ligne « LEB » (ses bus de remplacement sont ignorés) ; ses gares du Flon, de Chauderon et de Prilly-Chasseur rejoignent les arrêts de bus du même nom. Un message écrit « LEB » ou « R20 ». Deux arrêts du même nom (« Bel-Air » à Lausanne et la gare du LEB à Cheseaux) : la ligne citée choisit.
- En local : `python3 tools/fetch_gtfs.py gtfs.zip && python3 tools/build_network.py gtfs.zip` (fichier d'environ 280 Mo).

## Développer en local

Prérequis : Node.js 20+ et Python 3.10+.

```bash
npm ci                 # librairies et polices, versions figées
npm run build          # construit le site dans dist/
npm run serve          # http://localhost:8080
npm test               # tests du moteur et du parseur
```

`npm run build` utilise la base définie dans `vigie.config.json`. Avec `VIGIE_OFFLINE=1`, l'app fonctionne en local (signalements gardés sur l'appareil) avec des données de démonstration.
Sur le site en ligne, la démo reste accessible avec `?demo` à la fin de l'adresse.

## Mise en ligne

### 1. Base de données (Supabase, offre gratuite)
1. Créer un projet sur [supabase.com](https://supabase.com), région **Central Europe (Zurich)**.
2. SQL Editor → New query : coller `supabase/schema.sql` → Run. Le script peut être relancé : il met à jour une base existante sans perdre de données, tâches planifiées comprises.
3. Nouvelle requête : coller `supabase/purge.sql` → Run (chaque heure : archive anonyme après 48 h, calcul des tendances ; Supabase demande de confirmer la suppression, c'est voulu).
4. Settings → API Keys : copier la clé **publishable** (`sb_publishable_…`). L'URL du projet est dans le bouton **Connect**.

La clé publishable est faite pour être publique. La clé **secrète** ne va jamais dans l'app ni dans ce dépôt.

### 2. Connexion de l'app à la base
Renseigner l'URL et la clé publishable dans `vigie.config.json`. Ces deux valeurs sont publiques par conception : elles finissent de toute façon dans le code du site, et la sécurité repose sur les règles d'accès du schéma.
Des variables GitHub `SUPABASE_URL` / `SUPABASE_KEY` (Settings → Secrets and variables → Actions → Variables) remplacent ce fichier si elles existent. `VIGIE_CONTACT` (facultatif) affiche le responsable dans la page Confidentialité.

Le build refuse de publier une clé secrète par erreur. `VIGIE_OFFLINE=1 npm run build` construit une version locale, sans base.

### 3. Hébergement (Cloudflare Pages)
Le workflow **Déploiement** envoie `dist/` à Cloudflare Pages (*Direct Upload* : Cloudflare ne lit pas le dépôt). Offre gratuite : usage commercial autorisé, trafic illimité.

1. Cloudflare : créer un compte, puis un jeton d'API ([API Tokens](https://dash.cloudflare.com/profile/api-tokens) → *Create Token* → *Create Custom Token*) avec la seule permission **Account · Cloudflare Pages · Edit**.
2. GitHub, dépôt → Settings → Secrets and variables → Actions → *New repository secret* : `CLOUDFLARE_API_TOKEN` (le jeton) et `CLOUDFLARE_ACCOUNT_ID` (l'identifiant du compte : les 32 caractères qui suivent `dash.cloudflare.com/` dans l'adresse du tableau de bord).
3. Pousser sur `main` (ou Actions → Déploiement → Run workflow). Le premier passage crée le projet `vigie-lausanne`. Le site répond alors sur https://vigie-lausanne.pages.dev, une adresse technique non référencée par les moteurs de recherche (`web/_headers`).
4. Domaine : pour un domaine racine comme vigie-lausanne.ch, la zone DNS doit être chez Cloudflare (le domaine reste enregistré chez Infomaniak). Projet → *Custom domains* → `vigie-lausanne.ch`. www y est renvoyé par une règle de redirection de Cloudflare.

Sans ces secrets, le déploiement échoue et dit lequel manque.

À chaque déploiement, `tools/check_supabase.py` vérifie en lecture seule que la table et la fonction `signaler()` existent. Une fois le site envoyé à Cloudflare, `tools/smoke_test.py` ouvre https://vigie-lausanne.ch/ dans un Chrome mobile. Il dit quel hébergeur sert le domaine et si www y renvoie, puis contrôle la connexion à la base, le fonctionnement hors ligne, l'installabilité et l'absence d'erreur, sans rien écrire ni compter comme une visite.

**Changement d'hébergeur (novembre–décembre 2026, terminé).** Le site était sur GitHub Pages. Le 30 novembre, la zone DNS est passée chez Cloudflare (le domaine reste enregistré chez Infomaniak) et le domaine a basculé sans coupure vers Cloudflare Pages ; le 3 décembre, GitHub Pages a été retiré du déploiement puis dépublié, et DNSSEC a été activé chez Cloudflare (DNS → Settings → *Enable DNSSEC*). Cloudflare signe la zone et publie un enregistrement CDS, qu'il confirme par un signal signé sur ses propres serveurs DNS (RFC 9615) : le registre .ch en a donc fait lui-même l'enregistrement DS dès le lendemain matin, le 4 décembre, sans attendre trois jours (DS `2371 13 2 52C35EDF…`, rien recopié chez Infomaniak). DNSSEC est actif et validé depuis. Pour désactiver DNSSEC plus tard (par exemple pour changer à nouveau de serveurs DNS), retirer d'abord le DS au registre, puis la signature chez Cloudflare, jamais dans l'autre ordre.

**Aperçu du lien.** Quand on partage https://vigie-lausanne.ch (Telegram, WhatsApp…), l'aperçu montre `web/apercu.jpg` :
la carte du centre de Lausanne avec des signalements de démonstration (1200 × 630, moins de 300 Ko pour WhatsApp). Pour
la refaire (nouveau style de carte…) : Actions → **Aperçu du lien** → *Run workflow* ; il photographie l'app en clair
et en sombre (`tools/apercu.py`, artefact « apercu ») et, avec « publier », enregistre la version choisie puis
redéploie. Les messageries gardent l'ancien aperçu en mémoire : pour Telegram, envoyer le lien à
[@WebpageBot](https://t.me/WebpageBot) ; WhatsApp le garde plusieurs jours, sans moyen de le vider, donc partager le
lien avec un ajout (`https://vigie-lausanne.ch/?carte`), qu'il traite comme un nouveau lien. Le workflow Hébergement
montre ce que WhatsApp, Telegram et Facebook reçoivent (page, og:image, image).

Le workflow **Hébergement** (`tools/hebergement.py`) tourne toutes les 6 heures et à la demande : serveurs DNS, DNSSEC, hébergeur qui répond (avec et sans cache DNS), redirections de www et du http, adresse technique pages.dev, compteur de visites, et ce qui reste à faire. Il échoue, et GitHub envoie un e-mail, si le site ne répond plus ou si un enregistrement DS revient au registre sans que la zone soit signée.

## Bot Telegram

Avec l'accord de ses admins, le bot lit le groupe Telegram de signalement et met ses messages sur la carte.

**Fonctionnement.** Telegram envoie chaque message du groupe à la fonction Supabase `telegram` (webhook,
`supabase/functions/telegram/`) :

- le message est lu avec le même parseur que l'app : type (contrôle, perturbation, fin), arrêt, ligne, sens. Une réponse
  « partis », « toujours là » ou « rétabli » à un signalement prend l'arrêt du message auquel elle répond (règles plus
  strictes que le parseur : « merci », « ok » ou « c'est bon » en réponse ne comptent pas) ;
- ligne et sens : toutes les lignes citées sont prises en compte (« ligne 6 et 7 et M2 », « 6/7 », « (7,8,19) »),
  seulement si elles passent à l'arrêt ; le sens écrit (« direction Chailly ») choisit parmi elles, et sans ligne citée
  qui passe à l'arrêt, parmi les lignes de l'arrêt (« M2 … EPFL » → M1). « direction centre / Lausanne / ville » donne
  le sens qui rejoint le plus vite le centre ; « direction X » quand la ligne ne passe pas à X : un arrêt de la même
  commune (« direction Pully », « St-Sulpice ») ou dont le nom contient X (« Malley »), sinon le seul sens qui s'approche
  de X (« Bel-Air, 7 direction St-François » → Val-Vert, par Riponne). Plusieurs possibilités : ligne ou sens inconnus,
  rien n'est deviné ;
- **suites** : le message suivant de la même personne, dans les 15 minutes, complète son signalement. « 3 à Georgette »
  puis « ils montent dans le 8 » : la ligne 8 s'ajoute au même signalement (pas de deuxième point). « M2 dir
  Croisettes » sans arrêt attend l'arrêt du message suivant (« à la Riponne ») ; « descendus à Délices » garde la ligne
  et le sens d'avant ; « partis » seul termine son signalement. Une réponse qui donne la ligne ou le sens d'un
  signalement (« montés dans le 18 direction Clochatte ») le complète aussi, quel que soit son auteur. Pour relier ces
  messages, la fonction garde 30 minutes au plus, dans le schéma privé (`vigie_private.suites`), une empreinte salée
  de l'auteur avec l'arrêt, la ligne et le sens de son dernier message, jamais le texte ni l'identifiant Telegram
  (effacement par le bot et par la tâche `vigie-purge-suites`, toutes les 5 minutes). Sans base joignable, chaque
  message est placé seul ;
- **suite du signalement d'une autre personne** : « 4 agents le long de la Borde », puis, d'une autre personne,
  « sont montés dans le 18 direction centre » (sans réponse) : un nouveau signalement à Grande-Borde, ligne 18 vers le
  centre, à l'heure de ce message et avec sa propre voix (celui d'avant ne change pas). Seulement si le message n'a ni
  arrêt ni sujet (« une équipe dans le M2 », « 2 contrôleurs dans le 8 » : d'autres contrôleurs, position inconnue,
  rien n'est placé), qu'il dit qu'ils montent ou sont dans une ligne (« montés », « ont pris », « ils sont dans »), pas
  à la première personne, que la ligne passe à un arrêt signalé dans les 10 minutes (le plus récent ; pas après un
  « partis ») et que son auteur n'a pas signalé lui-même autre chose juste avant. Pour cela, la même table garde pour le
  groupe les arrêts où un contrôle a été signalé ces 15 dernières minutes (arrêt, ligne, sens, heure : ce que montre la
  carte, sans auteur ni texte) ;
- plusieurs arrêts reliés par « et » (« 2 équipes à Vieux-Moulin et Grande-Borde direction Le Mont ») : un
  signalement à chacun, avec la même ligne et le même sens visé ;
- un nom d'arrêt ne compte jamais comme mot-clé : « contrôle à Devin » reste un contrôle (pas une « déviation »). Deux
  arrêts que seul un petit mot distingue (« Sur Roche », gare du LEB, et « Roche » à Renens) : le nom écrit choisit ;
- ignorés : les questions (« il y en a encore à Ours ? ») et les messages hors sujet (un fait d'hier, une longue
  discussion sans arrêt ni ligne) ;
- les messages du bot de signalement anonyme du groupe (🚏 arrêt, ➡️ direction, 🚌 lignes) sont compris aussi. Telegram ne
  transmet les messages d'un autre bot que si notre bot est **admin** du groupe (sans aucun droit) et a le mode
  **bot-to-bot** activé dans @BotFather (en plus du mode confidentialité désactivé) ;
- s'il cite un arrêt, il devient un signalement `telegram` (poids 0,45 contre 0,60 pour l'app) à l'heure du message. Ni le
  texte ni l'auteur ne sont enregistrés : seulement une empreinte du message (anti-doublon) et une empreinte « personne +
  arrêt + jour » (une seule voix), salées et non réversibles. Un message modifié met à jour son signalement ;
- le bot ne poste rien dans le groupe, sauf les signalements de l'app si le relais est activé (ci-dessous). En privé, il
  explique ce qu'il fait et répond ce qu'il comprend d'un message, sans rien enregistrer (pratique pour tester). Ajouté à
  un autre groupe, il en sort aussitôt.

Si la fonction ne répond pas, Telegram garde les messages jusqu'à 24 h et les renvoie. Il les envoie un par un, dans
l'ordre (une suite doit voir le message d'avant). Coût : une invocation par message (offre gratuite Supabase : 500 000
par mois). Le bot ne voit pas les messages envoyés avant son arrivée.

**Installation** (une fois) :

1. Dans Telegram, [@BotFather](https://t.me/BotFather) : `/newbot` (nom « Vigie Lausanne », identifiant finissant par
   `bot`) → copier le **jeton**. Puis `/setprivacy` → ce bot → **Disable** : il lira tous les messages du groupe sans
   être admin (à faire avant de l'ajouter au groupe, sinon il faut le retirer et le ré-ajouter).
2. Supabase : [Access Tokens](https://supabase.com/dashboard/account/tokens) → *Generate new token*, de préférence limité
   au projet Vigie avec les droits **Edge Functions** et **Edge Function Secrets** en lecture-écriture → copier.
3. GitHub, dépôt → Settings → Secrets and variables → Actions → *New repository secret* : `TELEGRAM_BOT_TOKEN` (le jeton
   du bot) et `SUPABASE_ACCESS_TOKEN`.
4. Les admins ajoutent le bot au groupe comme **admin sans aucun droit** (un simple membre suffit s'il n'y a pas de bot
   de signalement anonyme dans le groupe), et l'exemptent du bot anti-spam s'il y en a un. Dans @BotFather, activer
   aussi le mode bot-to-bot pour qu'il lise les messages du bot de signalement anonyme.
5. Dans le groupe, appui long (ou clic droit) sur n'importe quel message → **Copier le lien**. GitHub → secret
   `TG_CHAT_ID` = ce lien (ou l'identifiant `-100…` du groupe), puis Actions → **Bot Telegram** → *Run workflow* : il en
   tire l'identifiant, vérifie le bot dans le groupe (« « … » · N membres · bot : administrator »), déploie la fonction,
   branche Telegram dessus et la teste en ligne (annotations du run). Rien n'est déployé si le lien est faux ou si le
   bot n'est pas dans ce groupe. Sans `TG_CHAT_ID`, le workflow liste les groupes où le bot vient d'arriver (« Groupe
   trouvé : … → TG_CHAT_ID = -100… »), seulement tant que la fonction n'est pas branchée (sinon c'est elle qui reçoit
   ces messages).
6. @BotFather → `/setjoingroups` → **Disable** : plus personne ne peut ajouter le bot à un autre groupe.

**Groupe de test.** Si les admins essaient d'abord le bot dans un petit groupe : créer le secret `TG_TEST_CHAT_ID` avec le
lien d'un message de ce groupe ou son identifiant (plusieurs : séparés par des virgules) et lancer le workflow. Dans ce
groupe, le bot répond à chaque signalement ce qu'il a compris, sans rien enregistrer. Tant que `TG_CHAT_ID` n'est pas
défini, il reste muet dans les autres groupes (il ne les quitte pas) ; une fois ajouté au groupe de signalement : étape
5. Ne jamais mettre un groupe de test dans `TG_CHAT_ID` : ses messages iraient sur la carte, et le bot quitterait le vrai
groupe dès son arrivée (le workflow refuse un même groupe dans les deux secrets).

**Relais des signalements de l'app** (désactivé par défaut, avec l'accord des admins du groupe). Le bot publie dans le
groupe les contrôles et perturbations signalés dans l'app, et seulement ceux-là :

```
🚨 Contrôle à Lausanne-Flon, ligne M2, direction Croisettes
📱 Signalé dans l’app Vigie Lausanne
```

« Vigie Lausanne » y est un lien vers l'app (sans aperçu du site sous le message). Pas d'heure dans le texte : Telegram
affiche celle du message, publié quelques secondes après le signalement. Elle n'est écrite (« à 14:32 », « (signalé à
14:32) ») que si la publication a plus de 2 minutes de retard.

Un « plus là » dans l'app **ne fait rien dans le groupe** : ni message, ni suppression. Il compte seulement sur la carte.

- **Déclenchement** : chaque signalement de l'app (`src = 'app'`) appelle la fonction `telegram` depuis la base
  (déclencheur `vigie_relais`, extension pg_net, clé tirée du jeton du bot). La fonction pose ou retire elle-même ce
  déclencheur selon `TG_RELAIS`. Un signalement venu de Telegram ne déclenche rien.
- **Jamais de boucle** : le bot ne tire jamais de signalement de ses propres messages, d'un de ses messages transféré
  ni d'une copie d'un relais (marque « app Vigie » dans le texte). Une personne qui répond à un relais (« partis »,
  « toujours là ») donne en revanche une information nouvelle, comptée comme toute réponse.
- **Sans spam** : un seul message par arrêt et par type en 15 minutes ; au plus 10 messages en 30 minutes, et 2 en
  15 minutes pour un même appareil (les signalements en trop restent sur la carte) ; rien de plus de 10 minutes.
  Telegram indisponible : repris au signalement suivant. `vigie_private.relais` garde 2 jours le lien
  signalement → message, sans texte ni auteur.
- **Activer** : GitHub → Settings → Secrets and variables → Actions → *Variables* → *New repository variable*
  `TG_RELAIS` = `test` (publie dans le premier groupe de test, pour essayer) ou `groupe` (groupe de signalement), puis
  Actions → **Bot Telegram** → *Run workflow*. Le run vérifie que le bot peut écrire dans le groupe (« Relais : actif »).
  Supprimer la variable et relancer le workflow le désactive.

Ensuite tout est automatique : une modification du bot, du parseur ou du réseau tl le redéploie. Journal (sans le texte
des messages) : Supabase → Edge Functions → `telegram` → Logs.

`collector/collector.py` fait la même lecture avec un compte Telegram ordinaire (Telethon, serveur allumé en
permanence) : seulement pour un groupe où un bot n'est pas possible, et jamais en même temps que le bot.

## Statistiques d'apprentissage

La fonction Supabase `stats` (déployée avec le bot) lit tout l'historique, archive anonyme comprise, dans une
transaction en lecture seule, et ne rend que des agrégats : volumes par jour et par heure, arrêts, lignes, couples de
contrôles qui servent à apprendre la vitesse, tendances apprises, durée jusqu'au « partis », confirmations. Elle exige
une clé tirée du jeton du bot (HMAC « vigie-stats ») ; sans elle, 401. Elle y ajoute les visites du site lues chez
Cloudflare (voir *Visites de l'app* ci-dessous).

Le workflow **Statistiques** (à la demande) l'appelle et chiffre le résultat pour un certificat donné (CMS, AES-256) :
le journal, public, ne contient que le texte chiffré, lisible seulement avec la clé privée du destinataire. Mode
d'emploi en tête de `.github/workflows/stats.yml`.

### Tableau d'apprentissage en direct (page privée)

`https://vigie-lausanne.ch/apprentissage/` (`web/apprentissage/`) montre ce que le modèle apprend : vitesse des
contrôleurs (réseau et lignes), couples de contrôles jugés retenus ou écartés, courbe d'apprentissage, heures et
jours, arrêts, lignes, contenu des messages. La page lit la fonction `stats` depuis le navigateur (CORS limité au
site) et se recalcule à chaque nouveau signalement (temps réel de la table `signalements`), au moins toutes les
5 minutes tant qu'elle est ouverte ; la vitesse du modèle, elle, est recalculée chaque heure par la base.

- **Accès** : la même clé que `stats`. Le lien personnel `…/apprentissage/#cle=…` la garde sur l'appareil
  (localStorage) et l'efface aussitôt de la barre d'adresse ; le fragment `#…` n'est jamais envoyé au serveur.
  Sans clé, la page n'affiche qu'un champ d'accès. Elle n'est ni liée depuis l'app, ni référencée (`noindex`), ni
  mise en cache par le service worker de l'app.
- **Depuis l'app** : sur l'appareil qui garde la clé, un lien « Apprentissage » apparaît en bas de la légende.
  Ailleurs (première fois, ou dans l'app installée sur iPhone, qui a son propre stockage), cinq appuis rapides sur
  le titre « Vitesse des contrôles, apprise » de la légende ouvrent la page, qui demande la clé.
- **Obtenir le lien** : workflow **Tableau d'apprentissage** avec un certificat (mode d'emploi en tête de
  `.github/workflows/tableau.yml`) ; le lien sort chiffré, comme les statistiques.
- **Changer la clé** (lien diffusé par erreur) : remplacer `"vigie-stats"` par une nouvelle étiquette dans
  `supabase/functions/stats/index.ts`, `stats.yml` et `tableau.yml`, puis redemander le lien.
- **Vérification** : après chaque déploiement, le même workflow ouvre la page en ligne avec la vraie clé et vérifie
  chargement, graphiques, mise en page et temps réel, sans rien écrire des statistiques dans le journal.

#### Visites de l'app (Cloudflare Web Analytics)

La dernière partie du tableau montre les visites des 30 derniers jours : aujourd'hui, 7 et 30 jours, par jour, par
heure, origine (Telegram, Google, accès direct…), type d'appareil, système, navigateur et pays. Cloudflare les compte
sans cookie et ne compte pas les personnes : une visite est une ouverture de l'app depuis l'extérieur (lien, recherche,
icône de l'écran d'accueil). La fonction `stats` les lit dans l'API GraphQL de Cloudflare
(`supabase/functions/stats/visites.ts`, au plus une fois toutes les 5 minutes) ; rien n'est stocké. Elle demande un
jour à la fois : sur un jour, Cloudflare compte chaque chargement, alors que sur 30 jours d'un coup il n'en garde
qu'environ 1 sur 10 et multiplie, ce qui fausse les petits chiffres. Les robots
reconnus par Cloudflare sont écartés, et les tests automatiques (`smoke_test.py`, page Apprentissage) ne chargent pas
le compteur.

Pour les brancher, une fois :

1. Cloudflare → User settings → API credentials → API tokens → *Create token* → *Start from scratch* → *Start with an
   Account policy* ; dans la recherche des permissions, **Account Analytics**, cocher *Read* (rien d'autre) ;
   *Continue to summary* → *Create Token* ; copier le jeton (affiché une seule fois).
2. GitHub → Settings → Secrets and variables → Actions → *New repository secret* : `CLOUDFLARE_ANALYTICS_TOKEN`.
   `CLOUDFLARE_ACCOUNT_ID` existe déjà (hébergement).
3. Actions → **Bot Telegram** → *Run workflow* : il donne le jeton à la fonction et vérifie que Cloudflare l'accepte
   (annotation « Statistiques de visite »).

Sans jeton, la partie l'indique et le reste du tableau ne change pas.

Les chiffres diffèrent de ceux du tableau de bord Cloudflare, qui montre par défaut les 24 dernières heures, robots
compris, pour toutes les adresses du site (dont la copie technique vigie-lausanne.pages.dev). La partie se termine donc
par une comparaison sur ces 24 heures : ce que Cloudflare affiche, ce que Vigie garde, les robots et les autres
adresses écartés. Dans Cloudflare, les filtres *Exclude Bots : Yes* et *Host : vigie-lausanne.ch* donnent les chiffres de
Vigie.

## Tests

| Commande | Vérifie |
|---|---|
| `node core/test-core.js` | parseur de messages (87 cas, sur les 461 arrêts), confiance, sens, position estimée, vitesse apprise |
| `node core/test-bot.mjs` | bot Telegram : signalements tirés des messages (« dans le tram » : ligne 5), réponses « partis », suites (« ils montent dans le 8 », et après le signalement d'une autre personne : « sont montés dans le 18 »), questions et hors-sujet, sens approché, deux arrêts dans un message, empreintes, autres groupes, groupe de test, messages privés, relais des signalements de l'app (jamais relus, texte, quoi publier) |
| `npx deno@2.9.6 run --allow-env --allow-net --allow-read --node-modules-dir=none tools/test_suites.ts` | mémoire des suites du bot sur un vrai PostgreSQL : table, lecture, mise à jour, rien au-delà de 30 min (`SUPABASE_DB_URL`, après `node tools/bot_bundle.mjs`) |
| `npx deno@2.9.6 run --allow-env --allow-net --allow-read --node-modules-dir=none tools/test_relais.ts` | relais des signalements de l'app sur un vrai PostgreSQL : déclencheur (seulement pour l'app), publication, regroupement, « plus là » (rien dans le groupe), jamais deux fois, erreurs de Telegram (après `test_schema.py`) |
| `npx deno@2.9.6 run --node-modules-dir=none tools/test_visites.ts` | visites du site lues chez Cloudflare (faux Cloudflare, sans réseau) : minuit à Lausanne, requête, mise en forme, jeton refusé, filtre des robots refusé, erreurs, délai, résultat gardé 5 minutes |
| `python3 collector/test_parser.py` | la version Python du parseur donne les mêmes résultats |
| `python3 tools/test_network.py` | extraction du réseau sur un petit GTFS fabriqué (sens, branches, courses partielles, fusion d'arrêts) |
| `python3 supabase/test_schema.py` | mise à jour depuis l'ancien schéma, règles d'accès, anti-spam (par appareil et par réseau, adresse non falsifiable), sens, archive anonyme, apprentissage, sur un vrai PostgreSQL |
| `python3 tools/test_tableau.py` | page Apprentissage dans Chromium, données fictives : accès privé, lien personnel, chiffres et graphiques, mise en page du téléphone à l'ordinateur, mise à jour en temps réel, clé refusée, visites de l'app (chiffres, graphiques, messages sans jeton ou si Cloudflare refuse), longue période sur téléphone (noms de jour espacés) (après `python3 tools/build_app.py`) |

La CI (`.github/workflows/ci.yml`) les lance à chaque push, avec une base PostgreSQL 17 jetable.

## Feuille de route

- **Telegram** : bot en place dans le groupe de signalement ; relais des signalements de l'app prêt, à activer avec l'accord des admins (voir « Bot Telegram »).
- **Play Store** : possible via une Trusted Web Activity (PWABuilder). Demande un compte développeur (25 $ une fois), un test fermé de 14 jours avec 12 testeurs pour un nouveau compte personnel, et un nom de domaine propre.
- **App Store** : compte développeur à 99 $ par an, et Apple refuse les apps qui se contentent d'emballer un site (règle 4.2) : il faudrait des fonctions natives en plus.

## Données et cadre légal

- Seuls le type, l'arrêt, la ligne, le sens et l'heure sont publics, pour l'app comme pour le groupe Telegram (dont le bot n'enregistre ni le texte ni l'auteur des messages ; pour relier deux messages qui se suivent, il garde 30 minutes au plus une empreinte salée de l'auteur et, pour le groupe, les arrêts signalés ces 15 dernières minutes sans auteur, dans un schéma privé). L'identifiant d'appareil et une empreinte salée de l'adresse IP servent uniquement à l'anti-spam (par appareil : 2 signalements par minute, 15 par jour ; par connexion : 10 en 10 minutes, 30 par heure ; l'app attend 30 s entre deux envois) ; ils restent dans un schéma privé, 24 heures pour l'identifiant, 1 heure pour l'empreinte. L'adresse est celle que pose Cloudflare (`cf-connecting-ip`), qu'un client ne peut pas inventer ; `tools/check_supabase.py` le vérifie à chaque déploiement. Après 48 h, un signalement est anonymisé (sans empreinte, heure à la minute) et gardé pour apprendre la vitesse des contrôles ; seules les moyennes par ligne sont publiques. Détails : `web/confidentialite.html`.
- En Suisse, signaler des contrôleurs n'est pas interdit en soi, contrairement à la France. L'app refuse volontairement photos, descriptions et texte libre pour protéger les agents.
- Fond de carte épuré par défaut : [OpenFreeMap](https://openfreemap.org) (styles Positron et Dark, gratuits, sans clé ni limite), © OpenMapTiles, données © contributeurs OpenStreetMap. Quelques couches sont masquées et recolorées dans `web/index.template.html` (`FOND_HIDE`, `FOND_PAINT`).
- Plan des lignes en option (légende de l'app) : [ÖPNVKarte](https://öpnvkarte.de) (memomaps.de, CC BY-SA). memomaps demande d'héberger soi-même la carte en cas de fort trafic.
- Arrêts, lignes et sens : horaire officiel suisse, [opentransportdata.swiss](https://opentransportdata.swiss) ([conditions d'utilisation](https://opentransportdata.swiss/fr/terms-of-use/)), source citée dans la légende de l'app. Contours des communes et du lac (aperçu Claude) : swisstopo / OFS, via [swiss-maps](https://github.com/interactivethings/swiss-maps).
- Polices sous licence SIL Open Font License (`web/fonts/`). Leaflet (BSD-2-Clause), MapLibre GL (BSD-3-Clause), maplibre-gl-leaflet (ISC), supabase-js (MIT) et d3 (ISC, page Apprentissage) sont installés par `npm ci`.

## Licence

Aucune licence pour l'instant : le code est consultable mais tous droits réservés.
