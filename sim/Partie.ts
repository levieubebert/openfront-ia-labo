/**
 * ADAPTATEUR SIMULATEUR du cerveau unique + exécution d'une partie COMPLÈTE (solo, World 4000, réglages par défaut).
 *
 *   node --import tsx tests/sim/ofia/Partie.ts --graine g1 --diff Easy --version v0 [--serveur] [--role reference]
 *          [--limite-ticks 60000] [--limite-min 30] [--journal]
 *
 * La partie ne se termine QUE par :
 *   - l'annonce du vainqueur par le moteur (WinCheckExecution → game.getWinner()),
 *   - notre élimination (moteur),
 *   - une limite (temps réel, ticks, stagnation) → « interrompue », jamais une victoire,
 *   - une erreur technique.
 * La prédiction de victoire de l'ancien système est seulement notée (analyse), jamais comptée.
 * Sortie : une ligne JSON (et la partie + ses décisions envoyées au serveur avec --serveur).
 */
import { Difficulty, GameMapSize, GameMapType, GameMode, GameType, PlayerInfo, PlayerType, UnitType } from "@openfront/engine-api/game/GameTypes";
import { GameConfig, GameStartInfo } from "@openfront/engine-api/Schemas";
import { loadTerrainMap } from "@openfront/engine-lib/game/TerrainMapLoader";
import { PseudoRandom } from "@openfront/engine-lib/PseudoRandom";
import { simpleHash } from "@openfront/engine-lib/Util";
import { EngineConfig } from "@openfront/engine/configuration/EngineConfig";
import { Executor } from "@openfront/engine/execution/ExecutionManager";
import { createGame } from "@openfront/engine/game/GameImpl";
import { createNationsForGame } from "@openfront/engine/game/NationCreation";
import { GameRunner } from "@openfront/engine/GameRunner";
import { canBuildTransportShip } from "@openfront/engine/game/TransportShipUtils";
import { loadMapFiles } from "@openfront/shared/GameMapLoader";
import { createHash } from "crypto";
import { readFileSync, writeFileSync } from "fs";
import { createRequire } from "module";
import path from "path";
import { fileURLToPath } from "url";
import { NodeGameMapLoader } from "../../perf/fullgame/NodeGameMapLoader";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const SYSTEME = process.env.OFIA_SYSTEME ?? path.join(ROOT, "ofia"); // dossier contenant cerveau/ et versions/
const FICHIER_CERVEAU = path.join(SYSTEME, "cerveau", "cerveau.js");
const C = createRequire(import.meta.url)(FICHIER_CERVEAU);
export const EMPREINTE_CERVEAU = createHash("sha256").update(readFileSync(FICHIER_CERVEAU, "utf8").replace(/\r\n/g, "\n")).digest("hex").slice(0, 12);
const SERVEUR = process.env.OFIA_SERVEUR ?? "http://127.0.0.1:8765";

export function chargerVersion(nom: string) {
  const v = JSON.parse(readFileSync(path.join(SYSTEME, "versions", nom + ".json"), "utf8"));
  return { ...v, params: C.bornerParams(v.params) };
}

const UNITE: Record<string, UnitType> = {
  City: UnitType.City, Port: UnitType.Port, Factory: UnitType.Factory, "Defense Post": UnitType.DefensePost,
  "Missile Silo": UnitType.MissileSilo, "Atom Bomb": UnitType.AtomBomb, "Hydrogen Bomb": UnitType.HydrogenBomb,
  "SAM Launcher": UnitType.SAMLauncher, Warship: UnitType.Warship,
};
const TYPE = (q: any) => (q.type() === PlayerType.Bot ? "Bot" : q.type() === PlayerType.Nation ? "Nation" : "Human");

async function post(route: string, corps: any) {
  try {
    const r = await fetch(SERVEUR + route, { method: "POST", body: JSON.stringify(corps) });
    return await r.json();
  } catch (e) { return { erreur: String(e) }; }
}

export interface Options {
  graine: string; diff: string; version: string; params?: any; role?: string; serveur?: boolean; journal?: boolean; sortie?: string;
  limiteTicks?: number; limiteMin?: number; stagnationTicks?: number; jeuEval?: string | null; officielle?: boolean;
  memoire?: any; capture?: (obs: any, etatAvant: any, r: any) => void; surIntervalle?: (g: any, me: any, tick: number) => void;
}

