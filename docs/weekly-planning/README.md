# Planning Discord d’Erwayr

[Aperçu mobile simulé](apercu-mobile.png) · [Affiche en taille réelle](planning.png)

Le rendu d’exemple reprend les horaires du site pour la semaine du 14 au 20 décembre 2026.
Les jaquettes de [Moon Sweepers](https://static-cdn.jtvnw.net/ttv-boxart/195574289_IGDB-285x380.jpg)
et [Rocket League](https://static-cdn.jtvnw.net/ttv-boxart/30921-285x380.jpg) proviennent du CDN de Twitch.
Les fichiers de ce dossier servent uniquement à la revue visuelle.

## Envoi du lundi

Le bot prépare le brouillon à 9 h le lundi par défaut. La validation relit
`weekly_planning/current` et vérifie la semaine et l’empreinte du planning.
Les commandes Discord `!planningtest` et `!planningpreview` envoient respectivement
un test dans le salon des logs et un brouillon à valider dans le salon de modération.

Le bot compose le PNG en mémoire avec les fichiers de [l’affiche](../../assets/weekly-planning/).
Il recherche les [catégories Twitch](https://dev.twitch.tv/docs/api/reference/search)
d’après les titres des créneaux. Pour favoriser une correspondance exacte, utiliser
le nom du jeu en titre et placer les précisions dans la note. Le blason du Gardien
remplace les jaquettes indisponibles ou ambiguës. Le message affiche un seul
encadré avec l’affiche et ses horaires en texte alternatif. Un planning textuel
remplace l’affiche si le rendu échoue ou si Discord refuse la pièce jointe.
Pour afficher l’image, le bot doit pouvoir joindre des fichiers et
intégrer des liens dans les salons concernés.

## Vérification hors ligne

Depuis la racine du bot, exécuter `node --test test/weeklyPlanningPublisher.test.js test/weeklyPlanningCovers.test.js`.
Ces tests utilisent une base et des salons simulés.

## Sources graphiques

Le [bandeau](../../assets/weekly-planning/banner.png) a été généré une seule fois
avec l’outil Imagegen intégré, d’après les références du site ErwayrWebSite
`images/realm-920.webp` et `images/cards-collection/guardian.png`.
Le blason de secours provient de `images/optimized/cards-collection/guardian-thumb.webp`.
[Cinzel](https://github.com/google/fonts/tree/main/ofl/cinzel) et
[Outfit](https://github.com/google/fonts/tree/main/ofl/outfit) sont fournis avec leurs licences SIL OFL.

### Consigne de génération du bandeau

> Create one original breathtaking ultrawide 3:1 fantasy RPG key art header, without text, for the Erwayr community's weekly Twitch schedule. Reference 1 establishes the floating castle, crescent moon, enchanted valley and painterly finish. Reference 2 shows the Guardian emblem; reimagine the gleaming helmet with its sweeping crest and gold-edged armor as a real heroic character in the same fantasy world, dark navy enamel, rich sunlit gold trims, luminous cyan eyes, windblown deep blue cape. No badge, no insignia or words. Position a large friendly, heroic armored Guardian in three-quarter view on the FAR RIGHT, cropped bust, helmet centered at 80% width and 43% height, looking to the left over the schedule, head, crest and shoulders fully readable in the middle 70% of the image height. Behind the figure at 65% width, a small luminous floating golden citadel, waterfalls, stars, blue aurora and crescent. Refined hand-painted fantasy illustration with deep velvety midnight navy, lapis and rich golden rimlight, a few flecks of gold. CRITICAL layout: keep the entire left 55% very dark, very simple negative space, subtle soft atmospheric blue and navy mist with just a few tiny stars. Text will be added there later. All bright elements belong on the right. Edge-to-edge wide scenic art, no lettering whatsoever, no calendar, no UI, no logo, no borders, no shield in foreground. The image must work when cropped to a very wide panoramic banner.
