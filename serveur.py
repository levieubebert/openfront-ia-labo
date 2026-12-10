"""Serveur local de l'IA OpenFront (solo uniquement) : mémoire collective partagée
entre le simulateur et le navigateur. Écoute uniquement sur 127.0.0.1.

    py -I serveur.py            (port 8765 par défaut ; --port N pour changer)

Aucune dépendance hors bibliothèque standard Python. Données : donnees/memoire.db (SQLite, WAL).
Sauvegarde automatique de la base au démarrage puis toutes les 6 h (donnees/sauvegardes, 14 gardées).
"""
import hashlib
import json
import math
import os
import sqlite3
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

ICI = os.path.dirname(os.path.abspath(__file__))
DONNEES = os.environ.get("OFIA_DONNEES") or os.path.join(ICI, "donnees")   # OFIA_DONNEES : base de test séparée
BASE = os.path.join(DONNEES, "memoire.db")
SAUVEGARDES = os.path.join(DONNEES, "sauvegardes")
ORIGINES = {"https://openfront.io", "https://www.openfront.io"}
VERROU = threading.Lock()

# Seuils initiaux du statut d'une connaissance (eux aussi réévaluables plus tard).
MIN_PARTIES_PROBABLE = 30


def maintenant():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def connexion():
    c = sqlite3.connect(BASE, timeout=30)
    c.row_factory = sqlite3.Row
    c.execute("PRAGMA foreign_keys = ON")
    return c


ISSUES = ("victoire_confirmee", "defaite_confirmee", "interrompue", "abandonnee", "erreur_technique", "en_cours",
          "non_verifiee")


def migrer(c):
    """Schéma 2 : issue officielle de chaque partie, séparée de toute prédiction (rien n'est supprimé)."""
    cols = {r[1] for r in c.execute("PRAGMA table_info(parties)")}
    if "issue" not in cols:
        c.execute("ALTER TABLE parties ADD COLUMN issue TEXT")
        c.execute("ALTER TABLE parties ADD COLUMN victoire_predite INTEGER")   # 1 = le juge / une règle la prévoyait gagnée
        c.execute("ALTER TABLE parties ADD COLUMN detail_fin TEXT")           # JSON : vainqueur déclaré par le moteur, etc.
        # Anciennes parties : aucune victoire n'a été déclarée par le moteur (le simulateur s'arrêtait lui-même à 80 %,
        # le navigateur ne lisait pas l'annonce officielle) → jamais « victoire_confirmee ».
        c.execute("""UPDATE parties SET
              issue = CASE
                WHEN resultat='defaite' AND cause_fin IN ('mort','défaite') THEN 'defaite_confirmee'
                WHEN resultat='victoire' THEN 'non_verifiee'
                WHEN resultat IN ('defaite','interrompue') THEN 'interrompue'
                ELSE 'non_verifiee' END,
              victoire_predite = CASE WHEN resultat='victoire' THEN 1 ELSE 0 END
            WHERE issue IS NULL""")
    c.execute("INSERT OR IGNORE INTO systeme (cle, valeur) VALUES ('stats_officielles_depuis', ?)", (maintenant(),))
    c.execute("UPDATE systeme SET valeur='2' WHERE cle='schema_version'")


def initialiser():
    os.makedirs(SAUVEGARDES, exist_ok=True)
    with connexion() as c:
        c.executescript(open(os.path.join(ICI, "schema.sql"), encoding="utf8").read())
        migrer(c)


def sauvegarder():
    """Copie cohérente de la base (API de sauvegarde SQLite), 14 copies gardées."""
    if not os.path.exists(BASE):
        return None
    dst = os.path.join(SAUVEGARDES, "memoire-" + datetime.now().strftime("%Y%m%d-%H%M%S") + ".db")
    with connexion() as src, sqlite3.connect(dst) as d:
        src.backup(d)
    copies = sorted(f for f in os.listdir(SAUVEGARDES) if f.startswith("memoire-"))
    for f in copies[:-14]:
        os.remove(os.path.join(SAUVEGARDES, f))
    return dst


def beta_intervalle(a, b):
    """Intervalle approché à 95 % de la loi Beta(a, b)."""
    m = a / (a + b)
    sd = math.sqrt(a * b / ((a + b) ** 2 * (a + b + 1)))
    return max(0.0, m - 1.96 * sd), min(1.0, m + 1.96 * sd)


