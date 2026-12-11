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


def apprendre(donnees, diff=None, min_parties=150, min_gain=0.03):
    """→ (réseau ou None, texte pour le journal, info)"""
    lignes = charger(donnees, diff)
    n_parties = len({l[3] for l in lignes})
    if n_parties < min_parties:
        return None, f"{n_parties} parties avec les nouvelles mesures (il en faut {min_parties} pour entraîner le réseau)", {"n_parties": n_parties}
    R, info = entrainer(lignes)
    txt = (f"{info['n_parties']} parties, {info['n_lignes']} situations ({info['simulations_et_si']} « et si ») ; "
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
        raise SystemExit
    R, txt, info = apprendre(o.donnees, o.diff, o.min_parties)
    print(txt)
    print(json.dumps(info, ensure_ascii=False, indent=1))
    if R:
        json.dump(R, open(o.sortie, "w", encoding="utf8"))
