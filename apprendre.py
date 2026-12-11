"""Boucle d'apprentissage autonome (GitHub Actions, toutes les 20 minutes) — étape 3.

À chaque passage :
  1. si des lots de parties tournent encore : ne rien faire ;
  2. classer les versions sur les MÊMES 50 départs de régression (niveau visé, Moyen par défaut),
     uniquement d'après les victoires officielles annoncées par le moteur ;
  3. créer une nouvelle génération de variantes à partir de la meilleure (mutations + croisements reproductibles),
     les publier (versions/gNNNx.json) et lancer leurs 50 parties chacune ;
  4. confirmer le champion sur 50 départs jamais vus avant de le déclarer meilleur, puis tester le niveau suivant.
Rien n'est supprimé ; chaque génération est écrite dans apprentissage.md.

    python apprendre.py --donnees donnees [--diff Medium] [--enfants 5] [--essai]   (--essai : n'écrit et ne lance rien)
"""
import argparse
import datetime
import collections
import glob
import gzip
import json
import os
import random
import sqlite3
import time
import subprocess

ICI = os.path.dirname(os.path.abspath(__file__))
BASCULES = {"samOn", "acceptAllies", "askAllies", "allyLeader", "targetWeakest", "nukeLeader", "samSiBombes"}
FIXES = {"spawnYMin", "spawnYMax"}           # bande de latitude : hors apprentissage pour l'instant
SUIVANT = {"Easy": "Medium", "Medium": "Hard", "Hard": "Impossible"}


def sh(*cmd):
    return subprocess.run(cmd, cwd=ICI, capture_output=True, text=True, check=True).stdout.strip()


MOTEUR_COMMIT = "3f8378b25f8e7960e731496b0f7efeb4b2b14ef6"   # même build que lot.yml


def garde_fou(noms, essai=False):
    """Avant de lancer ~650 parties : chaque version joue 1500 ticks dans le vrai moteur.
    → {version: None si elle marche, sinon le message d'erreur}."""
    import tempfile
    rep_m = os.path.join(tempfile.gettempdir(), "moteur-garde-fou")
    if not os.path.exists(os.path.join(rep_m, "node_modules")):
        os.makedirs(rep_m, exist_ok=True)
        g = lambda *a: subprocess.run(["git", "-C", rep_m, *a], capture_output=True, text=True, timeout=600, check=True)
        if not os.path.exists(os.path.join(rep_m, ".git")):
            g("init", "-q"); g("remote", "add", "origin", "https://github.com/openfrontio/OpenFrontIO.git")
        g("fetch", "-q", "--depth=1", "origin", MOTEUR_COMMIT); g("checkout", "-q", "FETCH_HEAD")
        subprocess.run(["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"], cwd=rep_m, capture_output=True, text=True, timeout=900, check=True)
    import shutil
    os.makedirs(os.path.join(rep_m, "tests", "sim", "ofia"), exist_ok=True)
    shutil.copy(os.path.join(ICI, "sim", "Partie.ts"), os.path.join(rep_m, "tests", "sim", "ofia", "Partie.ts"))
    sysd = os.path.join(rep_m, "ofia")
    shutil.rmtree(sysd, ignore_errors=True)
    shutil.copytree(os.path.join(ICI, "cerveau"), os.path.join(sysd, "cerveau"))
    shutil.copytree(os.path.join(ICI, "versions"), os.path.join(sysd, "versions"))
    env = dict(os.environ, OFIA_SYSTEME=sysd)
    res = {}
    for i0 in range(0, len(noms), 3):                    # 3 à la fois (16 Go de mémoire sur la machine GitHub)
        res.update(_garde_paquet(noms[i0:i0 + 3], rep_m, env))
    return res


def _garde_paquet(noms, rep_m, env):
    procs = {}
    for v in noms:
        sortie = os.path.join(rep_m, f"garde-{v}.json")
        procs[v] = (subprocess.Popen(["node", "--max-old-space-size=3000", "--import", "tsx", "tests/sim/ofia/Partie.ts", "--graine", "garde-fou",
                                      "--diff", "Medium", "--version", v, "--limite-ticks", "1500", "--stagnation", "0", "--role", "garde-fou",
                                      "--sortie", sortie], cwd=rep_m, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True), sortie)
    res = {}
    for v, (p, sortie) in procs.items():
        try:
            _, err = p.communicate(timeout=900)
        except subprocess.TimeoutExpired:
            p.kill(); res[v] = "trop long (plus de 15 min pour 1500 ticks)"; continue
        try:
            r = json.load(open(sortie, encoding="utf8"))
            e = (r["partie"].get("detail_fin") or {}).get("erreur")
            res[v] = e[:300] if e else (None if len(r.get("decisions", [])) > 5 else "le cerveau n'a presque rien décidé")
        except (OSError, ValueError, KeyError):
            res[v] = ((err or "").strip().splitlines() or ["échec sans message"])[-1][:300]
    return res


def registre():
    js = "const C=require('./cerveau/cerveau.js');console.log(JSON.stringify({r:C.REGISTRE,d:C.PARAMS_DEFAUT}))"
    return json.loads(sh("node", "-e", js))


def lots_en_cours():
    n = 0
    for wf in ("lot.yml", "importer.yml"):
        for st in ("in_progress", "queued", "waiting", "pending"):
            n += len(json.loads(sh("gh", "run", "list", "--workflow", wf, "--status", st, "--json", "databaseId", "-L", "100")))
    return n