def maj_connaissance(c, ctx, action):
    """Recalcule une connaissance à partir de TOUTES ses observations (rien n'est incrémental, donc rien ne dérive)."""
    rows = c.execute("SELECT partie_id, valeur FROM observations WHERE contexte_cle=? AND action=? AND valeur IS NOT NULL",
                     (ctx, action)).fetchall()
    n = len(rows)
    parties = {r["partie_id"] for r in rows}
    s = sum(r["valeur"] for r in rows)
    a, b = 1 + s, 1 + (n - s)
    lo, hi = beta_intervalle(a, b)
    echecs = sorted({r["partie_id"] for r in rows if r["valeur"] < 0.5})
    if len(parties) < MIN_PARTIES_PROBABLE:
        statut = "hypothese"          # une observation isolée reste une hypothèse
    elif lo > 0.5:
        statut = "probable"
    elif hi < 0.5:
        statut = "refutee"
    else:
        statut = "hypothese"
    old = c.execute("SELECT statut FROM connaissances WHERE contexte_cle=? AND action=?", (ctx, action)).fetchone()
    if old and old["statut"] == "causal" and statut != "refutee":
        statut = "causal"             # seul un test par branches peut donner ou retirer ce statut
    t = maintenant()
    c.execute("""INSERT INTO connaissances (contexte_cle, action, n_observations, n_parties, succes, alpha, beta,
                   confiance_basse, confiance_haute, statut, contre_exemples, origine, derniere_validation, cree, maj)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                 ON CONFLICT (contexte_cle, action) DO UPDATE SET n_observations=excluded.n_observations,
                   n_parties=excluded.n_parties, succes=excluded.succes, alpha=excluded.alpha, beta=excluded.beta,
                   confiance_basse=excluded.confiance_basse, confiance_haute=excluded.confiance_haute,
                   statut=excluded.statut, contre_exemples=excluded.contre_exemples, maj=excluded.maj,
                   derniere_validation=excluded.derniere_validation""",
              (ctx, action, n, len(parties), s / n if n else 0, a, b, lo, hi, statut, json.dumps(echecs[-50:]),
               "partagee", t, t, t))


def ligne(r):
    return {k: r[k] for k in r.keys()}


# ---------------------------------------------------------------- mise en commun automatique (mémoire GitHub <-> PC)
VERROU_COMMUN = threading.Lock()
if os.path.dirname(os.path.abspath(__file__)) not in sys.path:   # lancé avec -I : cloud.py doit rester importable
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))


def surveiller_mise_en_commun():
    """Toutes les 15 min : clôt les parties navigateur abandonnées (onglet fermé, plus rien depuis 2 h) et
    renvoie sur GitHub tout ce qui a changé depuis la dernière mise en commun réussie (rattrape les échecs réseau)."""
    while True:
        time.sleep(900)
        try:
            c = connexion()
            lim = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat(timespec="seconds")
            for (pid,) in c.execute("""SELECT p.id FROM parties p WHERE p.env='navigateur' AND p.issue='en_cours'
                                       AND COALESCE((SELECT MAX(d.cree) FROM decisions d WHERE d.partie_id=p.id), p.debut) < ?""", (lim,)).fetchall():
                c.execute("UPDATE parties SET issue='interrompue', resultat='interrompue', cause_fin='onglet fermé (plus de nouvelles depuis 2 h)', fin=? WHERE id=?", (maintenant(), pid))
            c.commit()
            der = (c.execute("SELECT valeur FROM systeme WHERE cle='derniere_mise_en_commun'").fetchone() or [""])[0]
            nouveau = c.execute("""SELECT 1 FROM parties WHERE env='navigateur' AND COALESCE(fin, debut, '') > ? LIMIT 1""", (der,)).fetchone()
            c.close()
            if nouveau:
                mise_en_commun()
        except BaseException as e:
            print("surveillance mise en commun :", e, flush=True)


