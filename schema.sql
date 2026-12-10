-- Mémoire collective de l'IA OpenFront (solo uniquement).
-- Une seule base SQLite partagée par le simulateur et le navigateur.
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- Une partie jouée (simulateur ou navigateur). Une partie = une observation indépendante.
CREATE TABLE IF NOT EXISTS parties (
  id              TEXT PRIMARY KEY,
  env             TEXT NOT NULL CHECK (env IN ('simulateur', 'navigateur')),
  difficulte      TEXT,
  carte           TEXT,
  version_cerveau TEXT,             -- version de l'IA qui a joué
  role            TEXT,             -- exploitation / variante / nouvelle / tres_differente / officielle / ancien
  officielle      INTEGER NOT NULL DEFAULT 0,  -- 1 = série de validation (version figée, n'apprend pas)
  jeu_eval        TEXT,             -- NULL, 'regression', 'inedit' ou 'officiel'
  graine          TEXT,
  spawn_x         INTEGER, spawn_y INTEGER,
  resultat        TEXT CHECK (resultat IN ('victoire', 'defaite', 'interrompue', 'en_cours', 'inconnu')),
  victoire_reelle INTEGER,          -- 1 = victoire constatée par le jeu ; 0 = victoire seulement prédite
  cause_fin       TEXT,             -- 80%, prédite, mort, rival 60%, distancé, temps, abandon...
  ticks           INTEGER,
  duree_s         REAL,             -- temps réel
  part_finale     REAL, part_rival REAL, rang INTEGER,
  debut           TEXT, fin TEXT,   -- ISO 8601
  params          TEXT,             -- JSON des réglages utilisés
  source          TEXT,             -- d'où vient la ligne (import : fichier / clé)
  brut            TEXT,             -- JSON d'origine, conservé tel quel
  doublon_de      TEXT              -- même partie déjà enregistrée : exclue des statistiques (pas une observation indépendante)
);
CREATE INDEX IF NOT EXISTS parties_env ON parties (env, difficulte, fin);

-- Une décision importante, avec la situation avant et ses conséquences (complétées plus tard).
CREATE TABLE IF NOT EXISTS decisions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  partie_id      TEXT NOT NULL REFERENCES parties (id),
  tick           INTEGER NOT NULL,
  etat           TEXT NOT NULL,     -- JSON : économie, troupes, territoire, voisins, menaces, alliances, phase...
  contexte_cle   TEXT,              -- résumé discret de la situation (pour regrouper les expériences)
  options        TEXT,              -- JSON : possibilités disponibles
  action         TEXT NOT NULL,
  action_params  TEXT,              -- JSON
  raison         TEXT,              -- pourquoi ce choix (meilleur tirage, exploration, règle de sécurité...)
  mode           TEXT,              -- exploitation / exploration / securite
  p_victoire     REAL,              -- estimation du juge avant la décision (NULL tant que le juge n'est pas fiable)
  court          TEXT, moyen TEXT, long TEXT,   -- JSON : conséquences à +300 / +1500 / +5000 ticks
  resultat_final TEXT,
  cree           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS decisions_partie ON decisions (partie_id, tick);
CREATE INDEX IF NOT EXISTS decisions_ctx ON decisions (contexte_cle, action);

-- Observations partagées EN TEMPS RÉEL entre les parties en cours.
CREATE TABLE IF NOT EXISTS observations (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  partie_id    TEXT NOT NULL,
  tick         INTEGER,
  contexte_cle TEXT NOT NULL,
  action       TEXT NOT NULL,
  horizon      TEXT,                -- court / moyen / long / final
  valeur       REAL,                -- réussite mesurée (0..1)
  detail       TEXT,
  cree         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS observations_ctx ON observations (contexte_cle, action);

-- Connaissances : « dans tel contexte, telle action » avec preuves.
CREATE TABLE IF NOT EXISTS connaissances (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  contexte_cle        TEXT NOT NULL,
  action              TEXT NOT NULL,
  description         TEXT,
  n_observations      INTEGER NOT NULL DEFAULT 0,
  n_parties           INTEGER NOT NULL DEFAULT 0,   -- parties indépendantes (≠ nombre de décisions)
  succes              REAL NOT NULL DEFAULT 0,
  alpha               REAL NOT NULL DEFAULT 1,      -- loi Beta : confiance
  beta                REAL NOT NULL DEFAULT 1,
  confiance_basse     REAL, confiance_haute REAL,
  statut              TEXT NOT NULL DEFAULT 'hypothese'
                      CHECK (statut IN ('hypothese', 'probable', 'causal', 'refutee', 'ancienne')),
  contre_exemples     TEXT,         -- JSON : parties où ça a échoué
  origine             TEXT,         -- simulateur / navigateur / les deux / import
  derniere_validation TEXT,
  cree                TEXT NOT NULL, maj TEXT NOT NULL,
  UNIQUE (contexte_cle, action)
);

-- Mémoire des erreurs récurrentes.
CREATE TABLE IF NOT EXISTS erreurs (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  signature             TEXT NOT NULL UNIQUE,  -- contexte + décision, pour reconnaître une répétition
  contexte              TEXT, decision TEXT, consequences TEXT,
  alternatives          TEXT,          -- JSON
  repetitions           INTEGER NOT NULL DEFAULT 1,
  parties               TEXT,          -- JSON : parties concernées
  corrections           TEXT,          -- JSON : corrections expérimentées
  resultats_corrections TEXT,          -- JSON
  premiere TEXT, derniere TEXT
);

-- Comparaisons de futurs depuis une même sauvegarde (simulateur).
CREATE TABLE IF NOT EXISTS branches (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  partie_id   TEXT, tick INTEGER,
  sauvegarde  TEXT,                    -- chemin du fichier de sauvegarde
  variantes   TEXT,                    -- JSON : décisions / séquences comparées
  graines     TEXT,                    -- JSON : tirages aléatoires utilisés
  resultats   TEXT,                    -- JSON
  cree        TEXT NOT NULL
);

-- Versions de l'IA et des connaissances (retour arrière possible).
CREATE TABLE IF NOT EXISTS versions (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  type      TEXT NOT NULL CHECK (type IN ('cerveau', 'connaissances')),
  numero    TEXT NOT NULL,
  fichier   TEXT, notes TEXT, metriques TEXT,
  cree      TEXT NOT NULL,
  UNIQUE (type, numero)
);

-- Départs réservés : régression (50 fixes), inédits (généralisation), officiels.
CREATE TABLE IF NOT EXISTS departs_reserves (
  graine TEXT PRIMARY KEY,
  groupe TEXT NOT NULL CHECK (groupe IN ('regression', 'inedit', 'officiel'))
);

-- Mesures de la machine (choix automatique du nombre de parties parallèles).
CREATE TABLE IF NOT EXISTS ressources (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL,
  paralleles INTEGER, cpu REAL, ram_mo REAL, parties_heure REAL, notes TEXT
);

-- Données d'origine conservées telles quelles (rien n'est jamais supprimé).
CREATE TABLE IF NOT EXISTS archives_brutes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL, cle TEXT NOT NULL, contenu TEXT NOT NULL, importe TEXT NOT NULL,
  UNIQUE (source, cle)
);

-- État du système (pause, réglages).
CREATE TABLE IF NOT EXISTS systeme (cle TEXT PRIMARY KEY, valeur TEXT NOT NULL);
INSERT OR IGNORE INTO systeme VALUES ('pause', '0');
INSERT OR IGNORE INTO systeme VALUES ('limite_minutes', '30');
INSERT OR IGNORE INTO systeme VALUES ('paralleles', '1');
INSERT OR IGNORE INTO systeme VALUES ('difficulte_validation', 'Easy');
INSERT OR IGNORE INTO systeme VALUES ('serie_officielle', '0');
INSERT OR IGNORE INTO systeme VALUES ('schema_version', '1');
