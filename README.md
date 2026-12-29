# Sessionized API

Backend NestJS de la plateforme **Sessionized** — application de coaching sportif permettant à un coach de planifier des séances et à un athlète d'analyser ses performances via l'upload de fichiers `.fit` ou l'import de ses activités Strava.

---

## Concept

Sessionized met en relation des coachs et des athlètes autour de l'analyse de séances d'entraînement. Le coach construit un plan (séances prescrites, jours de course) ; l'athlète importe ses activités, soit en uploadant le fichier `.fit` de sa montre (Garmin, Coros, Polar), soit depuis Strava. Le backend parse les données lap par lap et calcule :

- l'intensité de chaque lap et le temps passé dans chaque zone de fréquence cardiaque ;
- l'analyse de la réponse aérobie d'une séance (dérive allure / FC) ;
- la charge d'entraînement dans le temps (CTL / ATL / TSB, modèle de Banister), calculée à la demande.

---

## Stack technique

| Couche | Technologie |
|---|---|
| Framework | NestJS (Node.js + TypeScript) |
| Base de données | PostgreSQL |
| Base clé-valeur | Redis (ioredis) — limitation des tentatives de connexion, révocation des jetons |
| ORM | Prisma |
| Authentification | JWT maison (Passport.js + bcrypt) |
| Upload fichiers | Multer |
| Parser FIT | fit-file-parser |
| Intégration externe | API Strava (OAuth 2.0) |
| Tâches asynchrones | BullMQ (Redis) + worker Python |

---

## Architecture

```
sessionized-api/
├── src/
│   ├── auth/              # Inscription, connexion, JWT, guards, politique de mots de passe
│   ├── users/             # Comptes ATHLETE / COACH, profils, relation coach-athlète, données personnelles (RGPD)
│   ├── activities/        # Upload .fit/.gpx, parsing, déduplication, analyse (zones FC, réponse aérobie)
│   ├── plans/             # Plans d'entraînement
│   ├── workouts/          # Séances prescrites et leurs laps cibles
│   ├── race-days/         # Jours de course d'un plan
│   ├── training-load/     # Charge d'entraînement CTL / ATL / TSB
│   ├── fatigue/           # Dépôt des analyses de fatigue dans Redis
│   ├── strava/            # OAuth Strava, import et synchronisation des activités
│   ├── health/            # GET /health (base et Redis)
│   ├── redis/             # Client Redis partagé
│   ├── prisma/            # PrismaService, garde-fou des migrations
│   ├── config/            # Validation des variables d'environnement
│   └── common/            # Intercepteur de logs, transformations
├── fatigue-worker/        # Worker Python : détection de fatigue
├── prisma/
│   ├── schema.prisma
│   └── migrations/
├── scripts/
│   └── migrate.js         # bascule sur DATABASE_URL_UNPOOLED avant `prisma migrate`
└── .env.example
```

---

## Modèle de données principal

```
User (ATHLETE | COACH)
  ├── AthleteProfile       → coaché par un CoachProfile, zones FC et d'allure
  │     ├── StravaToken    → jetons OAuth Strava, chiffrés
  │     ├── Activity[]     → séances réalisées (source : FIT | STRAVA | COROS)
  │     │     ├── Lap[]         → données lap par lap (allure, FC, cadence, puissance, intensité, départ sur la trace)
  │     │     ├── TrackPoint[]  → échantillons seconde par seconde (FC, allure, position)
  │     │     ├── RoutePoint[]  → trace GPS issue du .gpx
  │     │     └── FatigueAssessment? → état de fatigue après la séance (worker Python)
  │     ├── Plan[]         → plans du coach
  │     │     ├── Workout[]  → séances prescrites et leurs WorkoutLap[]
  │     │     └── RaceDay[]  → jours de course
  │     └── TrainingLoad[] → points CTL / ATL / TSB
  └── CoachProfile         → gère N AthleteProfiles, notes reçues (CoachRating)
```

`Warning`, `Subscription` et `CorosToken` existent dans le schéma pour les évolutions décrites plus bas, mais aucun code ne les alimente encore.

---

## Évolutions identifiées (hors périmètre actuel)

