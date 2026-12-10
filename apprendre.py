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
import glob
import json
import os
import random
import sqlite3
import subprocess

ICI = os.path.dirname(os.path.abspath(__file__))
BASCULES = {"samOn", "acceptAllies", "askAllies", "allyLeader", "targetWeakest", "nukeLeader", "samSiBombes"}
FIXES = {"spawnYMin", "spawnYMax"}           # bande de latitude : hors apprentissage pour l'instant
SUIVANT = {"Easy": "Medium", "Medium": "Hard", "Hard": "Impossible"}


def sh(*cmd):
    return subprocess.run(cmd, cwd=ICI, capture_output=True, text=True, check=True).stdout.strip()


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

    if not o.essai and lots_en_cours():
        print("Des lots tournent encore : on attend le prochain passage.")
        return
    c = sqlite3.connect(os.path.join(o.donnees, "memoire.db"))
    if not o.essai and reparer_imports(c, o.essai):
        print("Imports en reprise : la génération suivante attendra qu'ils soient faits.")
        return
    reg_graines = [r[0] for r in c.execute("SELECT graine FROM departs_reserves WHERE groupe='regression' ORDER BY graine")]
    ined_graines = [r[0] for r in c.execute("SELECT graine FROM departs_reserves WHERE groupe='inedit' ORDER BY graine")][:50]
    reg = registre()["r"]
    b = bilan(c, o.diff, "regression")
    complets = {v: s for v, s in b.items() if s["n"] >= 45 and charger(v)}
    if not complets:
        print("Pas encore de version mesurée sur les 50 départs.")
        return
    classement = sorted(complets.items(), key=lambda kv: (-kv[1]["v"] / kv[1]["n"], kv[1]["tick"]))
    champ, sc = classement[0]
    deuxieme = classement[1][0] if len(classement) > 1 else None
    ref = complets.get("v0", {"v": 0, "n": 50})
    journal = [f"\n## {datetime.datetime.now(datetime.timezone.utc):%Y-%m-%d %H:%M} UTC · {o.diff}",
               "Classement (victoires confirmées / départs) : " + ", ".join(f"{v} {s['v']}/{s['n']}" for v, s in classement[:8])]

    lancer = []
    # confirmation du champion sur des départs jamais vus (évite d'apprendre par cœur les 50 départs)
    bi = bilan(c, o.diff, "inedit")
    if champ != "v0" and sc["v"] - ref["v"] >= 5 and bi.get(champ, {"n": 0})["n"] < 45:
        lancer.append((ined_graines, o.diff, champ, "confirmation", "inedit"))
        if bi.get("v0", {"n": 0})["n"] < 45:
            lancer.append((ined_graines, o.diff, "v0", "confirmation", "inedit"))
        journal.append(f"Champion {champ} ({sc['v']}/{sc['n']} contre {ref['v']}/{ref['n']} pour v0) : confirmation sur 50 départs inédits.")
    # niveau suivant si le champion domine le niveau actuel
    nxt = SUIVANT.get(o.diff)
    if nxt and sc["v"] / sc["n"] >= 0.7 and bilan(c, nxt, "regression").get(champ, {"n": 0})["n"] < 45:
        lancer.append((reg_graines, nxt, champ, "essai-e3", "regression"))
        journal.append(f"{champ} gagne {sc['v']}/{sc['n']} en {o.diff} : test en {nxt}.")

    # nouvelle génération
    gens = [int(os.path.basename(f)[1:4]) for f in glob.glob(os.path.join(ICI, "versions", "g[0-9][0-9][0-9]*.json"))]
    gen = max(gens, default=0) + 1
    rng = random.Random(f"generation-{gen}-{champ}")
    parent, autre = charger(champ), charger(deuxieme) if deuxieme else None
    for i in range(o.enfants):
        nom = f"g{gen:03d}{'abcdefghij'[i]}"
        croise = autre is not None and i % 2 == 1
        p, chang, mem = muter(rng, parent, autre if croise else None, reg)
        desc = f"Génération {gen} : {champ}" + (f" × {deuxieme}" if croise else "") + " + mutation de " + ", ".join(sorted(chang))
        if not o.essai:
            json.dump({"nom": nom, "figee": True, "parent": champ, "croise_avec": deuxieme if croise else None,
                       "cree": datetime.datetime.now(datetime.timezone.utc).isoformat(), "description": desc,
                       "changements": chang, "params": p, "memoire": mem},
                      open(os.path.join(ICI, "versions", nom + ".json"), "w", encoding="utf8"), ensure_ascii=False, indent=1)
        lancer.append((reg_graines, o.diff, nom, "apprentissage", "regression"))
        journal.append(f"- {nom} : {desc}")
    if not o.essai:
      json.dump({"diff": o.diff, "champion": champ, **sc, "reference_v0": ref, "maj": datetime.datetime.now(datetime.timezone.utc).isoformat()},
              open(os.path.join(ICI, "champion.json"), "w", encoding="utf8"), ensure_ascii=False, indent=1)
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
    sh("git", "add", "versions", "apprentissage.md", "champion.json")
    sh("git", "commit", "-q", "-m", f"Apprentissage : génération {gen} (champion {champ} {sc['v']}/{sc['n']})")
    sh("git", "push", "-q", "origin", "HEAD:main")
    for x in lancer:
        dispatch(*x, essai=False)
    s = os.environ.get("GITHUB_STEP_SUMMARY")
    if s:
        open(s, "a", encoding="utf8").write(texte.replace("\n- ", "\n* ") + "\n")


if __name__ == "__main__":
    main()
