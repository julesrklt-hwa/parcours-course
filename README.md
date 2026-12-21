# Boucles de course

App web (pensée pour le téléphone) qui propose des parcours de course à pied autour d'un point de départ, selon une distance et un dénivelé voulus, en privilégiant de **vraies montées** (au moins 60 m de D+ d'un seul tenant, 6 % de moyenne).

- **Boucle** : parcours qui passe par les montées repérées autour du départ (curseur « priorité aux grosses montées », passages épinglés).
- **Côtes** : répétitions d'une même montée (choisie sur la carte ou automatiquement), approche et retour compris.
- **D+ utile** : le dénivelé fait dans de vraies montées, affiché à côté du D+ total.
- **Je cours** : position GPS sur le tracé, km et D+ restants, alerte si on s'écarte.
- **GPX** : export pour une montre ou une autre appli.

Aucune clé d'API : itinéraires [BRouter](https://brouter.de) (OpenStreetMap), relief [Terrain Tiles](https://registry.opendata.aws/terrain-tiles/), adresses [Photon](https://photon.komoot.io), carte OpenTopoMap. Aucune donnée personnelle n'est stockée ailleurs que dans le navigateur.

Fichiers : `engine.js` (relief, détection des montées, notation, sans dépendance), `app.js` (interface), `index.html`, `style.css`.
