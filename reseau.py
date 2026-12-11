"""Réseau appris : P(victoire | situation, mode de jeu).

Données : les décisions « suivi_mode » (toutes les 300 ticks) qui portent les 30 mesures de la situation (options.x,
calculées par cerveau.caracteristiques) et le mode joué ; étiquette = victoire déclarée par le moteur à la fin.
Parties du simulateur + parties du navigateur jouées par le bot seul. Les simulations « et si » (mode imposé
pendant une fenêtre, options.force) comptent double : ce sont les seules où l'on voit, pour une même situation,
ce qu'auraient donné d'autres modes.

Réseau : 30 mesures normalisées → couche cachée tanh → une sortie sigmoïde par mode. Chaque partie pèse autant
(une longue partie n'écrase pas les autres). Validation sur 20 % des PARTIES (jamais vues à l'entraînement) :
le réseau n'est retenu que s'il prédit mieux que le simple taux de victoire moyen.

    python reseau.py --donnees donnees [--diff Medium] [--sortie reseau.json]
"""
import argparse
import collections
import datetime
import glob
import gzip
import json
import os
import sqlite3

MODES = ["expansion", "consolidation", "survie", "assaut"]
N_CARAC = 30
# même ordre que CARAC dans cerveau.js
CARAC = ["tick", "part", "troupes", "maxRel", "partLeader", "partRel", "rang", "nations", "voisinsN", "voisinsB",
         "fortRel", "faibleRel", "allies", "pression", "attaquants", "envoyees", "chute", "or", "villes", "ports",
         "sams", "silos", "postes", "cotier", "libre", "bombes", "silosEnnemis", "silosAllies", "niveauxVilles", "lancements"]


def charger(donnees, diff=None):
    c = sqlite3.connect(os.path.join(donnees, "memoire.db"))
    q = "SELECT id, issue, env, role FROM parties WHERE issue IN ('victoire_confirmee','defaite_confirmee')"
    args = ()
    if diff:
        q += " AND difficulte=?"; args = (diff,)
    gagne = {}
    for i, issue, env, role in c.execute(q, args):
        if env == "navigateur" and role == "assistee":
            continue                                   # le joueur a aussi joué : l'issue ne dit rien du mode du bot seul
        gagne[i] = 1.0 if issue == "victoire_confirmee" else 0.0
    lignes = []

    def prendre(pid, opt):
        o = json.loads(opt) if isinstance(opt, str) else (opt or {})
        x, mo = o.get("x"), o.get("mode")
        if x and len(x) == N_CARAC and mo in MODES:
            lignes.append((x, MODES.index(mo), gagne[pid], pid, 2.0 if o.get("force") else 1.0))

    for f in sorted(glob.glob(os.path.join(donnees, "decisions", "*.jsonl.gz"))):
        for l in gzip.open(f, "rt", encoding="utf8"):
            if "suivi_mode" not in l or "\\\"x\\\"" not in l and '"x"' not in l:
                continue
            d = json.loads(l)
            if d.get("action") == "suivi_mode" and d.get("partie_id") in gagne:
                prendre(d["partie_id"], d.get("options"))
    try:
        for pid, opt in c.execute("SELECT partie_id, options FROM decisions WHERE action='suivi_mode'"):
            if pid in gagne:
                prendre(pid, opt)
    except sqlite3.Error:
        pass
    return lignes


