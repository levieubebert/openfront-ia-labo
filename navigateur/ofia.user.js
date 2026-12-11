// ==UserScript==
// @name         IA OpenFront (solo) — cerveau unique
// @namespace    ofia-local
// @version      2.0.1797007003
// @description  Même cerveau que le simulateur ; mémoire sur le serveur local 127.0.0.1:8765. Solo uniquement.
// @match        https://openfront.io/*
// @match        https://www.openfront.io/*
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      127.0.0.1
// @run-at       document-start
// @updateURL    http://127.0.0.1:8765/ofia.user.js
// @downloadURL  http://127.0.0.1:8765/ofia.user.js
// ==/UserScript==
// Empreinte du cerveau (sha256 de cerveau.js) : 0829928ac135
/*
 * CERVEAU UNIQUE de l'IA OpenFront (solo).
 * Exactement le même fichier dans le simulateur (Node) et dans le navigateur (Tampermonkey).
 *
 * Le cerveau ne voit JAMAIS le jeu directement : il reçoit une OBSERVATION (objet JSON simple, construite par
 * l'adaptateur de chaque environnement) et renvoie des ACTIONS abstraites (exécutées par l'adaptateur).
 *
 *   decider(obs, etat, params, memoire)  →  { actions, decisions, etat }
 *
 * Reproductible : même observation + même état interne + mêmes paramètres + même mémoire + même graine
 * → mêmes actions (aucun Math.random, aucune horloge ; tirages par un générateur à graine).
 *
 * Toute valeur stratégique est un PARAMÈTRE du registre (avec bornes et groupe) : rien n'est considéré
 * comme optimal ; l'apprentissage (étape 3+) choisit les valeurs, la version figée v0 reprend l'ancienne logique.
 */