def mise_en_commun():
    if not VERROU_COMMUN.acquire(blocking=False):
        return
    try:
        time.sleep(5)   # laisse finir les dernières écritures de la partie
        import cloud
        cloud.synchroniser_memoire()
        c = connexion(); c.execute("INSERT OR REPLACE INTO systeme VALUES ('derniere_mise_en_commun', ?)", (maintenant(),)); c.commit(); c.close()
    except BaseException as e:   # sans réseau : la prochaine partie réessaiera, rien n'est perdu localement
        print("mise en commun impossible :", e, flush=True)
    finally:
        VERROU_COMMUN.release()


# ---------------------------------------------------------------- script navigateur (même cerveau.js que le simulateur)
def empreinte_cerveau():
    # fins de ligne normalisées : même empreinte sous Windows (CRLF) et Linux/GitHub (LF)
    return hashlib.sha256(open(os.path.join(ICI, "cerveau", "cerveau.js"), "rb").read().replace(b"\r\n", b"\n")).hexdigest()[:12]


def construire_script():
    cerveau = open(os.path.join(ICI, "cerveau", "cerveau.js"), encoding="utf8").read()
    adapt = open(os.path.join(ICI, "cerveau", "adaptateur_navigateur.js"), encoding="utf8").read()
    emp = empreinte_cerveau()
    mt = int(max(os.path.getmtime(os.path.join(ICI, "cerveau", f)) for f in ("cerveau.js", "adaptateur_navigateur.js")))
    entete = f"""// ==UserScript==
// @name         IA OpenFront (solo) — cerveau unique
// @namespace    ofia-local
// @version      2.0.{mt}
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
// Empreinte du cerveau (sha256 de cerveau.js) : {emp}
"""
    return entete + cerveau + "\n" + adapt.replace("__EMPREINTE_CERVEAU__", emp)


def config_navigateur(c):
    sys_ = {r["cle"]: r["valeur"] for r in c.execute("SELECT * FROM systeme")}
    nom = sys_.get("version_navigateur", "v0")
    v = json.load(open(os.path.join(ICI, "versions", nom + ".json"), encoding="utf8"))
    return {"version": nom, "params": v["params"], "memoire": v.get("memoire"), "limite_minutes": float(sys_.get("limite_minutes", 30)),
            "pause": sys_.get("pause") == "1", "enchainer": sys_.get("enchainer") == "1", "difficulte": sys_.get("difficulte_validation", "Easy"),
            "role": sys_.get("role_navigateur", "reference"), "empreinte_cerveau": empreinte_cerveau()}


# ---------------------------------------------------------------- API
def api_get(path, q):
    with connexion() as c:
        if path == "/api/sante":
            return {"ok": True, "schema": c.execute("SELECT valeur FROM systeme WHERE cle='schema_version'").fetchone()[0]}
        if path == "/api/etat":
            sys_ = {r["cle"]: r["valeur"] for r in c.execute("SELECT * FROM systeme")}
            par = [ligne(r) for r in c.execute(
                "SELECT env, difficulte, resultat, COUNT(*) n FROM parties GROUP BY env, difficulte, resultat ORDER BY env, difficulte")]
            tables = {t: c.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in
                      ("parties", "decisions", "observations", "connaissances", "erreurs", "branches", "versions",
                       "archives_brutes")}
            return {"systeme": sys_, "parties": par, "tables": tables}
        if path == "/api/connaissances":
            sql, args = "SELECT * FROM connaissances", []
            if "contexte" in q:
                sql += " WHERE contexte_cle=?"; args.append(q["contexte"][0])
            sql += " ORDER BY n_parties DESC LIMIT 500"
            return [ligne(r) for r in c.execute(sql, args)]
        if path == "/api/stats-navigateur":
            niveaux = {}
            for d in ("Easy", "Medium", "Hard", "Impossible"):
                rows = c.execute("""SELECT issue FROM parties WHERE env='navigateur' AND officielle=1 AND difficulte=?
                                    AND issue IN ('victoire_confirmee','defaite_confirmee','interrompue','abandonnee','erreur_technique')
                                    ORDER BY fin""", (d,)).fetchall()
                serie, meilleure = 0, 0
                for (i,) in rows:
                    serie = serie + 1 if i == "victoire_confirmee" else 0   # toute défaite ou interruption remet à zéro
                    meilleure = max(meilleure, serie)
                niveaux[d] = {"parties": len(rows), "victoires": sum(1 for (i,) in rows if i == "victoire_confirmee"), "serie": serie, "valide": meilleure >= 5}
            depuis = c.execute("SELECT valeur FROM systeme WHERE cle='stats_officielles_depuis'").fetchone()[0]
            t = c.execute("""SELECT SUM(issue='victoire_confirmee' AND role NOT IN ('assistee','test')), SUM(issue='defaite_confirmee' AND role NOT IN ('assistee','test')), COUNT(*)
                             FROM parties WHERE env='navigateur' AND debut >= ?""", (depuis,)).fetchone()
            return {"niveaux": niveaux, "total": {"confirmees": t[0] or 0, "defaites": t[1] or 0, "autres": (t[2] or 0) - (t[0] or 0) - (t[1] or 0)}}
        if path == "/api/config-navigateur":
            return config_navigateur(c)
        if path == "/api/commande-navigateur":
            r = c.execute("SELECT valeur FROM systeme WHERE cle='commande_navigateur'").fetchone()
            c.execute("DELETE FROM systeme WHERE cle='commande_navigateur'")
            return {"commande": r[0] if r else None}
        if path == "/api/liaison":
            r = c.execute("SELECT valeur FROM systeme WHERE cle='liaison_navigateur'").fetchone()
            return json.loads(r[0]) if r else {}
        if path == "/api/pause":
            return {"pause": c.execute("SELECT valeur FROM systeme WHERE cle='pause'").fetchone()[0] == "1"}
    raise KeyError(path)