def entrainer(lignes, cachee=24, epoques=600, l2=1e-4, graine=0):
    import numpy as np
    rng = np.random.default_rng(graine)
    X = np.array([l[0] for l in lignes], float); M = np.array([l[1] for l in lignes]); Y = np.array([l[2] for l in lignes])
    G = [l[3] for l in lignes]; w0 = np.array([l[4] for l in lignes])
    jeux = sorted(set(G)); rng.shuffle(jeux)
    val = set(jeux[: max(1, len(jeux) // 5)])
    iv = np.array([g in val for g in G]); it = ~iv
    n_par = collections.Counter(G)
    W = w0 / np.array([n_par[g] for g in G])          # chaque partie pèse autant
    moy = X[it].mean(0); ec = X[it].std(0) + 1e-6
    Z = (X - moy) / ec
    base = float(np.average(Y[it], weights=W[it]))
    lg = np.log(base / (1 - base))
    P = {"W1": rng.normal(0, 1 / np.sqrt(N_CARAC), (cachee, N_CARAC)), "b1": np.zeros(cachee),
         "W2": rng.normal(0, 0.1 / np.sqrt(cachee), (len(MODES), cachee)), "b2": np.full(len(MODES), lg)}
    adam = {k: [np.zeros_like(v), np.zeros_like(v)] for k, v in P.items()}

    def avant(Pp, idx):
        H = np.tanh(Z[idx] @ Pp["W1"].T + Pp["b1"])
        A = H @ Pp["W2"].T + Pp["b2"]
        a = A[np.arange(len(H)), M[idx]]
        return H, 1 / (1 + np.exp(-np.clip(a, -30, 30)))

    def perte(p, y, w):
        p = np.clip(p, 1e-6, 1 - 1e-6)
        return float(np.sum(w * -(y * np.log(p) + (1 - y) * np.log(1 - p))) / np.sum(w))

    tr = np.where(it)[0]; va = np.where(iv)[0]
    meilleur, best_p, attente = 1e9, None, 0
    for ep in range(epoques):
        H, p = avant(P, tr)
        da = W[tr] * (p - Y[tr]) / W[tr].sum()
        dA = np.zeros((len(tr), len(MODES))); dA[np.arange(len(tr)), M[tr]] = da
        g = {"W2": dA.T @ H + 2 * l2 * P["W2"], "b2": dA.sum(0)}
        dpre = (dA @ P["W2"]) * (1 - H * H)
        g["W1"] = dpre.T @ Z[tr] + 2 * l2 * P["W1"]; g["b1"] = dpre.sum(0)
        for k in P:                                    # Adam
            m_, v_ = adam[k]
            m_[:] = 0.9 * m_ + 0.1 * g[k]; v_[:] = 0.999 * v_ + 0.001 * g[k] ** 2
            P[k] = P[k] - 0.01 * (m_ / (1 - 0.9 ** (ep + 1))) / (np.sqrt(v_ / (1 - 0.999 ** (ep + 1))) + 1e-8)
        if ep % 10 == 0:
            pv = perte(avant(P, va)[1], Y[va], W[va])
            if pv < meilleur - 1e-5:
                meilleur, best_p, attente = pv, {k: v.copy() for k, v in P.items()}, 0
            else:
                attente += 1
                if attente >= 8:
                    break                              # arrêt précoce : la validation ne s'améliore plus
    P = best_p or P
    perte_base = perte(np.full(len(va), base), Y[va], W[va])
    # justesse : sur les parties de validation, la prédiction moyenne d'une partie gagnée doit dépasser celle d'une perdue
    pv = avant(P, va)[1]
    par_jeu = collections.defaultdict(list)
    for i, pr in zip(va, pv):
        par_jeu[G[i]].append((pr, Y[i]))
    gj = [(sum(a for a, _ in v) / len(v), v[0][1]) for v in par_jeu.values()]
    pos = [a for a, y in gj if y == 1]; neg = [a for a, y in gj if y == 0]
    auc = sum((a > b) + 0.5 * (a == b) for a in pos for b in neg) / max(1, len(pos) * len(neg))
    R = {"modes": MODES, "moy": [round(float(v), 5) for v in moy], "ecart": [round(float(v), 5) for v in ec],
         "W1": [[round(float(v), 4) for v in r] for r in P["W1"]], "b1": [round(float(v), 4) for v in P["b1"]],
         "W2": [[round(float(v), 4) for v in r] for r in P["W2"]], "b2": [round(float(v), 4) for v in P["b2"]]}
    info = {"n_lignes": len(lignes), "n_parties": len(jeux), "n_validation": len(val), "taux_victoire": round(base, 3),
            "perte_validation": round(meilleur, 4), "perte_base": round(perte_base, 4),
            "gain": round(1 - meilleur / perte_base, 4) if perte_base else 0, "auc_parties": round(auc, 3),
            "modes_joues": {MODES[k]: int(n) for k, n in collections.Counter(M.tolist()).items()},
            "simulations_et_si": int((w0 > 1).sum()), "cree": datetime.datetime.now(datetime.timezone.utc).isoformat()}
    return R, info


def entrainer_arbres(lignes, graine=0):
    """LightGBM (arbres de décision boostés) sur les mêmes données et la même validation que le réseau.
    Entrées : 30 mesures + le mode joué (4 colonnes 0/1). Les arbres sont exportés en listes imbriquées
    [mesure, seuil, gauche, droite] / feuille, lues par cerveau.reseauProba (R.type = "arbres")."""
    import numpy as np
    import lightgbm as lgb
    rng = np.random.default_rng(graine)
    X = np.array([l[0] for l in lignes], float); M = np.array([l[1] for l in lignes]); Y = np.array([l[2] for l in lignes])
    G = [l[3] for l in lignes]; w0 = np.array([l[4] for l in lignes])
    jeux = sorted(set(G)); rng.shuffle(jeux)
    val = set(jeux[: max(1, len(jeux) // 5)])
    iv = np.array([g in val for g in G]); it = ~iv
    n_par = collections.Counter(G)
    W = w0 / np.array([n_par[g] for g in G]) * 1000
    F = np.hstack([X, np.eye(len(MODES))[M]])
    noms = CARAC + ["mode_" + m for m in MODES]
    ds = lgb.Dataset(F[it], Y[it], weight=W[it], feature_name=noms, free_raw_data=False)
    dv = lgb.Dataset(F[iv], Y[iv], weight=W[iv], reference=ds)
    prm = {"objective": "binary", "learning_rate": 0.05, "num_leaves": 15, "min_data_in_leaf": 100, "feature_fraction": 0.9,
           "bagging_fraction": 0.8, "bagging_freq": 1, "lambda_l2": 1.0, "verbose": -1, "seed": graine, "deterministic": True,
           "force_col_wise": True}
    b = lgb.train(prm, ds, num_boost_round=500, valid_sets=[dv], callbacks=[lgb.early_stopping(30, verbose=False)])
    p = np.clip(b.predict(F[iv], num_iteration=b.best_iteration), 1e-6, 1 - 1e-6)
    perte = float(np.sum(W[iv] * -(Y[iv] * np.log(p) + (1 - Y[iv]) * np.log(1 - p))) / np.sum(W[iv]))

    def conv(n):
        if "leaf_value" in n:
            return round(float(n["leaf_value"]), 6)
        return [int(n["split_feature"]), round(float(n["threshold"]), 6), conv(n["left_child"]), conv(n["right_child"])]
    dump = b.dump_model(num_iteration=b.best_iteration)
    arbres = [conv(t["tree_structure"]) for t in dump["tree_info"]]

    def lire(x):
        s_ = 0.0
        for a in arbres:
            while isinstance(a, list):
                a = a[2] if x[a[0]] <= a[1] else a[3]
            s_ += a
        return s_
    # contrôle : la lecture des arbres exportés doit redonner exactement les prédictions de LightGBM
    ech = F[iv][:300]
    brut = b.predict(ech, num_iteration=b.best_iteration, raw_score=True)
    ecart = max((abs(lire(list(x)) - r) for x, r in zip(ech, brut)), default=0.0)
    imp = b.feature_importance("gain", iteration=b.best_iteration)
    tot = float(imp.sum()) or 1.0
    importance = {n: round(float(v) / tot, 4) for n, v in sorted(zip(noms, imp), key=lambda kv: -kv[1])}
    R = {"type": "arbres", "modes": MODES, "n_carac": N_CARAC, "arbres": arbres}
    return R, {"perte_validation": round(perte, 4), "n_arbres": len(arbres), "ecart_export": float(ecart), "importance": importance}


def apprendre(donnees, diff=None, min_parties=150, min_gain=0.03):
    """→ (modèle ou None, texte pour le journal, info). Entraîne le réseau ET les arbres ; garde le meilleur en validation."""
    lignes = charger(donnees, diff)
    n_parties = len({l[3] for l in lignes})
    if n_parties < min_parties:
        return None, f"{n_parties} parties avec les nouvelles mesures (il en faut {min_parties} pour entraîner le réseau)", {"n_parties": n_parties}
    R, info = entrainer(lignes)
    try:
        Ra, ia = entrainer_arbres(lignes)
        info["arbres"] = {k: v for k, v in ia.items() if k != "importance"}
        info["importance"] = ia["importance"]
        if ia["ecart_export"] < 1e-4 and ia["perte_validation"] < info["perte_validation"]:
            R = Ra; info["modele"] = "arbres LightGBM"
            info["gain"] = round(1 - ia["perte_validation"] / info["perte_base"], 4); info["perte_validation"] = ia["perte_validation"]
        else:
            info["modele"] = "réseau de neurones"
    except Exception as e:                               # lightgbm absent : le réseau seul
        info["modele"] = "réseau de neurones"; info["arbres"] = {"erreur": f"{e.__class__.__name__}: {e}"}
    txt = (f"{info['modele']} · {info['n_parties']} parties, {info['n_lignes']} situations ({info['simulations_et_si']} « et si ») ; "
           f"perte {info['perte_validation']} contre {info['perte_base']} sans réseau (gain {info['gain']:.1%}), "
           f"tri gagnées/perdues {info['auc_parties']:.0%}")
    if info["gain"] < min_gain:
        return None, txt + " → pas assez bon, pas encore utilisé", info
    R["info"] = info
    return R, txt + " → utilisé", info


if __name__ == "__main__":
    a = argparse.ArgumentParser()
    a.add_argument("--donnees", default="donnees")
    a.add_argument("--diff", default=None)
    a.add_argument("--sortie", default="reseau.json")
    a.add_argument("--min-parties", type=int, default=150)
    a.add_argument("--synthetique", action="store_true", help="contrôle : données fabriquées où « assaut » gagne quand part > 0.4")
    o = a.parse_args()
    if o.synthetique:
        import random as _r
        g = _r.Random(1); L = []
        for j in range(400):
            for k in range(40):
                x = [g.random() for _ in range(N_CARAC)]; mo = g.randrange(4)
                pw = 0.2 + 0.5 * x[1] + (0.25 if (mo == 3) == (x[1] > 0.4) else -0.15)
                L.append((x, mo, 1.0 if g.random() < pw else 0.0, f"j{j}", 1.0))
        R, info = entrainer(L)
        x_lo = [0.5] * N_CARAC; x_lo[1] = 0.1; x_hi = [0.5] * N_CARAC; x_hi[1] = 0.8
        import math
        def proba(x):
            z = [(v - R["moy"][i]) / R["ecart"][i] for i, v in enumerate(x)]
            h = [math.tanh(sum(w * z[i] for i, w in enumerate(l)) + R["b1"][j]) for j, l in enumerate(R["W1"])]
            return {m: round(1 / (1 + math.exp(-(sum(w * h[j] for j, w in enumerate(R["W2"][k])) + R["b2"][k]))), 3) for k, m in enumerate(MODES)}
        print(json.dumps(info, ensure_ascii=False)); print("part 0.1 :", proba(x_lo)); print("part 0.8 :", proba(x_hi))
        Ra, ia = entrainer_arbres(L)
        def proba_a(x):
            out = {}
            for k, m in enumerate(MODES):
                f = list(x) + [1.0 if j == k else 0.0 for j in range(4)]; s_ = 0.0
                for a in Ra["arbres"]:
                    while isinstance(a, list): a = a[2] if f[a[0]] <= a[1] else a[3]
                    s_ += a
                out[m] = round(1 / (1 + math.exp(-s_)), 3)
            return out
        print("arbres :", json.dumps({k: v for k, v in ia.items() if k != "importance"}), "importance :", list(ia["importance"].items())[:4])
        print("arbres part 0.1 :", proba_a(x_lo)); print("arbres part 0.8 :", proba_a(x_hi))
        raise SystemExit
    R, txt, info = apprendre(o.donnees, o.diff, o.min_parties)
    print(txt)
    print(json.dumps(info, ensure_ascii=False, indent=1))
    if R:
        json.dump(R, open(o.sortie, "w", encoding="utf8"))
    json.dump(info, open("reseau_info.json", "w", encoding="utf8"), ensure_ascii=False, indent=1)
