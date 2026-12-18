# E-Strips

E-Strips est un tableau de fiches de vol pour la simulation du contrôle aérien. Il suit le trafic IVAO de l’aérodrome actif et se lance sur ton ordinateur.

## Installation Windows x64

1. Télécharge `E-Strips-Windows.zip` dans la rubrique **Releases** du dépôt GitHub.
2. Clique droit sur le ZIP et choisis **Extraire tout**.
3. Ouvre le dossier extrait et double-clique sur **Lancer E-Strips.cmd**. Garde la fenêtre de lancement ouverte pendant ta session.

Le navigateur s’ouvre sur [E-Strips en local](http://127.0.0.1:4310/). Le ZIP contient Node.js et les dépendances. Une connexion Internet est nécessaire pour recevoir le trafic IVAO et consulter les publications en ligne.

## Installation depuis les sources

Installe [Node.js](https://nodejs.org/en/download) 22.13 ou une version plus récente. Télécharge ou clone le dépôt, puis ouvre un terminal dans le dossier qui contient `package.json`.

```powershell
npm.cmd ci
npm.cmd start
```

Sous macOS ou Linux, utilise `npm ci` puis `npm start`. Ouvre ensuite [E-Strips en local](http://127.0.0.1:4310/).

## Mises à jour automatiques

À partir de la version **1.2.0**, le lanceur Windows et `npm start` vérifient la dernière release stable du dépôt **Sklaz/STRIP-IVAO**. Au démarrage, E-Strips télécharge le nouveau code de l’application, vérifie son empreinte SHA-256 et l’installe dans un dossier séparé. Une coupure de réseau laisse la version locale disponible. Les données de simulation, le fichier `.env` et les documents de l’assistant restent sur ton ordinateur. Garde la même adresse et le même navigateur pour retrouver tes strips.

La mise à jour automatique utilise le lanceur et les dépendances déjà installés. Si une release change le lanceur ou demande de nouvelles dépendances, installe le ZIP Windows complet ou télécharge les sources de la release et relance `npm ci`. Pour arrêter les vérifications automatiques, ajoute `EFS_AUTO_UPDATE=0` à ton fichier `.env`.

### Publier une nouvelle version

1. Envoie les fichiers à jour sur GitHub, y compris `.github/workflows/mise-a-jour.yml` la première fois.
2. Dans **Releases**, publie une release stable avec un nouveau tag, par exemple `v1.2.0` pour la première version de ce lanceur. Joins le ZIP Windows si tu proposes un installateur complet.
3. GitHub Actions génère `E-Strips-Update.json` à partir des fichiers du tag et le joint à la release. Les installations compatibles récupèrent ce paquet au prochain lancement. [Déclenchement des workflows par une release](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#release)

Pour une release qui verrouille les pièces jointes dès sa publication, génère le paquet avec `node fabriquer-mise-a-jour.mjs v1.2.0` en adaptant le tag, puis joins `E-Strips-Update.json` au brouillon avant de le publier.

## Liaison avec Aurora

Dans Aurora, active **Settings → Other → Software → 3rd Party Software Access**. Clique sur **Lier Aurora** dans E-Strips. Si Aurora répond sur le même ordinateur, la liaison se fait automatiquement. Sinon, E-Strips propose de saisir l’adresse IPv4 privée du PC Aurora et préremplit la dernière adresse distante utilisée. Sous Windows, lance `ipconfig` sur le PC Aurora et lis l’adresse IPv4 de la carte Wi-Fi. Le pare-feu de ce PC doit autoriser les connexions entrantes sur le port TCP 1130 depuis le réseau local. [Documentation de l’API Aurora](https://wiki.ivao.aero/en/home/devops/manuals/Aurora-3rd-parties-documentation)

Les consignes d’altitude, de vitesse, de transpondeur, de point ou cap et de poste sont affichées sur les strips IVAO dont l’indicatif est présent dans Aurora. La liaison lit les données du radar et conserve la répartition des strips propre à E-Strips.

## Aide au contrôle

Le bouton **OUTILS** regroupe les réglages ci-dessous. Les réglages propres à un terrain (plages de codes, SID par piste, règles de postes) sont enregistrés par code OACI.

- **Mouvements proposés.** E-Strips lit la vitesse sol, le cap, l’état au sol et la phase IVAO de chaque avion. Quand un avion au parking dépasse 5 kt, son strip clignote avec « → ROULAGE ? ». Au-delà de 40 kt dans l’axe d’une piste, il propose « → DÉCOLLAGE ? ». À l’arrivée, il propose l’atterrissage, la piste dégagée, le roulage puis le parking. Un clic sur la proposition la valide et le × l’ignore. Par défaut, une fiche IVAO garde son état tant que tu ne valides pas. Le mode « Appliquer automatiquement » rétablit l’ancien comportement.
- **Contrôles de cohérence.** Un badge ⚠ CONTRÔLE, à la couleur ATTENTION, signale :
  - un RFL contraire à la règle semi-circulaire, d’après la route directe entre les deux terrains ;
  - un plan VFR à un niveau IFR ;
  - une SID incompatible avec la piste, selon la table du terrain ;
  - une piste hors service ;
  - un transpondeur attribué deux fois ou hors de la plage du terrain ;
  - un sillage incohérent avec le type avion.

  Un clic sur le badge affiche le détail.
- **Sillage au départ.** Après chaque décollage, un bandeau décompte l’espacement et les départs suivants sur la même piste affichent « SILLAGE m:ss ». Le minuteur applique les valeurs RECAT-EU ou OACI de la paire d’avions. Ajoute une minute pour un départ depuis une intersection.
- **Vent et pistes.** Le détail météo affiche les composantes de face, arrière et de travers pour chaque QFU, rafales comprises. Si le vent arrière dépasse la tolérance sur une piste en service, un bandeau propose la piste opposée, par exemple « ENVISAGER 26R ».
- **Clairance.** Le menu d’un strip ou la touche C prépare le texte en français, en anglais et en format texte IVAO à partir du plan de vol. Le texte reprend la destination, la SID, la piste, le niveau initial, le transpondeur et le QNH.
- **Strips immobiles.** Un indicateur ⏱ montre depuis combien de minutes un vol en mouvement n’a pas changé d’état ni de baie.
- **Postes de stationnement.** Les arrivées reçoivent une proposition « POSTE ? » selon des règles par compagnie, sillage, catégorie RECAT ou type. La fenêtre de poste affiche une mini-carte des postes OpenStreetMap et des pistes. [Overpass API](https://wiki.openstreetmap.org/wiki/Overpass_API)
- **Raccourcis clavier.** Appuie sur ? pour la liste. Les flèches sélectionnent un strip et Alt + flèches le déplacent. Les lettres S, R, A et Q ouvrent les champs, V valide la proposition et Suppr archive le strip.
- **Fenêtre tactile.** **FENÊTRE TACTILE** ouvre une seconde fenêtre aux strips agrandis pour un écran tactile. Les deux fenêtres partagent le même tableau.
- **Formation.** **FORMATION** lance des scénarios de trafic fictif programmés en mode simulation, arrêtés automatiquement à la prise de service, qui retire aussi leurs vols : vague de départs, vague d’arrivées, trafic mixte, urgence et plans de vol à corriger. Tu peux ensuite rejouer la session à partir du journal et exporter le débriefing en CSV.

## Multi-postes

Plusieurs postes E-Strips (SOL, TWR, APP…) peuvent partager les strips du même aérodrome en temps réel. Un strip posé dans la baie TWR sur le poste SOL apparaît dans la baie TWR de la tour. Chaque poste garde son affichage de baies.

1. Sur le PC hôte, ouvre **MULTI-POSTES** puis **HÉBERGER UNE SESSION**. E-Strips ouvre un relais WebSocket sur le port TCP 4311 et affiche les adresses du réseau local ainsi qu’un code de session. Sous Windows, autorise Node.js dans le pare-feu pour les réseaux privés uniquement.
2. Sur chaque autre poste, ouvre **MULTI-POSTES**, saisis l’adresse de l’hôte, le code et le nom du poste, puis **CONNECTER**.
3. Sur un téléphone ou une tablette connecté au même Wi-Fi, ouvre dans le navigateur le lien affiché par le PC hôte, par exemple `http://192.168.1.20:4311/#code=ABCD-EFGH`. Le lien contient le code : le poste distant se connecte seul et suit l’aérodrome du PC hôte. Il ne charge ni IVAO, ni Aurora, ni l’assistant.

La simulation et le service IVAO d’un même aérodrome utilisent des salles séparées : les strips d’exercice ne rejoignent jamais une session réelle. En service, **PRISE DE SERVICE → RETIRER ET RECHARGER IVAO** supprime les fiches qui ne viennent pas d’IVAO et recharge le trafic en ligne.

Seuls les strips, leur ordre et les mouvements de piste transitent par le relais, qui sert aussi la page du poste distant. Le reste de E-Strips continue d’écouter uniquement sur `127.0.0.1` : l’adresse `http://IP:4310` ne répond pas depuis un autre appareil, c’est normal. Si le téléphone n’arrive pas à ouvrir le lien, vérifie que le relais est hébergé, que le pare-feu Windows autorise Node.js sur le réseau privé, et que le Wi-Fi n’isole pas les appareils (réseau invité). Pour changer le port du relais, ajoute `EFS_SYNC_PORT` à ton fichier `.env`. Pour deux postes sur le même PC, utilise deux navigateurs ou deux profils, car les fenêtres d’un même profil partagent leur tableau.

## Sauvegardes

Garde la même adresse dans ton navigateur pour retrouver tes sauvegardes et ton historique. Pour transférer tes préférences vers un autre ordinateur, ouvre **Paramètres → Profil de configuration**. Le profil contient les baies, les couleurs et les réglages IVAO. L’export de session est disponible séparément pour transférer aussi les fiches et les données de l’aérodrome.

## Assistant ATC

L’horloge locale utilise les coordonnées de l’aérodrome et la bibliothèque embarquée `@photostructure/tz-lookup` 11.7.0 (CC0). Le navigateur applique les règles du fuseau horaire à la date affichée. [Bibliothèque de fuseaux horaires](https://github.com/photostructure/tz-lookup/tree/11.7.0)

**Poser la question** fonctionne sans clé API. L’assistant répond directement aux demandes prises en charge, par exemple « fréquence approche », « altitude de transition », « LDA piste 26 gauche », « liste des approches de précision » ou « QNH et vent ». Il cite la publication et la section dont provient la donnée, ou les cartes correspondantes. Les données de piste et les cartes de l’eAIP du SIA couvrent la France métropolitaine. Les METAR et TAF sont consultés auprès de l’Aviation Weather Center. [eAIP du SIA](https://www.sia.aviation-civile.gouv.fr/produits-numeriques-en-libre-disposition/eaip.html) · [API de l’Aviation Weather Center](https://aviationweather.gov/data/api/)

Pour faire rédiger les réponses sur ton PC, installe Ollama pour Windows et télécharge un modèle, par exemple avec `ollama pull qwen2.5:7b`. Copie `.env.example` vers `.env`, renseigne `OLLAMA_MODEL=qwen2.5:7b` et relance `npm.cmd start`. L’assistant contacte le moteur à l’adresse locale `127.0.0.1:11434`. [Ollama pour Windows](https://docs.ollama.com/windows)

Pour activer la recherche Web sur les sites AIS et IVAO reconnus, renseigne aussi `OPENAI_API_KEY` dans `.env`. Ce service reçoit la question et le code OACI quand une recherche supplémentaire est nécessaire. Si seul OpenAI est configuré, le service reçoit aussi le contexte choisi et les passages utiles pour la synthèse. L’historique reste dans le navigateur, séparé par code OACI. [Recherche Web OpenAI](https://developers.openai.com/api/docs/guides/tools-web-search)

L’assistant charge automatiquement le document associé au bouton **MANEX** de l’aérodrome. Il conserve une copie des MANEX consultés dans `.atc-ai-data/manex`. En cas de coupure réseau, il indique la date de la copie qu’il utilise. [Catalogue IVAO France](https://wiki.ivao.fr/books/manex-aeroports-civils)

Tu peux aussi compléter le MANEX avec des PDF ou extraits TXT dans **Documentation de l’aérodrome**. Indique le lien éditeur et les dates de validité lorsqu’ils figurent dans la publication. La bibliothèque locale est enregistrée dans `.atc-ai-data`. Pour une carte ou un document numérisé, choisis le PDF et le numéro de page dans **Contexte et sources**. Seule cette page est transmise pour l’analyse visuelle. [Entrées PDF OpenAI](https://developers.openai.com/api/docs/guides/file-inputs)

La recherche en ligne consulte une liste de domaines AIS et, pour une demande explicitement IVAO, sa documentation de simulation. L’indexation du Web varie selon les publications. Pour les NOTAM en vigueur, consulte le briefing officiel ou importe un bulletin pertinent et daté. Une date déclarée lors de l’import permet d’afficher un avertissement de validité et ne constitue pas une vérification de la version auprès de l’éditeur. Cet assistant est destiné à la simulation et à l’apprentissage. [SIA France](https://www.sia.aviation-civile.gouv.fr/nousconnaitre) · [Recherche Web OpenAI](https://developers.openai.com/api/docs/guides/tools-web-search)
