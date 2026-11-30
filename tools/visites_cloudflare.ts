// Vérifie au déploiement du bot (.github/workflows/bot.yml) que la fonction « stats » pourra lire les visites du site
// chez Cloudflare : même code et même requête que la fonction (supabase/functions/stats/visites.ts), avec les secrets
// CLOUDFLARE_ANALYTICS_TOKEN et CLOUDFLARE_ACCOUNT_ID. Le journal est public : il ne dit que si ça marche, jamais un
// chiffre. N'échoue jamais : les visites sont un plus, le bot doit se déployer quoi qu'il arrive.
//   CLOUDFLARE_ANALYTICS_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… \
//     npx deno@2.9.6 run --allow-env --allow-net=api.cloudflare.com --node-modules-dir=none tools/visites_cloudflare.ts
import { lireVisites } from "../supabase/functions/stats/visites.ts";

const TITRE = "Statistiques de visite";
const jeton = (Deno.env.get("CLOUDFLARE_ANALYTICS_TOKEN") ?? "").trim();
const compte = (Deno.env.get("CLOUDFLARE_ACCOUNT_ID") ?? "").trim();

if (!jeton) {
  console.log(`::notice title=${TITRE}::pas encore branchées dans le tableau Apprentissage : ajoute le secret ` +
    "CLOUDFLARE_ANALYTICS_TOKEN (jeton Cloudflare en lecture seule, voir README), puis relance ce workflow.");
} else if (!compte) {
  console.log(`::warning title=${TITRE}::il manque le secret CLOUDFLARE_ACCOUNT_ID (identifiant du compte Cloudflare).`);
} else {
  const v = await lireVisites({ jeton, compte });
  if (v.etat === "ok") {
    console.log(`::notice title=${TITRE}::Cloudflare accepte le jeton : le tableau Apprentissage affiche les visites` +
      (v.robots ? " (sans pouvoir écarter les robots)." : "."));
  } else if (v.etat === "erreur") {
    console.log(`::warning title=${TITRE}::${v.message}`);
  }
}