- **Moteur d'alertes** : comparer chaque activité à la séance prescrite et générer des alertes (intensité, charge, répétition d'une même erreur, récupération insuffisante) avec une sévérité `INFO`, `WARNING` ou `CRITICAL`. La table `Warning` et ses énumérations sont prêtes ; ni service ni route ne les utilisent.
- **Paiement** : abonnement de l'athlète à son coach via Stripe Connect (modèle marketplace). Table `Subscription` prête, aucune intégration.
- **Import Coros** : second fournisseur branché sur le même pipeline que le `.fit` si Coros ouvre son API.
- **Chat** : retiré le 08/11/2026 (tables supprimées par la migration `20261108090000_drop_chat`). Il exposait le JWT de session au JavaScript du front pour ouvrir le WebSocket ; une réintroduction passerait par un jeton dédié, court et à usage unique.

---

## Détection de fatigue

Asynchrone, après chaque import (upload `.fit` ou Strava) :

```
import → NestJS ──job──> Redis (file « fatigue ») ──> worker Python ──> Postgres (FatigueAssessment)
```

NestJS place dans le job la charge des sept derniers jours ; le worker applique les règles et écrit une ligne par activité. Un job en échec est retenté (5 tentatives au total).

| Raison | Condition |
|---|---|
| `LOW_FRESHNESS` | CTL − ATL < −25, séance comprise |
| `LOAD_SPIKE` | ATL > 130 % de la CTL |
| `HIGH_MONOTONY` | Monotonie de Foster (moyenne / écart-type sur 7 jours) > 2 |

Aucune raison : `OK` ; une : `WARNING` ; deux ou plus : `CRITICAL`. Moins de 42 jours d'historique : `INSUFFICIENT_DATA`. Ces seuils sont des conventions, pas un avis médical.

`GET /activities/:id/fatigue` renvoie le résultat (athlète propriétaire ou son coach), ou `{ analyzed: false }` tant qu'il n'existe pas.

Lancer en local (PowerShell) :

```powershell
docker compose up -d redis
cd fatigue-worker
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python -m pytest          # tests des règles
python -m app.worker      # lit le .env de l'API
```

Le worker attend une `DATABASE_URL` en `postgresql://` : l'URL `prisma+postgres://` de `prisma dev` n'est pas prise en charge.

---

## Authentification

JWT maison — pas d'IDP externe (pas d'Auth0).