(function (racine) {
  "use strict";

  // ------------------------------------------------------------------ registre des paramètres apprenables
  // groupe : depart, ressources, economie, alliances, priorites, changement, naval, defense, armes
  const P = (def, min, max, groupe, aide) => ({ def, min, max, groupe, aide });
  const REGISTRE = {
    // départ
    spawnYMin: P(0.15, 0, 0.5, "depart", "latitude minimale (part de la hauteur) où apparaître"),
    spawnYMax: P(0.85, 0.5, 1, "depart", "latitude maximale"),
    spawnAvoid: P(30, 0, 200, "depart", "pénalité par nation proche"),
    spawnZone: P(0, 0, 1, "depart", "1 = éviter les zones de départ qui font perdre (apprises sur toutes les parties)"),
    spawnFree: P(1, 0, 3, "depart", "poids de la terre libre autour"),
    // ressources (troupes)
    expandKeep: P(0.15, 0.02, 0.6, "ressources", "réserve gardée en s'étendant sur la terre libre"),
    keepLate: P(0.25, 0, 0.7, "ressources", "réserve minimale après le début"),
    keepLateFrom: P(900, 0, 6000, "changement", "tick à partir duquel keepLate s'applique"),
    midFrom: P(6000, 1000, 20000, "changement", "tick où commence le milieu de partie"),
    midKeep: P(0.45, 0, 0.8, "ressources", "réserve en milieu de partie"),
    bigFoeKeep: P(0.45, 0, 0.8, "ressources", "réserve si un voisin non allié est plus fort"),
    expiryKeep: P(0.7, 0, 0.9, "ressources", "réserve quand l'alliance d'un plus fort expire bientôt"),
    expiryWarn: P(900, 100, 3000, "alliances", "ticks avant expiration où l'on se méfie"),
    // économie
    factories: P(0.75, 0, 2, "economie", "usines par ville"),
    ports: P(0.75, 0, 2, "economie", "ports par ville (si côtier)"),
    firstCityTick: P(0, 0, 6000, "economie", "pas de ville avant ce tick"),
    buildEvery: P(20, 10, 200, "economie", "ticks entre deux constructions"),
    // priorités (attaque)
    attackEvery: P(40, 10, 300, "priorites", "ticks entre deux décisions d'attaque"),
    trigger: P(0.55, 0.2, 0.95, "priorites", "on attaque une nation quand troupes/max ≥ trigger"),
    reserve: P(0.35, 0.05, 0.8, "priorites", "réserve gardée en attaquant une nation"),
    botNeed: P(2, 0.5, 6, "priorites", "on attaque une tribu si on a botNeed × ses troupes"),
    botMult: P(4, 1, 10, "priorites", "on envoie jusqu'à botMult × ses troupes"),
    botStopBelow: P(0.3, 0, 0.8, "priorites", "on arrête d'attaquer les tribus sous cette part du max"),
    nibble: P(0.1, 0, 0.5, "priorites", "part des troupes pour grignoter le plus faible quand on est bas"),
    targetWeakest: P(1, 0, 1, "priorites", "1 = cible la plus faible, 0 = la plus grande"),
    weakFrac: P(0.15, 0, 0.5, "priorites", "une nation sous cette part de son max est « vulnérable »"),
    defendRatio: P(0.5, 0.1, 2, "defense", "mode défense si les attaques reçues dépassent cette part de nos troupes"),
    defendKeep: P(0, 0, 0.9, "defense", "réserve en mode défense (0 = réserve normale)"),
    recoverBelow: P(0, 0, 0.6, "defense", "mode récupération sous cette part du max (0 = jamais)"),
    recoverKeep: P(0.49, 0, 0.9, "defense", "réserve en mode récupération"),
    counter: P(0, 0, 3, "defense", "riposte si troupes dispo ≥ attaque × ce facteur (0 = jamais)"),
    counterKeep: P(0.2, 0, 0.8, "defense", "réserve en ripostant"),
    counterStronger: P(1.1, 0.5, 3, "defense", "riposte seulement si nos troupes ≥ agresseur × ce facteur"),
    defPosts: P(0.3, 0, 2, "defense", "poste de défense si une attaque dépasse cette part de nos troupes (0 = jamais)"),
    // naval / enfermé
    boatEvery: P(100, 20, 1000, "naval", "ticks entre deux débarquements"),
    boatFrac: P(0.2, 0.05, 0.8, "naval", "part des troupes envoyée par bateau"),
    boatOdds: P(1.5, 0.5, 5, "naval", "débarque chez une nation si ses troupes ≤ envoi × ce facteur"),
    boxedFrom: P(8000, 0, 30000, "changement", "le mode « enfermé » vaut à partir de ce tick"),
    boxedBoatEvery: P(40, 10, 500, "naval", "ticks entre deux débarquements quand enfermé"),
    boxedBoatFrac: P(0.5, 0.05, 0.9, "naval", "part des troupes par bateau quand enfermé"),
    boxBreak: P(1.5, 0, 5, "alliances", "enfermé : rompre avec l'allié le plus faible si nos troupes ≥ × ce facteur (0 = jamais)"),
    boxBreakEvery: P(200, 40, 2000, "alliances", "ticks entre deux examens de rupture quand enfermé"),
    // alliances
    acceptAllies: P(1, 0, 1, "alliances", "1 = accepte les alliances des plus forts"),
    acceptAbove: P(0.8, 0, 3, "alliances", "… dont les troupes ≥ nos troupes × ce facteur"),
    askAllies: P(1, 0, 1, "alliances", "1 = demande l'alliance aux voisins plus forts"),
    askAbove: P(1, 0.2, 5, "alliances", "… dont les troupes dépassent nos troupes × ce facteur"),
    askEvery: P(300, 50, 3000, "alliances", "ticks entre deux vagues de demandes"),
    allyLeader: P(1, 0, 1, "alliances", "1 = demande l'alliance à la nation la plus grande si elle est plus forte"),
    leaderStrike: P(1.2, 0, 5, "alliances", "rompt et attaque le leader quand nos troupes ≥ × les siennes (0 = jamais)"),
    leaderStrikeShare: P(0.8, 0.2, 2, "alliances", "… et notre territoire ≥ × le sien"),
    leaderEvery: P(300, 50, 3000, "alliances", "ticks entre deux examens du leader"),
    extendEvery: P(100, 20, 1000, "alliances", "ticks entre deux demandes de prolongation"),
    // armes
    nukeLeader: P(1, 0, 1, "armes", "1 = silo + bombes sur le leader quand il nous dépasse"),
    nukeShare: P(0.2, 0.05, 0.8, "armes", "… à partir de cette part de la carte chez le leader"),
    nukeEvery: P(50, 10, 1000, "armes", "ticks entre deux examens des bombes"),
    nukeMinCities: P(3, 0, 20, "armes", "villes minimum avant un silo"),
    frappeOn: P(0, 0, 1, "armes", "1 = frappes qui contournent les SAM : ville non protégée, sinon assez de bombes d'un coup pour saturer"),
    // intercepteurs (SAM) — idée de l'utilisateur, désactivés en v0 (samOn = 0)
    samOn: P(0, 0, 1, "defense", "1 = construire des lance-missiles SAM (intercepteurs)"),
    samParVille: P(0.25, 0, 2, "defense", "SAM voulus par ville"),
    samMinVilles: P(4, 0, 30, "defense", "villes minimum avant le premier SAM"),
    samSiBombes: P(1, 0, 1, "defense", "1 = SAM en priorité dès qu'une bombe vise notre territoire"),
    // superposition / amélioration des bâtiments — idée de l'utilisateur, désactivée en v0 (upgPart = 0)
    upgPart: P(0, 0, 1, "economie", "part des tours d'économie consacrée à superposer un bâtiment existant au lieu d'en poser un nouveau"),
    upgVille: P(1, 0, 1, "economie", "poids : superposer les villes"),
    upgUsine: P(0.5, 0, 1, "economie", "poids : superposer les usines"),
    upgPort: P(0.3, 0, 1, "economie", "poids : superposer les ports"),
    upgSam: P(1, 0, 1, "defense", "poids : superposer les SAM (portée 70 → 90 → ~102 aux niveaux 1/3/5)"),
    upgSilo: P(0, 0, 1, "armes", "poids : superposer les silos"),
    // « cœur fortifié » — idée de l'utilisateur : villes regroupées au point le plus sûr (loin des frontières), empilées, SAM empilés à côté
    coeurOn: P(0, 0, 1, "economie", "1 = villes et SAM au cœur du territoire, puis empilés au lieu d'en construire de nouveaux"),
    coeurVilles: P(3, 1, 20, "economie", "nombre de villes au cœur avant de seulement les empiler"),
    coeurSam: P(2, 0, 10, "defense", "nombre de SAM au cœur avant de seulement les empiler"),
    coeurSamNiveaux: P(1, 0, 4, "defense", "niveaux de SAM voulus par niveau de ville (protection du cœur)"),
    coeurSamNivMin: P(0, 0, 12, "defense", "niveau minimum de chaque SAM du cœur (5 = portée > rayon de la bombe H)"),
    // « course » — idée de l'utilisateur : navires de guerre là où passent le plus de bateaux de commerce ennemis (capture = or)
    guerreOn: P(0, 0, 1, "naval", "1 = navires de guerre en patrouille sur les routes commerciales les plus fréquentées"),
    guerreNavires: P(2, 0, 10, "naval", "nombre de navires de guerre voulus"),
    guerreMinCommerce: P(2, 1, 20, "naval", "bateaux de commerce ennemis minimum dans la zone pour y aller"),
    guerreEvery: P(200, 50, 2000, "naval", "ticks entre deux déplacements de la patrouille vers la zone la plus fréquentée"),
    // diplomatie tirée du code des nations (Moyen et au-dessus) :
    //  - une nation attaque la cible que son allié désigne (assistAllies) → on désigne notre cible
    //  - elles attaquent en meute et bombardent le leader qui s'échappe, sauf s'il est leur allié → quand on mène, alliance avec tous
    //  - elles s'acharnent sur les traîtres → plus de trahison
    //  - elles se joignent à une attaque sur le leader adverse dès qu'il reçoit ≥ 10 % de ses troupes → on lance la meute
    cibleOn: P(0, 0, 1, "diplomatie", "1 = désigner notre cible : nos alliés nations l'attaquent avec nous"),
    meneurDiplo: P(0, 0, 1, "diplomatie", "1 = quand on mène largement, alliance demandée à toutes les nations (elles ne bombardent pas un allié)"),
    meneurFacteur: P(3, 1.5, 6, "diplomatie", "on « mène » quand nos terres ≥ ce facteur × la médiane des 10 suivants (les nations réagissent à 6)"),
    // finisseur : 60 % des défaites de la championne arrivent APRÈS avoir eu ≥ 50 % de la carte (elle se replie, se fait grignoter)
    finirOn: P(0, 0, 1, "finir", "1 = au-delà de finirPart des terres, on finit la partie : attaque continue, plus de défense ni d'agrandissement"),
    finirPart: P(0.45, 0.25, 0.7, "finir", "part des terres à partir de laquelle on passe en finisseur"),
    finirReserve: P(0.2, 0.05, 0.5, "finir", "réserve gardée en finisseur (part des troupes max)"),
    finirTrigger: P(0.4, 0.2, 0.8, "finir", "on attaque dès que troupes/max dépasse ce seuil en finisseur"),
    finirTrahir: P(0, 0, 1, "finir", "1 = en finisseur, un allié qui nous enferme peut être attaqué"),
    // colonisation : sans voisin attaquable, choisir une nation d'un autre continent et y débarquer en force jusqu'à y prendre pied
    colonOn: P(0, 0, 1, "colonie", "1 = enfermé : grosses vagues de débarquement sur UNE nation choisie (la plus faible), au lieu de petits bateaux au hasard"),
    colonPart: P(0.3, 0, 0.7, "colonie", "on ne colonise qu'à partir de cette part des terres (avant : on grandit chez soi)"),
    colonFrac: P(0.5, 0.15, 0.9, "colonie", "part des troupes disponibles envoyée à chaque vague de colonisation"),
    colonEvery: P(120, 30, 600, "colonie", "ticks entre deux vagues de colonisation"),
    colonRatio: P(0.6, 0.1, 2, "colonie", "on ne vise que des nations dont les troupes ≤ ce ratio × nos troupes disponibles"),
    gardeMin: P(0, 0, 0.6, "attaque", "part minimale des troupes max gardée à la maison, toutes attaques confondues (0 = pas de garde)"),
    trahisonOff: P(0, 0, 1, "diplomatie", "1 = ne jamais rompre une alliance (les nations attaquent les traîtres)"),
    fuyardFacteur: P(6, 2, 8, "diplomatie", "le leader adverse « s'échappe » quand ses terres ≥ ce facteur × la médiane des 10 suivants (moteur : Moyen 6, Difficile 4, Impossible 3)"),
    allierForts: P(0, 0, 1, "diplomatie", "1 = demander l'alliance aux voisins nettement plus faibles (sauf notre cible) : les nations acceptent quand on les menace (moteur)"),
    allierRatio: P(1.6, 1, 4, "diplomatie", "… quand nos troupes ≥ les leurs × ce facteur (moteur : Moyen 2,5, Difficile/Impossible 1,5)"),
    allierMax: P(0.24, 0.05, 0.6, "diplomatie", "… sans dépasser cette part des nations en alliés (moteur : refus au-delà de 25 % en Impossible, 50 % en Difficile)"),
    couronneOn: P(0, 0, 1, "diplomatie", "1 = attaquer le leader adverse qui s'échappe avec ≥ 12 % de ses troupes, pour que les nations s'y joignent"),
    // épargne : sans elle, l'or part en petites dépenses et on n'a jamais de quoi poser un SAM ou un silo
    epargneOn: P(0, 0, 1, "defense", "1 = mettre l'or de côté pour les SAM / le silo avant toute autre dépense"),
    siloVilles: P(6, 1, 40, "armes", "nombre de villes à partir duquel on veut un silo (dissuasion, riposte)"),
    // adaptation à la partie : la défense anti-bombe suit la menace réelle (silos ennemis, bombes déjà reçues)
    menaceOn: P(0, 0, 1, "defense", "1 = nombre de SAM et silo selon la menace nucléaire observée dans cette partie"),
    menaceAllies: P(1, 0, 1, "defense", "poids des silos de nos ALLIÉS dans la menace (une alliance expire ou se rompt : 1 = autant qu'un ennemi)"),
    menacePoids: P(0.5, 0, 3, "defense", "SAM en plus par unité de menace (pour 4 villes)"),
    // riposte nucléaire — idée de l'utilisateur : qui nous bombarde reçoit la plus grosse salve possible,
    // en saturant ses intercepteurs (n SAM prêts → n bombes A sur les SAM, puis la bombe H passe)
    riposteOn: P(0, 0, 1, "armes", "1 = riposte nucléaire maximale contre qui nous envoie une bombe"),
    riposteGarde: P(0.15, 0, 0.6, "armes", "part de l'or gardée pour ne pas mourir (SAM, défense)"),
    riposteDelai: P(15, 0, 200, "armes", "ticks entre la salve anti-SAM et la bombe H"),
    riposteDuree: P(3000, 300, 20000, "armes", "ticks pendant lesquels on poursuit la riposte (en épargnant l'or)"),
    // changement de stratégie en cours de partie (désactivé en v0/v1 : modeOn = 0)
    modeOn: P(0, 0, 1, "changement", "1 = changer de stratégie selon la situation (modes définis dans la mémoire de la version)"),
    reseauOn: P(0, 0, 1, "changement", "1 = le mode est choisi par le réseau appris (probabilité de victoire de chaque mode, mémoire.reseau)"),
    reseauMarge: P(0.03, 0, 0.3, "changement", "changer de mode seulement si le réseau donne au moins cet écart de probabilité de victoire"),
    reseauSurvie: P(1, 0, 1, "changement", "1 = la règle « survie » (grosse pression, chute) reste prioritaire sur le réseau"),
    coalAtk: P(2, 1, 6, "changement", "coalition : au moins ce nombre de nations nous attaquent en même temps"),
    coalPression: P(0.3, 0, 2, "changement", "… ou troupes ennemies en route ≥ cette part des nôtres alors que nous sommes leader"),
    leaderCible: P(0.3, 0.05, 0.79, "changement", "part de la carte à partir de laquelle, leader, on se sait ciblé"),
    survPression: P(1, 0.1, 3, "changement", "survie : troupes ennemies en route ≥ cette part des nôtres"),
    chuteSeuil: P(0.08, 0.01, 0.4, "changement", "survie : perte de cette part de la carte sur la fenêtre"),
    chuteFenetre: P(1500, 200, 6000, "changement", "fenêtre (ticks) pour mesurer une chute"),
    assautPart: P(0.6, 0.3, 0.79, "changement", "assaut final : à partir de cette part de la carte, sans coalition"),
    modeMin: P(300, 0, 3000, "changement", "durée minimum (ticks) d'un mode avant d'en changer (sauf survie)"),
    paixAttaquants: P(1, 0, 1, "alliances", "consolidation / survie : proposer la paix aux nations qui nous attaquent"),
  };
  const PARAMS_DEFAUT = Object.fromEntries(Object.entries(REGISTRE).map(([k, v]) => [k, v.def]));

  function bornerParams(p) {
    const out = { ...PARAMS_DEFAUT };
    for (const [k, v] of Object.entries(p || {})) {
      const r = REGISTRE[k];
      if (!r || typeof v !== "number" || !isFinite(v)) continue;
      out[k] = Math.max(r.min, Math.min(r.max, v));
    }
    return out;
  }

  // ------------------------------------------------------------------ tirages reproductibles
  function hash32(s) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return h >>> 0;
  }
  function rng(graine) {
    let a = hash32(String(graine)) || 1;
    const f = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    f.entier = (n) => Math.floor(f() * n);
    return f;
  }

  // ------------------------------------------------------------------ résumé discret de la situation
  // (sert à regrouper les expériences ; ses seuils sont volontairement grossiers et pourront être appris)
  function contexteCle(obs) {
    const m = obs.moi, t = obs.tick;
    const phase = t < 3000 ? "debut" : t < 12000 ? "milieu" : "fin";
    const part = m.tuiles / Math.max(1, obs.terres);
    const tranche = part < 0.02 ? "p0" : part < 0.08 ? "p1" : part < 0.25 ? "p2" : "p3";
    const nations = obs.joueurs.filter((q) => q.vivant && q.type !== "Bot").sort((a, b) => b.tuiles - a.tuiles);
    const rang = 1 + nations.filter((q) => q.tuiles > m.tuiles).length;
    const r = rang === 1 ? "r1" : rang <= 3 ? "r2" : "r4";
    const recu = m.attaquesRecues.reduce((s, a) => s + a.troupes, 0);
    const menace = recu > m.troupes * 0.3 ? "menace" : "calme";
    const fort = obs.joueurs.some((q) => q.voisin && q.type !== "Bot" && !q.allie && q.troupes > m.troupes) ? "voisin_fort" : "voisins_ok";
    return [phase, tranche, r, menace, fort].join("|");
  }

  // ------------------------------------------------------------------ choix du départ
  // candidats : [{ x, y, libre, foule }] fournis par l'adaptateur (échantillon reproductible de cases libres)
  // memoire.zonesDepart : { "zx:zy" (cases de 400×400) : écart de taux de victoire de la zone à la moyenne }, appris par la boucle
  function choisirDepart(candidats, hauteur, params, memoire) {
    const p = bornerParams(params);
    let meilleur = null, best = -Infinity;
    const notes = [];
    const zones = p.spawnZone >= 0.5 && memoire && memoire.zonesDepart;
    const zs = (c) => (zones && zones[Math.floor(c.x / 400) + ":" + Math.floor(c.y / 400)]) || 0;
    let pool = candidats.filter((c) => !(c.y < hauteur * p.spawnYMin || c.y > hauteur * p.spawnYMax));
    if (zones) {   // zones qui gagnent d'abord ; jamais une zone qui fait perdre s'il y a mieux
      const bons = pool.filter((c) => zs(c) > 0.02), passables = pool.filter((c) => zs(c) > -0.08);
      pool = bons.length ? bons : passables.length ? passables : pool;
    }
    for (const c of pool) {
      const s = p.spawnFree * c.libre - p.spawnAvoid * c.foule;
      notes.push(s);
      if (s > best) { best = s; meilleur = c; }
    }
    return {
      choix: meilleur,
      decision: { action: "depart", action_params: meilleur, options: { n: candidats.length, admissibles: notes.length },
        raison: "max(terre libre × " + p.spawnFree + " − nations proches × " + p.spawnAvoid + ") hors latitudes " + p.spawnYMin + "–" + p.spawnYMax },
    };
  }

  // ------------------------------------------------------------------ décision principale
  // etat : état interne du cerveau (sérialisable), à repasser à chaque appel
  function etatInitial() {
    return { lastAtk: -1e9, lastBuild: -1e9, lastBoat: -1e9, noWildUntil: -1, lastAsk: -1e9, lastLeader: -1e9,
      lastExtend: -1e9, lastNuke: -1e9, lastBoxBreak: -1e9, lastDefPost: -1e9, lastSam: -1e9, envoisLibres: 0,
      mode: "expansion", modeDepuis: 0, histPart: [], lastPaix: -1e9, lastGuerre: -1e9, lastPatrouille: -1e9, riposte: null, bombesVues: 0, nbBombes: 0 };
  }

  // memoire (facultative, figée pendant la partie pour la reproductibilité) :
  //   { surcharges: { "<contexte_cle>" : { param: valeur } } }  → réglages appris pour une situation donnée
  // ------------------------------------------------------------------ lecture de la situation → mode de stratégie
  // expansion (normal) · consolidation (coalition / leader ciblé) · survie (grosse pression ou chute) · assaut (proche de la victoire)
  // signature grossière d'une situation, pour apprendre « dans cette situation, quel mode gagne le plus »
  function signatureSituation(x) {
    const a = x.attaquants >= 2 ? "a2" : x.attaquants === 1 ? "a1" : "a0";
    const pr = x.pression >= 1 ? "P2" : x.pression >= 0.3 ? "P1" : "P0";
    const ch = x.chute >= 0.08 ? "c2" : x.chute >= 0.03 ? "c1" : "c0";
    const pa = x.part >= 0.6 ? "t3" : x.part >= 0.3 ? "t2" : x.part >= 0.1 ? "t1" : "t0";
    return [a, pr, ch, pa, x.leader ? "L" : "N"].join("");
  }
  const MODES = ["expansion", "consolidation", "survie", "assaut"];

  // ------------------------------------------------------------------ réseau appris : P(victoire | situation, mode)
  // 30 mesures normalisées de la situation (même ordre partout : simulateur, navigateur, entraînement)
  const CARAC = ["tick", "part", "troupes", "maxRel", "partLeader", "partRel", "rang", "nations", "voisinsN", "voisinsB",
    "fortRel", "faibleRel", "allies", "pression", "attaquants", "envoyees", "chute", "or", "villes", "ports",
    "sams", "silos", "postes", "cotier", "libre", "bombes", "silosEnnemis", "silosAllies", "niveauxVilles", "lancements"];
  function caracteristiques(obs, pression, chute, nbAtk) {
    const m = obs.moi, T = Math.max(1, obs.terres), tr = Math.max(1, m.troupes);
    const nat = obs.joueurs.filter((q) => q.vivant && q.type !== "Bot");
    const autres = nat.map((q) => q.tuiles);
    const maxAutre = autres.length ? Math.max(...autres) : 0;
    const vn = nat.filter((q) => q.voisin && !q.allie), vb = obs.joueurs.filter((q) => q.vivant && q.type === "Bot" && q.voisin);
    const cap = (v, c) => Math.max(0, Math.min(c, v));
    return [
      obs.tick / 50000, m.tuiles / T, m.troupes / Math.max(1, m.maxTroupes),
      cap(m.maxTroupes / Math.max(1, ...nat.map((q) => q.maxTroupes || 0)), 3),
      maxAutre / T, cap(m.tuiles / Math.max(1, maxAutre), 5), (1 + autres.filter((t) => t > m.tuiles).length) / 10, nat.length / 60,
      vn.length / 10, vb.length / 10,
      vn.length ? cap(Math.max(...vn.map((q) => q.troupes)) / tr, 5) : 0, vn.length ? cap(Math.min(...vn.map((q) => q.troupes)) / tr, 5) : 0,
      nat.filter((q) => q.allie).length / 10, cap(pression, 3), nbAtk / 5,
      cap(m.attaquesEnvoyees.reduce((s, a) => s + a.troupes, 0) / tr, 3), chute,
      Math.log10(1 + (m.or || 0)) / 8, (m.villes || 0) / 20, (m.ports || 0) / 10, (m.sams || 0) / 10, (m.silos || 0) / 5, (m.postes || 0) / 10,
      m.cotier ? 1 : 0, cap((obs.terreLibreVoisine || 0) / 200, 1), cap((m.bombesRecues || 0) / 5, 1),
      nat.filter((q) => !q.allie && (q.silos || 0) > 0).length / 10, nat.filter((q) => q.allie && (q.silos || 0) > 0).length / 10,
      (m.niveauxVilles || 0) / 40, (m.lancementsPrets || 0) / 5,
    ].map((v) => +(+v || 0).toFixed(4));
  }
  // réseau : x normalisé → tanh (couche cachée) → une sortie sigmoïde par mode = P(victoire si on joue ce mode)
  // modèle à arbres (LightGBM exporté) : nœud = [mesure, seuil, gauche, droite], feuille = nombre ; entrées = x + mode (4 colonnes 0/1)
  function arbresProba(R, x) {
    if (!R.arbres || x.length !== R.n_carac) return null;
    const out = {};
    R.modes.forEach((mo, k) => {
      const f = x.concat(R.modes.map((_, j) => (j === k ? 1 : 0)));
      let s = 0;
      for (let a of R.arbres) { while (Array.isArray(a)) a = f[a[0]] <= a[1] ? a[2] : a[3]; s += a; }
      out[mo] = 1 / (1 + Math.exp(-s));
    });
    return out;
  }
  function reseauProba(R, x) {
    if (R && R.type === "arbres") return arbresProba(R, x);
    if (!R || !R.W1 || x.length !== R.moy.length) return null;
    const z = x.map((v, i) => (v - R.moy[i]) / (R.ecart[i] || 1));
    const h = R.W1.map((ligne, j) => Math.tanh(ligne.reduce((s, w, i) => s + w * z[i], R.b1[j])));
    const out = {};
    R.modes.forEach((mo, k) => { const a = R.W2[k].reduce((s, w, j) => s + w * h[j], R.b2[k]); out[mo] = 1 / (1 + Math.exp(-a)); });
    return out;
  }

  function situation(obs, etat, p, choixModes, R) {
    const m = obs.moi, tk = obs.tick, part = m.tuiles / Math.max(1, obs.terres);
    const attaquants = new Set(m.attaquesRecues.filter((a) => a.de && obs.joueurs.some((q) => q.id === a.de && q.type !== "Bot")).map((a) => a.de));
    const pression = m.attaquesRecues.reduce((s, a) => s + a.troupes, 0) / Math.max(1, m.troupes);
    const nations = obs.joueurs.filter((q) => q.vivant && q.type !== "Bot");
    const leader = !nations.some((q) => q.tuiles > m.tuiles);
    const hist = etat.histPart.filter(([t]) => t >= tk - p.chuteFenetre);
    if (!hist.length || tk - hist[hist.length - 1][0] >= 100) hist.push([tk, part]);
    etat.histPart = hist.slice(-80);
    const chute = Math.max(part, ...hist.map(([, x]) => x)) - part;
    let voulu = "expansion";
    if (pression >= p.survPression || chute >= p.chuteSeuil) voulu = "survie";
    else if (attaquants.size >= p.coalAtk || (leader && part >= p.leaderCible && pression >= p.coalPression)) voulu = "consolidation";
    else if (part >= p.assautPart && attaquants.size === 0) voulu = "assaut";
    // mode appris pour cette situation (mémoire de la version) : remplace la règle écrite à la main
    const sig = signatureSituation({ attaquants: attaquants.size, pression, chute, part, leader });
    const appris = choixModes && choixModes[sig];
    const regle = voulu;
    if (appris && MODES.includes(appris)) voulu = appris;
    const x = caracteristiques(obs, pression, chute, attaquants.size);
    let probas = null;
    if (p.reseauOn >= 0.5 && R) {
      probas = reseauProba(R, x);
      if (probas && !(p.reseauSurvie >= 0.5 && regle === "survie")) {
        const cur = MODES.includes(etat.mode) ? etat.mode : "expansion";
        const best = Object.keys(probas).reduce((a, b) => (probas[b] > probas[a] ? b : a));
        voulu = best !== cur && probas[best] - (probas[cur] ?? 0) >= p.reseauMarge ? best : cur;
      }
    }
    // simulations « et si » : mode imposé pendant une fenêtre (même partie rejouée, seule cette décision change)
    if (etat.forceMode && tk >= etat.forceDe && tk < etat.forceJusqua) return { voulu: etat.forceMode, attaquants: [...attaquants], pression, chute, part, leader, sig, appris: false, regle, x, probas, force: true };
    const libre = voulu === "survie" || tk - etat.modeDepuis >= p.modeMin;
    return { voulu: libre ? voulu : etat.mode, attaquants: [...attaquants], pression, chute, part, leader, sig, appris: !!appris, regle, x, probas };
  }

  // garde de troupes : aucune vague (attaques + débarquements du même tour) ne fait descendre l'armée sous gardeMin × max
  function decider(obs, etat0, params, memoire) {
    const r = deciderBrut(obs, etat0, params, memoire);
    const p = bornerParams(params), m = obs.moi;
    if (p.gardeMin > 0 && m && m.vivant) {
      let dispo = m.troupes - p.gardeMin * m.maxTroupes;
      const garde = [];
      for (const a of r.actions) {
        if ((a.type === "attaque" || a.type === "debarquement") && typeof a.troupes === "number") {
          const t = Math.min(a.troupes, Math.max(0, dispo));
          if (t < 1) continue;                     // vague annulée : l'armée resterait trop faible
          dispo -= t; garde.push(t === a.troupes ? a : { ...a, troupes: t });
        } else garde.push(a);
      }
      r.actions = garde;
    }
    return r;
  }

  function deciderBrut(obs, etat0, params, memoire) {
    const tk = obs.tick, m = obs.moi;
    let ctx = contexteCle(obs);
    const sur = memoire && memoire.surcharges && memoire.surcharges[ctx];
    let p = bornerParams(sur ? { ...params, ...sur } : params);
    const etat = { ...etatInitial(), ...(etat0 || {}) };
    const changements = [];
    let sit = null;
    if (p.modeOn >= 0.5 && m.vivant) {
      sit = situation(obs, etat, p, memoire && memoire.choixModes, memoire && memoire.reseau);
      if (sit.voulu !== etat.mode) {
        changements.push({ tick: tk, action: "changement_mode", raison: etat.mode + " → " + sit.voulu, contexte_cle: ctx,
          options: { attaquants: sit.attaquants.length, pression: +sit.pression.toFixed(2), chute: +sit.chute.toFixed(3), part: +sit.part.toFixed(3), leader: sit.leader,
            sig: sit.sig, mode: sit.voulu, appris: sit.appris, regle: sit.regle } });
        etat.mode = sit.voulu; etat.modeDepuis = tk;
      }
      if (tk - (etat.lastSuiviMode || -1e9) >= 300) {   // échantillon régulier (situation, mode) : matière de l'apprentissage du choix de mode
        etat.lastSuiviMode = tk;
        changements.push({ tick: tk, action: "suivi_mode", raison: etat.mode, contexte_cle: ctx,
          options: { sig: sit.sig, mode: etat.mode, appris: sit.appris, x: sit.x, ...(sit.force ? { force: 1 } : {}),
            ...(sit.probas ? { p: Object.fromEntries(Object.entries(sit.probas).map(([k, v]) => [k, +v.toFixed(3)])) } : {}) } });
      }
      ctx += "|" + etat.mode;
      const modes = (memoire && memoire.modes) || {};
      if (modes[etat.mode]) p = bornerParams({ ...p, ...modes[etat.mode] });
    }
    if (p.finirOn >= 0.5 && m.vivant && m.tuiles / Math.max(1, obs.terres) >= p.finirPart) {
      p = bornerParams({ ...p, trigger: p.finirTrigger, reserve: p.finirReserve, attackEvery: Math.min(p.attackEvery, 40), defPosts: 0,
        upgPart: Math.min(p.upgPart, 0.1), recoverBelow: 0, targetWeakest: 1, frappeOn: 1, nukeLeader: 1,
        trahisonOff: p.finirTrahir >= 0.5 ? 0 : p.trahisonOff, defendRatio: Math.max(p.defendRatio, 0.6) });
      if (!etat.finisseur) { etat.finisseur = tk; changements.push({ tick: tk, action: "finisseur", raison: "≥ " + p.finirPart + " des terres : on finit la partie", contexte_cle: ctx }); }
      ctx += "|finir";
    }
    const R = rng((obs.graine || "") + ":" + tk);
    const actions = [], decisions = changements;
    const note = (action, raison, extra) => decisions.push({ tick: tk, action, raison, contexte_cle: ctx, ...(extra || {}) });
    if (!m.vivant) return { actions, decisions, etat };

    const joueurs = new Map(obs.joueurs.map((q) => [q.id, q]));
    const voisins = obs.joueurs.filter((q) => q.voisin && q.vivant);
    const max = m.maxTroupes;
    let home = m.troupes;

    // si l'expansion libre précédente n'a rien donné, la terre libre accessible est épuisée pour un moment
    if (etat.envoisLibres > 0 && !m.attaquesEnvoyees.some((a) => a.cible === null)) etat.noWildUntil = tk + 300;
    etat.envoisLibres = 0;

    // qui s'échappe ? (même calcul que les nations : 1er en terres contre la médiane des 10 suivants)
    const classes = [{ id: m.id, tuiles: m.tuiles, moi: true }, ...obs.joueurs.filter((q) => q.vivant && q.type !== "Bot")].sort((a, b) => b.tuiles - a.tuiles);
    const champ10 = classes.slice(1, 11), med = champ10.length ? champ10[Math.ceil(champ10.length / 2) - 1].tuiles : 0;
    const onMene = p.meneurDiplo >= 0.5 && classes[0] && classes[0].moi && med > 0 && m.tuiles >= med * p.meneurFacteur;
    const fuyard = classes[0] && !classes[0].moi && med > 0 && classes[0].tuiles >= med * p.fuyardFacteur ? joueurs.get(classes[0].id) : null;
    const pasDeTrahison = p.trahisonOff >= 0.5 || onMene;
    if (onMene && tk - (etat.lastMeneur || -1e9) >= 300) {
      etat.lastMeneur = tk;
      for (const q of obs.joueurs) if (q.vivant && q.type !== "Bot" && !q.allie && q.peutDemanderAlliance) {
        actions.push({ type: "allianceDemander", joueur: q.id }); note("alliance_meneur", "on mène : une nation alliée ne bombarde pas et ne se joint pas à la meute", { cible: q.id });
      }
    }
    // ---- alliances reçues
    for (const id of m.demandesRecues) {
      const q = joueurs.get(id);
      if (!q) continue;
      if (onMene) { actions.push({ type: "allianceAccepter", joueur: id }); note("alliance_accepter", "on mène : toute alliance protège", { cible: id }); }
      else if (p.acceptAllies && q.troupes >= m.troupes * p.acceptAbove) { actions.push({ type: "allianceAccepter", joueur: id }); note("alliance_accepter", "plus fort que nous × " + p.acceptAbove, { cible: id }); }
      else actions.push({ type: "allianceRefuser", joueur: id });
    }
    if (sit && (etat.mode === "consolidation" || etat.mode === "survie") && p.paixAttaquants >= 0.5 && tk - etat.lastPaix >= 100) {
      etat.lastPaix = tk;
      for (const id of sit.attaquants) {
        const q = joueurs.get(id);
        if (q && !q.allie && q.peutDemanderAlliance) { actions.push({ type: "allianceDemander", joueur: id }); note("paix_attaquant", "mode " + etat.mode + " : paix proposée à un attaquant", { cible: id }); }
      }
    }
    if (p.askAllies && tk - etat.lastAsk >= p.askEvery) {
      etat.lastAsk = tk;
      for (const q of voisins) if (q.type !== "Bot" && !q.allie && q.troupes > m.troupes * p.askAbove && q.peutDemanderAlliance) {
        actions.push({ type: "allianceDemander", joueur: q.id }); note("alliance_demander", "voisin plus fort", { cible: q.id });
      }
    }
    // alliances « par la peur » : une nation accepte un voisin qui la menace ; on garde le plus faible comme cible
    if (p.allierForts >= 0.5 && !onMene && tk - (etat.lastFort || -1e9) >= p.askEvery) {
      etat.lastFort = tk;
      const nations = obs.joueurs.filter((q) => q.vivant && q.type !== "Bot");
      let allies = nations.filter((q) => q.allie).length;
      const plafond = Math.floor(nations.length * p.allierMax);
      const ennemis = voisins.filter((q) => q.type !== "Bot" && !q.allie).sort((a, b) => a.troupes - b.troupes);
      for (const q of ennemis.slice(1)) {
        if (allies >= plafond) break;
        if (q.peutDemanderAlliance && m.troupes >= q.troupes * p.allierRatio) {
          actions.push({ type: "allianceDemander", joueur: q.id }); allies++;
          note("alliance_force", "voisin menacé par nous × " + p.allierRatio + " : il accepte, un front de moins", { cible: q.id });
        }
      }
    }
    if (tk - etat.lastLeader >= p.leaderEvery) {
      etat.lastLeader = tk;
      const lead = obs.joueurs.filter((q) => q.vivant && q.type === "Nation").sort((a, b) => b.tuiles - a.tuiles)[0];
      if (lead) {
        if (!pasDeTrahison && p.leaderStrike > 0 && lead.allie && m.tuiles > lead.tuiles * p.leaderStrikeShare && m.troupes > lead.troupes * p.leaderStrike) {
          actions.push({ type: "allianceRompre", joueur: lead.id }, { type: "attaque", cible: lead.id, troupes: m.troupes * 0.5 });
          home -= m.troupes * 0.5;
          note("trahir_leader", "nos troupes ≥ leader × " + p.leaderStrike, { cible: lead.id });
        } else if (p.allyLeader && !lead.allie && lead.troupes > m.troupes && lead.peutDemanderAlliance) {
          actions.push({ type: "allianceDemander", joueur: lead.id }); note("alliance_leader", "leader plus fort", { cible: lead.id });
        }
      }
    }
    if (tk - etat.lastExtend >= p.extendEvery) {
      etat.lastExtend = tk;
      for (const a of m.allies) actions.push({ type: "allianceProlonger", joueur: a.id });
    }

    // ---- attaque / expansion
    if (tk - etat.lastAtk >= p.attackEvery) {
      etat.lastAtk = tk;
      const bigFoe = voisins.some((q) => q.type !== "Bot" && !q.allie && q.troupes > home);
      const expiring = m.allies.some((a) => { const o = joueurs.get(a.id); return o && o.troupes > m.troupes * 0.8 && a.expire - tk < p.expiryWarn; });
      const exK = Math.max(0.05, p.expandKeep, tk > p.keepLateFrom ? p.keepLate : 0, tk > p.midFrom ? p.midKeep : 0,
        tk > p.keepLateFrom && bigFoe ? p.bigFoeKeep : 0, expiring ? p.expiryKeep : 0);
      const incoming = m.attaquesRecues.reduce((s, a) => s + a.troupes, 0);
      if (p.counter > 0) {
        const parAgresseur = new Map();
        for (const a of m.attaquesRecues) { const q = joueurs.get(a.de); if (q && q.type !== "Bot") parAgresseur.set(a.de, (parAgresseur.get(a.de) || 0) + a.troupes); }
        const top = [...parAgresseur.entries()].sort((a, b) => b[1] - a[1])[0];
        if (top && !m.attaquesEnvoyees.some((a) => a.cible === top[0])) {
          const q = joueurs.get(top[0]), s = home - max * p.counterKeep;
          if (m.troupes >= q.troupes * p.counterStronger && s > top[1] * p.counter && s > q.troupes * 0.15) {
            actions.push({ type: "attaque", cible: q.id, troupes: s }); home -= s; note("riposte", "agresseur plus faible", { cible: q.id, troupes: s });
          }
        }
      }
      let mode = "normal";
      if (incoming > m.troupes * p.defendRatio) { home = Math.min(home, max * Math.max(exK, p.defendKeep)); mode = "defense"; }
      else if (p.recoverBelow > 0 && m.troupes / max < p.recoverBelow) { home = Math.min(home, max * Math.max(exK, p.recoverKeep)); mode = "recuperation"; }

      if (obs.terreLibreVoisine > 0 && tk >= etat.noWildUntil && home - max * exK > 1) {
        const s = home - max * exK;
        actions.push({ type: "attaque", cible: null, troupes: s }); home -= s; etat.envoisLibres = 1;
      }
      const occupees = new Set(m.attaquesEnvoyees.map((a) => a.cible));
      const bots = voisins.filter((q) => q.type === "Bot" && !occupees.has(q.id))
        .sort((a, b) => a.troupes / Math.max(1, a.tuiles) - b.troupes / Math.max(1, b.tuiles));
      for (const b of bots) {
        const dispo = home - max * exK;
        if (dispo < b.troupes * p.botNeed) continue;
        const s = Math.min(dispo, b.troupes * p.botMult);
        actions.push({ type: "attaque", cible: b.id, troupes: s }); home -= s;
        if (home < max * p.botStopBelow) break;
      }
      const ennemis = voisins.filter((q) => q.type !== "Bot" && !q.allie);
      const enferme = tk >= p.boxedFrom && !ennemis.length && !bots.length && (obs.terreLibreVoisine === 0 || tk < etat.noWildUntil) && m.troupes / max >= p.trigger;
      // colonisation : une cible d'outre-mer gardée jusqu'à devenir voisine (alors les attaques terrestres prennent le relais)
      const colonise = p.colonOn >= 0.5 && m.cotier && m.tuiles / Math.max(1, obs.terres) >= p.colonPart && !ennemis.length && !bots.length && (obs.terreLibreVoisine === 0 || tk < etat.noWildUntil);
      if (colonise && tk - (etat.lastColon || -1e9) >= p.colonEvery && home - max * p.reserve > 1) {
        const dispo = home - max * p.reserve;
        let c = etat.colonie && joueurs.get(etat.colonie);
        if (!c || !c.vivant || c.allie || c.voisin || tk - (etat.colonieDepuis || 0) > 4000) {
          const cands = obs.joueurs.filter((q) => q.vivant && q.type !== "Bot" && !q.allie && !q.voisin && q.troupes <= dispo * p.colonRatio)
            .sort((a, b) => a.troupes - b.troupes);
          c = cands[0] || obs.joueurs.filter((q) => q.vivant && q.type === "Bot" && !q.voisin).sort((a, b) => a.troupes - b.troupes)[0] || null;
          etat.colonie = c ? c.id : null; etat.colonieDepuis = tk;
        }
        if (c) {
          etat.lastColon = tk;
          actions.push({ type: "colonie", cible: c.id, troupes: dispo * p.colonFrac });
          note("colonie", "plus de voisin attaquable : débarquement en force sur une nation d'outre-mer", { cible: c.id, troupes: dispo * p.colonFrac });
          home -= dispo * p.colonFrac;
        }
      }
      if (!(colonise && etat.colonie) && m.cotier && tk - etat.lastBoat >= (enferme ? p.boxedBoatEvery : p.boatEvery) && home - max * exK > 1) {
        etat.lastBoat = tk;
        const dispo = home - max * exK;
        const frac = enferme ? p.boxedBoatFrac : p.boatFrac;
        actions.push({ type: "debarquement", troupes: dispo * frac, cote: dispo, chances: p.boatOdds, enferme,
          exclure: voisins.map((q) => q.id) });
        note(enferme ? "debarquement_enferme" : "debarquement", enferme ? "plus de voisin attaquable" : "routine", { troupes: dispo * frac });
        home -= dispo * frac; // supposé envoyé (l'adaptateur peut ne trouver aucune cible : différence notée au rapport)
      }
      if (enferme && !pasDeTrahison && p.boxBreak > 0 && tk - etat.lastBoxBreak >= p.boxBreakEvery) {
        etat.lastBoxBreak = tk;
        const allie = voisins.filter((q) => q.type !== "Bot" && q.allie).sort((a, b) => a.troupes - b.troupes)[0];
        if (allie && home >= allie.troupes * p.boxBreak) {
          actions.push({ type: "allianceRompre", joueur: allie.id }, { type: "attaque", cible: allie.id, troupes: home - max * p.reserve });
          note("rompre_enferme", "enfermé, allié le plus faible écrasable", { cible: allie.id, troupes: home - max * p.reserve });
          home = max * p.reserve;
        }
      }
      const ratio = home / max;
      if (ennemis.length && ratio >= p.trigger) {
        const vuln = (q) => (q.troupes < q.maxTroupes * p.weakFrac ? 1 : 0);
        ennemis.sort((a, b) => vuln(b) - vuln(a) || (p.targetWeakest >= 0.5 ? a.troupes - b.troupes : b.tuiles - a.tuiles));
        const s = home - max * p.reserve;
        let t = ennemis.find((q) => q.troupes < s * 1.2) || ennemis[0];
        const meute = p.couronneOn >= 0.5 && fuyard && fuyard.voisin && !fuyard.allie && s >= fuyard.troupes * 0.12;
        if (meute) t = fuyard;
        if ((meute || home >= t.troupes * 0.2) && s > 1) {
          actions.push({ type: "attaque", cible: t.id, troupes: s }); home -= s;
          if (p.cibleOn >= 0.5 && m.allies.length && tk - (etat.lastCible || -1e9) >= 100) { etat.lastCible = tk; actions.push({ type: "cibler", cible: t.id }); }
          note(meute ? "meute_leader" : "attaque_nation", meute ? "le leader s'échappe : ≥ 12 % de ses troupes, les nations s'y joignent" : "troupes/max ≥ " + p.trigger,
            { cible: t.id, troupes: s, options: ennemis.map((q) => q.id), mode });
        }
      } else if (ennemis.length && ratio < p.reserve && p.nibble > 0) {
        const t = ennemis.slice().sort((a, b) => a.troupes - b.troupes)[0];
        const s = home * p.nibble;
        if (s > t.troupes * 2) { actions.push({ type: "attaque", cible: t.id, troupes: s }); note("grignoter", "nous sommes bas, cible très faible", { cible: t.id, troupes: s }); }
      }
    }

    // ---- riposte nucléaire
    if (p.riposteOn >= 0.5) {
      const tireurs = m.bombardiers || [];
      if (tireurs.length && (!etat.riposte || (etat.riposte.phase === "fini" && tk - etat.riposte.depuis > p.riposteDuree))) {
        etat.riposte = { cible: tireurs[0], depuis: tk, phase: "prep", tSam: 0 };
        note("riposte", "bombe reçue de " + tireurs[0] + " : riposte maximale", { cible: tireurs[0] });
      }
      const rp = etat.riposte;
      const ennemi = rp && obs.joueurs.find((j) => j.id === rp.cible);
      if (rp && (!ennemi || !ennemi.vivant || ennemi.allie || tk - rp.depuis > p.riposteDuree)) etat.riposte = null;
      else if (rp && rp.phase !== "fini") {
        const cA = obs.couts.AtomBomb, cH = obs.couts.HydrogenBomb, cSilo = obs.couts.MissileSilo;
        const budget = m.or * (1 - p.riposteGarde);
        const nS = ennemi.interceptions || 0, pret = m.lancementsPrets || 0, capa = m.niveauxSilos || 0;
        const tirer = (unite, sur, n, i0 = 0) => { for (let i = 0; i < n; i++) actions.push({ type: "bombe", unite, cible: ennemi.id, sur, index: i0 + i, choix: R() }); };
        // assez de rampes pour la salve : n intercepteurs → n + 1 lancements simultanés
        if (capa < nS + 1 && m.or >= cSilo && rp.phase === "prep") {
          if (!m.silos) { actions.push({ type: "construire", unite: "Missile Silo", place: p.coeurOn >= 0.5 ? "coeur" : undefined }); note("riposte_silo", "silo pour riposter"); }
          else if (capa > 0 && budget - cSilo >= (nS + 1) * cA) { actions.push({ type: "ameliorer", unite: "Missile Silo" }); note("riposte_silo", "silo empilé : " + capa + "/" + (nS + 1) + " lancements"); }
        }
        if (rp.phase === "prep" && pret > 0) {
          if (nS === 0 && budget >= cA) {
            const nH = Math.min(pret, Math.floor(budget / cH)), nA = Math.min(pret - nH, Math.floor((budget - nH * cH) / cA));
            tirer("Hydrogen Bomb", "ville", nH); tirer("Atom Bomb", "ville", nA, nH);
            rp.phase = "fini"; note("riposte_salve", nH + " bombe(s) H + " + nA + " bombe(s) A, aucun intercepteur", { cible: ennemi.id });
          } else if (nS > 0 && pret >= nS && budget >= nS * cA + cH) {
            tirer("Atom Bomb", "sam", nS); rp.phase = "h"; rp.tSam = tk;
            note("riposte_anti_sam", nS + " bombe(s) A sur ses " + nS + " intercepteur(s), la H suit", { cible: ennemi.id });
          } else if (nS > 0 && pret >= nS + 1 && budget >= (nS + 1) * cA) {
            const nA = Math.min(pret, Math.floor(budget / cA));
            tirer("Atom Bomb", "sam", nS); tirer("Atom Bomb", "ville", nA - nS);
            rp.phase = "fini"; note("riposte_salve", nA + " bombes A dont " + nS + " sur ses intercepteurs", { cible: ennemi.id });
          }
        } else if (rp.phase === "h" && tk - rp.tSam >= p.riposteDelai && pret > 0) {
          if (budget >= cH) {
            const nH = Math.min(pret, Math.floor(budget / cH));
            tirer("Hydrogen Bomb", "ville", nH); rp.phase = "fini"; note("riposte_h", nH + " bombe(s) H après la salve anti-SAM", { cible: ennemi.id });
          } else if (tk - rp.tSam > 600) rp.phase = "fini";
        }
      }
    }
    // ---- bombes sur le leader
    if (!(etat.riposte && etat.riposte.phase !== "fini") && p.nukeLeader >= 0.5 && tk - etat.lastNuke >= p.nukeEvery) {
      etat.lastNuke = tk;
      const lead = obs.joueurs.filter((q) => q.vivant && q.type !== "Bot").sort((a, b) => b.tuiles - a.tuiles)[0];
      if (lead && lead.tuiles > obs.terres * p.nukeShare && lead.tuiles > m.tuiles && !lead.allie) {
        if (!m.silos && m.villes >= p.nukeMinCities && m.or >= obs.couts.MissileSilo) { actions.push({ type: "construire", unite: "Missile Silo" }); note("silo", "leader dépasse " + p.nukeShare); }
        else if (m.silos) {
          const bombe = m.or >= obs.couts.HydrogenBomb ? "Hydrogen Bomb" : m.or >= obs.couts.AtomBomb * 1.5 ? "Atom Bomb" : null;
          if (p.frappeOn >= 0.5 && (m.niveauxSilos || 0) < 8 && m.or >= obs.couts.MissileSilo * 1.5 && (m.lancementsPrets || 0) === 0) {
            actions.push({ type: "ameliorer", unite: "Missile Silo" }); note("frappe_silo", "silo empilé : plus de lancements simultanés pour saturer les SAM");
          }
          if (p.frappeOn >= 0.5) {
            // l'adaptateur voit la carte : il choisit la ville la moins protégée et n'envoie que si la salve passe
            if (lead.villes > 0 && (m.lancementsPrets || 0) > 0 && m.or >= obs.couts.AtomBomb)
              { actions.push({ type: "frappe", cible: lead.id, budget: m.or * (1 - p.riposteGarde), pret: m.lancementsPrets || 0 }); note("frappe", "leader dépasse " + p.nukeShare + " : frappe qui contourne ses SAM", { cible: lead.id }); }
          } else if (bombe && lead.villes > 0) { actions.push({ type: "bombe", unite: bombe, cible: lead.id, choix: R() }); note("bombe", "leader dépasse " + p.nukeShare, { cible: lead.id, bombe }); }
        }
      }
    }
    // ---- épargne pour les SAM et le silo
    let objectif = 0;
    const nb = m.bombesRecues || 0;
    if (nb > (etat.nbBombes || 0)) etat.bombesVues = (etat.bombesVues || 0) + nb - (etat.nbBombes || 0);
    etat.nbBombes = nb;
    {
      const cS = (obs.couts && obs.couts.SAMLauncher) || Infinity;
      let vSam = m.villes >= p.samMinVilles ? Math.ceil(m.villes * p.samParVille) : 0, vSilo = m.villes >= p.siloVilles;
      if (p.menaceOn >= 0.5) {
        // menace de cette partie : joueurs armés (silos) — les alliés comptent aussi (menaceAllies) — + bombes déjà reçues
        const armes = obs.joueurs.filter((q) => q.vivant && (q.silos || 0) > 0).reduce((s_, q) => s_ + (q.allie ? p.menaceAllies : 1), 0);
        const menace = armes + 2 * (etat.bombesVues || 0);
        vSam = m.villes < p.samMinVilles ? 0 : menace === 0 ? 1 : Math.ceil(m.villes * p.samParVille * (1 + p.menacePoids * menace));
        vSam = Math.min(vSam, Math.ceil(m.villes * 0.75));
        // menace réelle et villes / silos encore à découvert : un SAM de plus là où ça manque
        if (menace > 0 && m.couverture !== undefined && m.couverture < 0.9) vSam = Math.max(vSam, (m.sams || 0) + 1);
        vSilo = vSilo && (menace > 0 || obs.joueurs.some((q) => q.vivant && !q.allie && q.type !== "Bot" && q.tuiles > m.tuiles * 1.5));
        if (tk % 600 === 0) note("menace", "menace nucléaire " + menace + " (" + armes + " ennemi(s) armé(s), " + (etat.bombesVues || 0) + " bombe(s) reçue(s)) → " + vSam + " SAM voulus" + (vSilo ? ", silo voulu" : ""));
      }
      etat.samVoulu = vSam;
      if (p.epargneOn >= 0.5 && p.samOn >= 0.5 && (m.sams || 0) < vSam && cS < Infinity) objectif = cS;
      else if (p.epargneOn >= 0.5 && !m.silos && vSilo) {
        objectif = obs.couts.MissileSilo;
        if (m.or >= objectif && tk - (etat.lastSilo || -1e9) >= 20) {
          etat.lastSilo = tk;
          actions.push({ type: "construire", unite: "Missile Silo", ...(p.coeurOn >= 0.5 ? { place: "coeur" } : {}) }); note("silo", m.villes + " villes : silo pour dissuader et riposter");
        }
      }
      if (objectif && tk % 300 === 0) note("epargne", "or mis de côté : " + Math.round(m.or) + " / " + Math.round(objectif));
    }
    const libre = (c) => !objectif || m.or - c >= objectif;
    // ---- poste de défense face à une grosse attaque
    if (p.defPosts > 0 && tk - etat.lastDefPost >= 20) {
      etat.lastDefPost = tk;
      const inc = m.attaquesRecues.filter((a) => joueurs.has(a.de)).sort((a, b) => b.troupes - a.troupes)[0];
      if (inc && inc.troupes > m.troupes * p.defPosts && m.postes < m.villes && m.or >= obs.couts.DefensePost
          && (libre(obs.couts.DefensePost) || inc.troupes > m.troupes)) {
        actions.push({ type: "construire", unite: "Defense Post", face: inc.de }); note("poste_defense", "attaque > " + p.defPosts + " de nos troupes", { cible: inc.de });
      }
    }
    // ---- intercepteurs (SAM)
    const nSam = m.sams || 0, coutSam = (obs.couts && obs.couts.SAMLauncher) || Infinity;
    const coeur = p.coeurOn >= 0.5;
    if (coeur && tk - etat.lastSam >= 20 && m.villes > 0) {
      etat.lastSam = tk;
      const bombes = (m.bombesRecues || 0) > 0;
      const voulu = Math.ceil((m.niveauxVilles || m.villes) * p.coeurSamNiveaux);
      const tropBas = nSam >= p.coeurSam && p.coeurSamNivMin > 0 && (m.samNivMin || 1) < p.coeurSamNivMin;
      if (m.or >= coutSam && (bombes || tropBas || (m.niveauxSam || nSam) < voulu)) {
        if (tropBas) { actions.push({ type: "ameliorer", unite: "SAM Launcher", niveauMax: Math.round(p.coeurSamNivMin) }); note("empiler_sam", "SAM du cœur niveau " + (m.samNivMin || 1) + " → " + Math.round(p.coeurSamNivMin) + " (portée au-delà du souffle de la bombe H)"); }
        else if (nSam < p.coeurSam) { actions.push({ type: "construire", unite: "SAM Launcher", place: "coeur" }); note("construire_sam", "cœur : SAM " + nSam + "/" + p.coeurSam); }
        else { actions.push({ type: "ameliorer", unite: "SAM Launcher" }); note("empiler_sam", (bombes ? "bombe en approche" : "niveaux SAM " + (m.niveauxSam || nSam) + "/" + voulu) + " : SAM empilé au cœur"); }
      }
    } else if (p.samOn >= 0.5 && tk - etat.lastSam >= 20) {
      etat.lastSam = tk;
      const bombes = (m.bombesRecues || 0) > 0 && p.samSiBombes >= 0.5;
      const voulu = Math.max(m.villes >= p.samMinVilles ? Math.ceil(m.villes * p.samParVille) : 0, p.menaceOn >= 0.5 ? (etat.samVoulu || 0) : 0);
      if ((bombes || nSam < voulu) && m.or >= coutSam) {
        if (bombes && nSam > 0 && p.upgSam > 0 && m.or >= coutSam && nSam >= voulu) {
          actions.push({ type: "ameliorer", unite: "SAM Launcher" }); note("ameliorer_sam", "bombe en approche, SAM déjà en place : portée augmentée");
        } else {
          actions.push({ type: "construire", unite: "SAM Launcher" }); note("construire_sam", bombes ? "bombe en approche" : "SAM " + nSam + "/" + voulu);
        }
      }
    }
    // ---- navires de guerre sur les routes commerciales
    const zone = obs.commerce;   // { tile, n } : zone de mer où passent le plus de bateaux de commerce ennemis (calculée par l'adaptateur)
    if (p.guerreOn >= 0.5 && m.ports > 0 && zone && zone.n >= p.guerreMinCommerce && tk - etat.lastGuerre >= 50) {
      etat.lastGuerre = tk;
      if ((m.navires || 0) < p.guerreNavires && m.or >= ((obs.couts && obs.couts.Warship) || Infinity)) {
        actions.push({ type: "construire", unite: "Warship", cible: zone.tile }); note("navire_guerre", zone.n + " bateaux de commerce dans la zone", { options: zone });
      } else if ((m.navires || 0) > 0 && tk - etat.lastPatrouille >= p.guerreEvery) {
        etat.lastPatrouille = tk;
        actions.push({ type: "patrouille", cible: zone.tile }); note("patrouille_commerce", zone.n + " bateaux de commerce dans la zone", { options: zone });
      }
    }
    // ---- économie
    if (tk - etat.lastBuild >= p.buildEvery && (!objectif || m.or > objectif)) {
      etat.lastBuild = tk;
      // superposition : une part des tours d'économie améliore un bâtiment existant (tirage seulement si activé : v0 inchangée)
      if (p.upgPart > 0 && R() < p.upgPart) {
        const poids = [["City", p.upgVille, m.villes, obs.couts.City], ["Factory", p.upgUsine, m.usines, obs.couts.Factory],
          ["Port", p.upgPort, m.ports, obs.couts.Port], ["SAM Launcher", p.upgSam, nSam, coutSam], ["Missile Silo", p.upgSilo, m.silos, obs.couts.MissileSilo]]
          .filter(([u, w, n, c]) => w > 0 && n > 0 && m.or >= c && libre(c));
        if (poids.length) {
          const tot = poids.reduce((a, x) => a + x[1], 0); let r = R() * tot, k = 0;
          while (k < poids.length - 1 && (r -= poids[k][1]) > 0) k++;
          const ordre = [poids[k], ...poids.filter((_, i) => i !== k)].map((x) => x[0]);
          actions.push({ type: "ameliorer", unite: ordre[0], sinon: ordre.slice(1) });
          note("ameliorer", "superposer plutôt que construire (part " + p.upgPart + ")", { options: ordre });
          return { actions, decisions, etat };
        }
      }
      const villes = Math.max(1, m.villes);
      const voulu = [["Port", m.cotier ? Math.max(1, Math.ceil(villes * p.ports)) : 0, m.ports], ["Factory", Math.floor(villes * p.factories), m.usines]];
      voulu.sort((a, b) => a[2] / Math.max(1, a[1]) - b[2] / Math.max(1, b[1]));
      const choix = [];
      for (const [u, n, a] of voulu) if (a < n && m.or >= obs.couts[u] && libre(obs.couts[u])) choix.push(u);
      if (tk >= p.firstCityTick && m.or >= obs.couts.City && libre(obs.couts.City)) {
        if (coeur && m.villes >= p.coeurVilles) {
          if (!choix.length) { actions.push({ type: "ameliorer", unite: "City" }); note("empiler_ville", "cœur : " + m.villes + " villes, on empile"); return { actions, decisions, etat }; }
        } else choix.push("City");
      }
      // l'adaptateur essaie dans l'ordre et s'arrête au premier bâtiment posé
      if (choix.length) actions.push({ type: "construire", unite: choix[0], sinon: choix.slice(1), ...(coeur ? { place: "coeur" } : {}) });
    }
    return { actions, decisions, etat };
  }

  // ------------------------------------------------------------------ fin de partie : seule l'annonce du moteur compte
  // fin : { vainqueur: {type:'player'|'nation'|'team', id} | null, moiVivant, interruption?: 'temps'|'stagnation'|'manuel'|'erreur' }
  function issueOfficielle(fin, monId) {
    if (fin.erreur) return "erreur_technique";
    if (fin.vainqueur) return fin.vainqueur.type === "player" && fin.vainqueur.id === monId ? "victoire_confirmee" : "defaite_confirmee";
    if (fin.moiVivant === false) return "defaite_confirmee";
    if (fin.interruption === "manuel") return "abandonnee";
    if (fin.interruption) return "interrompue";
    return "en_cours";
  }

  // ------------------------------------------------------------------ bonnes / mauvaises décisions
  // Note chaque décision (de l'IA ou du joueur) d'après ce qui s'est passé ensuite :
  //   court (300 ticks) et moyen (1500 ticks) : la part de carte a-t-elle monté (1), baissé (0) ou peu bougé (0,5) ?
  //   final : la partie a-t-elle été gagnée (victoire annoncée par le jeu) ?
  // Regroupé par (situation, action, horizon) : une observation par partie, pas une par décision.
  // decisions : [{ tick, contexte_cle, action }] · hist : [[tick, part], …] croissant · gagne : true / false / null (inconnu)
  const HORIZONS = { court: 300, moyen: 1500 };
  function evaluerDecisions(decisions, hist, gagne) {
    const partA = (t) => { let v = null; for (const [tk, x] of hist) { if (tk > t) return v === null ? x : v; v = x; } return v; };
    const apres = (t) => { for (const [tk, x] of hist) if (tk >= t) return x; return null; };
    const groupes = new Map();
    const ajouter = (ctx, action, horizon, v) => {
      const k = ctx + " " + action + " " + horizon;
      const g = groupes.get(k) || { contexte_cle: ctx, action, horizon, s: 0, n: 0 };
      g.s += v; g.n++; groupes.set(k, g);
    };
    for (const d of decisions) {
      if (!d.contexte_cle || !d.action || d.action === "changement_mode" || d.action === "suivi_mode") continue;
      const p0 = partA(d.tick);
      if (p0 === null) continue;
      for (const [h, dt] of Object.entries(HORIZONS)) {
        const p1 = apres(d.tick + dt);
        if (p1 === null) continue;
        const delta = p1 - p0;
        ajouter(d.contexte_cle, d.action, h, delta > 0.002 ? 1 : delta < -0.002 ? 0 : 0.5);
      }
      if (gagne === true || gagne === false) ajouter(d.contexte_cle, d.action, "final", gagne ? 1 : 0);
    }
    return [...groupes.values()].map((g) => ({ contexte_cle: g.contexte_cle, action: g.action, horizon: g.horizon,
      valeur: +(g.s / g.n).toFixed(3), detail: { decisions: g.n } }));
  }

  const VERSION_CODE = "cerveau-2.2";
  const api = { VERSION_CODE, REGISTRE, PARAMS_DEFAUT, bornerParams, rng, hash32, contexteCle, choisirDepart,
    etatInitial, decider, issueOfficielle, situation, evaluerDecisions, signatureSituation, MODES, CARAC, caracteristiques, reseauProba };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else racine.OFIA_CERVEAU = api;
})(typeof globalThis !== "undefined" ? globalThis : this);