def reparer_imports(c, essai):
    """Lots joués dont l'import a échoué : relance leur import avec le code actuel (artefacts gardés 14 jours). Renvoie le nombre relancé."""
    deja = {r[0] for r in c.execute("SELECT DISTINCT source FROM parties WHERE source LIKE 'github:%'")}
    runs = json.loads(sh("gh", "run", "list", "--workflow", "lot.yml", "--status", "completed", "-L", "60", "--json", "databaseId,conclusion,createdAt"))
    reprises = " ".join(x["displayTitle"] for x in json.loads(sh("gh", "run", "list", "--workflow", "importer.yml", "-L", "200", "--json", "displayTitle")))
    limite = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=13)).isoformat()
    n = 0
    for r in runs:
        rid = str(r["databaseId"])
        # déjà importé, déjà tenté une fois, ou artefacts expirés : on ne réessaie pas (pas de boucle infinie)
        if f"github:{rid}" in deja or r["conclusion"] == "cancelled" or rid in reprises or r["createdAt"] < limite:
            continue
        print(f"Import manquant pour le lot {rid} : reprise.")
        if not essai:
            sh("gh", "workflow", "run", "importer.yml", "-f", "run_id=" + rid)
        n += 1
    return n


def bilan(c, diff, jeu):
    """{version: {n, v, tick_median}} sur un jeu de départs (une partie par départ : la plus récente)."""
    rows = c.execute("""SELECT version_cerveau, graine, issue, ticks FROM parties
                        WHERE env='simulateur' AND difficulte=? AND jeu_eval=? AND role IN ('essai-e3','base-e3','apprentissage','confirmation')
                          AND issue IN ('victoire_confirmee','defaite_confirmee','interrompue','erreur_technique')
                        ORDER BY fin""", (diff, jeu)).fetchall()
    par = {}
    for vc, g, issue, ticks in rows:
        par.setdefault(vc.split("/")[0], {})[g] = (issue, ticks or 0)
    out = {}
    for v, d in par.items():
        t = sorted(tk for i, tk in d.values() if i == "victoire_confirmee")
        out[v] = {"n": len(d), "v": len(t), "tick": t[len(t) // 2] if t else 10 ** 9}
    return out


def charger(nom):
    f = os.path.join(ICI, "versions", nom + ".json")
    return json.load(open(f, encoding="utf8")) if os.path.exists(f) else None


def muter(rng, parent, autre, reg):
    p = dict(parent["params"])
    if autre:                                            # croisement avec la 2e meilleure
        for k, v in autre["params"].items():
            if k in p and p[k] != v and rng.random() < 0.5:
                p[k] = v
    # pas de mutation inutile : les réglages SAM / superposition ne comptent que si l'action est activée
    inactifs = set()
    if p.get("samOn", 0) < 0.5: inactifs |= {"samParVille", "samMinVilles", "samSiBombes"}
    if p.get("upgPart", 0) <= 0: inactifs |= {"upgVille", "upgUsine", "upgPort", "upgSilo"}
    if p.get("samOn", 0) < 0.5 and p.get("upgPart", 0) <= 0: inactifs.add("upgSam")
    if p.get("coeurOn", 0) < 0.5: inactifs |= {"coeurVilles", "coeurSam", "coeurSamNiveaux", "coeurSamNivMin"}
    if p.get("guerreOn", 0) < 0.5: inactifs |= {"guerreNavires", "guerreMinCommerce", "guerreEvery"}
    if p.get("riposteOn", 0) < 0.5 and p.get("frappeOn", 0) < 0.5: inactifs |= {"riposteGarde"}
    if p.get("riposteOn", 0) < 0.5: inactifs |= {"riposteDelai", "riposteDuree"}
    if p.get("epargneOn", 0) < 0.5: inactifs |= {"siloVilles"}
    if p.get("menaceOn", 0) < 0.5: inactifs |= {"menacePoids"}
    if p.get("modeOn", 0) < 0.5:
        inactifs |= {"coalAtk", "coalPression", "leaderCible", "survPression", "chuteSeuil", "chuteFenetre", "assautPart", "modeMin", "paixAttaquants"}
        if not ((parent.get("memoire") or {}).get("modes")):
            inactifs.add("modeOn")
    cles = [k for k in reg if k not in FIXES and k not in inactifs]
    chang = {}
    for k in rng.sample(cles, rng.randint(2, 4)):
        r = reg[k]
        if k in BASCULES:
            nv = 1 - round(p.get(k, r["def"]))
        else:
            nv = p.get(k, r["def"]) + rng.gauss(0, 0.2 * (r["max"] - r["min"]))
            nv = max(r["min"], min(r["max"], nv))
            nv = round(nv) if r["max"] - r["min"] > 20 else round(nv, 3)
        p[k] = nv
        chang[k] = nv
    for k, v in p.items():
        if autre and v != parent["params"].get(k) and k not in chang:
            chang[k] = v
    # modes de stratégie (mémoire de la version) : croisement + mutation d'un réglage dans un mode
    memoire = json.loads(json.dumps(parent.get("memoire") or {}))
    modes = memoire.get("modes") or {}
    if autre and (autre.get("memoire") or {}).get("modes"):
        for nom_mode, d in autre["memoire"]["modes"].items():
            if rng.random() < 0.5:
                modes[nom_mode] = dict(d); chang["modes." + nom_mode] = "croisé"
    if p.get("modeOn", 0) >= 0.5 and modes:
        for _ in range(rng.randint(1, 2)):
            nom_mode = rng.choice(sorted(modes))
            k = rng.choice([x for x in reg if x not in FIXES and x != "modeOn"])
            r = reg[k]
            base = modes[nom_mode].get(k, p.get(k, r["def"]))
            if k in BASCULES:
                nv = 1 - round(base)
            else:
                nv = max(r["min"], min(r["max"], base + rng.gauss(0, 0.2 * (r["max"] - r["min"]))))
                nv = round(nv) if r["max"] - r["min"] > 20 else round(nv, 3)
            modes[nom_mode][k] = nv
            chang[f"modes.{nom_mode}.{k}"] = nv
        memoire["modes"] = modes
    return p, chang, (memoire or None)


# ------------------------------------------------------------------ choix du mode appris sur les parties
# Pour chaque échantillon (situation, mode) noté par le cerveau (suivi_mode / changement_mode) :
#   valeur = 0,6 × (la part de carte a-t-elle monté 1500 ticks plus tard : 1 / 0,5 / 0) + 0,4 × (partie gagnée)
# Les statistiques s'accumulent d'un lot à l'autre (modes_stats.json) ; chaque lot n'est lu qu'une fois.
def stats_modes(c, donnees):
    f = os.path.join(ICI, "modes_stats.json")
    st = json.load(open(f, encoding="utf8")) if os.path.exists(f) else {"lots": [], "stats": {}}
    gagne = {r[0]: r[1] == "victoire_confirmee" for r in c.execute("SELECT id, issue FROM parties WHERE issue IN ('victoire_confirmee','defaite_confirmee')")}
    for g in sorted(glob.glob(os.path.join(donnees, "decisions", "*.jsonl.gz"))):
        nom = os.path.basename(g)
        if nom in st["lots"]:
            continue
        parties = {}
        for l in gzip.open(g, "rt", encoding="utf8"):
            d = json.loads(l)
            parties.setdefault(d["partie_id"], []).append(d)
        for pid, ds in parties.items():
            if pid not in gagne:
                continue
            ds.sort(key=lambda d: d["tick"])
            serie = []
            for d in ds:
                try: serie.append((d["tick"], json.loads(d["etat"])["part"] if isinstance(d["etat"], str) else d["etat"]["part"]))
                except (TypeError, KeyError, ValueError): pass
            for d in ds:
                if d["action"] not in ("suivi_mode", "changement_mode"):
                    continue
                o = json.loads(d["options"]) if isinstance(d["options"], str) else (d["options"] or {})
                if not o.get("sig") or not o.get("mode"):
                    continue
                p0 = next((x for t, x in reversed(serie) if t <= d["tick"]), None)
                p1 = next((x for t, x in serie if t >= d["tick"] + 1500), None)
                if p0 is None or p1 is None:
                    continue
                v = 0.6 * (1 if p1 - p0 > 0.002 else 0 if p1 - p0 < -0.002 else 0.5) + 0.4 * (1 if gagne[pid] else 0)
                n, s_ = st["stats"].setdefault(o["sig"], {}).get(o["mode"], [0, 0])
                st["stats"][o["sig"]][o["mode"]] = [n + 1, round(s_ + v, 3)]
        st["lots"].append(nom)
    json.dump(st, open(f, "w", encoding="utf8"), ensure_ascii=False, indent=0)
    return st["stats"]


def zones_depart(c, diff, min_n=8):
    """Taux de victoire par zone de départ (cases de 400×400), toutes versions confondues, lissé ; écart à la moyenne."""
    rows = c.execute("""SELECT spawn_x, spawn_y, issue FROM parties WHERE env IN ('simulateur','navigateur') AND difficulte=? AND spawn_x IS NOT NULL
                        AND issue IN ('victoire_confirmee','defaite_confirmee','interrompue')""", (diff,)).fetchall()
    if not rows:
        return {}
    moy = sum(1 for r in rows if r[2] == "victoire_confirmee") / len(rows)
    z = {}
    for x, y, i in rows:
        k = f"{int(x) // 400}:{int(y) // 400}"
        n, v = z.get(k, (0, 0)); z[k] = (n + 1, v + (i == "victoire_confirmee"))
    return {k: round((v + 2 * moy) / (n + 2) - moy, 3) for k, (n, v) in z.items() if n >= min_n}


def taux_apparies(c, diff):
    """{version: écart de taux de victoire avec la championne testée sur les mêmes départs frais}.
    Sans départs frais encore, on retombe sur les départs habituels (taux bruts)."""
    out = {}
    jeux = [r[0] for r in c.execute("SELECT DISTINCT jeu_eval FROM parties WHERE jeu_eval LIKE 'frais-%' AND difficulte=?", (diff,))]
    hist = {}
    try:
        hist = json.load(open(os.path.join(ICI, "champion.json"), encoding="utf8")).get("historique", {})
    except (OSError, ValueError):
        pass
    for j in jeux:
        b = bilan(c, diff, j); ref = hist.get(j)
        if ref not in b or b[ref]["n"] < 40:
            continue
        r0 = b[ref]["v"] / b[ref]["n"]
        for v, s_ in b.items():
            if v != ref and s_["n"] >= 40 and charger(v):
                out.setdefault(v, []).append(s_["v"] / s_["n"] - r0)
    if out:
        return {v: sum(l) / len(l) for v, l in out.items()}
    return {v: s_["v"] / s_["n"] for v, s_ in bilan(c, diff, "regression").items() if s_["n"] >= 45 and charger(v)}


def directions(complets, champ_p, reg):
    """Recherche guidée : pour chaque réglage, taux de victoire moyen des versions testées au-dessus / en dessous
    de la valeur de la championne. Renvoie [(écart, réglage, sens)] trié par force de l'indice."""
    taux = complets
    params = {v: (charger(v) or {}).get("params", {}) for v in complets}
    out = []
    for k, r in reg.items():
        if k in FIXES:
            continue
        c0 = champ_p.get(k, r["def"]); eps = 0.02 * (r["max"] - r["min"])
        hi = [taux[v] for v in complets if params[v].get(k, r["def"]) > c0 + eps]
        lo = [taux[v] for v in complets if params[v].get(k, r["def"]) < c0 - eps]
        egal = [taux[v] for v in complets if abs(params[v].get(k, r["def"]) - c0) <= eps]
        if len(hi) >= 2 and len(egal) >= 2:
            out.append((sum(hi) / len(hi) - sum(egal) / len(egal), k, +1))
        if len(lo) >= 2 and len(egal) >= 2:
            out.append((sum(lo) / len(lo) - sum(egal) / len(egal), k, -1))
    return sorted([o for o in out if o[0] > 0.02], reverse=True)


def guider(p, dirs, reg, n=3):
    p, chang, vus = dict(p), {}, set()
    for ecart, k, sens in dirs:
        if k in vus or len(chang) >= n:
            continue
        vus.add(k); r = reg[k]
        if k in BASCULES:
            nv = 1 if sens > 0 else 0
        else:
            nv = max(r["min"], min(r["max"], p.get(k, r["def"]) + sens * 0.15 * (r["max"] - r["min"])))
            nv = round(nv) if r["max"] - r["min"] > 20 else round(nv, 3)
        if nv != p.get(k):
            p[k] = nv; chang[k] = nv
    return p, chang


def profil_humain(c, donnees):
    """Ce que fait l'utilisateur dans ses parties assistées gagnées : nombre moyen de chaque action par partie."""
    gagnees = {r[0] for r in c.execute("SELECT id FROM parties WHERE env='navigateur' AND role='assistee' AND issue='victoire_confirmee'")}
    if not gagnees:
        return 0, {}
    n = collections.Counter()
    for g in glob.glob(os.path.join(donnees, "decisions", "*.jsonl.gz")):
        for l in gzip.open(g, "rt", encoding="utf8"):
            d = json.loads(l)
            if d.get("mode") == "humain" and d["partie_id"] in gagnees:
                n[d["action"].replace("humain:", "")] += 1
    return len(gagnees), {k: v / len(gagnees) for k, v in n.items()}


def imiter(p, profil):
    """Rapproche les réglages du style gagnant de l'utilisateur (navires de guerre, débarquements, attaques)."""
    p, chang = dict(p), {}
    nav = profil.get("construire_Warship", 0)
    if nav >= 5:
        chang.update(guerreOn=1, guerreNavires=min(10, max(2, round(nav / 4))), guerreMinCommerce=1)
    deb = profil.get("debarquement", 0)
    if deb >= 10:
        chang.update(boatEvery=max(40, round(p.get("boatEvery", 100) * 0.7)), boatFrac=min(0.5, round(p.get("boatFrac", 0.2) * 1.3, 3)))
    att = profil.get("attaque_nation", 0)
    if att >= 10:
        chang.update(trigger=max(0.35, round(p.get("trigger", 0.55) - 0.05, 3)))
    p.update(chang)
    return p, chang


def table_apprise(stats, min_n=30, min_mode=10, marge=0.03):
    """Pour chaque situation assez vue : le mode qui a le mieux réussi, s'il dépasse nettement les autres."""
    t = {}
    for sig, modes in stats.items():
        if sum(n for n, _ in modes.values()) < min_n:
            continue
        moy = {m: s / n for m, (n, s) in modes.items() if n >= min_mode}
        if len(moy) < 2:
            continue
        best = max(moy, key=moy.get)
        if moy[best] >= max(v for m, v in moy.items() if m != best) + marge:
            t[sig] = best
    return t


def dispatch(graines, diff, version, role, jeu, essai):
    args = ["gh", "workflow", "run", "lot.yml", "-f", "graines=" + ",".join(graines), "-f", "diff=" + diff, "-f", "version=" + version,
            "-f", "role=" + role, "-f", "jeu=" + jeu, "-f", "limite_ticks=110000", "-f", "stagnation=0", "-f", "par_machine=4"]
    print(("[essai] " if essai else "") + f"lancé : {version} · {diff} · {jeu} · {len(graines)} parties")
    if not essai:
        sh(*args)


def main():
    a = argparse.ArgumentParser()
    a.add_argument("--donnees", default="donnees")
    a.add_argument("--diff", default="Medium")
    a.add_argument("--enfants", type=int, default=5)
    a.add_argument("--essai", action="store_true")
    o = a.parse_args()
    # niveau validé dans le vrai jeu (5 victoires d'affilée du bot seul) : le serveur du PC écrit le niveau suivant ici
    f_niv = os.path.join(ICI, "niveau.txt")
    if os.path.exists(f_niv):
        niv = open(f_niv, encoding="utf8").read().strip()
        NIV = ["Easy", "Medium", "Hard", "Impossible"]
        if niv in NIV and NIV.index(niv) > NIV.index(o.diff if o.diff in NIV else "Easy"):
            o.diff = niv          # on ne redescend jamais de niveau

    if not o.essai and lots_en_cours():
        print("Des lots tournent encore : on attend le prochain passage.")
        return
    c = sqlite3.connect(os.path.join(o.donnees, "memoire.db"))
    if not o.essai and reparer_imports(c, o.essai):
        print("Imports en reprise : la génération suivante attendra qu'ils soient faits.")
        return
    reg_graines = [r[0] for r in c.execute("SELECT graine FROM departs_reserves WHERE groupe='regression' ORDER BY graine")]
    ined_graines = [r[0] for r in c.execute("SELECT graine FROM departs_reserves WHERE groupe='inedit' ORDER BY graine")][:50]
    # versions mises de côté pour laisser passer les prioritaires : relancées dès que GitHub est libre
    f_rel = os.path.join(ICI, "a_relancer.txt")
    if os.path.exists(f_rel):
        noms = [l.strip() for l in open(f_rel, encoding="utf8") if l.strip()]
        faits = bilan(c, o.diff, "regression")
        for v in noms:
            if charger(v) and faits.get(v, {"n": 0})["n"] < 45:
                dispatch(reg_graines, o.diff, v, "essai-e3", "regression", o.essai)
        if not o.essai:
            sh("git", "rm", "-q", "a_relancer.txt")
            sh("git", "commit", "-q", "-m", "Relance des versions mises de côté : " + ", ".join(noms))
            sh("git", "push", "-q", "origin", "HEAD:main")
        return
    reg = registre()["r"]
    # interrupteurs (0/1) : basculés, jamais mis à une valeur intermédiaire
    BASCULES.update(k for k, r in reg.items() if r["min"] == 0 and r["max"] == 1 and (k.endswith("On") or k.endswith("Off") or str(r.get("aide", "")).startswith("1 =")))
    # ---- sélection sur départs FRAIS : chaque génération est jouée, championne comprise, sur 50 départs jamais vus.
    # La championne ne change que si une variante la bat sur ces mêmes départs (pas de « par cœur » des 50 mêmes départs).
    f_ch = os.path.join(ICI, "champion.json")
    etat = json.load(open(f_ch, encoding="utf8")) if os.path.exists(f_ch) else {}
    journal = [f"\n## {datetime.datetime.now(datetime.timezone.utc):%Y-%m-%d %H:%M} UTC · {o.diff}"]
    lancer = []
    MARGE = 3                                             # victoires d'avance exigées sur les mêmes 50 départs
    if etat.get("jeu_en_cours") and etat.get("diff", o.diff) == o.diff:
        jeu = etat["jeu_en_cours"]; b = bilan(c, o.diff, jeu)
        champ = etat["champion"]
        mesurees = {v: s_ for v, s_ in b.items() if v in etat.get("testees", []) and s_["n"] >= 40}
        if champ not in mesurees:
            print(f"{jeu} : la championne {champ} n'est pas encore mesurée ; on attend.")
            return
        sc = mesurees[champ]
        classement = sorted(mesurees.items(), key=lambda kv: (-kv[1]["v"] / kv[1]["n"], kv[1]["tick"]))
        journal.append(f"Départs frais {jeu} : " + ", ".join(f"{v} {s_['v']}/{s_['n']}" for v, s_ in classement))
        meilleur, sm = classement[0]
        deuxieme = next((v for v, _ in classement if v != champ), None)
        if meilleur != champ and sm["v"] * sc["n"] - sc["v"] * sm["n"] >= MARGE * sc["n"]:
            journal.append(f"Nouvelle championne : {meilleur} ({sm['v']}/{sm['n']}) bat {champ} ({sc['v']}/{sc['n']}) sur les mêmes départs.")
            deuxieme = next((v for v, _ in classement if v != meilleur), None)
            champ, sc = meilleur, sm
        else:
            journal.append(f"{champ} reste championne ({sc['v']}/{sc['n']}) : aucune variante ne la bat d'au moins {MARGE} victoires.")
    elif etat.get("champion") and etat.get("diff") and etat["diff"] != o.diff:
        # changement de niveau : la championne repart sur des départs frais au nouveau niveau, avec ses variantes
        champ = etat["champion"]; sc = {"v": 0, "n": 0, "tick": 10 ** 9}; deuxieme = None; classement = [(champ, sc)]
        journal.append(f"Changement de niveau : {etat['diff']} → {o.diff}. {champ} repart sur 50 départs frais en {o.diff}.")
    else:
        # amorçage : les meilleures versions connues (mesurées sur les 50 départs habituels) passent sur des départs frais
        b = bilan(c, o.diff, "regression")
        complets_r = {v: s_ for v, s_ in b.items() if s_["n"] >= 45 and charger(v)}
        if not complets_r:
            print("Pas encore de version mesurée.")
            return
        cl = sorted(complets_r.items(), key=lambda kv: (-kv[1]["v"] / kv[1]["n"], kv[1]["tick"]))
        champ, sc = cl[0]; deuxieme = cl[1][0] if len(cl) > 1 else None; classement = cl
        journal.append("Passage aux départs frais. Anciennes mesures (départs habituels, optimistes) : " + ", ".join(f"{v} {s_['v']}/{s_['n']}" for v, s_ in cl[:6]))
        for v, _ in cl[1:4]:
            lancer.append(("frais", v, "apprentissage"))
        if champ != "v0":
            lancer.append(("frais", "v0", "apprentissage"))
    # bilan cumulé de la championne sur tous les départs frais (sa vraie force)
    cumul = {"v": 0, "n": 0}
    for (jeu_,) in c.execute("SELECT DISTINCT jeu_eval FROM parties WHERE jeu_eval LIKE 'frais-%' AND difficulte=?", (o.diff,)):
        s_ = bilan(c, o.diff, jeu_).get(champ)
        if s_: cumul["v"] += s_["v"]; cumul["n"] += s_["n"]
    if cumul["n"]:
        journal.append(f"Force réelle de {champ} : {cumul['v']}/{cumul['n']} victoires sur départs frais ({cumul['v'] / cumul['n']:.0%}).")
    lancer.insert(0, ("frais", champ, "apprentissage"))
    # versions proposées à la main (candidats.txt) : jouées dans cette génération, sur les mêmes départs frais
    f_cand = os.path.join(ICI, "candidats.txt")
    candidats = [l.strip() for l in open(f_cand, encoding="utf8") if l.strip()] if os.path.exists(f_cand) else []
    candidats = [v for v in candidats if charger(v) and v != champ]
    for v in candidats:
        lancer.append(("frais", v, "apprentissage"))
    if candidats:
        journal.append("Candidates ajoutées à la main : " + ", ".join(candidats))
    # niveau suivant si la championne domine vraiment (≥ 70 % sur au moins 100 départs frais)
    nxt = SUIVANT.get(o.diff)
    if nxt and cumul["n"] >= 100 and cumul["v"] / cumul["n"] >= 0.7 and bilan(c, nxt, "regression").get(champ, {"n": 0})["n"] < 45:
        lancer.append((reg_graines, nxt, champ, "essai-e3", "regression"))
        journal.append(f"{champ} gagne {cumul['v'] / cumul['n']:.0%} en {o.diff} : test en {nxt}.")
    # réglages : effet mesuré à départs égaux (écart avec la championne du même jeu de départs)
    complets = taux_apparies(c, o.diff)

    # nouvelle génération
    gens = [int(os.path.basename(f)[1:4]) for f in glob.glob(os.path.join(ICI, "versions", "g[0-9][0-9][0-9]*.json"))]
    gen = max(gens, default=0) + 1
    rng = random.Random(f"generation-{gen}-{champ}")
    parent, autre = charger(champ), charger(deuxieme) if deuxieme else None
    # meilleure version qui change de stratégie : on lui apprend quel mode choisir selon la situation
    stats = stats_modes(c, o.donnees)
    classement = [(champ, sc)] + [x for x in classement if x[0] != champ]
    a_modes = [v for v, s in classement if (charger(v)["params"].get("modeOn", 0) >= 0.5)]
    table = table_apprise(stats)
    journal.append(f"Choix du mode : {len(stats)} situations observées, {len(table)} avec un mode nettement meilleur" +
                   (" (" + ", ".join(f"{k}→{v}" for k, v in list(table.items())[:6]) + ")" if table else ""))
    dirs = directions(complets, parent["params"], reg)
    if dirs:
        journal.append("Recherche guidée (réglage → sens, gain moyen observé) : " + ", ".join(f"{k} {'↑' if s_ > 0 else '↓'} {e:+.0%}" for e, k, s_ in dirs[:6]))
    # parties jouées par l'utilisateur dans son navigateur (vrai jeu) : bilan par version
    nav = c.execute("""SELECT substr(version_cerveau,1,instr(version_cerveau,'/')-1), role, SUM(issue='victoire_confirmee'), COUNT(*)
                       FROM parties WHERE env='navigateur' AND difficulte=? AND issue IN ('victoire_confirmee','defaite_confirmee')
                       GROUP BY 1, 2 ORDER BY MAX(debut) DESC""", (o.diff,)).fetchall()
    if nav:
        journal.append("Navigateur (vrai jeu) : " + ", ".join(f"{v} {'assistée' if r == 'assistee' else 'seule'} {w}/{n}" for v, r, w, n in nav[:6]))
    nb_h, profil = profil_humain(c, o.donnees)
    if profil:
        journal.append(f"Style de l'utilisateur ({nb_h} partie(s) assistée(s) gagnée(s)) : " + ", ".join(f"{k} {v:.0f}" for k, v in sorted(profil.items(), key=lambda kv: -kv[1])[:6]))
    # réseau appris : P(victoire | situation, mode) ; remplace la table des modes dès qu'il prédit mieux que le hasard
    R = None
    try:
        import reseau
        R, txt_r, info_r = reseau.apprendre(o.donnees, o.diff)
        journal.append("Réseau appris : " + txt_r)
        if not o.essai:
            json.dump(info_r, open(os.path.join(ICI, "reseau_info.json"), "w", encoding="utf8"), ensure_ascii=False, indent=1)
    except Exception as e:                               # numpy absent, données illisibles... : la génération continue sans réseau
        journal.append(f"Réseau appris : indisponible ({e.__class__.__name__}: {e})")
    # Optuna : deux variantes proposées à partir de toutes les versions déjà mesurées (remplacent mutation simple et recherche guidée)
    props = []
    try:
        import optimiseur
        props, txt_o = optimiseur.proposer(c, o.diff, parent["params"], reg, BASCULES, FIXES, bilan, charger,
                                           etat.get("historique", {}), n=2, graine=gen)
        journal.append("Optuna : " + txt_o)
    except Exception as e:
        journal.append(f"Optuna : indisponible ({e.__class__.__name__}: {e})")
    zones = zones_depart(c, o.diff)
    if zones:
        pires = sorted(zones.items(), key=lambda kv: kv[1])[:3]; meilleures = sorted(zones.items(), key=lambda kv: -kv[1])[:3]
        journal.append(f"Zones de départ : {len(zones)} zones mesurées ; meilleures " + ", ".join(f"{k} {v:+.0%}" for k, v in meilleures) +
                       " ; pires " + ", ".join(f"{k} {v:+.0%}" for k, v in pires))
    for i in range(o.enfants):
        nom = f"g{gen:03d}{'abcdefghij'[i]}"
        croise = autre is not None and i % 2 == 1
        if R and a_modes and i >= o.enfants - 2:
            # deux enfants pilotés par le réseau : l'un change de mode dès +3 points de probabilité, l'autre seulement à +8
            base_n = champ if charger(champ)["params"].get("modeOn", 0) >= 0.5 else a_modes[0]
            base = charger(base_n)
            mem = json.loads(json.dumps(base.get("memoire") or {})); mem["reseau"] = R
            marge = 0.03 if i == o.enfants - 2 else 0.08
            p = dict(base["params"]); p["reseauOn"] = 1; p["reseauMarge"] = marge
            chang = {"reseauOn": 1, "reseauMarge": marge}
            desc = f"Génération {gen} : {base_n} + mode choisi par le réseau appris (marge {marge:.0%})"
        elif a_modes and i >= o.enfants - 2:
            # deux enfants issus de la meilleure version à modes : l'un suit la table apprise, l'autre explore d'autres modes
            base = charger(a_modes[0])
            mem = json.loads(json.dumps(base.get("memoire") or {}))
            choix = dict(mem.get("choixModes") or {})
            if i == o.enfants - 2:
                choix.update(table); quoi = f"table apprise ({len(table)} situations)"
            else:
                vues = sorted(stats, key=lambda k: -sum(n for n, _ in stats[k].values()))[:12]
                essais = rng.sample(vues, min(2, len(vues))) if vues else []
                for sig in essais: choix[sig] = rng.choice(["expansion", "consolidation", "survie", "assaut"])
                quoi = "exploration : " + ", ".join(f"{k}→{choix[k]}" for k in essais)
            mem["choixModes"] = choix
            p, chang = dict(base["params"]), {"choixModes": quoi}
            desc = f"Génération {gen} : {a_modes[0]} + choix du mode, {quoi}"
        elif i in (0, 2) and len(props) > (i // 2) and props[i // 2]:
            ch = props[i // 2]
            p = dict(parent["params"]); p.update(ch); chang = dict(ch)
            mem = json.loads(json.dumps(parent.get("memoire") or {}))
            desc = f"Génération {gen} : {champ} + réglages proposés par Optuna : " + ", ".join(f"{k}={v}" for k, v in list(ch.items())[:8]) + ("…" if len(ch) > 8 else "")
        else:
            p, chang, mem = muter(rng, parent, autre if croise else None, reg)
            desc = f"Génération {gen} : {champ}" + (f" × {deuxieme}" if croise else "") + " + mutation de " + ", ".join(sorted(chang))
        # une variante suit la recherche guidée (indices tirés de toutes les versions déjà testées)
        if i == 2 and dirs and not (len(props) > 1 and props[1]):
            p, ch = guider(dict(parent["params"]), dirs, reg)
            if ch:
                chang = ch; mem = json.loads(json.dumps(parent.get("memoire") or {}))
                desc = f"Génération {gen} : {champ} + recherche guidée : " + ", ".join(f"{k}={v}" for k, v in ch.items())
        # une variante imite le style gagnant de l'utilisateur (ses parties assistées gagnées)
        if i == 1 and profil:
            p, ch = imiter(p, profil)
            if ch:
                chang = dict(chang); chang.update(ch); desc += f" + imitation de l'utilisateur ({nb_h} victoire(s) : " + ", ".join(f"{k}={v}" for k, v in ch.items()) + ")"
        # toutes les variantes reçoivent la carte des zones de départ ; la première essaie de l'utiliser si le parent ne le fait pas
        if zones:
            mem = dict(mem or {}); mem["zonesDepart"] = zones
            if i == 0 and p.get("spawnZone", 0) < 0.5:
                p["spawnZone"] = 1; chang = dict(chang); chang["spawnZone"] = 1; desc += " + zones de départ apprises"
        if not o.essai:
            json.dump({"nom": nom, "figee": True, "parent": champ, "croise_avec": deuxieme if croise else None,
                       "cree": datetime.datetime.now(datetime.timezone.utc).isoformat(), "description": desc,
                       "changements": chang, "params": p, "memoire": mem},
                      open(os.path.join(ICI, "versions", nom + ".json"), "w", encoding="utf8"), ensure_ascii=False, indent=1)
        lancer.append(("frais", nom, "apprentissage"))
        journal.append(f"- {nom} : {desc}")
    # ---- garde-fou : la championne et chaque nouvelle version jouent 1500 ticks dans le vrai moteur avant le lancement
    a_verifier = [champ] + ([x[1] for x in lancer if x[0] == "frais" and x[1] != champ] if not o.essai else [])
    try:
        res_g = garde_fou(a_verifier, o.essai)
    except Exception as e:
        res_g = None
        journal.append(f"Garde-fou : moteur indisponible ({e.__class__.__name__}) — génération lancée sans vérification")
    if res_g is not None:
        if res_g.get(champ):
            msg = f"La championne {champ} ne joue plus dans le moteur : {res_g[champ]}"
            print(msg)
            raise SystemExit("garde-fou : " + msg)
        casses = {v: e for v, e in res_g.items() if e}
        for v in casses:
            lancer = [x for x in lancer if not (x[0] == "frais" and x[1] == v)]
            if not o.essai:
                try: os.remove(os.path.join(ICI, "versions", v + ".json"))
                except OSError: pass
        journal.append(f"Garde-fou : {len(res_g) - len(casses)}/{len(res_g)} versions jouent correctement dans le moteur" +
                       ("" if not casses else " ; écartées : " + "; ".join(f"{v} ({e})" for v, e in casses.items())))
    jeu_n = f"frais-{gen:03d}"
    graines_n = [f"f{gen:03d}-{k:02d}" for k in range(1, 51)]
    lancer = [(graines_n, o.diff, x[1], x[2], jeu_n) if x[0] == "frais" else x for x in lancer]
    testees = [x[2] for x in lancer if x[4] == jeu_n]
    # simulations « et si » : 10 départs de la génération rejoués par la championne avec chacun des 4 modes imposés
    # pendant 3000 ticks à partir d'un moment tiré au sort (le reste de la partie est identique, le moteur est déterministe).
    # Elles montrent au réseau ce qu'aurait donné un autre mode dans la même situation ; elles ne comptent pas dans le classement.
    if charger(champ)["params"].get("modeOn", 0) >= 0.5:
        fr = random.Random(f"fourches-{gen}")
        gf = [f"{g}~{mo}@{fr.choice([4000, 8000, 12000, 16000, 20000, 26000])}+3000"
              for g in graines_n[:25] for mo in ("expansion", "consolidation", "survie", "assaut")]
        lancer.append((gf, o.diff, champ, "et-si", ""))
        journal.append(f"Simulations « et si » : {len(gf)} parties de {champ} avec un mode imposé (apprentissage du réseau).")
    journal.append(f"Génération {gen} jouée sur 50 départs frais ({jeu_n}) : " + ", ".join(testees))
    hist = dict(etat.get("historique", {})); hist[jeu_n] = champ
    if not o.essai:
        json.dump({"diff": o.diff, "champion": champ, "mesure": sc, "force_reelle": cumul, "jeu_en_cours": jeu_n, "testees": testees,
                   "historique": hist, "maj": datetime.datetime.now(datetime.timezone.utc).isoformat()},
                  open(f_ch, "w", encoding="utf8"), ensure_ascii=False, indent=1)
    # niveau d'entraînement : dès que la championne gagne ≥ 85 % des parties jamais vues (≥ 100 parties) au simulateur,
    # l'entraînement passe au niveau supérieur sans attendre la validation dans le navigateur (qui suit à son rythme).
    NIV = ["Easy", "Medium", "Hard", "Impossible"]
    if not o.essai and o.diff in NIV[:-1] and cumul.get("n", 0) >= 100 and cumul["v"] / cumul["n"] >= 0.85:
        suivant = NIV[NIV.index(o.diff) + 1]
        open(os.path.join(ICI, "niveau.txt"), "w", encoding="utf8", newline="\n").write(suivant + "\n")
        sh("git", "add", "niveau.txt")
        journal.append(f"🎯 {champ} gagne {cumul['v']}/{cumul['n']} parties jamais vues en {o.diff} : l'entraînement passe en {suivant} à la prochaine génération.")
    # bonnes / mauvaises décisions (IA et joueur), d'après les connaissances de la mémoire commune
    try:
        rows = c.execute("""SELECT contexte_cle, action, succes, n_parties FROM connaissances
                            WHERE n_parties >= 2 AND action NOT LIKE 'ecrire%' ORDER BY confiance_basse DESC""").fetchall()
        if rows:
            journal.append("Décisions les plus sûres : " + "; ".join(f"{a} [{x}] {s:.0%} ({n} parties)" for x, a, s, n in rows[:5]))
            journal.append("Décisions à éviter : " + "; ".join(f"{a} [{x}] {s:.0%} ({n} parties)" for x, a, s, n in sorted(rows, key=lambda r: r[2])[:5]))
    except sqlite3.Error:
        pass
    texte = "\n".join(journal)
    print(texte)
    if o.essai:
        for x in lancer:
            dispatch(*x, essai=True)
        return
    with open(os.path.join(ICI, "apprentissage.md"), "a", encoding="utf8") as f:
        f.write(texte + "\n")
    if os.path.exists(os.path.join(ICI, "candidats.txt")):
        sh("git", "rm", "-q", "candidats.txt")
    sh("git", "add", "versions", "apprentissage.md", "champion.json", "modes_stats.json")
    if os.path.exists(os.path.join(ICI, "reseau_info.json")):
        sh("git", "add", "reseau_info.json")
    sh("git", "commit", "-q", "-m", f"Apprentissage : génération {gen} sur départs frais (championne {champ})")
    for essai_push in range(6):                          # main a pu bouger pendant le passage : on rebase et on réessaie
        if subprocess.run(["git", "push", "-q", "origin", "HEAD:main"], cwd=ICI).returncode == 0:
            break
        time.sleep(10 * (essai_push + 1))
        subprocess.run(["git", "pull", "-q", "--rebase", "origin", "main"], cwd=ICI)
    else:
        raise SystemExit("push impossible : génération non lancée")
    for x in lancer:
        dispatch(*x, essai=False)
    s = os.environ.get("GITHUB_STEP_SUMMARY")
    if s:
        open(s, "a", encoding="utf8").write(texte.replace("\n- ", "\n* ") + "\n")


if __name__ == "__main__":
    main()
