# Sessionized API

Backend NestJS de la plateforme **Sessionized** — application de coaching sportif permettant à un coach de planifier des séances et à un athlète d'analyser ses performances via l'upload de fichiers `.fit`.

---

## Concept

Sessionized met en relation des coachs et des athlètes autour de l'analyse de séances d'entraînement. L'athlète uploade son fichier `.fit` directement depuis sa montre (Garmin, Coros, Polar), le backend parse les données lap par lap et les compare au plan prescrit par le coach. Un **Warning Engine** génère automatiquement des alertes en cas d'écart significatif.

---

## Stack technique

| Couche | Technologie |
|---|---|
| Framework | NestJS (Node.js + TypeScript) |
| Base de données | PostgreSQL |
| ORM | Prisma |
| Authentification | JWT maison (Passport.js + bcrypt) |
| Upload fichiers | Multer |
| Parser FIT | fit-file-parser |
| Paiement | Stripe Connect |
| Temps réel | WebSockets (NestJS Gateway) |
| Tâches planifiées | NestJS Scheduler (cron) |
| Tâches asynchrones | BullMQ (Redis) + worker Python |

---

## Architecture

```
sessionized-api/
├── src/
│   ├── auth/              # JWT, stratégies Passport, guards, décorateurs
│   ├── users/             # Gestion des utilisateurs (ATHLETE / COACH)
│   ├── activities/        # Upload FIT, parsing, persistance
│   ├── plans/             # Séances planifiées et laps cibles
│   ├── analysis/          # Calcul CTL / ATL / TSB (formule Banister)
│   ├── warnings/          # Warning Engine — 4 familles de règles
│   ├── notifications/     # WebSocket Gateway — push temps réel
│   ├── stripe/            # Stripe Connect — abonnements et commission
│   ├── fatigue/           # Dépôt des analyses de fatigue dans Redis
│   └── prisma/            # Schema, migrations, PrismaService
├── fatigue-worker/        # Worker Python : détection de fatigue
├── prisma/
│   └── schema.prisma
├── scripts/
│   └── migrate.js         # bascule sur DATABASE_URL_UNPOOLED avant `prisma migrate`
└── .env.example
```

---

## Modèle de données principal

```
User (ATHLETE | COACH)
  ├── AthleteProfile       → coaché par un CoachProfile
  ├── CoachProfile         → gère N AthleteProfiles
  ├── CorosToken           → token API Coros (si accès accordé)
  └── Subscription         → abonnement Stripe actif

Activity (source : FIT | COROS)
  ├── Lap[]                → données lap par lap (allure, FC, cadence, puissance)
  ├── Warning[]            → alertes générées automatiquement
  ├── FatigueAssessment?   → état de fatigue après la séance (worker Python)
  └── PlannedSession?      → séance prescrite associée (optionnel)

TrainingLoad
  └── CTL / ATL / TSB      → calculé quotidiennement par cron
```

---

## Warning Engine

C'est le cœur métier de l'application. Déclenché automatiquement après chaque upload de fichier `.fit`, il analyse l'activité selon 4 familles de règles :

| Famille | Déclencheur | Exemple |
|---|---|---|
| **Intensité** | Lap trop rapide ou trop lent vs prescrit | Réalisé 1'33"/400m, prescrit 1'50" → critique |
| **Charge** | TSB < -25 ou pic ATL > 130% CTL | Surcharge chronique → récupération recommandée |
| **Pattern** | Même erreur sur 3 séances consécutives | Systématiquement trop rapide → revoir allures |
| **Récupération** | Moins de 18h entre deux séances intensives | Risque de blessure → délai insuffisant |

Chaque warning a une sévérité (`INFO`, `WARNING`, `CRITICAL`) et une suggestion concrète. Les warnings `CRITICAL` déclenchent une notification WebSocket en temps réel vers l'app coach.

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

Lancer en local (PowerShell), avec `REDIS_URL="redis://localhost:6379"` dans `.env` :