export async function jouer(o: Options) {
  // graine « base~mode@tick+durée » : simulation « et si » = la partie de la graine de base, rejouée à l'identique
  // (le moteur est déterministe), sauf le mode imposé pendant la fenêtre
  const [graineBase, fourche] = o.graine.split("~");
  const fm = fourche ? /^(\w+)@(\d+)\+(\d+)$/.exec(fourche) : null;
  if (fourche && !fm) throw new Error("fourche illisible : " + fourche);
  const version = chargerVersion(o.version);
  const params = C.bornerParams({ ...version.params, ...(o.params ?? {}) });
  const memoire = o.memoire ?? version.memoire ?? null; // figée pendant la partie
  const limiteTicks = o.limiteTicks ?? 72000, limiteMs = (o.limiteMin ?? 30) * 60000, stagTicks = o.stagnationTicks ?? 12000;
  const diff = (Difficulty as Record<string, Difficulty>)[o.diff];
  const gameConfig: GameConfig = {
    gameMap: GameMapType.World4000, gameMapSize: GameMapSize.Normal, gameMode: GameMode.FFA, gameType: GameType.Singleplayer,
    difficulty: diff, nations: "default", donateGold: false, donateTroops: false, bots: 400,
    infiniteGold: false, infiniteTroops: false, instantBuild: false, randomSpawn: false,
  } as GameConfig;
  const clientID = "SIMBOT01";
  const gameID = ("G" + Math.abs(simpleHash(graineBase)).toString(36) + "0000000").slice(0, 9);
  const partieId = `sim:${o.version}:${o.diff}:${o.graine}:${Date.now().toString(36)}`;
  const gameStart = { gameID, lobbyCreatedAt: 0, config: gameConfig, players: [{ clientID, username: "Autopilot" }] } as GameStartInfo;
  const config = new EngineConfig(gameConfig, false);
  const terrain = await loadTerrainMap(await loadMapFiles(new NodeGameMapLoader(path.join(ROOT, "resources/maps")), gameConfig.gameMap, gameConfig.gameMapSize));
  const random = new PseudoRandom(simpleHash(gameID));
  const me0 = new PlayerInfo("Autopilot", PlayerType.Human, clientID, random.nextID());
  const nations = createNationsForGame(gameStart, terrain.nations, terrain.additionalNations, 1, random);
  const game = createGame([me0], nations, terrain.gameMap, terrain.miniGameMap, config, terrain.teamGameSpawnAreas);
  let fatal: string | undefined;
  const runner = new GameRunner(game, new Executor(game, gameID, clientID), (gu: any) => { if ("errMsg" in gu) fatal = gu.errMsg; });
  runner.init();

  // tirages de l'EXÉCUTION (choix des cases) : graine propre à la partie, séparés de ceux du cerveau
  const rnd = new PseudoRandom(simpleHash(graineBase + "bot"));
  let turn = 0, pending: any[] = [];
  const send = (intent: any) => pending.push({ ...intent, clientID });
  // Mode rapide (défaut) : même exécution du jeu que GameRunner, sans le travail d'affichage (placement des noms
  // de ~460 joueurs toutes les 30 ticks, emballage des mises à jour pour l'écran). Mêmes intentions, même ordre,
  // même générateur aléatoire (celui de l'Executor du runner) : la partie est identique. OFIA_LENT=1 = ancien chemin.
  const R: any = runner;
  const rapide = process.env.OFIA_LENT !== "1";
  const step = rapide
    ? () => {
        game.addExecution(...R.execManager.createExecs({ turnNumber: turn++, intents: pending }));
        pending = [];
        game.executeNextTick();
        game.drainPackedTileUpdates(); game.drainPackedMotionPlans(); game.drainPackedPlayerUpdates();
        game.drainPackedAttackUpdates(); game.drainNukeImpacts();
      }
    : () => { runner.addTurn({ turnNumber: turn++, intents: pending } as any); pending = []; runner.executeNextTick(); };
  const decisions: any[] = [];
  const t0 = Date.now();
  const W = game.width(), H = game.height();

  // ---------------- départ : l'adaptateur décrit des cases candidates, le cerveau choisit
  let spawnXY: number[] = [];
  let spawned = false;
  while (game.inSpawnPhase()) {
    if (!spawned && turn >= 80) {
      const cands: any[] = [];
      for (let i = 0; i < 200; i++) {
        const t = game.ref(rnd.nextInt(0, W), rnd.nextInt(0, H));
        if (!game.isLand(t) || game.hasOwner(t)) continue;
        const x0 = game.x(t), y0 = game.y(t);
        let libre = 0, foule = 0;
        for (let dy = -40; dy <= 40; dy += 8) for (let dx = -40; dx <= 40; dx += 8) {
          const x = x0 + dx, y = y0 + dy;
          if (x < 0 || y < 0 || x >= W || y >= H) continue;
          const r = game.ref(x, y); if (game.isLand(r) && !game.hasOwner(r)) libre++;
        }
        for (let dy = -120; dy <= 120; dy += 15) for (let dx = -120; dx <= 120; dx += 15) {
          const x = x0 + dx, y = y0 + dy;
          if (x < 0 || y < 0 || x >= W || y >= H) continue;
          const ow = game.owner(game.ref(x, y)); if (ow.isPlayer() && ow.type() === PlayerType.Nation) foule++;
        }
        cands.push({ x: x0, y: y0, libre, foule });
      }
      const d = C.choisirDepart(cands, H, params, memoire);
      if (d.choix) { send({ type: "spawn", tile: game.ref(d.choix.x, d.choix.y) }); spawnXY = [d.choix.x, d.choix.y]; }
      decisions.push({ tick: game.ticks(), ...d.decision });
      spawned = true;
    }
    step();
    if (turn > 2000) throw new Error("phase d'apparition bloquée");
  }

  const me = game.playerByClientID(clientID)!;
  const L = game.numLandTiles();
  const cout = (u: UnitType) => Number(game.unitInfo(u).cost(game, me));
  const nb: number[] = [];

  // zone de mer (cases de 60×60) où passent le plus de bateaux de commerce ennemis ; renvoie la case d'eau d'un de ces bateaux
  const zoneCommerce = () => {
    const cases = new Map<string, { n: number; tile: number }>();
    for (const u of game.units(UnitType.TradeShip)) {
      const ow = u.owner(); if (ow === me || me.isFriendly(ow)) continue;
      const t = u.tile(), k = Math.floor(game.x(t) / 60) + ":" + Math.floor(game.y(t) / 60);
      const c = cases.get(k) ?? { n: 0, tile: t }; c.n++; cases.set(k, c);
    }
    let best: { n: number; tile: number } | null = null;
    for (const c of cases.values()) if (!best || c.n > best.n) best = c;
    return best;
  };
  // ---------------- observation (même format que l'adaptateur navigateur)
  const observer = () => {
    const vois = new Map<string, any>();
    let libre = 0, i = 0, cotier = false;
    for (const t of me.borderTiles()) {
      if ((i++ & 3) !== 0) continue;
      if (!cotier && game.isOceanShore(t)) cotier = true;
      const n = game.neighbors4(t, nb);
      for (let k = 0; k < n; k++) {
        if (!game.isLand(nb[k])) continue;
        const ow = game.owner(nb[k]);
        if (!ow.isPlayer()) libre++; else if (ow !== me) vois.set(ow.id(), ow);
      }
    }
    const liste = new Map<string, any>();
    for (const q of game.players()) if (q !== me && q.isAlive() && (q.type() !== PlayerType.Bot || vois.has(q.id()))) liste.set(q.id(), q);
    const joueurs = [...liste.values()].map((q) => ({
      id: q.id(), type: TYPE(q), vivant: q.isAlive(), troupes: q.troops(), maxTroupes: game.config().maxTroops(q), tuiles: q.numTilesOwned(),
      allie: me.isAlliedWith(q), voisin: vois.has(q.id()), peutDemanderAlliance: q.type() !== PlayerType.Bot ? !!me.canSendAllianceRequest(q) : false,
      villes: q.type() !== PlayerType.Bot ? q.unitCount(UnitType.City) : 0,
      silos: q.type() !== PlayerType.Bot ? q.unitCount(UnitType.MissileSilo) : 0,
      interceptions: q.type() !== PlayerType.Bot ? q.units(UnitType.SAMLauncher).filter((u) => !u.isUnderConstruction()).reduce((s, u) => s + u.level(), 0) : 0,
    }));
    return {
      graine: graineBase, tick: game.ticks(), terres: L, terreLibreVoisine: libre,
      moi: {
        id: me.id(), vivant: me.isAlive(), troupes: me.troops(), maxTroupes: game.config().maxTroops(me), tuiles: me.numTilesOwned(),
        or: Number(me.gold()), villes: me.unitCount(UnitType.City), ports: me.unitCount(UnitType.Port), usines: me.unitCount(UnitType.Factory),
        silos: me.units(UnitType.MissileSilo).length, postes: me.units(UnitType.DefensePost).length, cotier,
        sams: me.units(UnitType.SAMLauncher).length,
        navires: me.units(UnitType.Warship).length,
        niveauxVilles: me.units(UnitType.City).reduce((s, x) => s + x.level(), 0),
        niveauxSam: me.units(UnitType.SAMLauncher).reduce((s, x) => s + x.level(), 0),
        couverture: couverture(),
        samNivMin: me.units(UnitType.SAMLauncher).length ? Math.min(...me.units(UnitType.SAMLauncher).map((x) => x.level())) : 0,
        bombardiers: [...new Set(game.units(UnitType.AtomBomb, UnitType.HydrogenBomb, UnitType.MIRVWarhead)
          .filter((u) => u.owner() !== me && u.targetTile() !== undefined && game.owner(u.targetTile()!) === me).map((u) => u.owner().id()))],
        niveauxSilos: me.units(UnitType.MissileSilo).filter((u) => !u.isUnderConstruction()).reduce((s, u) => s + u.level(), 0),
        lancementsPrets: me.units(UnitType.MissileSilo).filter((u) => u.isActive() && !u.isUnderConstruction())
          .reduce((s, u) => s + Math.max(0, u.level() - u.missileTimerQueue().length), 0),
        bombesRecues: game.units(UnitType.AtomBomb, UnitType.HydrogenBomb, UnitType.MIRVWarhead)
          .filter((u) => u.owner() !== me && u.targetTile() !== undefined && game.owner(u.targetTile()!) === me).length,
        attaquesRecues: me.incomingAttacks().map((a) => ({ de: a.attacker().isPlayer() ? a.attacker().id() : null, troupes: a.troops() })),
        attaquesEnvoyees: me.outgoingAttacks().map((a) => ({ cible: a.target().isPlayer() ? (a.target() as any).id() : null, troupes: a.troops() })),
        allies: me.alliances().map((a) => ({ id: a.other(me).id(), expire: a.expiresAt() })),
        demandesRecues: me.incomingAllianceRequests().map((r) => r.requestor().id()),
      },
      joueurs,
      commerce: zoneCommerce(),
      couts: { City: cout(UnitType.City), Port: cout(UnitType.Port), Factory: cout(UnitType.Factory), DefensePost: cout(UnitType.DefensePost),
        MissileSilo: cout(UnitType.MissileSilo), SAMLauncher: cout(UnitType.SAMLauncher), Warship: cout(UnitType.Warship), AtomBomb: cout(UnitType.AtomBomb), HydrogenBomb: cout(UnitType.HydrogenBomb) },
    };
  };

  // ---------------- exécution technique des actions abstraites
  // ---- SAM : couvrir ce qui n'est pas encore protégé (villes et silos d'abord ; portée 70 au niveau 1, plus avec le niveau)
  const VALEUR: [UnitType, number][] = [[UnitType.City, 3], [UnitType.MissileSilo, 3], [UnitType.Factory, 1], [UnitType.Port, 1], [UnitType.SAMLauncher, 1]];
  const ouvrages = () => VALEUR.flatMap(([u, w]) => me.units(u).map((x) => ({ x: game.x(x.tile()), y: game.y(x.tile()), w: w * x.level() })));
  const zonesSam = () => me.units(UnitType.SAMLauncher).map((s) => ({ x: game.x(s.tile()), y: game.y(s.tile()), r: game.config().samRange(s.level()) }));
  const protege = (o: { x: number; y: number }, z: { x: number; y: number; r: number }[]) => z.some((s) => (s.x - o.x) * (s.x - o.x) + (s.y - o.y) * (s.y - o.y) <= s.r * s.r);
  const couverture = () => {
    const o = ouvrages(), z = zonesSam(); let tot = 0, ok = 0;
    for (const x of o) { tot += x.w; if (protege(x, z)) ok += x.w; }
    return tot ? ok / tot : 1;
  };
  const placerSam = (): boolean => {
    const z = zonesSam(), nus = ouvrages().filter((o) => !protege(o, z));
    if (!nus.length) return false;
    const R = game.config().samRange(1), cands: [number, number][] = [];
    for (let k = 0; k < 60; k++) {
      const o = nus[rnd.nextInt(0, nus.length)];
      const x = o.x + rnd.nextInt(-25, 26), y = o.y + rnd.nextInt(-25, 26);
      if (!game.isValidCoord(x, y)) continue;
      const t = game.ref(x, y);
      if (game.owner(t) !== me || game.isBorder(t)) continue;
      let sc = 0; for (const n of nus) if ((n.x - x) * (n.x - x) + (n.y - y) * (n.y - y) <= R * R) sc += n.w;
      cands.push([sc, t]);
    }
    cands.sort((a, b) => b[0] - a[0]);
    for (const [, t] of cands.slice(0, 15)) { const ok = me.canBuild(UnitType.SAMLauncher, t); if (ok !== false) { send({ type: "build_unit", unit: UnitType.SAMLauncher, tile: ok }); return true; } }
    return false;
  };
  // « cœur » : case de notre territoire la plus loin des frontières (villes), ou la plus sûre près des villes (SAM)
  const placerCoeur = (u: UnitType): boolean => {
    const tiles = [...me.tiles()], bord = [...me.borderTiles()];
    if (!tiles.length || !bord.length) return false;
    const pasB = Math.max(1, Math.floor(bord.length / 300)), echB = bord.filter((_, i) => i % pasB === 0);
    const villes = me.units(UnitType.City).map((x) => x.tile());
    const cx = villes.length ? villes.reduce((s, t) => s + game.x(t), 0) / villes.length : 0, cy = villes.length ? villes.reduce((s, t) => s + game.y(t), 0) / villes.length : 0;
    const cands: [number, number][] = [];
    for (let k = 0; k < 120; k++) {
      const t = tiles[rnd.nextInt(0, tiles.length)];
      if (game.isBorder(t)) continue;
      const x = game.x(t), y = game.y(t);
      let dmin = Infinity; for (const b of echB) { const d = Math.abs(game.x(b) - x) + Math.abs(game.y(b) - y); if (d < dmin) dmin = d; }
      const dv = villes.length ? Math.abs(x - cx) + Math.abs(y - cy) : 0;
      // SAM : rester près des villes (portée 70+) ; ville / usine : surtout loin des frontières, en restant groupé
      const score = u === UnitType.SAMLauncher ? dmin - 2 * Math.max(0, dv - 40) : dmin - 0.3 * dv;
      cands.push([score, t]);
    }
    cands.sort((a, b) => b[0] - a[0]);
    for (const [, t] of cands.slice(0, 25)) { const ok = me.canBuild(u, t); if (ok !== false) { send({ type: "build_unit", unit: u, tile: ok }); return true; } }
    return false;
  };
  const construire = (u: UnitType, face?: string, place?: string, cible?: number): boolean => {
    if (u === UnitType.SAMLauncher && place !== "coeur" && placerSam()) return true;
    if (u === UnitType.Warship) {
      if (cible === undefined) return false;
      const ok = me.canBuild(u, cible); if (ok === false) return false;
      send({ type: "build_unit", unit: u, tile: cible }); return true;   // le jeu le construit au port le plus proche et l'envoie patrouiller là
    }
    if (place === "coeur" && u !== UnitType.Port && u !== UnitType.DefensePost && placerCoeur(u)) return true;
    if (u === UnitType.DefensePost && face) {
      const foe = game.player(face as any); const bt = [...me.borderTiles()];
      for (let k = 0; k < 60 && bt.length; k++) {
        const t = bt[rnd.nextInt(0, bt.length)]; const n = game.neighbors4(t, nb);
        let touche = false; for (let j = 0; j < n; j++) if (game.owner(nb[j]) === foe) touche = true;
        if (!touche) continue;
        const x = game.x(t) + rnd.nextInt(-6, 7), y = game.y(t) + rnd.nextInt(-6, 7);
        if (!game.isValidCoord(x, y)) continue;
        const r = game.ref(x, y); if (game.owner(r) !== me) continue;
        const ok = me.canBuild(u, r); if (ok !== false) { send({ type: "build_unit", unit: u, tile: ok }); return true; }
      }
      return false;
    }
    const tiles = [...me.tiles()];
    for (let k = 0; k < 20 && tiles.length; k++) {
      const t = tiles[rnd.nextInt(0, tiles.length)];
      if (u === UnitType.Port && !game.isOceanShore(t)) continue;
      if (u !== UnitType.Port && game.isBorder(t)) continue;
      const ok = me.canBuild(u, t); if (ok !== false) { send({ type: "build_unit", unit: u, tile: ok }); return true; }
    }
    return false;
  };
  const debarquer = (a: any) => {
    if (me.unitCount(UnitType.TransportShip) >= game.config().boatMaxNumber()) return 0;
    const shore = [...me.borderTiles()].filter((t) => game.isOceanShore(t)); if (!shore.length) return 0;
    const src = shore[rnd.nextInt(0, shore.length)]; const x = game.x(src), y = game.y(src);
    const exclus = new Set(a.exclure);
    for (const passe of [true, false]) for (const R of a.enferme ? [400, 0] : [150, 400]) for (let i = 0; i < 300; i++) {
      const X = R ? rnd.nextInt(x - R, x + R) : rnd.nextInt(0, W), Y = R ? rnd.nextInt(y - R, y + R) : rnd.nextInt(0, H);
      if (!game.isValidCoord(X, Y)) continue;
      const t = game.ref(X, Y); if (!game.isLand(t) || game.isImpassable(t)) continue;
      const ow = game.owner(t); if (ow === me) continue;
      if (ow.isPlayer() && (exclus.has(ow.id()) || me.isFriendly(ow) || ow.troops() > a.troupes * a.chances)) continue;
      if (passe && ow.isPlayer() && ow.type() !== PlayerType.Bot) continue;
      if (canBuildTransportShip(game, me, t) === false) continue;
      send({ type: "boat", troops: a.troupes, dst: t }); return a.troupes;
    }
    return 0;
  };
  const coloniser = (a: any) => {
    if (me.unitCount(UnitType.TransportShip) >= game.config().boatMaxNumber()) return 0;
    let q: any; try { q = game.player(a.cible); } catch (e) { return 0; }
    if (!q || !q.isAlive()) return 0;
    const cotes = [...q.borderTiles()].filter((t: any) => game.isOceanShore(t)); if (!cotes.length) return 0;
    for (let i = 0; i < 20; i++) {
      const t = cotes[rnd.nextInt(0, cotes.length)];
      if (canBuildTransportShip(game, me, t) === false) continue;
      send({ type: "boat", troops: a.troupes, dst: t }); return a.troupes;
    }
    return 0;
  };
  // SAM qui peuvent abattre nos bombes : ceux de tous les joueurs qui ne sont pas amis (règle du moteur)
  const samsQuiTirent = () => {
    const out: { t: number; x: number; y: number; r: number; prets: number }[] = [];
    for (const q of game.players()) {
      if (q === me || !q.isAlive() || me.isFriendly(q)) continue;
      for (const u of q.units(UnitType.SAMLauncher)) if (!u.isUnderConstruction())
        out.push({ t: u.tile(), x: game.x(u.tile()), y: game.y(u.tile()), r: game.config().samRange(u.level()), prets: Math.max(0, u.level() - u.missileTimerQueue().length) });
    }
    return out;
  };
  // superposition : améliore le bâtiment de ce type au niveau le plus bas (tirage reproductible parmi les ex aequo)
  const ameliorer = (u: UnitType, niveauMax?: number): boolean => {
    const ok = me.units(u).filter((x) => me.canUpgradeUnit(x) && !(niveauMax && x.level() >= niveauMax));
    if (!ok.length) return false;
    if (u === UnitType.SAMLauncher) {   // empiler le SAM qui protège le plus de valeur (portée et missiles en plus)
      const o = ouvrages(); let best = ok[0], bv = -1;
      for (const sm of ok) {
        const x0 = game.x(sm.tile()), y0 = game.y(sm.tile()), r = game.config().samRange(sm.level() + 1);
        let v = 0; for (const q of o) if ((q.x - x0) * (q.x - x0) + (q.y - y0) * (q.y - y0) <= r * r) v += q.w;
        if (v > bv) { bv = v; best = sm; }
      }
      send({ type: "upgrade_structure", unit: u, unitId: best.id() }); return true;
    }
    const bas = Math.min(...ok.map((x) => x.level()));
    const c = ok.filter((x) => x.level() === bas);
    const x = c[rnd.nextInt(0, c.length)];
    send({ type: "upgrade_structure", unit: u, unitId: x.id() }); return true;
  };
  let frappeEnCours: { tile: number; t0: number } | null = null;
  const executer = (a: any) => {
    switch (a.type) {
      case "attaque": if (a.troupes >= 1) send({ type: "attack", targetID: a.cible, troops: a.troupes }); break;
      case "allianceAccepter": case "allianceDemander": send({ type: "allianceRequest", recipient: a.joueur }); break;
      case "allianceRefuser": send({ type: "allianceReject", requestor: a.joueur }); break;
      case "allianceRompre": send({ type: "breakAlliance", recipient: a.joueur }); break;
      case "allianceProlonger": send({ type: "allianceExtension", recipient: a.joueur }); break;
      case "debarquement": debarquer(a); break;
      case "colonie": coloniser(a); break;
      case "construire": for (const u of [a.unite, ...(a.sinon ?? [])]) if (construire(UNITE[u], a.face, a.place, a.cible)) break; break;
      case "frappe": {
        // 1) bombe H en attente : elle part pendant que les SAM ennemis rechargent (9 s après avoir tiré)
        const cA = cout(UnitType.AtomBomb), cH = cout(UnitType.HydrogenBomb), tk = game.ticks();
        // le moteur : TOUT SAM d'un joueur non allié intercepte nos bombes (la cible, ses alliés, les autres) ; ceux de nos alliés jamais
        const samsHostiles = samsQuiTirent();
        const couvertureDe = (_pl: any, tile: number) => { const x = game.x(tile), y = game.y(tile);
          return samsHostiles.filter((m) => (m.x - x) * (m.x - x) + (m.y - y) * (m.y - y) <= m.r * m.r).reduce((s, m) => s + m.prets, 0); };   // intercepteurs PRÊTS
        if (frappeEnCours) {
          if (tk - frappeEnCours.t0 > 300) { frappeEnCours = null; break; }
          if (couvertureDe(game.player(a.cible), frappeEnCours.tile) === 0 && a.pret > 0 && a.budget >= cH && me.canBuild(UnitType.HydrogenBomb, frappeEnCours.tile) !== false) {
            send({ type: "build_unit", unit: UnitType.HydrogenBomb, tile: frappeEnCours.tile }); frappeEnCours = null;
          }
          break;
        }
        // 2) cibles stratégiques : silos d'abord, puis les plus grosses villes ; pour chacune, les SAM prêts qui la couvrent
        const cible = game.player(a.cible);
        const sams = samsHostiles;
        const cibles = [...cible.units(UnitType.MissileSilo).map((u) => ({ u, val: 10 + u.level() })), ...cible.units(UnitType.City).map((u) => ({ u, val: u.level() * 2 }))].map(({ u, val }) => {
          const x = game.x(u.tile()), y = game.y(u.tile());
          const couv = sams.filter((m) => (m.x - x) * (m.x - x) + (m.y - y) * (m.y - y) <= m.r * m.r && m.prets > 0);
          return { t: u.tile(), val, couv, n: couv.reduce((s, m) => s + m.prets, 0) };
        }).sort((p, q) => q.val - p.val || p.n - q.n);
        if (!cibles.length) break;
        const libre = cibles.find((c) => c.n === 0), fort = cibles[0];
        const tirer = (u: UnitType, t: number) => { if (me.canBuild(u, t) !== false) send({ type: "build_unit", unit: u, tile: t }); };
        const kSam = fort.n + fort.couv.length;
        if (a.sature && fort.n > 0 && a.pret >= fort.n + 2 && a.budget >= (fort.n + 1) * cA + cH) {
          // saturation : (intercepteurs prêts + 1) bombes A sur la cible — chaque SAM tire sur une bombe A et recharge 9 s —, puis la H
          for (let i = 0; i <= fort.n; i++) tirer(UnitType.AtomBomb, fort.t);
          frappeEnCours = { tile: fort.t, t0: tk };
        } else if (fort.n > 0 && a.pret >= kSam && a.budget >= kSam * cA + cH) {
          for (const m of fort.couv) for (let i = 0; i <= m.prets; i++) tirer(UnitType.AtomBomb, m.t);
          frappeEnCours = { tile: fort.t, t0: tk };
        } else if (libre && a.budget >= cA) tirer(a.budget >= cH ? UnitType.HydrogenBomb : UnitType.AtomBomb, libre.t);
        else if (fort.n + 1 <= a.pret && (fort.n + 1) * cA <= a.budget) for (let i = 0; i <= fort.n; i++) tirer(UnitType.AtomBomb, fort.t);
        break;
      }
      case "cibler": send({ type: "targetPlayer", target: a.cible }); break;
      case "patrouille": { const ids = me.units(UnitType.Warship).map((x) => x.id()); if (ids.length) send({ type: "move_warship", unitIds: ids, tile: a.cible }); break; }
      case "ameliorer": for (const u of [a.unite, ...(a.sinon ?? [])]) if (ameliorer(UNITE[u], a.niveauMax)) break; break;
      case "bombe": {
        const cible = game.player(a.cible);
        let t: number | undefined;
        if (a.sur === "sam") {   // intercepteurs du plus fort niveau d'abord
          const sams = cible.units(UnitType.SAMLauncher).sort((x, y) => y.level() - x.level());
          if (sams.length) t = sams[(a.index ?? 0) % sams.length].tile();
        }
        if (t === undefined) {
          const villes = cible.units(UnitType.City);
          if (a.sur === "ville") villes.sort((x, y) => y.level() - x.level());   // riposte : la plus grosse ville d'abord
          if (villes.length && a.sur === "ville") t = villes[(a.index ?? 0) % villes.length].tile();
          else if (villes.length) {   // bombe simple : une ville qu'aucun SAM non allié ne couvre, sinon la moins couverte
            const hs = samsQuiTirent();
            const couv = (u: any) => { const x = game.x(u.tile()), y = game.y(u.tile()); return hs.filter((m) => (m.x - x) * (m.x - x) + (m.y - y) * (m.y - y) <= m.r * m.r).reduce((s, m) => s + Math.max(1, m.prets), 0); };
            const notes = villes.map((u) => ({ u, c: couv(u) })), cmin = Math.min(...notes.map((n) => n.c));
            const libres = notes.filter((n) => n.c === cmin);
            t = libres[Math.floor(a.choix * libres.length)].u.tile();
          }
        }
        if (t !== undefined && me.canBuild(UNITE[a.unite], t) !== false) send({ type: "build_unit", unit: UNITE[a.unite], tile: t });
        break;
      }
    }
  };

  // ---------------- boucle : décision toutes les 10 ticks (1 s de jeu), fin officielle uniquement
  let etat = C.etatInitial();
  if (fm) etat = { ...etat, forceMode: fm[1], forceDe: +fm[2], forceJusqua: +fm[2] + +fm[3] };
  let fin: any = null, prediteA: number | null = null;
  const hist: number[][] = [];
  const terminer = (f: any) => { fin = f; };
  while (!fin) {
    try {
      const tk = game.ticks();
      if (tk % 10 === 0) {
        const obs = observer();
        const avant = etat;
        const r = C.decider(obs, etat, params, memoire);
        o.capture?.(obs, avant, r);
        etat = r.etat;
        for (const a of r.actions) executer(a);
        for (const d of r.decisions) decisions.push({ ...d, etat: { part: me.numTilesOwned() / L, troupes: me.troops() / obs.moi.maxTroupes, or: obs.moi.or, villes: obs.moi.villes } });
      }
      step();
      if (fatal) { terminer({ erreur: fatal }); break; }
      const w: any = game.getWinner();
      if (w) { terminer({ vainqueur: w.isPlayer?.() ? { type: w.clientID() ? "player" : "nation", id: w.clientID() ?? w.name(), nom: w.displayName() } : { type: "team", id: String(w) } }); break; }
      if (!me.isAlive()) { terminer({ moiVivant: false, tueur: null }); break; }
      if (game.ticks() % 200 === 0) {
        const ps = game.players().filter((q) => q.isAlive()).sort((a, b) => b.numTilesOwned() - a.numTilesOwned());
        const top = ps.find((q) => q !== me)!; const mine = me.numTilesOwned() / L, topS = top.numTilesOwned() / L;
        if (prediteA === null && mine >= 0.55 && topS <= 0.2 && me.troops() >= top.troops() * 1.5) prediteA = game.ticks(); // analyse seulement
        hist.push([game.ticks(), mine, topS, ps.indexOf(me) + 1]);
        o.surIntervalle?.(game, me, game.ticks());
        // stagnation multi-indicateurs : notre part, celle du premier rival et notre rang n'ont presque pas bougé
        const k = stagTicks / 200;
        if (stagTicks > 0 && hist.length > k) {
          const a = hist[hist.length - 1 - k], b = hist[hist.length - 1];
          if (Math.abs(b[1] - a[1]) < 0.005 && Math.abs(b[2] - a[2]) < 0.005 && a[3] === b[3]) { terminer({ interruption: "stagnation" }); break; }
        }
      }
      if (game.ticks() >= limiteTicks) { terminer({ interruption: "ticks" }); break; }
      if (Date.now() - t0 > limiteMs) { terminer({ interruption: "temps" }); break; }
    } catch (e: any) { terminer({ erreur: String(e?.stack ?? e).slice(0, 500) }); break; }
  }

  const issue = C.issueOfficielle({ ...fin, moiVivant: fin.moiVivant ?? me.isAlive() }, clientID);
  const ps = game.players().filter((q) => q.isAlive()).sort((a, b) => b.numTilesOwned() - a.numTilesOwned());
  const top = ps.find((q) => q !== me);
  const res = {
    id: partieId, env: "simulateur", difficulte: o.diff, carte: "World4000", version_cerveau: `${o.version}/${C.VERSION_CODE}#${EMPREINTE_CERVEAU}`,
    role: o.role ?? "reference", officielle: o.officielle ? 1 : 0, jeu_eval: o.jeuEval ?? null, graine: o.graine, spawn_x: spawnXY[0], spawn_y: spawnXY[1],
    issue, resultat: issue === "victoire_confirmee" ? "victoire" : issue === "defaite_confirmee" ? "defaite" : "interrompue",
    victoire_reelle: issue === "victoire_confirmee" ? 1 : 0, victoire_predite: prediteA !== null ? 1 : 0,
    cause_fin: fin.vainqueur ? "vainqueur déclaré : " + fin.vainqueur.nom : fin.moiVivant === false ? "éliminé" : fin.interruption ?? "erreur",
    detail_fin: { vainqueur_moteur: fin.vainqueur ?? null, predite_au_tick: prediteA, erreur: fin.erreur ?? null, limite: fin.interruption ?? null,
      // bâtiments réellement en jeu à la fin (nombre, niveau total) : vérifie que les décisions de construction aboutissent
      unites: Object.fromEntries(Object.entries(UNITE).filter(([, u]) => ![UnitType.AtomBomb, UnitType.HydrogenBomb].includes(u))
        .map(([nom, u]) => [nom, { n: me.units(u).length, niveaux: me.units(u).reduce((s, x) => s + x.level(), 0) }])) },
    ticks: game.ticks(), duree_s: (Date.now() - t0) / 1000, part_finale: +(100 * me.numTilesOwned() / L).toFixed(2),
    part_rival: top ? +(100 * top.numTilesOwned() / L).toFixed(2) : 0, rang: ps.indexOf(me) + 1,
    debut: new Date(t0).toISOString(), fin: new Date().toISOString(), params, source: "Partie.ts",
  };
  const envois = decisions.map((d) => ({ partie_id: partieId, tick: d.tick, etat: d.etat ?? {}, contexte_cle: d.contexte_cle, options: d.options ?? null,
    action: d.action, action_params: { cible: d.cible ?? null, troupes: d.troupes ?? null, ...(d.action_params ? { choix: d.action_params } : {}) }, raison: d.raison, mode: d.mode ?? "fige" }));
  if (o.serveur) {
    await post("/api/partie", res);
    for (const e of envois) await post("/api/decision", e);
  }
  // --sortie : exactement ce qui serait envoyé au serveur, pour un import ultérieur (exécution dans le cloud)
  if (o.sortie) writeFileSync(o.sortie, JSON.stringify({ partie: res, decisions: envois }));
  return { ...res, n_decisions: decisions.length, decisions: o.journal ? decisions : undefined };
}

function arg(n: string, d?: string) { const i = process.argv.indexOf("--" + n); return i >= 0 ? process.argv[i + 1] : d; }
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  console.debug = () => {}; console.info = () => {}; console.warn = () => {};
  const log = console.log; console.log = () => {};
  jouer({ graine: arg("graine", "g1")!, diff: arg("diff", "Easy")!, version: arg("version", "v0")!, role: arg("role"), serveur: process.argv.includes("--serveur"), sortie: arg("sortie"),
    journal: process.argv.includes("--journal"), limiteTicks: arg("limite-ticks") ? +arg("limite-ticks")! : undefined, limiteMin: arg("limite-min") ? +arg("limite-min")! : undefined,
    stagnationTicks: arg("stagnation") ? +arg("stagnation")! : undefined, jeuEval: arg("jeu"), params: arg("params") ? JSON.parse(arg("params")!) : undefined })
    .then((r) => {
      // --sortie : résultat + décisions dans un fichier (exécution dans le cloud, importé ensuite par le PC)
      log(JSON.stringify({ ...r, decisions: undefined }));
    }).catch((e) => { console.error(e); process.exit(1); });
}