/*
 * ADAPTATEUR NAVIGATEUR du cerveau unique (Tampermonkey, openfront.io, SOLO uniquement).
 * Lit l'état du jeu dans la page → observation (même format que le simulateur) → OFIA_CERVEAU.decider → exécute.
 * Ce fichier est concaténé APRÈS cerveau.js par le serveur local (route /ofia.user.js).
 */
(function () {
  "use strict";
  const C = OFIA_CERVEAU;
  const SERVEUR = "http://127.0.0.1:8765";
  const EMPREINTE = "0829928ac135"; // remplacée par le serveur (sha256 de cerveau.js)
  if (window.__ofia) window.__ofia.arreter();

  // ------------------------------------------------------------------ jeu actif même onglet caché
  // En solo, le jeu avance grâce à une minuterie de la page (5 ms) que Chrome bride quand l'onglet est caché
  // (1 fois par seconde, puis 1 fois par minute) : la partie se fige. On fait battre les minuteries courtes
  // de la page dans un Worker, que Chrome ne bride pas. Les minuteries longues restent celles de la page.
  (function horlogeNonBridee() {
    const page = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
    if (page.__ofiaHorloge) return;
    try {
      const w = new Worker(URL.createObjectURL(new Blob([
        "const t = new Map(); onmessage = (e) => { const [op, id, ms] = e.data;" +
        " if (op === 's') t.set(id, setInterval(() => postMessage(id), ms)); else { clearInterval(t.get(id)); t.delete(id); } };"],
        { type: "text/javascript" })));
      const cbs = new Map(); let n = 7e8;
      w.onmessage = (e) => { const f = cbs.get(e.data); if (f) try { f(); } catch (err) { setTimeout(() => { throw err; }); } };
      const siPage = page.setInterval.bind(page), ciPage = page.clearInterval.bind(page);
      page.setInterval = function (fn, ms, ...args) {
        if (typeof fn === "function" && (Number(ms) || 0) <= 50) {
          const id = ++n; cbs.set(id, () => fn(...args)); w.postMessage(["s", id, Math.max(4, Number(ms) || 4)]); return id;
        }
        return siPage(fn, ms, ...args);
      };
      page.clearInterval = function (id) {
        if (cbs.has(id)) { cbs.delete(id); w.postMessage(["c", id]); return; }
        return ciPage(id);
      };
      page.__ofiaHorloge = true;
    } catch (e) { console.warn("[ofia] horloge non bridée indisponible", e); }
  })();

  // ------------------------------------------------------------------ liaison avec le serveur local
  function srv(methode, route, corps) {
    return new Promise((ok) => {
      GM_xmlhttpRequest({
        method: methode, url: SERVEUR + route, timeout: 8000,
        headers: { "Content-Type": "application/json" }, data: corps === undefined ? undefined : JSON.stringify(corps),
        onload: (r) => { try { ok({ ok: r.status === 200, statut: r.status, donnees: JSON.parse(r.responseText) }); } catch (e) { ok({ ok: false, statut: r.status, erreur: String(e) }); } },
        onerror: (e) => ok({ ok: false, erreur: "réseau : " + (e && e.error || "inaccessible") }),
        ontimeout: () => ok({ ok: false, erreur: "délai dépassé" }),
      });
    });
  }

  // ------------------------------------------------------------------ accès au jeu (interface technique)
  function trouverCtx() {
    for (const el of document.querySelectorAll("*")) {
      const g = el.game, b = el.eventBus;
      if (g && b && typeof g.myPlayer === "function" && typeof b.emit === "function") return { game: g, bus: b };
    }
    return null;
  }
  const GESTIONNAIRES = {
    attack: "onSendAttackIntent", boat: "onSendBoatAttackIntent", build: "onBuildUnitIntent", spawn: "onSendSpawnIntentEvent",
    allyReq: "onSendAllianceRequest", allyReject: "onAllianceRejectUIEvent", allyBreak: "onBreakAllianceRequestUIEvent",
    allyExtend: "onSendAllianceExtensionIntent", upgrade: "onSendUpgradeStructureIntent", warship: "onMoveWarshipEvent", target: "onSendTargetPlayerIntent",
  };
  function classesEvenements(bus) {
    let map = bus.listeners;
    if (!(map instanceof Map)) map = Object.values(bus).find((v) => v instanceof Map);
    const out = {};
    if (!map) return out;
    for (const [ctor, cbs] of map) for (const cb of cbs) {
      const src = String(cb);
      for (const [k, nom] of Object.entries(GESTIONNAIRES)) if (src.includes(nom + "(")) out[k] = ctor;
    }
    return out;
  }
  const TYPE = (q) => { const t = String(q.type()).toUpperCase(); return t === "BOT" ? "Bot" : t === "NATION" || t === "FAKEHUMAN" ? "Nation" : "Human"; };

  // ------------------------------------------------------------------ état
  let ctx = null, EV = {}, P = null; // P : partie en cours
  let config = { version: "v0", params: C.PARAMS_DEFAUT, memoire: null, limite_minutes: 30, pause: false, enchainer: false, difficulte: "Easy" };
  let minuterie = null, occupe = false, horlogeFond = null;
  const journal = [];
  const log = (m) => { journal.push(new Date().toLocaleTimeString() + " " + m); if (journal.length > 60) journal.shift(); afficher(); console.log("[OFIA]", m); };

  function emettre(k, ...args) {
    const K = EV[k];
    if (!K) { log("commande introuvable : " + k); return false; }
    iaEmet = true;
    try { ctx.bus.emit(new K(...args)); } finally { iaEmet = false; }
    return true;
  }

  // ------------------------------------------------------------------ observation (même format que Partie.ts)
  async function observer(g, me) {
    const { borderTiles } = await me.borderTiles();
    const vois = new Set();
    let libre = 0, i = 0, cotier = false;
    const mySid = me.smallID();
    for (const t of borderTiles) {
      if ((i++ & 3) !== 0) continue;
      if (!cotier && g.isOceanShore(t)) cotier = true;
      for (const n of g.neighbors(t)) {
        if (!g.isLand(n)) continue;
        const sid = g.ownerID(n);
        if (sid === 0) libre++; else if (sid !== mySid) vois.add(sid);
      }
    }
    const cfg = g.config();
    const joueurs = [];
    for (const q of g.players()) {
      if (q === me || !q.isAlive()) continue;
      const type = TYPE(q);
      if (type === "Bot" && !vois.has(q.smallID())) continue;
      joueurs.push({ id: q.id(), type, vivant: true, troupes: q.troops(), maxTroupes: cfg.maxTroops(q), tuiles: q.numTilesOwned(),
        allie: me.isAlliedWith(q), voisin: vois.has(q.smallID()),
        // approximation navigateur (pas de canSendAllianceRequest côté page) : pas allié et pas de demande en attente
        peutDemanderAlliance: type !== "Bot" && !me.isAlliedWith(q) && !me.isRequestingAllianceWith(q),
        villes: type !== "Bot" ? q.units("City").length : 0,
        silos: type !== "Bot" ? q.units("Missile Silo").length : 0,
        interceptions: type !== "Bot" ? q.units("SAM Launcher").filter((u) => !u.isUnderConstruction()).reduce((s, u) => s + u.level(), 0) : 0 });
    }
    const types = ["City", "Port", "Factory", "Defense Post", "Missile Silo", "SAM Launcher", "Warship", "Atom Bomb", "Hydrogen Bomb"];
    // zone de mer (cases de 60×60) où passent le plus de bateaux de commerce ennemis (même règle que le simulateur)
    let commerce = null;
    try {
      const cases = new Map();
      for (const u of g.units("Trade Ship")) {
        const ow = u.owner(); if (ow === me || me.isFriendly(ow)) continue;
        const t = u.tile(), k = Math.floor(g.x(t) / 60) + ":" + Math.floor(g.y(t) / 60);
        const c = cases.get(k) || { n: 0, tile: t }; c.n++; cases.set(k, c);
      }
      for (const c of cases.values()) if (!commerce || c.n > commerce.n) commerce = c;
    } catch (e) { commerce = null; }
    let bombesRecues = 0; const bombardiers = new Set();
    try {
      for (const u of g.units("Atom Bomb", "Hydrogen Bomb", "MIRV Warhead")) {
        const t = typeof u.targetTile === "function" ? u.targetTile() : undefined;
        if (u.owner() !== me && t !== undefined && g.owner(t) === me) { bombesRecues++; bombardiers.add(u.owner().id()); }
      }
    } catch (e) { bombesRecues = 0; }
    let niveauxSilos = 0, lancementsPrets = 0;
    try {
      for (const u of me.units("Missile Silo")) {
        if (u.isUnderConstruction()) continue;
        niveauxSilos += u.level(); lancementsPrets += Math.max(0, u.level() - u.missileTimerQueue().length);
      }
    } catch (e) { niveauxSilos = lancementsPrets = 0; }
    const couts = Object.fromEntries((await me.buildables(undefined, types)).map((b) => [b.type, Number(b.cost)]));
    const sidVersId = (sid) => { const q = g.playerBySmallID(sid); return q && q.isPlayer && q.isPlayer() ? q.id() : null; };
    return {
      graine: P.graine, tick: g.ticks(), terres: g.numLandTiles(), terreLibreVoisine: libre,
      moi: {
        id: me.id(), vivant: me.isAlive(), troupes: me.troops(), maxTroupes: cfg.maxTroops(me), tuiles: me.numTilesOwned(),
        or: Number(me.gold()), villes: me.units("City").length, ports: me.units("Port").length, usines: me.units("Factory").length,
        silos: me.units("Missile Silo").length, postes: me.units("Defense Post").length, cotier,
        sams: me.units("SAM Launcher").length, bombesRecues, navires: me.units("Warship").length,
        bombardiers: [...bombardiers], niveauxSilos, lancementsPrets,
        couverture: couverture(g, me), samNivMin: me.units("SAM Launcher").reduce((a, u) => Math.min(a, u.level()), 99) % 99 || 0, niveauxVilles: me.units("City").reduce((s, u) => s + u.level(), 0), niveauxSam: me.units("SAM Launcher").reduce((s, u) => s + u.level(), 0),
        attaquesRecues: me.incomingAttacks().map((a) => ({ de: sidVersId(a.attackerID), troupes: a.troops })),
        attaquesEnvoyees: me.outgoingAttacks().map((a) => ({ cible: a.targetID ? sidVersId(a.targetID) : null, troupes: a.troops })),
        allies: me.alliances().map((a) => ({ id: a.other, expire: a.expiresAt })),
        demandesRecues: g.players().filter((q) => q !== me && q.isRequestingAllianceWith(me) && !me.isAlliedWith(q)).map((q) => q.id()),
      },
      joueurs,
      commerce,
      couts: { City: couts.City, Port: couts.Port, Factory: couts.Factory, DefensePost: couts["Defense Post"], MissileSilo: couts["Missile Silo"],
        SAMLauncher: couts["SAM Launcher"], Warship: couts["Warship"], AtomBomb: couts["Atom Bomb"], HydrogenBomb: couts["Hydrogen Bomb"] },
    };
  }

  // ------------------------------------------------------------------ exécution technique
  async function construire(g, me, unite, face, place, cible) {
    const R = P.rnd;
    let cands = [];
    if (unite === "SAM Launcher" && place !== "coeur" && await placerSam(g, me)) return true;
    if (unite === "Warship") {   // construit au port le plus proche, puis patrouille sur la zone visée
      if (cible == null) return false;
      const b = (await me.buildables(cible, ["Warship"]))[0];
      if (!b || b.canBuild === false) return false;
      return emettre("build", "Warship", cible);
    }
    if (place === "coeur" && unite !== "Port" && unite !== "Defense Post") {
      // « cœur » : cases de notre territoire les plus loin des frontières (même règle que le simulateur)
      const sid = me.smallID();
      const { borderTiles } = await me.borderTiles(); const bt = [...borderTiles];
      if (bt.length) {
        const pas = Math.max(1, Math.floor(bt.length / 300)), ech = bt.filter((_, i) => i % pas === 0);
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
        for (const b of ech) { const x = g.x(b), y = g.y(b); x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
        const villes = me.units("City").map((u) => u.tile());
        const cx = villes.length ? villes.reduce((s, t) => s + g.x(t), 0) / villes.length : 0, cy = villes.length ? villes.reduce((s, t) => s + g.y(t), 0) / villes.length : 0;
        const sc = [];
        for (let k = 0; k < 400 && sc.length < 120; k++) {
          const x = x0 + R.entier(Math.max(1, x1 - x0 + 1)), y = y0 + R.entier(Math.max(1, y1 - y0 + 1));
          const t = g.ref(x, y);
          if (g.ownerID(t) !== sid || g.isBorder(t)) continue;
          let dmin = Infinity; for (const b of ech) { const d = Math.abs(g.x(b) - x) + Math.abs(g.y(b) - y); if (d < dmin) dmin = d; }
          const dv = villes.length ? Math.abs(x - cx) + Math.abs(y - cy) : 0;
          sc.push([unite === "SAM Launcher" ? dmin - 2 * Math.max(0, dv - 40) : dmin - 0.3 * dv, t]);
        }
        sc.sort((a, b) => b[0] - a[0]);
        cands = sc.slice(0, 20).map((x) => x[1]);
      }
      if (cands.length) for (const t of cands) {
        const b = (await me.buildables(t, [unite]))[0];
        if (b && b.canBuild !== false) { emettre("build", unite, b.canBuild === true ? t : b.canBuild); return true; }
      }
      cands = [];
    }
    if (unite === "Defense Post" && face) {
      const foe = g.player(face); const fsid = foe.smallID();
      const { borderTiles } = await me.borderTiles(); const bt = [...borderTiles];
      for (let k = 0; k < 60 && bt.length && cands.length < 8; k++) {
        const t = bt[R.entier(bt.length)];
        if (!g.neighbors(t).some((n) => g.ownerID(n) === fsid)) continue;
        const x = g.x(t) + R.entier(13) - 6, y = g.y(t) + R.entier(13) - 6;
        if (!g.isValidCoord(x, y)) continue;
        const r = g.ref(x, y); if (g.ownerID(r) === me.smallID()) cands.push(r);
      }
    } else {
      const W = g.width(), H = g.height(), sid = me.smallID();
      const { borderTiles } = await me.borderTiles(); const bt = [...borderTiles];
      for (let k = 0; k < 400 && cands.length < 20 && bt.length; k++) {
        // case de notre territoire tirée autour d'une case de frontière (pas de liste complète des cases côté page)
        const b = bt[R.entier(bt.length)], x = g.x(b) + R.entier(41) - 20, y = g.y(b) + R.entier(41) - 20;
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        const t = g.ref(x, y);
        if (g.ownerID(t) !== sid) continue;
        if (unite === "Port" ? !g.isOceanShore(t) : g.isBorder(t)) continue;
        cands.push(t);
      }
    }
    for (const t of cands) {
      const [res] = await me.buildables(t, [unite]);
      if (res && res.canBuild !== false) { emettre("build", unite, res.canBuild === true ? t : res.canBuild); return true; }
    }
    return false;
  }
  async function debarquer(g, me, a) {
    const R = P.rnd, W = g.width(), H = g.height();
    const cfgB = g.config(); // boatMaxNumber n'existe pas côté page : limite lue si disponible, sinon le moteur refusera lui-même
    if (typeof cfgB.boatMaxNumber === "function" && me.units("Transport").length >= cfgB.boatMaxNumber()) return 0;
    const { borderTiles } = await me.borderTiles();
    const rive = [...borderTiles].filter((t) => g.isOceanShore(t)); if (!rive.length) return 0;
    const src = rive[R.entier(rive.length)], x = g.x(src), y = g.y(src);
    const exclus = new Set(a.exclure), sid = me.smallID();
    let essais = 0;
    for (const passe of [true, false]) for (const Ray of a.enferme ? [400, 0] : [150, 400]) for (let i = 0; i < 300; i++) {
      const X = Ray ? x - Ray + R.entier(2 * Ray) : R.entier(W), Y = Ray ? y - Ray + R.entier(2 * Ray) : R.entier(H);
      if (!g.isValidCoord(X, Y)) continue;
      const t = g.ref(X, Y); if (!g.isLand(t)) continue;
      const osid = g.ownerID(t); if (osid === sid) continue;
      const o = osid ? g.playerBySmallID(osid) : null;
      if (o && o.isPlayer && o.isPlayer() && (exclus.has(o.id()) || me.isAlliedWith(o) || o.troops() > a.troupes * a.chances)) continue;
      if (passe && o && o.isPlayer && o.isPlayer() && TYPE(o) !== "Bot") continue;
      if (++essais > 12) return 0; // chaque vérification coûte un aller-retour avec le moteur
      if ((await me.bestTransportShipSpawn(t)) === false) continue;
      emettre("boat", t, Math.floor(a.troupes)); return a.troupes;
    }
    return 0;
  }
  // colonisation : débarquer sur une côte de la nation visée (vérifié par le jeu : un bateau peut-il y aller ?)
  async function coloniser(g, me, a) {
    const cfgB = g.config();
    if (typeof cfgB.boatMaxNumber === "function" && me.units("Transport").length >= cfgB.boatMaxNumber()) return 0;
    const q = g.player(a.cible); if (!q || !q.isAlive()) return 0;
    let bords = [];
    try { const r = await q.borderTiles(); bords = [...(r.borderTiles || r)]; } catch (e) { return 0; }
    const cotes = bords.filter((t) => g.isOceanShore(t)); if (!cotes.length) return 0;
    for (let i = 0; i < 8; i++) {
      const t = cotes[P.rnd.entier(cotes.length)];
      if ((await me.bestTransportShipSpawn(t)) === false) continue;
      emettre("boat", t, Math.floor(a.troupes)); return a.troupes;
    }
    return 0;
  }
  // SAM qui peuvent abattre nos bombes : ceux de tous les joueurs qui ne sont pas nos alliés (règle du moteur)
  function samsQuiTirent(g, me) {
    const out = [];
    for (const q of g.players()) {
      if (q === me || !q.isAlive() || me.isAlliedWith(q)) continue;
      for (const u of q.units("SAM Launcher")) if (!u.isUnderConstruction())
        out.push({ t: u.tile(), x: g.x(u.tile()), y: g.y(u.tile()), r: porteeSam(g, u.level()),
          prets: Math.max(0, u.level() - (u.missileTimerQueue ? u.missileTimerQueue().length : 0)) });
    }
    return out;
  }
  // superposition : le bâtiment de ce type au niveau le plus bas, validé par le jeu (buildables → canUpgrade)
  // ---- SAM : couvrir ce qui n'est pas encore protégé (villes et silos d'abord ; portée 70 au niveau 1, plus avec le niveau)
  const VALEUR = [["City", 3], ["Missile Silo", 3], ["Factory", 1], ["Port", 1], ["SAM Launcher", 1]];
  const porteeSam = (g, niv) => { try { return g.config().samRange(niv); } catch (e) { return 150 - 480 / (niv + 5); } };
  function ouvrages(g, me) { return VALEUR.flatMap(([t, w]) => me.units(t).map((u) => ({ x: g.x(u.tile()), y: g.y(u.tile()), w: w * u.level() }))); }
  function zonesSam(g, me) { return me.units("SAM Launcher").map((s) => ({ x: g.x(s.tile()), y: g.y(s.tile()), r: porteeSam(g, s.level()) })); }
  const protege = (o, z) => z.some((s) => (s.x - o.x) * (s.x - o.x) + (s.y - o.y) * (s.y - o.y) <= s.r * s.r);
  function couverture(g, me) {
    const o = ouvrages(g, me), z = zonesSam(g, me); let tot = 0, ok = 0;
    for (const x of o) { tot += x.w; if (protege(x, z)) ok += x.w; }
    return tot ? ok / tot : 1;
  }
  async function placerSam(g, me) {
    const z = zonesSam(g, me), nus = ouvrages(g, me).filter((o) => !protege(o, z));
    if (!nus.length) return false;
    const R = porteeSam(g, 1), sid = me.smallID(), cands = [];
    for (let k = 0; k < 60; k++) {
      const o = nus[P.rnd.entier(nus.length)];
      const x = o.x + P.rnd.entier(51) - 25, y = o.y + P.rnd.entier(51) - 25;
      if (!g.isValidCoord(x, y)) continue;
      const t = g.ref(x, y);
      if (g.ownerID(t) !== sid || g.isBorder(t)) continue;
      let sc = 0; for (const n of nus) if ((n.x - x) * (n.x - x) + (n.y - y) * (n.y - y) <= R * R) sc += n.w;
      cands.push([sc, t]);
    }
    cands.sort((a, b) => b[0] - a[0]);
    for (const [, t] of cands.slice(0, 15)) {
      const b = (await me.buildables(t, ["SAM Launcher"]))[0];
      if (b && b.canBuild !== false) { emettre("build", "SAM Launcher", b.canBuild === true ? t : b.canBuild); return true; }
    }
    return false;
  }
  async function ameliorer(g, me, type, niveauMax) {
    const us = me.units(type).filter((u) => !(typeof u.isUnderConstruction === "function" && u.isUnderConstruction()) && !(niveauMax && u.level() >= niveauMax));
    if (!us.length) return false;
    const bas = Math.min(...us.map((u) => u.level()));
    const c = us.filter((u) => u.level() === bas);
    let u = c[Math.floor(P.rnd() * c.length)];
    if (type === "SAM Launcher") {   // empiler le SAM qui protège le plus de valeur
      const o = ouvrages(g, me); let bv = -1;
      for (const sm of us) {
        const x0 = g.x(sm.tile()), y0 = g.y(sm.tile()), r = porteeSam(g, sm.level() + 1);
        let v = 0; for (const q of o) if ((q.x - x0) * (q.x - x0) + (q.y - y0) * (q.y - y0) <= r * r) v += q.w;
        if (v > bv) { bv = v; u = sm; }
      }
    }
    const b = (await me.buildables(u.tile(), [type]))[0];
    if (!b || b.canUpgrade === false || b.canUpgrade === undefined) return false;
    return emettre("upgrade", b.canUpgrade, type, 1);
  }
  async function executer(g, me, a) {
    switch (a.type) {
      case "attaque": if (a.troupes >= 1) emettre("attack", a.cible, Math.floor(a.troupes)); break;
      case "allianceAccepter": case "allianceDemander": emettre("allyReq", me, g.player(a.joueur)); break;
      case "allianceRefuser": emettre("allyReject", g.player(a.joueur)); break;
      case "allianceRompre": emettre("allyBreak", me, g.player(a.joueur)); break;
      case "allianceProlonger": emettre("allyExtend", g.player(a.joueur)); break;
      case "debarquement": await debarquer(g, me, a); break;
      case "colonie": await coloniser(g, me, a); break;
      case "construire": for (const u of [a.unite, ...(a.sinon || [])]) if (await construire(g, me, u, a.face, a.place, a.cible)) break; break;
      case "frappe": {
        // 1) bombe H en attente : elle part pendant que les SAM ennemis rechargent (9 s après avoir tiré)
        const cA = P.derniereObs.couts.AtomBomb, cH = P.derniereObs.couts.HydrogenBomb, tk = g.ticks();
        // le moteur : TOUT SAM d'un joueur non allié intercepte nos bombes (la cible, ses alliés, les autres) ; ceux de nos alliés jamais
        const samsHostiles = samsQuiTirent(g, me);
        const couvertureDe = (_pl, tile) => { const x = g.x(tile), y = g.y(tile);
          return samsHostiles.filter((m) => (m.x - x) ** 2 + (m.y - y) ** 2 <= m.r * m.r).length; };
        if (P.frappe) {
          if (tk - P.frappe.t0 > 300) { P.frappe = null; break; }   // SAM pas tous détruits : nouvelle salve au prochain tour
          if (couvertureDe(g.player(a.cible), P.frappe.tile) === 0 && a.pret > 0 && a.budget >= cH) {
            const [res] = await me.buildables(P.frappe.tile, ["Hydrogen Bomb"]);
            if (res && res.canBuild !== false) { emettre("build", "Hydrogen Bomb", P.frappe.tile); log("☢ bombe H lancée : les SAM qui protégeaient la cible sont détruits"); P.frappe = null; }
          }
          break;
        }
        // 2) cibles stratégiques : silos d'abord, puis les plus grosses villes ; pour chacune, les SAM prêts qui la couvrent
        const cible = g.player(a.cible);
        const sams = samsHostiles;
        const cibles = [...cible.units("Missile Silo").map((u) => ({ u, val: 10 + u.level() })), ...cible.units("City").map((u) => ({ u, val: u.level() * 2 }))].map(({ u, val }) => {
          const x = g.x(u.tile()), y = g.y(u.tile());
          const couv = sams.filter((m) => (m.x - x) * (m.x - x) + (m.y - y) * (m.y - y) <= m.r * m.r && m.prets > 0);
          return { t: u.tile(), val, couv, n: couv.reduce((s, m) => s + m.prets, 0) };
        }).sort((p, q) => q.val - p.val || p.n - q.n);
        if (!cibles.length) break;
        const libre = cibles.find((c) => c.n === 0);
        const fort = cibles[0];
        const kSam = fort.n + fort.couv.length;   // chaque SAM : (ses missiles prêts + 1) bombes A, pour qu'au moins une le détruise
        if (fort.n > 0 && a.pret >= kSam && a.budget >= kSam * cA + cH) {
          let k = 0;
          for (const m of fort.couv) for (let i = 0; i <= m.prets; i++, k++) { const [res] = await me.buildables(m.t, ["Atom Bomb"]); if (res && res.canBuild !== false) emettre("build", "Atom Bomb", m.t); }
          P.frappe = { tile: fort.t, t0: tk };
          log("☢ " + k + " bombes A pour détruire les " + fort.couv.length + " SAM qui protègent une cible stratégique ; la bombe H part quand ils sont détruits");
        } else if (libre && a.budget >= cA) {
          const unite = a.budget >= cH ? "Hydrogen Bomb" : "Atom Bomb";
          const [res] = await me.buildables(libre.t, [unite]); if (res && res.canBuild !== false) emettre("build", unite, libre.t);
          log("☢ " + unite + " sur une cible sans protection SAM");
        } else if (fort.n + 1 <= a.pret && (fort.n + 1) * cA <= a.budget) {
          for (let i = 0; i <= fort.n; i++) { const [res] = await me.buildables(fort.t, ["Atom Bomb"]); if (res && res.canBuild !== false) emettre("build", "Atom Bomb", fort.t); }
          log("☢ " + (fort.n + 1) + " bombes A d'un coup : " + fort.n + " interceptées, la dernière passe");
        } else log("☢ frappe reportée : cible protégée par " + fort.n + " missile(s) SAM, on attend assez de bombes");
        break;
      }
      case "cibler": emettre("target", a.cible); break;
      case "patrouille": { const ids = me.units("Warship").map((u) => u.id()); if (ids.length) emettre("warship", ids, a.cible); break; }
      case "ameliorer": for (const u of [a.unite, ...(a.sinon || [])]) if (await ameliorer(g, me, u, a.niveauMax)) break; break;
      case "bombe": {
        const cible = g.player(a.cible); let t;
        if (a.sur === "sam") {   // intercepteurs du plus fort niveau d'abord
          const sams = cible.units("SAM Launcher").sort((x, y) => y.level() - x.level());
          if (sams.length) t = sams[(a.index || 0) % sams.length].tile();
        }
        if (t === undefined) {
          const villes = cible.units("City");
          if (a.sur === "ville") villes.sort((x, y) => y.level() - x.level());   // riposte : la plus grosse ville d'abord
          if (villes.length && a.sur === "ville") t = villes[(a.index || 0) % villes.length].tile();
          else if (villes.length) {   // bombe simple : une ville qu'aucun SAM non allié ne couvre, sinon la moins couverte
            const hs = samsQuiTirent(g, me);
            const couv = (u) => { const x = g.x(u.tile()), y = g.y(u.tile()); return hs.filter((m) => (m.x - x) ** 2 + (m.y - y) ** 2 <= m.r * m.r).reduce((s, m) => s + Math.max(1, m.prets), 0); };
            const notes = villes.map((u) => ({ u, c: couv(u) })), cmin = Math.min(...notes.map((n) => n.c));
            const libres = notes.filter((n) => n.c === cmin);
            t = libres[Math.floor(a.choix * libres.length)].u.tile();
          }
        }
        if (t !== undefined) { const [res] = await me.buildables(t, [a.unite]); if (res && res.canBuild !== false) emettre("build", a.unite, t); }
        break;
      }
    }
  }

  // ------------------------------------------------------------------ fin officielle : on écoute l'annonce du moteur (mise à jour « Win »)
  function ecouterVictoire(g) {
    if (g.__ofiaEcoute) return;
    g.__ofiaEcoute = true;
    const orig = g.update.bind(g);
    g.update = function (gu) {
      try {
        for (const liste of Object.values(gu.updates || {})) for (const u of liste || [])
          if (u && typeof u === "object" && "allPlayersStats" in u && P && !P.vainqueur) P.vainqueur = { winner: u.winner ?? null, tick: g.ticks() };
      } catch (e) {}
      return orig(gu);
    };
  }

  // ------------------------------------------------------------------ départ
  function depart(g, me) {
    const R = P.rnd, W = g.width(), H = g.height(), cands = [];
    for (let i = 0; i < 200; i++) {
      const t = g.ref(R.entier(W), R.entier(H));
      if (!g.isLand(t) || g.hasOwner(t)) continue;
      const x0 = g.x(t), y0 = g.y(t); let libre = 0, foule = 0;
      for (let dy = -40; dy <= 40; dy += 8) for (let dx = -40; dx <= 40; dx += 8) {
        const x = x0 + dx, y = y0 + dy; if (x < 0 || y < 0 || x >= W || y >= H) continue;
        const r = g.ref(x, y); if (g.isLand(r) && !g.hasOwner(r)) libre++;
      }
      for (let dy = -120; dy <= 120; dy += 15) for (let dx = -120; dx <= 120; dx += 15) {
        const x = x0 + dx, y = y0 + dy; if (x < 0 || y < 0 || x >= W || y >= H) continue;
        const sid = g.ownerID(g.ref(x, y)); if (sid) { const q = g.playerBySmallID(sid); if (q && q.isPlayer && q.isPlayer() && TYPE(q) === "Nation") foule++; }
      }
      cands.push({ x: x0, y: y0, libre, foule });
    }
    const d = C.choisirDepart(cands, H, P.params, P.memoire || config.memoire);
    if (d.choix) { emettre("spawn", g.ref(d.choix.x, d.choix.y)); P.spawn = [d.choix.x, d.choix.y]; }
    P.decisions.push({ tick: g.ticks(), ...d.decision });
    log("Départ en " + (P.spawn || "?"));
  }

  // ------------------------------------------------------------------ boucle
  async function tour() {
    if (occupe) return;
    occupe = true;
    try {
      const nc = trouverCtx();
      if (!nc) { if (P && !P.fini) await terminer({ interruption: "manuel", note: "page quittée" }); return; }
      if (!ctx || nc.game !== ctx.game) { ctx = nc; EV = classesEvenements(ctx.bus); surveillerHumain(ctx.bus); P = null; }
      const g = ctx.game, me = g.myPlayer();
      const gc = g.config().gameConfig();
      if (String(gc.gameType).toLowerCase() !== "singleplayer") { etat("⛔ inactif : partie non solo"); return; }
      if (!me) return;
      if (!P) await nouvellePartie(g);
      if (P.fini) return;
      if (config.pause) { etat("⏸ pause"); return; }
      if (g.inSpawnPhase()) { if (!P.spawn && g.ticks() >= 80) depart(g, me); etat("apparition…"); return; }
      // fin ?
      if (P.vainqueur) {
        const w = P.vainqueur.winner; // ["player", clientID] | ["nation", nom] | ["team", ...] | null
        return terminer({ vainqueur: w ? { type: w[0], id: w[1], nom: w[0] === "player" ? (w[1] === me.clientID() ? "nous" : w[1]) : w[1] } : null });
      }
      if (me.hasSpawned() && !me.isAlive()) return terminer({ moiVivant: false });
      if (Date.now() - P.t0 > config.limite_minutes * 60000) return terminer({ interruption: "temps" });
      const tk = g.ticks();
      if (tk - P.dernierAppel >= 10) {
        P.dernierAppel = tk;
        const obs = await observer(g, me);
        P.derniereObs = obs;
        const r = C.decider(obs, P.etat, P.params, P.memoire);
        P.etat = r.etat;
        for (const a of r.actions) {
          try { await executer(g, me, a); }
          catch (e) { P.erreursActions = (P.erreursActions || 0) + 1; if (P.erreursActions <= 5 || P.erreursActions % 50 === 0) log("action " + a.type + " impossible : " + e.message); }
        }
        for (const d of r.decisions) {
          const dd = { ...d, etat: { part: obs.moi.tuiles / obs.terres, troupes: obs.moi.troupes / obs.moi.maxTroupes, or: obs.moi.or, villes: obs.moi.villes } };
          P.decisions.push(dd);
          srv("POST", "/api/decision", { partie_id: P.id, tick: d.tick, etat: dd.etat, contexte_cle: d.contexte_cle, options: d.options || null, action: d.action,
            action_params: { cible: d.cible ?? null, troupes: d.troupes ?? null }, raison: d.raison, mode: "fige" });
        }
        P.dernierSucces = Date.now(); P.premiereErreur = 0;
        P.part = obs.moi.tuiles / obs.terres; P.troupesRel = obs.moi.troupes / obs.moi.maxTroupes;
        suivi(g, me);
        etat(`${Math.round(100 * obs.moi.tuiles / obs.terres * 10) / 10} % de la carte · ${Math.round(100 * obs.moi.troupes / obs.moi.maxTroupes)} % troupes · tick ${tk}`);
      }
    } catch (e) {
      console.error("[OFIA]", e); log("erreur : " + e.message);
      // erreur de lecture de l'état : on continue de jouer ; erreur technique seulement si plus rien ne fonctionne pendant 2 minutes
      if (P && !P.fini) { P.premiereErreur = P.premiereErreur || Date.now(); if (Date.now() - P.premiereErreur > 120000 && Date.now() - (P.dernierSucces || 0) > 120000) await terminer({ erreur: String(e && e.stack || e).slice(0, 400) }); }
    } finally { occupe = false; }
  }
  function suivi(g, me) {
    const L = g.numLandTiles(), tk = g.ticks();
    if (tk - (P.dernierSuivi || 0) < 200) return;
    P.dernierSuivi = tk;
    const ps = g.players().filter((q) => q.isAlive()).sort((a, b) => b.numTilesOwned() - a.numTilesOwned());
    const top = ps.find((q) => q !== me); const mine = me.numTilesOwned() / L, topS = top ? top.numTilesOwned() / L : 0;
    if (P.predite === null && top && mine >= 0.55 && topS <= 0.2 && me.troops() >= top.troops() * 1.5) P.predite = tk; // analyse seulement
    P.hist.push([tk, mine, topS, ps.indexOf(me) + 1]);
    P.rang = ps.indexOf(me) + 1; P.part = mine; P.partRival = topS;
  }

  async function nouvellePartie(g) {
    ecouterVictoire(g);
    const r = await srv("GET", "/api/config-navigateur");
    if (r.ok) config = { ...config, ...r.donnees };
    const gc = g.config().gameConfig();
    const id = "nav:" + g.gameID() + ":" + Date.now().toString(36);
    P = { id, graine: g.gameID(), t0: Date.now(), params: C.bornerParams(config.params), memoire: config.memoire, etat: C.etatInitial(),
      assistee: false, rnd: C.rng(g.gameID() + ":execution"), decisions: [], hist: [], predite: null, dernierAppel: -1e9, fini: false, spawn: null,
      diff: String(gc.difficulty), carte: String(gc.gameMap) };
    const vitesse = document.querySelector("replay-panel");
    try { vitesse && vitesse.onReplaySpeedChange && vitesse.onReplaySpeedChange(0); } catch (e) {} // 0 = vitesse maximale
    await srv("POST", "/api/partie", { id, env: "navigateur", difficulte: P.diff, carte: P.carte.replace(/\s/g, ""), version_cerveau: `${config.version}/${C.VERSION_CODE}#${EMPREINTE}`,
      role: config.role || "reference", officielle: 0, graine: P.graine, resultat: "en_cours", issue: "en_cours", debut: new Date().toISOString(), params: P.params, source: "ofia.user.js" });
    log(`Nouvelle partie ${P.diff} · ${P.carte} · version ${config.version}`);
  }
  function unitesFinales(me) {
    const out = {};
    try { for (const t of ["City", "Factory", "Port", "SAM Launcher", "Missile Silo", "Defense Post"]) { const us = me.units(t); out[t] = { n: us.length, niveaux: us.reduce((s, u) => s + (u.level ? u.level() : 1), 0) }; } } catch (e) {}
    return out;
  }
  async function terminer(fin) {
    if (!P || P.fini) return;
    P.fini = true;
    const g = ctx && ctx.game, me = g && g.myPlayer();
    const monId = me ? me.clientID() : null;
    const issue = C.issueOfficielle({ ...fin, moiVivant: fin.moiVivant ?? (me ? me.isAlive() : undefined) }, monId);
    const res = { id: P.id, env: "navigateur", issue, resultat: issue === "victoire_confirmee" ? "victoire" : issue === "defaite_confirmee" ? "defaite" : "interrompue",
      victoire_reelle: issue === "victoire_confirmee" ? 1 : 0, victoire_predite: P.predite !== null ? 1 : 0,
      cause_fin: fin.vainqueur ? "vainqueur déclaré : " + fin.vainqueur.nom : fin.moiVivant === false ? "éliminé" : fin.interruption || "erreur",
      detail_fin: { vainqueur_moteur: fin.vainqueur || null, erreurs_actions: P.erreursActions || 0, predite_au_tick: P.predite, erreur: fin.erreur || null, limite: fin.interruption || null, note: fin.note || null,
        actions_joueur: P.nHumain || 0, unites: unitesFinales(me) },
      ticks: g ? g.ticks() : null, duree_s: (Date.now() - P.t0) / 1000, part_finale: P.part != null ? +(100 * P.part).toFixed(2) : null,
      part_rival: P.partRival != null ? +(100 * P.partRival).toFixed(2) : null, rang: P.rang ?? null, fin: new Date().toISOString(),
      spawn_x: P.spawn ? P.spawn[0] : null, spawn_y: P.spawn ? P.spawn[1] : null };
    const r = await srv("POST", "/api/partie", res);
    log(`Fin : ${issue}${r.ok ? "" : " (NON ENREGISTRÉE : " + (r.erreur || r.statut) + ")"}`);
    // bonnes / mauvaises décisions (IA et joueur), notées par le même code que dans le simulateur
    try {
      const gagne = issue === "victoire_confirmee" ? true : issue === "defaite_confirmee" ? false : null;
      const obsv = C.evaluerDecisions(P.decisions, P.hist.map(([t, x]) => [t, x]), gagne);
      const e = await srv("POST", "/api/observations", { partie_id: P.id, observations: obsv, synchroniser: issue !== "en_cours" });
      log(`📝 ${P.decisions.length} décisions notées (${P.nHumain || 0} de toi) → ${e.ok ? "mémoire, mise en commun GitHub lancée" : "ÉCHEC " + (e.erreur || e.statut)}`);
    } catch (err) { log("notation impossible : " + err.message); }
    etat("Partie terminée : " + issue);
    if (config.enchainer && !config.pause) setTimeout(() => { location.href = location.origin + "/"; }, 4000);
  }

  // ------------------------------------------------------------------ lancement d'une partie solo (World 4000, réglages par défaut)
  async function lancerSolo() {
    const r = await srv("GET", "/api/config-navigateur");
    if (r.ok) config = { ...config, ...r.donnees };
    const bouton = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Solo");
    if (!bouton) return log("bouton Solo introuvable (être sur l'accueil)");
    bouton.click();
    for (let i = 0; i < 40; i++) {
      const m = document.querySelector("single-player-modal");
      if (m && typeof m.startGame === "function") {
        await new Promise((ok) => setTimeout(ok, 600));
        m.useRandomMap = false; m.selectedMap = "World 4000"; m.selectedDifficulty = config.difficulte || "Easy";
        await m.updateComplete;
        log(`Lancement solo : World 4000 · ${m.selectedDifficulty}`);
        return m.startGame();
      }
      await new Promise((ok) => setTimeout(ok, 250));
    }
    log("fenêtre Solo introuvable");
  }

  // ------------------------------------------------------------------ test de la liaison (lecture ET écriture) + même cerveau
  async function testerLiaison() {
    const t = { debut: new Date().toISOString(), empreinte: EMPREINTE, version_code: C.VERSION_CODE };
    const s = await srv("GET", "/api/sante"); t.lecture_sante = s.ok;
    const ctxTest = "test_liaison|" + Date.now();
    const w = await srv("POST", "/api/observation", { partie_id: "test-liaison-navigateur", contexte_cle: ctxTest, action: "ecrire", valeur: 1, horizon: "test" });
    t.ecriture = w.ok && w.donnees && w.donnees.n_observations === 1;
    const l = await srv("GET", "/api/connaissances?contexte=" + encodeURIComponent(ctxTest));
    t.relecture = l.ok && Array.isArray(l.donnees) && l.donnees.length === 1 && l.donnees[0].action === "ecrire";
    // même cerveau : on rejoue les décisions enregistrées par le simulateur
    const e = await srv("GET", "/tests/echantillon_decisions.json");
    if (e.ok) {
      let id = 0, n = 0;
      const h = (x) => C.hash32(JSON.stringify(x)).toString(16);
      for (const x of e.donnees.echantillons) { n++; const r = C.decider(x.obs, x.avant, e.donnees.params, null); if (h(r) === x.attendu_hash_fnv) id++; }
      t.rejeu_simulateur = { echantillons: n, identiques: id };
    }
    const fin = await srv("POST", "/api/liaison", t);
    t.ecriture_resultat = fin.ok;
    log(`Liaison : lecture ${t.lecture_sante ? "OK" : "ÉCHEC"} · écriture ${t.ecriture ? "OK" : "ÉCHEC"} · relecture ${t.relecture ? "OK" : "ÉCHEC"}` +
      (t.rejeu_simulateur ? ` · cerveau identique ${t.rejeu_simulateur.identiques}/${t.rejeu_simulateur.echantillons}` : ""));
    return t;
  }

  // ------------------------------------------------------------------ menu de contrôle (même présentation que l'ancien menu)
  let panneau = null, ligneEtat = "", onglet = "partie", stats = null;
  function etat(m) { ligneEtat = m; }
  const DIFFS = [["Easy", "Facile"], ["Medium", "Moyen"], ["Hard", "Difficile"], ["Impossible", "Impossible"]];
  const NOM_DIFF = Object.fromEntries(DIFFS);
  const CSS = `
  #ofia{position:fixed;top:64px;right:12px;z-index:99999;width:300px;background:#0d131bf2;color:#e6edf5;
    font:12px/1.35 system-ui,-apple-system,Segoe UI,sans-serif;border:1px solid #243244;border-radius:12px;box-shadow:0 10px 30px #000a;user-select:none;overflow:hidden}
  #ofia *{box-sizing:border-box}
  #ofia .hd{display:flex;align-items:center;gap:8px;padding:9px 10px;cursor:move;background:#111a25;border-bottom:1px solid #243244}
  #ofia .hd b{flex:1;font-size:13px}
  #ofia .dot{width:8px;height:8px;border-radius:50%;background:#e74c3c}
  #ofia .dot.on{background:#2ecc71;box-shadow:0 0 6px #2ecc71}
  #ofia .ic{background:none;border:0;color:#8aa;cursor:pointer;font-size:14px}
  #ofia.min .bd{display:none}
  #ofia .bd{padding:10px;display:grid;gap:9px;max-height:78vh;overflow:auto}
  #ofia .row2{display:grid;grid-template-columns:1fr 1fr;gap:6px}
  #ofia .big{border:0;border-radius:9px;padding:10px 6px;font-weight:700;font-size:12.5px;cursor:pointer;color:#fff;background:#2a3646}
  #ofia .big.on{background:linear-gradient(135deg,#27ae60,#1e8449)}
  #ofia .big:disabled{opacity:.45;cursor:default}
  #ofia .card{background:#141e2b;border:1px solid #1f2b3b;border-radius:9px;padding:8px}
  #ofia .bar{height:6px;border-radius:4px;background:#223042;overflow:hidden;margin:3px 0 6px}
  #ofia .bar i{display:block;height:100%;background:#3498db}
  #ofia .bar.tr i{background:#e67e22}
  #ofia .kv{display:flex;justify-content:space-between;color:#9fb0c3;font-size:11px}
  #ofia .kv b{color:#e6edf5}
  #ofia .act{margin-top:4px;color:#cfe3ff;font-size:11.5px;white-space:pre-line;min-height:16px}
  #ofia .tabs{display:grid;grid-template-columns:repeat(3,1fr);gap:3px;background:#111a25;border-radius:9px;padding:3px}
  #ofia .tabs button{border:0;background:none;color:#8aa;padding:6px 0;border-radius:7px;cursor:pointer;font-size:12px}
  #ofia .tabs button.sel{background:#243244;color:#fff}
  #ofia .ttl{font-size:10.5px;text-transform:uppercase;letter-spacing:.6px;color:#6f8297;margin-top:2px}
  #ofia .sel2{display:flex;justify-content:space-between;align-items:center;gap:8px}
  #ofia select{background:#141e2b;color:#e6edf5;border:1px solid #2a3949;border-radius:6px;padding:4px 6px;font-size:11.5px}
  #ofia .sw{display:flex;justify-content:space-between;align-items:center;gap:8px;cursor:pointer}
  #ofia .sw input{display:none}
  #ofia .sw i{width:30px;height:17px;border-radius:9px;background:#33404f;position:relative;flex:none}
  #ofia .sw i:after{content:"";position:absolute;top:2px;left:2px;width:13px;height:13px;border-radius:50%;background:#cfd8e3}
  #ofia .sw input:checked+i{background:#27ae60}
  #ofia .sw input:checked+i:after{left:15px;background:#fff}
  #ofia .btn{border:1px solid #2a3949;background:#18222f;color:#dfe8f2;border-radius:7px;padding:6px 8px;cursor:pointer;font-size:11.5px}
  #ofia .btn.red{border-color:#5b2a2a;color:#f3b0b0}
  #ofia .btn:disabled{opacity:.45;cursor:default}
  #ofia .stat{display:grid;grid-template-columns:repeat(3,1fr);gap:5px;text-align:center}
  #ofia .stat div{background:#141e2b;border-radius:8px;padding:6px 2px}
  #ofia .stat b{display:block;font-size:15px}
  #ofia .stat span{font-size:10px;color:#7f93a8}
  #ofia .desc{color:#93a6ba;font-size:11px}
  #ofia .warn{color:#f5c26b;font-size:11px}
  #ofia .lg{max-height:80px;overflow:auto;color:#7f93a8;font-size:10.5px;border-top:1px solid #1f2b3b;padding-top:5px;white-space:pre-line}
  #ofia .ft{color:#4f6175;font-size:10px;text-align:center}`;

  async function basculerPause() { const r = await srv("POST", "/api/pause", { pause: !config.pause }); if (r.ok) config.pause = r.donnees.pause; log(config.pause ? "⏸ IA en pause" : "▶ IA active"); afficher(); }
  async function basculerEnchainer() { config.enchainer = !config.enchainer; await srv("POST", "/api/systeme", { enchainer: config.enchainer ? 1 : 0 }); log("🔁 Enchaîner : " + (config.enchainer ? "oui" : "non")); afficher(); }
  async function changerDifficulte(d) { config.difficulte = d; await srv("POST", "/api/systeme", { difficulte_validation: d }); log("Difficulté des prochaines parties : " + NOM_DIFF[d]); afficher(); }
  async function marquerAssistee(raison) {
    if (!P || P.fini || P.assistee) return;
    P.assistee = true;
    await srv("POST", "/api/partie", { id: P.id, role: "assistee" });
    log("🤚 Partie ASSISTÉE (" + raison + ") : hors statistiques");
    afficher();
  }
  async function abandonner() { if (P && !P.fini && confirm("Abandonner la partie en cours ? Elle sera enregistrée comme « abandonnée » (une interruption remet la série à zéro).")) await terminer({ interruption: "manuel", note: "bouton Abandonner" }); }
  async function chargerStats() { const r = await srv("GET", "/api/stats-navigateur"); if (r.ok) stats = r.donnees; }

  function contenu() {
    const enJeu = P && !P.fini;
    if (onglet === "partie") {
      const part = P && P.part != null ? P.part : 0, tr = P && P.troupesRel != null ? P.troupesRel : 0;
      return `
      <div class="card">
        <div class="kv"><span>🌍 Territoire</span><b>${(part * 100).toFixed(1)} %</b></div><div class="bar"><i style="width:${Math.min(100, part * 125)}%"></i></div>
        <div class="kv"><span>⚔️ Troupes</span><b>${Math.round(tr * 100)} %</b></div><div class="bar tr"><i style="width:${Math.min(100, tr * 100)}%"></i></div>
        <div class="kv"><span>🏅 Rang</span><b>${P && P.rang ? P.rang : "—"}</b></div>
        <div class="kv"><span>🎚 Niveau</span><b>${P ? NOM_DIFF[P.diff] || P.diff : "—"}</b></div>
        <div class="kv"><span>🧠 Décisions notées</span><b>${P ? P.decisions.length : 0}${P && P.nHumain ? " (dont " + P.nHumain + " de toi)" : ""}</b></div>
        <div class="kv"><span>🛡 Intercepteurs SAM</span><b>${P && P.derniereObs ? P.derniereObs.moi.sams : "—"}${P && P.params && P.params.samOn < 0.5 ? " (désactivés dans " + config.version + ")" : ""}</b></div>
        <div class="kv"><span>⏱ Durée</span><b>${P ? Math.round((Date.now() - P.t0) / 60000) + " min" : "—"}</b></div>
        <div class="act">${ligneEtat || "En attente d'une partie solo"}</div>
        ${P && P.assistee ? `<div class="warn">🤚 Partie assistée : ne compte pas dans les statistiques</div>` : ""}
      </div>
      <div class="row2">
        <button class="btn" data-a="assistee" ${enJeu && !P.assistee ? "" : "disabled"}>🤚 Je joue aussi</button>
        <button class="btn red" data-a="abandon" ${enJeu ? "" : "disabled"}>⏹ Abandonner</button>
      </div>`;
    }
    if (onglet === "progression") {
      if (!stats) return `<div class="desc">Chargement…</div>`;
      return `
      <div class="ttl">Validation officielle (5 victoires d'affilée, version figée)</div>
      ${DIFFS.map(([d, t]) => { const s = stats.niveaux[d] || { parties: 0, victoires: 0, serie: 0, valide: false };
        return `<div class="kv"><span>${s.valide ? "✅" : s.parties ? "▶️" : "🔒"} ${t}</span><b>${s.victoires}/${s.parties} · série ${s.serie}/5</b></div>
        <div class="bar"><i style="width:${Math.min(100, s.serie * 20)}%;background:${s.valide ? "#2ecc71" : "#3498db"}"></i></div>`; }).join("")}
      <div class="ttl">Toutes les parties navigateur (nouveau système)</div>
      <div class="stat"><div><b>${stats.total.confirmees}</b><span>victoires confirmées</span></div><div><b>${stats.total.defaites}</b><span>défaites</span></div><div><b>${stats.total.autres}</b><span>interrompues / tests</span></div></div>
      <div class="desc">Seules les victoires annoncées par le jeu comptent. Les parties assistées et de test sont exclues de la validation.</div>`;
    }
    return `
      <div class="ttl">Prochaines parties</div>
      <div class="sel2"><span>🎚 Difficulté</span><select data-s="diff">${DIFFS.map(([v, t]) => `<option value="${v}" ${config.difficulte === v ? "selected" : ""}>${t}</option>`).join("")}</select></div>
      <label class="sw"><span>🔁 Enchaîner les parties automatiquement</span><input type="checkbox" data-k="enchainer" ${config.enchainer ? "checked" : ""}><i></i></label>
      <div class="desc">Carte World 4000 · solo · réglages par défaut · vitesse maximale · limite ${config.limite_minutes} min</div>
      <div class="ttl">Cerveau</div>
      <div class="kv"><span>Version jouée</span><b>${config.version}</b></div>
      <div class="kv"><span>Empreinte du cerveau</span><b>${EMPREINTE}</b></div>
      <div class="kv"><span>Rôle des parties</span><b>${config.role || "reference"}</b></div>
      <button class="btn" data-a="liaison">🔗 Tester la liaison avec le serveur</button>`;
  }
  function afficher() {
    if (!panneau) return;
    const min = panneau.classList.contains("min");
    const enJeu = P && !P.fini;
    panneau.innerHTML = `
      <div class="hd"><span class="dot ${!config.pause && serveurOk ? "on" : ""}" title="${serveurOk ? "serveur local joint" : "serveur local injoignable"}"></span><b>🤖 IA OpenFront</b>
        <button class="ic" data-a="min" title="Réduire">${min ? "▢" : "–"}</button></div>
      <div class="bd">
        <div class="row2">
          <button class="big ${config.pause ? "" : "on"}" data-a="pause">${config.pause ? "▶ IA en pause" : "🤖 IA active"}</button>
          <button class="big" data-a="lancer" ${enJeu ? "disabled" : ""}>🎮 Lancer solo</button>
        </div>
        <div class="tabs">${[["partie", "🎮 Partie"], ["progression", "🏆 Progression"], ["reglages", "⚙️ Réglages"]].map(([k, t]) => `<button data-t="${k}" class="${onglet === k ? "sel" : ""}">${t}</button>`).join("")}</div>
        ${contenu()}
        <div class="lg">${journal.slice(-6).join("\n")}</div>
        <div class="ft">${C.VERSION_CODE} · ${EMPREINTE.slice(0, 8)} · mémoire 127.0.0.1:8765</div>
      </div>`;
  }
  let serveurOk = false;
  function creerPanneau() {
    const st = document.createElement("style"); st.textContent = CSS; document.head.appendChild(st);
    panneau = document.createElement("div"); panneau.id = "ofia";
    document.body.appendChild(panneau);
    panneau.addEventListener("click", async (e) => {
      const t = e.target.closest("[data-t]"); if (t) { onglet = t.dataset.t; if (onglet === "progression") await chargerStats(); return afficher(); }
      const b = e.target.closest("[data-a]"); if (!b || b.disabled) return;
      const a = b.dataset.a;
      if (a === "min") { panneau.classList.toggle("min"); return afficher(); }
      if (a === "pause") return basculerPause();
      if (a === "lancer") return lancerSolo();
      if (a === "assistee") return marquerAssistee("bouton");
      if (a === "abandon") return abandonner();
      if (a === "liaison") return testerLiaison();
    });
    panneau.addEventListener("change", (e) => {
      if (e.target.dataset.s === "diff") changerDifficulte(e.target.value);
      if (e.target.dataset.k === "enchainer") basculerEnchainer();
    });
    panneau.addEventListener("mousedown", (e) => {
      if (!e.target.closest(".hd") || e.target.closest("button")) return;
      const r = panneau.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
      const mv = (m) => { panneau.style.left = m.clientX - dx + "px"; panneau.style.top = m.clientY - dy + "px"; panneau.style.right = "auto"; };
      const up = () => { removeEventListener("mousemove", mv); removeEventListener("mouseup", up); };
      addEventListener("mousemove", mv); addEventListener("mouseup", up);
    });
    setInterval(() => { if (!panneau.querySelector("select:focus")) afficher(); }, 1500);
    setInterval(async () => { const r = await srv("GET", "/api/sante"); serveurOk = r.ok; if (onglet === "progression") chargerStats(); }, 15000);
    afficher();
    if (typeof GM_registerMenuCommand === "function") {
      GM_registerMenuCommand("🎮 Lancer une partie solo", lancerSolo);
      GM_registerMenuCommand("⏸ Pause / reprise de l'IA", basculerPause);
      GM_registerMenuCommand("🔁 Enchaîner les parties (oui/non)", basculerEnchainer);
      GM_registerMenuCommand("🔗 Tester la liaison", testerLiaison);
      GM_registerMenuCommand("👁 Afficher / masquer le menu", () => { panneau.style.display = panneau.style.display === "none" ? "" : "none"; });
    }
  }
  // tes propres actions dans la partie (clic d'attaque, construction…) → partie assistée automatiquement
  let iaEmet = false;
  // décrit une action du joueur sans rien de personnel : type d'action, type de cible, quantité
  function noterActionHumaine(ev) {
    const k = Object.entries(EV).find(([, K]) => K === ev.constructor)?.[0];
    if (!k || k === "spawn") return;
    const g = ctx.game, obs = P.derniereObs;
    if (!obs) return;
    const joueur = (x) => { try { return x == null ? null : typeof x === "object" ? x : g.player(x); } catch (e) { return null; } };
    let action = "humain:" + k, cible = null, troupes = null;
    if (k === "attack") {
      const q = joueur(ev.targetID); cible = q && q.id ? q.id() : null; troupes = ev.troops ?? null;
      action = "humain:" + (cible === null ? "attaque_libre" : TYPE(q) === "Bot" ? "attaque_bot" : "attaque_nation");
    } else if (k === "boat") { action = "humain:debarquement"; troupes = ev.troops ?? null; }
    else if (k === "build") { const u = String(ev.unit); action = "humain:" + (/bomb|warhead/i.test(u) ? "bombe_" : "construire_") + u.replace(/\s+/g, "_"); }
    else if (k === "upgrade") action = "humain:ameliorer_" + String(ev.unitType).replace(/\s+/g, "_");
    else if (k === "allyReq") action = "humain:alliance_demander";
    else if (k === "allyReject") action = "humain:alliance_refuser";
    else if (k === "allyBreak") action = "humain:alliance_rompre";
    else if (k === "allyExtend") action = "humain:alliance_prolonger";
    const tk = g.ticks();
    const d = { tick: tk, action, raison: "action du joueur", contexte_cle: C.contexteCle({ ...obs, tick: tk }) + (P.etat.mode && P.params.modeOn >= 0.5 ? "|" + P.etat.mode : ""), cible, troupes,
      etat: { part: obs.moi.tuiles / obs.terres, troupes: obs.moi.troupes / obs.moi.maxTroupes, or: obs.moi.or, villes: obs.moi.villes } };
    P.decisions.push(d); P.nHumain = (P.nHumain || 0) + 1;
    srv("POST", "/api/decision", { partie_id: P.id, tick: tk, etat: d.etat, contexte_cle: d.contexte_cle, action, action_params: { cible, troupes }, raison: d.raison, mode: "humain" });
  }

  function surveillerHumain(bus) {
    if (bus.__ofiaHumain) return;
    bus.__ofiaHumain = true;
    const orig = bus.emit.bind(bus);
    bus.emit = function (ev) {
      try {
        if (!iaEmet && ev && Object.values(EV).includes(ev.constructor) && P && !P.fini) {
          if (!P.assistee) marquerAssistee("action de ta part détectée");
          noterActionHumaine(ev);
        }
      } catch (e) {}
      return orig(ev);
    };
  }

  async function demarrer() {
    creerPanneau();
    const r = await srv("GET", "/api/config-navigateur");
    if (r.ok) { serveurOk = true; config = { ...config, ...r.donnees }; log("Serveur local joint · version " + config.version); }
    else log("⚠ serveur local injoignable : " + (r.erreur || r.statut));
    minuterie = setInterval(tour, 200);
    // onglet en arrière-plan : Chrome ralentit les minuteries de la page (jusqu'à 1 fois par minute).
    // Une horloge dans un Worker n'est pas bridée : elle réveille le bot 5 fois par seconde même onglet caché.
    try {
      const w = new Worker(URL.createObjectURL(new Blob(["setInterval(() => postMessage(0), 200);"], { type: "text/javascript" })));
      w.onmessage = () => { if (document.hidden) tour(); };
      w.onerror = (e) => { e.preventDefault && e.preventDefault(); log("⚠ horloge d'arrière-plan refusée par la page : le bot ralentira onglet caché"); };
      horlogeFond = w;
    } catch (e) { log("⚠ horloge d'arrière-plan indisponible : " + e.message); }
    // empêche Chrome de « geler » l'onglet : verrou Web Lock tenu tant que la page vit
    try { navigator.locks && navigator.locks.request("ofia-actif", () => new Promise(() => {})); } catch (e) {}
    // demande explicite du serveur (tableau de bord) : lancer une partie / tester la liaison
    setInterval(async () => {
      const c = await srv("GET", "/api/commande-navigateur");
      if (!c.ok || !c.donnees || !c.donnees.commande) return;
      if (c.donnees.commande === "tester_liaison") testerLiaison();
      if (c.donnees.commande === "lancer_solo" && !(ctx && ctx.game && trouverCtx())) lancerSolo();
    }, 3000);
    if (config.enchainer && !config.pause && location.pathname === "/" && !trouverCtx()) setTimeout(lancerSolo, 3000);
    // chien de garde (seulement en mode « enchaîner », et jamais si tu joues aussi) :
    //  · sur l'accueil sans partie depuis 2 min → relance le solo (clic raté, fenêtre fermée…)
    //  · partie dont le temps ne bouge plus depuis 3 min (onglet gelé, partie qui ne démarre pas) → partie close, retour à l'accueil
    let vu = { tick: -1, t: Date.now() }, accueilDepuis = Date.now();
    setInterval(async () => {
      if (!config.enchainer || config.pause) { vu.t = Date.now(); accueilDepuis = Date.now(); return; }
      const nc = trouverCtx();
      if (!nc) {
        if (location.pathname === "/" && Date.now() - accueilDepuis > 120000) { accueilDepuis = Date.now(); log("🐕 aucune partie depuis 2 min : relance du solo"); lancerSolo(); }
        return;
      }
      accueilDepuis = Date.now();
      if (P && P.nHumain) { vu.t = Date.now(); return; }
      let tk = -1; try { tk = nc.game.ticks(); } catch (e) {}
      if (tk !== vu.tick) { vu = { tick: tk, t: Date.now() }; return; }
      if (Date.now() - vu.t > 180000) {
        log("🐕 partie figée depuis 3 min (tick " + tk + ") : fermeture et nouvelle partie");
        if (P && !P.fini) await terminer({ interruption: "figée", note: "le temps du jeu ne bougeait plus depuis 3 min" });
        setTimeout(() => { location.href = location.origin + "/"; }, 3000);
        vu.t = Date.now();
      }
    }, 20000);
  }
  window.__ofia = { arreter: () => { clearInterval(minuterie); horlogeFond && horlogeFond.terminate(); panneau && panneau.remove(); }, testerLiaison, lancerSolo, etat: () => ({ P, config }) };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", demarrer); else demarrer();
})();