```powershell
docker run -d --name sessionized-redis -p 6379:6379 redis:7-alpine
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
- Le token JWT contient `{ sub, role, email }`
- Le rôle (`ATHLETE` ou `COACH`) est vérifié par un `RolesGuard` sur chaque endpoint
- Un athlète ne peut jamais accéder aux routes coach et vice versa
- Emails normalisés en minuscules (inscription, connexion, recherche)
- `POST /auth/login` et `POST /auth/register` limités à 10 requêtes/minute par IP (le reste de l'API à 300/minute)

### Sécurité HTTP

- En-têtes de sécurité via `helmet` (CSP, HSTS, `nosniff`…)
- CORS limité aux frontends listés dans `CORS_ORIGINS`, pour l'API REST comme pour le WebSocket du chat
- Payloads WebSocket du chat validés avec les mêmes règles que les DTO REST ; l'événement `typing` n'est relayé qu'à l'autre participant de la conversation
- Tokens Strava chiffrés en base (AES-256-GCM, clé `STRAVA_TOKEN_ENCRYPTION_KEY`)
- Variables d'environnement validées au démarrage (`src/config/env.validation.ts`) : l'API refuse de démarrer si la config est incomplète

---

## Source de données

L'athlète uploade manuellement son fichier `.fit` depuis son interface. Le backend :

1. Reçoit le fichier via `POST /activities/upload`
2. Calcule un hash SHA-256 pour détecter les doublons
3. Parse les laps avec `fit-file-parser`
4. Persiste l'activité et ses laps en base
5. Déclenche le Warning Engine
6. Notifie en temps réel via WebSocket

> Si l'API Coros est accordée, un second provider viendra brancher ses données sur le même pipeline sans modifier la logique métier.

### Import Strava (alternative à l'upload manuel)

Plutôt que d'uploader `.fit` + `.gpx` à la main, un athlète peut connecter son compte Strava et importer directement une activité :

1. `GET /strava/authorize` → génère l'URL OAuth Strava (le `state` est un JWT signé courte durée contenant l'`athleteId`, vérifié au retour)
2. L'athlète autorise l'accès sur strava.com, redirigé vers `GET /strava/callback` qui échange le `code` contre un token et le stocke chiffré (`StravaToken`, même pattern que `CorosToken`)
3. `GET /strava/activities` → liste les activités Strava récentes (pour un sélecteur côté front), avec un flag `alreadyImported`
4. `POST /strava/activities/:id/import` → récupère laps (`/activities/:id/laps`) + trace GPS et capteurs (`/activities/:id/streams`) auprès de l'API Strava, et alimente les mêmes tables `Activity`/`Lap`/`TrackPoint` que le pipeline `.fit` — aucun fichier `.gpx` séparé n'est nécessaire, Strava fournit position + FC/cadence/puissance dans un seul stream synchronisé.

---

## Paiement

Modèle marketplace via **Stripe Connect** :

- Le coach crée un compte Stripe Express lors de son onboarding
- L'athlète souscrit un abonnement mensuel au tarif fixé par le coach
- Stripe répartit automatiquement : **95% coach / 5% plateforme**
- Un webhook `invoice.paid` active l'accès de l'athlète côté backend

---

## Variables d'environnement

Copie `.env.example` en `.env` et remplis les valeurs (le détail de chacune est commenté dans le fichier) :

| Variable | Obligatoire | Description |
|---|---|---|
| `DATABASE_URL` | Oui | Connexion Postgres utilisée par l'app (connexion **poolée** si Neon) |
| `DATABASE_URL_UNPOOLED` | Non | Connexion **directe**, utilisée uniquement par `npm run migrate:*` (nécessaire avec Neon, inutile avec `prisma dev` en local) |
| `JWT_SECRET` | Oui | Secret de signature des tokens JWT — génère-en un avec `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` |
| `JWT_EXPIRES_IN` | Non (défaut `7d`) | Durée de validité des tokens |
| `PORT` | Non (défaut `3000`) | Mets `3001` pour matcher les frontends (voir plus bas) |
| `NODE_ENV` | Prod : `production` | Active les contrôles de config stricts, masque Swagger, fait confiance au proxy de l'hébergeur |
| `CORS_ORIGINS` | Prod : oui (dev : frontends locaux) | URLs des frontends autorisés, séparées par des virgules |
| `SWAGGER_ENABLED` | Non (défaut : `true` en dev, `false` en prod) | Force l'affichage de `/docs` |
| `TRUST_PROXY` | Non (défaut : `1` en prod, `0` en dev) | Nombre de reverse proxies devant l'API (IP réelle du client pour le rate limiting) |
| `REDIS_URL` | Non | File des analyses de fatigue (`redis://` ou `rediss://`). Vide : aucune analyse, le reste de l'API fonctionne |
| `STRAVA_CLIENT_ID` / `STRAVA_CLIENT_SECRET` / `STRAVA_REDIRECT_URI` | Non | Uniquement pour tester les routes `/strava/*` — créer une app sur https://www.strava.com/settings/api |
| `STRAVA_TOKEN_ENCRYPTION_KEY` | Oui si Strava est utilisé | Clé AES-256 (32 octets en base64) qui chiffre les tokens Strava en base — `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. **Même clé pour tous ceux qui partagent une base** : sinon les tokens des autres ne se déchiffrent plus |
| `ATHLETE_APP_URL` | Non (défaut `http://localhost:3000`) | URL de redirection après le callback OAuth Strava |