COLS_PARTIE = ["env", "difficulte", "carte", "version_cerveau", "role", "officielle", "jeu_eval", "graine", "spawn_x",
               "spawn_y", "resultat", "victoire_reelle", "cause_fin", "ticks", "duree_s", "part_finale", "part_rival",
               "rang", "debut", "fin", "params", "source", "brut", "issue", "victoire_predite", "detail_fin"]


def api_post(path, d):
    with VERROU, connexion() as c:
        if path == "/api/pause":
            c.execute("UPDATE systeme SET valeur=? WHERE cle='pause'", ("1" if d.get("pause") else "0",))
            return {"pause": bool(d.get("pause"))}
        if path == "/api/partie":
            if d.get("issue") is not None and d["issue"] not in ISSUES:
                raise ValueError("issue inconnue : " + str(d["issue"]))
            if d.get("issue") == "victoire_confirmee" and not (d.get("detail_fin") or {}).get("vainqueur_moteur"):
                raise ValueError("victoire_confirmee exige le vainqueur déclaré par le moteur (detail_fin.vainqueur_moteur)")
            vals = {k: (json.dumps(d[k]) if isinstance(d.get(k), (dict, list)) else d.get(k)) for k in COLS_PARTIE if k in d}
            # partie déjà connue → mise à jour des seuls champs envoyés (sinon NOT NULL refuserait une fin sans « env »)
            if c.execute("SELECT 1 FROM parties WHERE id=?", (d["id"],)).fetchone():
                if vals:
                    c.execute("UPDATE parties SET " + ",".join(f"{k}=?" for k in vals) + " WHERE id=?", list(vals.values()) + [d["id"]])
            else:
                cols = ["id"] + list(vals)
                c.execute(f"INSERT INTO parties ({','.join(cols)}) VALUES ({','.join('?' * len(cols))})", [d["id"]] + list(vals.values()))
            return {"ok": True}
        if path == "/api/decision":
            j = lambda k: json.dumps(d[k]) if k in d and not isinstance(d[k], str) else d.get(k)
            cur = c.execute("""INSERT INTO decisions (partie_id, tick, etat, contexte_cle, options, action, action_params,
                               raison, mode, p_victoire, cree) VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
                            (d["partie_id"], d["tick"], j("etat"), d.get("contexte_cle"), j("options"), d["action"],
                             j("action_params"), d.get("raison"), d.get("mode"), d.get("p_victoire"), maintenant()))
            return {"id": cur.lastrowid}
        if path == "/api/observations":
            # fin de partie navigateur : toutes les décisions notées (IA et joueur) en une fois, puis mise en commun GitHub
            touches = set()
            for o in d.get("observations") or []:
                c.execute("""INSERT INTO observations (partie_id, tick, contexte_cle, action, horizon, valeur, detail, cree)
                             VALUES (?,?,?,?,?,?,?,?)""",
                          (d["partie_id"], o.get("tick"), o["contexte_cle"], o["action"], o.get("horizon"), o.get("valeur"),
                           json.dumps(o.get("detail")) if o.get("detail") is not None else None, maintenant()))
                touches.add((o["contexte_cle"], o["action"]))
            for ctx_, act in touches:
                maj_connaissance(c, ctx_, act)
            c.commit()
            if d.get("synchroniser"):
                threading.Thread(target=mise_en_commun, daemon=True).start()
            return {"observations": len(d.get("observations") or []), "connaissances_maj": len(touches)}
        if path == "/api/observation":
            # partage en temps réel : visible immédiatement par toutes les parties, avec sa confiance
            c.execute("""INSERT INTO observations (partie_id, tick, contexte_cle, action, horizon, valeur, detail, cree)
                         VALUES (?,?,?,?,?,?,?,?)""",
                      (d["partie_id"], d.get("tick"), d["contexte_cle"], d["action"], d.get("horizon"), d.get("valeur"),
                       json.dumps(d.get("detail")) if d.get("detail") is not None else None, maintenant()))
            maj_connaissance(c, d["contexte_cle"], d["action"])
            r = c.execute("SELECT * FROM connaissances WHERE contexte_cle=? AND action=?",
                          (d["contexte_cle"], d["action"])).fetchone()
            return ligne(r)
        if path == "/api/erreur":
            t = maintenant()
            old = c.execute("SELECT * FROM erreurs WHERE signature=?", (d["signature"],)).fetchone()
            if old:
                parts = json.loads(old["parties"] or "[]")
                if d.get("partie_id") and d["partie_id"] not in parts:
                    parts.append(d["partie_id"])
                c.execute("UPDATE erreurs SET repetitions=repetitions+1, parties=?, derniere=? WHERE signature=?",
                          (json.dumps(parts[-200:]), t, d["signature"]))
            else:
                c.execute("""INSERT INTO erreurs (signature, contexte, decision, consequences, alternatives, parties,
                             corrections, resultats_corrections, premiere, derniere) VALUES (?,?,?,?,?,?,?,?,?,?)""",
                          (d["signature"], json.dumps(d.get("contexte")), d.get("decision"), json.dumps(d.get("consequences")),
                           json.dumps(d.get("alternatives", [])), json.dumps([d.get("partie_id")] if d.get("partie_id") else []),
                           "[]", "[]", t, t))
            return {"ok": True}
        if path == "/api/archive":
            # données d'origine gardées telles quelles ; une nouvelle valeur = une nouvelle ligne
            cle = d["cle"] + "@" + hashlib.sha1(d["contenu"].encode("utf8")).hexdigest()[:12]
            c.execute("INSERT OR IGNORE INTO archives_brutes (source, cle, contenu, importe) VALUES (?,?,?,?)",
                      (d["source"], cle, d["contenu"], maintenant()))
            return {"ok": True, "cle": cle}
        if path == "/api/liaison":
            d["recu_par_serveur"] = maintenant()
            c.execute("INSERT OR REPLACE INTO systeme (cle, valeur) VALUES ('liaison_navigateur', ?)", (json.dumps(d),))
            return {"ok": True}
        if path == "/api/test-cerveau-navigateur":
            d["recu_par_serveur"] = maintenant()
            c.execute("INSERT OR REPLACE INTO systeme (cle, valeur) VALUES ('test_cerveau_navigateur', ?)", (json.dumps(d),))
            return {"ok": True}
        if path == "/api/commande":
            c.execute("INSERT OR REPLACE INTO systeme (cle, valeur) VALUES ('commande_navigateur', ?)", (d["commande"],))
            return {"ok": True}
        if path == "/api/systeme":
            for k, v in d.items():
                if k in ("limite_minutes", "enchainer", "difficulte_validation", "version_navigateur", "role_navigateur", "paralleles"):
                    c.execute("INSERT OR REPLACE INTO systeme (cle, valeur) VALUES (?, ?)", (k, str(v)))
            return {"ok": True}
        if path == "/api/sauvegarde":
            return {"fichier": sauvegarder()}
    raise KeyError(path)


class Gestion(BaseHTTPRequestHandler):
    server_version = "OpenFrontIA/1"

    def log_message(self, fmt, *args):
        pass

    def _entetes(self, code, corps=b"", type_="application/json; charset=utf-8"):
        self.send_response(code)
        o = self.headers.get("Origin")
        if o in ORIGINES:
            self.send_header("Access-Control-Allow-Origin", o)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Content-Type", type_)
        self.send_header("Content-Length", str(len(corps)))
        self.end_headers()
        self.wfile.write(corps)

    def _json(self, code, obj):
        self._entetes(code, json.dumps(obj, ensure_ascii=False).encode("utf8"))

    def do_OPTIONS(self):
        self._entetes(204)

    def do_GET(self):
        u = urlparse(self.path)
        if u.path == "/ofia.user.js":
            return self._entetes(200, construire_script().encode("utf8"), "text/javascript; charset=utf-8")
        if u.path in ("/cerveau.js", "/test-cerveau.html"):
            f = os.path.join(ICI, "cerveau", "cerveau.js") if u.path == "/cerveau.js" else os.path.join(ICI, "tests", "test-cerveau.html")
            return self._entetes(200, open(f, "rb").read(), "text/javascript; charset=utf-8" if f.endswith(".js") else "text/html; charset=utf-8")
        if u.path == "/tests/echantillon_decisions.json":
            f = os.path.join(ICI, "tests", "echantillon_decisions.json")
            if os.path.exists(f):
                return self._entetes(200, open(f, "rb").read())
        try:
            self._json(200, api_get(u.path, parse_qs(u.query)))
        except KeyError:
            self._json(404, {"erreur": "inconnu"})
        except Exception as e:
            self._json(500, {"erreur": repr(e)})

    def do_POST(self):
        u = urlparse(self.path)
        if u.path == "/import-navigateur":
            # formulaire envoyé par la page openfront.io (le navigateur bloque fetch vers localhost, pas les formulaires)
            try:
                n = int(self.headers.get("Content-Length") or 0)
                champs = parse_qs(self.rfile.read(n).decode("utf8"), max_num_fields=5)
                brut = champs["donnees"][0]
                json.loads(brut)  # doit être du JSON valide
                dossier = os.path.join(DONNEES, "brut", "navigateur")
                os.makedirs(dossier, exist_ok=True)
                f = os.path.join(dossier, "export-" + datetime.now().strftime("%Y%m%d-%H%M%S") + ".json")
                open(f, "w", encoding="utf8").write(brut)
                api_post("/api/archive", {"source": "navigateur:export", "cle": os.path.basename(f), "contenu": brut})
                corps = f"<meta charset=utf-8><p>Données reçues : {len(brut)} caractères → {f}</p>".encode("utf8")
                return self._entetes(200, corps, "text/html; charset=utf-8")
            except Exception as e:
                return self._entetes(400, ("<meta charset=utf-8>Erreur : " + repr(e)).encode("utf8"), "text/html; charset=utf-8")
        try:
            n = int(self.headers.get("Content-Length") or 0)
            if n > 50_000_000:
                return self._json(413, {"erreur": "trop gros"})
            d = json.loads(self.rfile.read(n) or b"{}")
            self._json(200, api_post(u.path, d))
        except KeyError as e:
            self._json(404 if str(e).strip("'").startswith("/") else 400, {"erreur": "champ manquant ou route inconnue " + str(e)})
        except Exception as e:
            self._json(500, {"erreur": repr(e)})


def boucle_sauvegarde():
    while True:
        time.sleep(6 * 3600)
        try:
            sauvegarder()
        except Exception as e:
            print("sauvegarde échouée :", e, flush=True)


if __name__ == "__main__":
    port = int(sys.argv[sys.argv.index("--port") + 1]) if "--port" in sys.argv else 8765
    initialiser()
    print("sauvegarde de départ :", sauvegarder(), flush=True)
    threading.Thread(target=boucle_sauvegarde, daemon=True).start()
    threading.Thread(target=surveiller_mise_en_commun, daemon=True).start()
    print(f"Serveur IA OpenFront sur http://127.0.0.1:{port}", flush=True)
    class Serveur(ThreadingHTTPServer):
        allow_reuse_address = False   # sous Windows, sinon un 2e programme peut écouter le même port sans erreur
        daemon_threads = True
    Serveur(("127.0.0.1", port), Gestion).serve_forever()
