# Laboratoire IA OpenFront (solo)

Parties d'entraînement **solo** du simulateur [OpenFront](https://github.com/openfrontio/OpenFrontIO), jouées par GitHub Actions.

- `cerveau/cerveau.js` : le cerveau unique (même fichier que dans le navigateur).
- `versions/` : versions figées (paramètres).
- `sim/Partie.ts` : adaptateur simulateur, partie complète ; seule l'annonce du vainqueur par le moteur compte.
- `.github/workflows/lot.yml` : une partie par machine ; résultats en artefacts.

Le moteur OpenFront est récupéré à un commit figé (voir le workflow) et n'est pas modifié. Licence du moteur : celle du dépôt OpenFrontIO.
