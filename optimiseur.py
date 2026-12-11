"""Optuna (TPE) : propose les réglages des prochaines variantes à partir de TOUTES les versions déjà mesurées.

Chaque version mesurée sur un jeu de départs frais (≥ 40 parties) est un essai. Sa note estime sa force réelle :
    force cumulée de la championne de ce jeu + (taux de la version − taux de la championne sur ces mêmes départs)
ce qui rend comparables des versions jouées sur des départs différents.

Les dimensions cherchées sont les réglages qui ont réellement varié entre les versions mesurées (les plus liés
à la note d'abord, au plus 24) ; les autres restent ceux de la championne. Les interrupteurs restent 0 ou 1.
"""
import json
import os


def essais(c, diff, bilan, charger, historique):
    """→ {version: note}"""
    jeux = [r[0] for r in c.execute("SELECT DISTINCT jeu_eval FROM parties WHERE jeu_eval LIKE 'frais-%' AND difficulte=?", (diff,))]
    b_jeux = {j: bilan(c, diff, j) for j in jeux}
    force = {}                                            # force cumulée de chaque championne sur tous les jeux frais
    for ch in set(historique.values()):
        v = n = 0
        for b in b_jeux.values():
            if ch in b and b[ch]["n"] >= 40:
                v += b[ch]["v"]; n += b[ch]["n"]
        if n:
            force[ch] = v / n
    notes = {}
    for j, b in b_jeux.items():
        ref = historique.get(j)
        if ref not in b or b[ref]["n"] < 40 or ref not in force:
            continue
        r0 = b[ref]["v"] / b[ref]["n"]
        for v, s_ in b.items():
            if s_["n"] >= 40 and charger(v):
                notes.setdefault(v, []).append(force[ref] + s_["v"] / s_["n"] - r0)
    return {v: sum(l) / len(l) for v, l in notes.items()}


def proposer(c, diff, champ_params, reg, bascules, fixes, bilan, charger, historique, n=2, graine=0, max_dims=24):
    """→ (liste de {réglage: valeur} à appliquer sur la championne, texte pour le journal)"""
    import optuna
    from optuna.distributions import FloatDistribution, IntDistribution
    optuna.logging.set_verbosity(optuna.logging.WARNING)
    notes = essais(c, diff, bilan, charger, historique)
    if len(notes) < 12:
        return [], f"{len(notes)} versions mesurées sur départs frais (il en faut 12)"
    params = {v: (charger(v) or {}).get("params", {}) for v in notes}
    val = lambda v, k: params[v].get(k, reg[k]["def"])
    # réglages qui ont varié, classés par lien (corrélation) avec la note
    cand = []
    vs = list(notes)
    ys = [notes[v] for v in vs]; my = sum(ys) / len(ys)
    for k, r in reg.items():
        if k in fixes or r["max"] <= r["min"]:
            continue
        xs = [min(r["max"], max(r["min"], float(val(v, k)))) for v in vs]
        if len(set(round(x, 6) for x in xs)) < 2:
            continue
        mx = sum(xs) / len(xs)
        sxy = sum((x - mx) * (y - my) for x, y in zip(xs, ys)); sxx = sum((x - mx) ** 2 for x in xs); syy = sum((y - my) ** 2 for y in ys)
        cand.append((abs(sxy) / ((sxx * syy) ** 0.5 or 1), k))
    dims = [k for _, k in sorted(cand, reverse=True)[:max_dims]]
    if not dims:
        return [], "aucun réglage n'a varié"
    dist = {k: IntDistribution(0, 1) if k in bascules else FloatDistribution(float(reg[k]["min"]), float(reg[k]["max"])) for k in dims}

    def borne(k, x):
        r = reg[k]; x = min(r["max"], max(r["min"], float(x)))
        return int(round(x)) if k in bascules else x
    sampler = optuna.samplers.TPESampler(seed=graine, multivariate=True, constant_liar=True, n_startup_trials=0)
    study = optuna.create_study(direction="maximize", sampler=sampler)
    for v in vs:
        study.add_trial(optuna.trial.create_trial(params={k: borne(k, val(v, k)) for k in dims}, distributions=dist, value=notes[v]))
    props = []
    for _ in range(n):
        t = study.ask(dist)                              # laissé « en cours » : constant_liar écarte la 2e proposition de la 1re
        ch = {}
        for k in dims:
            r = reg[k]; x = t.params[k]
            if k not in bascules:
                x = round(x) if r["max"] - r["min"] > 20 else round(x, 3)
            if abs(float(x) - float(champ_params.get(k, r["def"]))) > 1e-9:
                ch[k] = x
        props.append(ch)
    meilleure = max(notes, key=notes.get)
    txt = (f"{len(notes)} versions mesurées, {len(dims)} réglages cherchés (les plus liés à la victoire : {', '.join(dims[:5])}) ; "
           f"meilleure note {meilleure} {notes[meilleure]:.0%}")
    return props, txt