> Stripe et Coros sont mentionnés dans la stack technique cible du projet mais **pas encore implémentés** dans le code — aucune variable d'environnement associée n'est donc requise pour l'instant.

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

## Lancer en développement

```bash
# Installer les dépendances (régénère aussi automatiquement le client Prisma via postinstall)
npm install

# Configurer .env (voir section précédente)
cp .env.example .env

# Appliquer les migrations Prisma (bascule automatiquement sur la connexion directe)
npm run migrate:deploy

# Lancer le serveur
npm run start:dev
```

L'API est disponible sur `http://localhost:3001`, la doc Swagger sur `http://localhost:3001/docs`.

> Pour créer une nouvelle migration après avoir modifié `prisma/schema.prisma`, utilise `npm run migrate:dev` (équivalent de `prisma migrate dev`, mais avec la bonne connexion).

---

## Déploiement

L'API a besoin d'un process Node persistant (WebSocket du chat) : Render, Railway, Fly… — pas d'hébergement serverless type Vercel. Garder **une seule instance** (socket.io sans adapter Redis ne se partage pas entre instances).

| Étape | Commande |
|---|---|
| Build | `npm ci --include=dev && npm run build` |
| Migrations (avant chaque démarrage) | `npm run migrate:deploy` |
| Démarrage | `npm run start:prod` |
| Health check | `GET /` |

Le worker de fatigue se déploie comme un second service sans port HTTP (racine `fatigue-worker/`, build `pip install -r requirements.txt`, démarrage `python -m app.worker`), avec les mêmes `DATABASE_URL` et `REDIS_URL` que l'API. Redis doit être en `maxmemory-policy noeviction`, sinon des jobs peuvent disparaître.

- `--include=dev` est nécessaire : avec `NODE_ENV=production`, npm n'installe pas les devDependencies, dont `@nestjs/cli` qui sert au build.
- Utiliser une base (ou branche) Neon **dédiée** à la prod, avec `DATABASE_URL` (poolée) et `DATABASE_URL_UNPOOLED` (directe, pour les migrations).
- Variables minimales : `NODE_ENV=production`, `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `JWT_SECRET` (nouveau, ≥ 32 caractères), `CORS_ORIGINS`. Avec Strava : `STRAVA_CLIENT_ID`, `STRAVA_CLIENT_SECRET`, `STRAVA_REDIRECT_URI=https://<api>/strava/callback`, `STRAVA_TOKEN_ENCRYPTION_KEY`, `ATHLETE_APP_URL` — et mettre à jour l'« Authorization Callback Domain » de l'app Strava.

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