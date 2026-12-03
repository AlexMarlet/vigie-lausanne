-- Vigie — tâches automatiques (à exécuter une fois, après schema.sql).
-- Chaque heure : les signalements de plus de 48 h passent dans l'archive anonyme (sans empreinte) et les
-- tendances (vitesse des contrôles par ligne) sont recalculées. Toutes les 15 min : le journal anti-spam de plus
-- de 24 h est effacé, et l'empreinte de l'adresse IP retirée après 1 h. Toutes les 5 min : la mémoire des suites du bot Telegram de plus de 30 min est effacée (le bot
-- crée aussi cette tâche lui-même).
-- Supabase demande de confirmer parce que le script contient une suppression : c'est voulu.
-- Relancer ce script remplace les tâches existantes (mêmes noms) : pas de doublon.

create extension if not exists pg_cron with schema pg_catalog;

select cron.schedule('vigie-purge-signalements', '17 * * * *',
  $$select vigie_private.archiver()$$);

select cron.schedule('vigie-purge-appareils', '*/15 * * * *',
  $$select vigie_private.purger_appareils()$$);

select cron.schedule('vigie-apprendre', '23 * * * *',
  $$select vigie_private.apprendre()$$);

select cron.schedule('vigie-purge-suites', '*/5 * * * *',
  $$delete from vigie_private.suites where at < now() - interval '30 minutes'$$);

-- Vérification : quatre lignes attendues, colonne active = true.
select jobname, schedule, command, active from cron.job where jobname like 'vigie-%' order by jobname;
