"""Importe dans la mémoire les résultats de parties (fichiers resultat.json produits par sim/Partie.ts --sortie).
Démarre un serveur mémoire temporaire (même code que sur le PC) et lui envoie exactement les mêmes requêtes
que le simulateur local : les règles de validation (pas de fausse victoire, etc.) s'appliquent de la même façon.

    python importer.py <dossier_des_resultats> [--donnees <dossier de memoire.db>] [--source github:<run>]
"""
import glob, gzip, json, os, socket, sqlite3, subprocess, sys, time, urllib.request

ICI = os.path.dirname(os.path.abspath(__file__))


def port_libre():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p


def main():
    a = sys.argv[1:]
    dossier = a[0]
    donnees = a[a.index("--donnees") + 1] if "--donnees" in a else os.path.join(ICI, "donnees")
    source = a[a.index("--source") + 1] if "--source" in a else None
    port = port_libre()
    srv = subprocess.Popen([sys.executable, "-I", os.path.join(ICI, "serveur.py"), "--port", str(port)],
                           env={**os.environ, "OFIA_DONNEES": os.path.abspath(donnees)}, cwd=ICI)
    url = f"http://127.0.0.1:{port}"
    try:
        for _ in range(50):
            try: urllib.request.urlopen(url + "/api/sante", timeout=2); break
            except Exception: time.sleep(0.2)
        def post(route, d):
            req = urllib.request.Request(url + route, data=json.dumps(d).encode(), method="POST")
            return json.loads(urllib.request.urlopen(req, timeout=60).read())
        n = 0
        for f in sorted(glob.glob(os.path.join(dossier, "**", "resultat*.json"), recursive=True)):
            r = json.load(open(f, encoding="utf8"))
            p = r["partie"]
            if source: p["source"] = source
            post("/api/partie", p)
            for d in r["decisions"]: post("/api/decision", d)
            n += 1
            print(f"  {p['graine']}: {p['issue']} ({p['cause_fin']}) tick {p['ticks']} part {p['part_finale']} % · {p['duree_s']:.0f} s", flush=True)
        print(f"{n} parties importées", flush=True)
    finally:
        srv.terminate(); srv.wait(10)
    externaliser(donnees, (source or "local").replace(":", "-"))


def externaliser(donnees, nom):
    """Le détail des décisions part dans decisions/<lot>.jsonl.gz (fichiers compressés, un par lot) :
    memoire.db reste petite (GitHub refuse les fichiers de plus de 100 Mo). Rien n'est supprimé."""
    c = sqlite3.connect(os.path.join(donnees, "memoire.db"))
    c.row_factory = sqlite3.Row
    n = c.execute("SELECT COUNT(*) FROM decisions").fetchone()[0]
    if n:
        os.makedirs(os.path.join(donnees, "decisions"), exist_ok=True)
        f = os.path.join(donnees, "decisions", nom + ".jsonl.gz")
        with gzip.open(f, "at", encoding="utf8") as z:
            for r in c.execute("SELECT * FROM decisions ORDER BY id"):
                z.write(json.dumps(dict(r), ensure_ascii=False) + "\n")
        c.execute("DELETE FROM decisions"); c.commit()
        print(f"{n} décisions rangées dans decisions/{nom}.jsonl.gz ({os.path.getsize(f) / 1e6:.1f} Mo)", flush=True)
    c.execute("PRAGMA journal_mode=DELETE"); c.execute("VACUUM"); c.close()   # un seul fichier, compact
    print(f"memoire.db : {os.path.getsize(os.path.join(donnees, 'memoire.db')) / 1e6:.1f} Mo", flush=True)


if __name__ == "__main__":
    main()