- L'utilisateur s'inscrit avec email + mot de passe
- Politique de mots de passe de la CNIL (délibération n° 2022-100, cas « mot de passe et restriction d'accès », puisque les connexions sont limitées) : au moins 8 caractères mêlant 3 types parmi majuscules, minuscules, chiffres et caractères spéciaux, ou une phrase d'au moins 5 mots, ou au moins 16 chiffres. Refusés aussi : mots de passe courants ou prévisibles, et ceux qui contiennent le nom, l'e-mail ou le nom du service. Le message d'erreur donne la raison du refus ([src/auth/password-policy.ts](src/auth/password-policy.ts)). La règle s'applique à l'inscription, pas à la connexion des comptes existants
- Le token JWT contient `{ sub, role, email }` et un identifiant unique `jti`
- `POST /auth/logout` révoque le jeton présenté : son `jti` est inscrit dans Redis (`revoked-jwt:<jti>`) jusqu'à l'expiration du jeton, et toute route le refuse ensuite (401). Les autres sessions du compte restent ouvertes. Si Redis est en panne, la vérification laisse passer (même choix que la limitation des tentatives) et la déconnexion répond 503
- Le rôle (`ATHLETE` ou `COACH`) est vérifié par un `RolesGuard` sur chaque endpoint
- Un athlète ne peut jamais accéder aux routes coach et vice versa
- Emails normalisés en minuscules (inscription, connexion, recherche)
- `POST /auth/login` et `POST /auth/register` limités à 10 requêtes/minute par IP (le reste de l'API à 300/minute)

### Sécurité HTTP

- En-têtes de sécurité via `helmet` (CSP, HSTS, `nosniff`…)
- CORS limité aux frontends listés dans `CORS_ORIGINS`
- Tokens Strava chiffrés en base (AES-256-GCM, clé `STRAVA_TOKEN_ENCRYPTION_KEY`)
- Variables d'environnement validées au démarrage (`src/config/env.validation.ts`) : l'API refuse de démarrer si la config est incomplète
- Swagger (`/docs`) masqué par défaut en production
- Quota de l'API Strava (partagé par tous les athlètes) : un 429 de Strava renvoie un 503 `STRAVA_RATE_LIMITED` avec `retryAfterSec`, et suspend les appels jusqu'à la réinitialisation de la fenêtre (quart d'heure suivant, ou minuit UTC si le quota du jour est épuisé)

---

## Source de données

L'athlète uploade manuellement son fichier `.fit` depuis son interface. Le backend :

1. Reçoit le fichier via `POST /activities/upload`
2. Calcule un hash SHA-256 pour détecter les doublons
3. Parse les laps avec `fit-file-parser`
4. Persiste l'activité, ses laps et ses points de mesure en base

### Import Strava (alternative à l'upload manuel)

Plutôt que d'uploader `.fit` + `.gpx` à la main, un athlète peut connecter son compte Strava et importer directement une activité :

1. `GET /strava/authorize` → génère l'URL OAuth Strava (le `state` est un JWT signé courte durée contenant l'`athleteId`, vérifié au retour)
2. L'athlète autorise l'accès sur strava.com, redirigé vers `GET /strava/callback` qui échange le `code` contre un token et le stocke chiffré (`StravaToken`, même pattern que `CorosToken`)
3. `GET /strava/activities` → liste les activités Strava récentes (pour un sélecteur côté front), avec un flag `alreadyImported`
4. `POST /strava/activities/:id/import` → récupère laps (`/activities/:id/laps`) + trace GPS et capteurs (`/activities/:id/streams`) auprès de l'API Strava, et alimente les mêmes tables `Activity`/`Lap`/`TrackPoint` que le pipeline `.fit` — aucun fichier `.gpx` séparé n'est nécessaire, Strava fournit position + FC/cadence/puissance dans un seul stream synchronisé.

---

## Variables d'environnement

Copie `.env.example` en `.env` et remplis les valeurs (le détail de chacune est commenté dans le fichier) :

| Variable | Obligatoire | Description |
|---|---|---|
| `DATABASE_URL` | Oui | Connexion Postgres utilisée par l'app (connexion **poolée** si Neon) |
| `DATABASE_URL_UNPOOLED` | Non | Connexion **directe**, utilisée uniquement par `npm run migrate:*` (nécessaire avec Neon, inutile avec `prisma dev` en local) |
| `JWT_SECRET` | Oui | Secret de signature des tokens JWT — génère-en un avec `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` |
| `JWT_EXPIRES_IN` | Non (défaut `7d`) | Durée de validité des tokens |
| `REDIS_URL` | Oui | Redis qui compte les tentatives de connexion (5 par compte et par 15 min) et porte la file des analyses de fatigue. En local : `redis://localhost:6379` avec `docker compose up -d redis` ; en prod : Redis managé, URL en `rediss://` (TLS). Si Redis tombe, l'API continue de fonctionner sans cette limitation |
| `PORT` | Non (défaut `3000`) | Mets `3001` pour matcher les frontends (voir plus bas) |
| `NODE_ENV` | Prod : `production` | Active les contrôles de config stricts, masque Swagger, fait confiance au proxy de l'hébergeur |
| `CORS_ORIGINS` | Prod : oui (dev : frontends locaux) | URLs des frontends autorisés, séparées par des virgules |
| `SWAGGER_ENABLED` | Non (défaut : `true` en dev, `false` en prod) | Force l'affichage de `/docs` |
| `TRUST_PROXY` | Non (défaut : `1` en prod, `0` en dev) | Nombre de reverse proxies devant l'API (IP réelle du client pour le rate limiting) |
| `STRAVA_CLIENT_ID` / `STRAVA_CLIENT_SECRET` / `STRAVA_REDIRECT_URI` | Non | Uniquement pour tester les routes `/strava/*` — créer une app sur https://www.strava.com/settings/api |
| `STRAVA_TOKEN_ENCRYPTION_KEY` | Oui si Strava est utilisé | Clé AES-256 (32 octets en base64) qui chiffre les tokens Strava en base — `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. **Même clé pour tous ceux qui partagent une base** : sinon les tokens des autres ne se déchiffrent plus |
| `ATHLETE_APP_URL` | Non (défaut `http://localhost:3000`) | URL de redirection après le callback OAuth Strava |

> Stripe et Coros font partie des évolutions identifiées et ne sont **pas implémentés** : aucune variable d'environnement associée n'est requise.

### D'où vient `DATABASE_URL` ?

Le projet utilise une base **PostgreSQL hébergée sur Neon**, partagée entre les contributeurs (projet `Sessionized`), plutôt qu'une base par machine.

**Si tu rejoins le projet** :
1. Demande à un membre de l'équipe de t'inviter sur l'organisation Neon `Sessionized` (organization ID `org-patient-unit-17777478`).
2. Installe et authentifie le CLI Neon, puis lie le projet et récupère les variables :
   ```bash
   npx neon@latest auth
   npx neon@latest link          # sélectionne l'org "Sessionized" / projet "Sessionized"
   npx neon@latest env pull      # écrit DATABASE_URL et DATABASE_URL_UNPOOLED dans .env
   ```
   (Un fichier `.neon` déjà présent dans le repo pointe vers le bon projet — `link` devrait le détecter automatiquement.)

**Si tu veux juste bosser en local sans toucher à la base partagée** (ex. pour un test destructif) :
```bash
npx prisma dev --detach   # affiche directement l'URL prisma+postgres://... à coller dans DATABASE_URL
```
Dans ce cas, laisse `DATABASE_URL_UNPOOLED` vide — inutile en local.

---

### Rôles PostgreSQL : propriétaire et application

Deux rôles, selon le principe du moindre privilège :

| Rôle | Connexion | Droits |
|---|---|---|
| Propriétaire (rôle Neon par défaut) | `DATABASE_URL_UNPOOLED`, migrations uniquement | Tous, schéma compris |
| `sessionized_app` | `DATABASE_URL`, l'API | `SELECT`, `INSERT`, `UPDATE`, `DELETE` sur les tables ; lecture seule de `_prisma_migrations` ; ni `CREATE`, ni `ALTER`, ni `DROP`, ni `TRUNCATE` |

Une injection SQL qui passerait malgré Prisma ne pourrait donc ni supprimer ni créer de table. Création ou mise à jour du rôle, avec la connexion du propriétaire (idempotent) :

```bash
APP_DB_PASSWORD='<mot de passe fort>' npm run db:grant-app-role
```

Les tests e2e tournent sous ce rôle, et vérifient qu'il ne peut pas modifier le schéma ([test/security.e2e-spec.ts](test/security.e2e-spec.ts), bloc « A05 — Moindre privilège en base »).

### Jeu de données de démonstration

```bash
npm run db:seed
```

Crée un coach, deux athlètes qu'il suit, un plan de dix semaines (préparation d'un 10 km) et six semaines de séances réalisées, avec laps et points de mesure toutes les 5 s ([prisma/seed.ts](prisma/seed.ts)). Les dates suivent le jour d'exécution. Idempotent : seuls les comptes `@demo.test` sont supprimés puis recréés. Refusé si `NODE_ENV=production`. Aucune donnée réelle (noms inventés, trace GPS synthétique).

| Compte | Rôle |
|---|---|
| `claire.martin@demo.test` | Coach |
| `camille.durand@demo.test` | Athlète, plan et une vingtaine de séances |
| `hugo.lefevre@demo.test` | Athlète, 3 séances |

Mot de passe commun : `Tempo-Fartlek-2026`.

---

## Lancer en développement

```bash
# Installer les dépendances (régénère aussi automatiquement le client Prisma via postinstall)
npm install

# Configurer .env (voir section précédente)
cp .env.example .env

# Démarrer Redis (Docker requis)
docker compose up -d redis

# Appliquer les migrations Prisma (bascule automatiquement sur la connexion directe)
npm run migrate:deploy

# Lancer le serveur
npm run start:dev
```

L'API est disponible sur `http://localhost:3001`, la doc Swagger sur `http://localhost:3001/docs`.

> Pour créer une nouvelle migration après avoir modifié `prisma/schema.prisma`, utilise `npm run migrate:dev` (équivalent de `prisma migrate dev`, mais avec la bonne connexion).

---

## Tests

```bash
# Tests unitaires (aucun service requis)
npm test
npm run test:cov        # avec rapport de couverture dans coverage/

# Tests e2e et de sécurité : vraie application, vrai PostgreSQL, vrai Redis
docker compose up -d redis postgres-test
npm run test:e2e
```

- Les tests e2e tournent sur le conteneur `postgres-test` (port 5433, données en mémoire), **jamais sur la base Neon du `.env`** : `test/e2e-env.ts` refuse toute base non locale. Les migrations y sont appliquées automatiquement avant les tests. `E2E_DATABASE_URL` et `E2E_REDIS_URL` permettent de viser d'autres services locaux.
- [test/security.e2e-spec.ts](test/security.e2e-spec.ts) couvre le contrôle d'accès (IDOR, rôles, élévation de privilège), les jetons JWT (expiré, modifié, mal signé, `alg: none`, `state` OAuth réutilisé), la force brute sur la connexion, la validation des entrées et des uploads, les en-têtes de sécurité et le CORS.
- `test:e2e` lance Jest avec `--experimental-vm-modules` : le client Prisma 7 charge son moteur de requêtes (WASM) par un `import()` dynamique, que Jest refuse sans ce drapeau.

### Intégration continue

[.github/workflows/ci.yml](.github/workflows/ci.yml) s'exécute sur chaque PR et chaque push sur `master` : `npm ci`, lint (`npm run lint:check`, sans correction automatique), build, tests unitaires avec couverture, tests e2e sur des services PostgreSQL et Redis jetables, contrôle que les migrations produisent exactement `schema.prisma` (`prisma migrate diff --exit-code`), audit des dépendances de production (`npm audit --omit=dev --audit-level=high`), puis construction de l'image Docker. Dependabot ([.github/dependabot.yml](.github/dependabot.yml)) propose chaque semaine les mises à jour npm, GitHub Actions et de l'image Node.

---

## Déploiement

L'API tourne comme un process Node persistant (Render, Railway, Fly…). Elle est sans état : les compteurs de tentatives de connexion et les jetons révoqués sont dans Redis, ce qui permet plusieurs instances derrière un répartiteur de charge.

| Étape | Commande |
|---|---|
| Build | `npm ci --include=dev && npm run build` |
| Migrations (étape distincte, une fois par déploiement, avant de démarrer la nouvelle version) | `npm run migrate:deploy` |
| Démarrage | `npm run start:prod` |
| Health check | `GET /health` : 200 si la base répond (`status` `ok`, ou `degraded` si Redis est en panne), 503 sinon |

Le worker de fatigue se déploie comme un second service sans port HTTP (racine `fatigue-worker/`, build `pip install -r requirements.txt`, démarrage `python -m app.worker`), avec les mêmes `DATABASE_URL` et `REDIS_URL` que l'API. Redis doit être en `maxmemory-policy noeviction`, sinon des jobs peuvent disparaître.

- `--include=dev` est nécessaire : avec `NODE_ENV=production`, npm n'installe pas les devDependencies, dont `@nestjs/cli` qui sert au build.
- Utiliser une base (ou branche) Neon **dédiée** à la prod, avec `DATABASE_URL` (poolée, rôle `sessionized_app`) et `DATABASE_URL_UNPOOLED` (directe, rôle propriétaire, pour les migrations). Voir « Rôles PostgreSQL ».
- Variables minimales : `NODE_ENV=production`, `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `JWT_SECRET` (nouveau, ≥ 32 caractères), `CORS_ORIGINS`, `REDIS_URL`. Avec Strava : `STRAVA_CLIENT_ID`, `STRAVA_CLIENT_SECRET`, `STRAVA_REDIRECT_URI=https://<api>/strava/callback`, `STRAVA_TOKEN_ENCRYPTION_KEY`, `ATHLETE_APP_URL` — et mettre à jour l'« Authorization Callback Domain » de l'app Strava.
- Redis sur Render : créer un **Key Value** dans la même région que l'API, sans IP autorisée en externe, et copier son URL **interne** dans `REDIS_URL`.

### Avec Docker

Un `Dockerfile` multi-stage est fourni à la racine :

```bash
docker build -t sessionized-api .
docker run -p 3000:3000 --env-file .env sessionized-api
```

Le conteneur ne lance que l'API : il n'applique **pas** les migrations (voir ci-dessous). L'image définit `NODE_ENV=production` : il faut donc les mêmes variables que ci-dessus.

Le process tourne sous l'utilisateur non privilégié `node` (uid 1000), et un `HEALTHCHECK` interroge `GET /health` toutes les 30 secondes : `docker ps` affiche `healthy`, ou `unhealthy` après trois échecs.

> Dans un conteneur, `localhost` désigne le conteneur lui-même : pour joindre le Redis de `docker compose` depuis `docker run`, utilise `REDIS_URL=redis://host.docker.internal:6379`.

### Migrations : une étape de déploiement distincte

Les migrations s'appliquent **une fois par déploiement**, avec la même image, **avant** de démarrer la nouvelle version :

```bash
docker run --rm --env-file .env.production sessionized-api node scripts/migrate.js deploy
```

Chez l'hébergeur, c'est la commande de pré-déploiement (Render : *Pre-Deploy Command* ; Fly.io : `release_command` ; Railway : *Pre-Deploy Command*) : `node scripts/migrate.js deploy`. Elle a besoin de `DATABASE_URL_UNPOOLED` (connexion directe Neon).

- **Pourquoi pas au démarrage** : une migration lancée par chaque conteneur qui (re)démarre couple deux opérations de nature différente. Une migration en échec fait alors redémarrer l'API en boucle, et le code applicatif doit avoir les droits de modifier le schéma. Prisma Migrate pose bien un verrou PostgreSQL (`pg_advisory_lock`) contre deux migrations simultanées, mais ne règle pas ce couplage.
- **Garde-fou** : au démarrage, l'API compare les migrations livrées dans l'image à celles de la table `_prisma_migrations`. S'il en manque une, elle refuse de démarrer en la nommant ([src/prisma/pending-migrations.ts](src/prisma/pending-migrations.ts)) : un oubli de l'étape fait échouer le déploiement de façon visible, au lieu d'exécuter le nouveau code sur l'ancien schéma.
- **Avant la production** : chaque PR applique toutes les migrations sur une base vierge (tests e2e) et vérifie que le schéma obtenu est exactement `schema.prisma` (`prisma migrate diff --exit-code`, voir « Intégration continue »). Pour une migration délicate, l'appliquer d'abord sur une branche Neon copiée de la production.

### Sauvegarde et restauration

- **Production (Neon)** : restauration de la base à un instant donné (*point-in-time restore*), dans la fenêtre d'historique de l'offre Neon. C'est la parade à une migration destructive ou à une suppression accidentelle.
- **Sauvegarde logique**, indépendante de l'hébergeur, avant une migration délicate ou pour archiver :

  ```bash
  pg_dump --format=custom --no-owner --no-privileges "$DATABASE_URL_UNPOOLED" > sessionized-$(date +%F).dump
  pg_restore --no-owner --no-privileges --exit-on-error --dbname="<base vierge>" sessionized-AAAA-MM-JJ.dump
  APP_DB_PASSWORD='…' npm run db:grant-app-role   # droits du rôle applicatif sur la base restaurée
  ```

  `pg_dump` doit être d'une version au moins égale à celle du serveur (PostgreSQL 17). Le fichier contient des données de santé : il se chiffre et se stocke hors du dépôt.
- **Procédure testée** : [scripts/backup-restore-check.sh](scripts/backup-restore-check.sh) sauvegarde la base de test, la restaure dans une base vierge et compare table par table le nombre de lignes et une empreinte MD5 du contenu. Il échoue au moindre écart (vérifié en supprimant une ligne de la copie).

### Retour arrière

Prisma Migrate n'a pas de migration descendante : le retour arrière repose sur des **migrations rétrocompatibles** (*expand/contract*).

1. Une version ne fait qu'**ajouter** : table, colonne facultative ou avec valeur par défaut. Supprimer ou renommer se fait dans une version ultérieure, quand plus aucun code déployé n'utilise l'ancien élément.
2. L'image précédente fonctionne donc sur le nouveau schéma : revenir en arrière, c'est **redéployer l'image N−1** sans toucher à la base. Le garde-fou le permet : il tolère en base des migrations plus récentes que le code.
3. Migration destructive ou erronée : restaurer la base Neon à l'instant précédant le déploiement (restauration à un instant donné), ou livrer une migration corrective. Une migration en échec se marque avec `npx prisma migrate resolve --rolled-back <nom>` une fois la base remise en état.

---

## Frontends associés

| App | Repo | URL de dev |
|---|---|---|
| Athlète | `sessionized-athlete` | `http://localhost:3000` |
| Coach | `sessionized-coach` | `http://localhost:3002` |

Les deux frontends consomment cette API via la variable d'environnement `NEXT_PUBLIC_API_URL`.

---

## Projet académique

Développé dans le cadre du projet de fin d'année **Holberton School** (décembre 2026).