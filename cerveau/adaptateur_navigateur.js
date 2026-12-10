/*
 * ADAPTATEUR NAVIGATEUR du cerveau unique (Tampermonkey, openfront.io, SOLO uniquement).
 * Lit l'état du jeu dans la page → observation (même format que le simulateur) → OFIA_CERVEAU.decider → exécute.
 * Ce fichier est concaténé APRÈS cerveau.js par le serveur local (route /ofia.user.js).
 */
(function () {
  "use strict";
  const C = OFIA_CERVEAU;
  const SERVEUR = "http://127.0.0.1:8765";
  const EMPREINTE = "__EMPREINTE_CERVEAU__"; // remplacée par le serveur (sha256 de cerveau.js)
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
      case "construire": for (const u of [a.unite, ...(a.sinon || [])]) if (await construire(g, me, u, a.face, a.place, a.cible)) break; break;
      case "frappe": {
        // 1) bombe H en attente : elle part pendant que les SAM ennemis rechargent (9 s après avoir tiré)
        const cA = P.derniereObs.couts.AtomBomb, cH = P.derniereObs.couts.HydrogenBomb, tk = g.ticks();
        const couvertureDe = (pl, tile) => { const x = g.x(tile), y = g.y(tile);
          return pl.units("SAM Launcher").filter((u) => !u.isUnderConstruction() && (g.x(u.tile()) - x) ** 2 + (g.y(u.tile()) - y) ** 2 <= porteeSam(g, u.level()) ** 2).length; };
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
        const sams = cible.units("SAM Launcher").filter((u) => !u.isUnderConstruction()).map((u) => ({ t: u.tile(), x: g.x(u.tile()), y: g.y(u.tile()), r: porteeSam(g, u.level()),
          prets: Math.max(0, u.level() - (u.missileTimerQueue ? u.missileTimerQueue().length : 0)) }));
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
          if (villes.length) t = a.sur === "ville" ? villes[(a.index || 0) % villes.length].tile() : villes[Math.floor(a.choix * villes.length)].tile();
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
    if (config.enchainer && !config.pause) setTimeout(() => { location.href = "https://openfront.io/"; }, 4000);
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
  }
  window.__ofia = { arreter: () => { clearInterval(minuterie); horlogeFond && horlogeFond.terminate(); panneau && panneau.remove(); }, testerLiaison, lancerSolo, etat: () => ({ P, config }) };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", demarrer); else demarrer();
})();
