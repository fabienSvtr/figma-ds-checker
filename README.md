# DS Checker

Plugin Figma qui vérifie que les frames d'une ou plusieurs sections utilisent les variables publiées du Parsec Design System, et propose de les relier.

## Installer (mode développement)

Figma desktop > Plugins > Development > Import plugin from manifest... > `manifest.json`.
Le fichier analysé doit avoir la bibliothèque « Parsec Design System » activée.

## Utiliser

1. Actualiser le référentiel (variables publiées, mode Light).
2. Sélectionner des sections ou des frames, puis Analyser.
3. Synchroniser par ligne, par frame, ou tout. Ctrl+Z annule.

## Vérifié

Fill, stroke (couleur et épaisseur), padding, gap, opacité, effets, typographie, instances de composants locaux. Images et contenu des instances DS ignorés.

## Règles de synchro

- Rôle : texte -> `text-*`, frame -> `surface-*`, stroke -> `border-*`, icône -> `icon-*`.
- Aucun token exact : le plus proche, signalé « approximatif ».
- Plusieurs tokens possibles : pas de bouton.
- Élément dans une instance locale : la correction modifie le composant parent.
- Effets, typographie et instances locales : signalés, sans correction automatique.
