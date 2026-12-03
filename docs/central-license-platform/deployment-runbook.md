# OmniKes — guide de déploiement de la plateforme centrale de licences

## 0. Règles de sécurité et périmètre

Ce guide déploie uniquement le service de licences. Il ne déploie pas le POS et ne déplace aucune donnée locale.

- Les ventes, stocks, clients, paiements et utilisateurs POS restent dans la base PostgreSQL locale de chaque installation.
- Le service central ne conserve que les métadonnées commerciales et de licence.
- Une indisponibilité du Worker ou de Supabase ne doit jamais bloquer la caisse locale.
- Ne pas activer de vrais clients payants avant la recette complète de la section 8.
- Ne jamais appliquer les migrations de `deploy/license-platform/supabase` à une base POS client.
- Ne jamais enregistrer une clé privée, un mot de passe, une clé service-role ou un code d'activation dans Git, un ticket, un journal ou une capture d'écran.

## 1. Architecture cible

| Composant | Hébergement | Données / responsabilité |
|---|---|---|
| Site public | GitHub Pages existant | Présentation et téléchargements, sans secret |
| API licences | Cloudflare Worker `omnikes-license-api` | Activation, heartbeat, signature des licences |
| Base centrale | Projet Supabase dédié | Organisations, abonnements, installations, codes et audit |
| Portail opérateur | Servi par le Worker à `/operator/` | Provisionnement et gestion des licences, protégé par Cloudflare Access |
| POS client | Windows, PostgreSQL local | Données commerciales locales, indépendantes du service central |

**Le domaine personnalisé n'est pas un prérequis technique.** Le Worker et le client utilisent deux notions distinctes :
- l'URL de transport (`OMNIKES_LICENSE_API_URL`), qui peut temporairement être l'URL Cloudflare `workers.dev` ;
- l'émetteur stable des jetons (`iss`), qui reste volontairement `https://licenses.omnikes.com` dans le Worker et dans le vérificateur Windows.

L'issuer est ici un identifiant logique stable, pas l'adresse à laquelle le client doit envoyer ses requêtes. Ne pas le modifier lors du passage de `workers.dev` au domaine personnalisé : les jetons déjà signés continueront ainsi à être vérifiables. Garder la même paire de clés de signature pendant cette migration. Le domaine officiel reste recommandé avant une exploitation commerciale durable.

## 2. Pré-requis à obtenir avant toute commande de déploiement

- Accès à un compte Cloudflare avec Workers et Zero Trust/Access activés. **Aucun achat de domaine n'est requis pour la phase temporaire** ; le sous-domaine `workers.dev` du compte suffit.
- Pour la phase finale uniquement : accès DNS au domaine choisi (par exemple `omnikes.com`).
- Accès à un projet Supabase dédié, créé uniquement pour les licences OmniKès.
- Une adresse e-mail professionnelle pour le compte opérateur, à provisionner dans le fournisseur d'identité Cloudflare.
- Un poste sécurisé avec OpenSSL, Node.js 22 ou plus récent, npm et Wrangler 4.
- Un emplacement chiffré hors dépôt pour conserver une copie de récupération de la clé privée Ed25519.
- Une adresse de site publique exacte à autoriser dans `ALLOWED_ORIGIN` (actuellement le fichier Wrangler contient `https://mc-pentester.github.io`).

**Bloquant actuel :** le compte opérateur n'est pas encore provisionné. Ne pas créer un compte partagé ni utiliser une adresse personnelle non confirmée. L'adresse autorisée doit être choisie par le propriétaire de la plateforme.

## 3. Créer et protéger le projet Supabase

1. Créer un projet Supabase dédié, dans une région adaptée aux clients visés. Ne pas réutiliser une base POS.
2. Activer une politique de sauvegarde adaptée à la criticité et au budget. Définir la rétention et le responsable des restaurations.
3. Conserver le Project URL et la clé `service_role` dans un coffre de secrets. La clé `service_role` contourne RLS : elle ne doit être utilisée que par le Worker.
4. Dans le SQL Editor Supabase, appliquer **dans cet ordre**, un fichier à la fois, avec arrêt immédiat à la première erreur :

   1. `deploy/license-platform/supabase/migrations/20261201000000_central_license_schema.sql`
   2. `deploy/license-platform/supabase/migrations/20261201001000_license_api_atomic_functions.sql`
   3. `deploy/license-platform/supabase/migrations/20261201002000_harden_activation_concurrency_and_heartbeat.sql`
   4. `deploy/license-platform/supabase/migrations/20261201003000_bind_installations_to_secret.sql`
   5. `deploy/license-platform/supabase/migrations/20261201004000_atomic_activation_code_issuance.sql`
   6. `deploy/license-platform/supabase/migrations/20261201005000_preserve_read_export_after_expiry.sql`
   7. `deploy/license-platform/supabase/migrations/20261201006000_enforce_subscription_plan_status_pairs.sql`
   8. `deploy/license-platform/supabase/migrations/20261201007000_operator_provisioning_api.sql`
   9. `deploy/license-platform/supabase/migrations/20261201008000_trial_duration_and_legacy_entitlements.sql`

5. Vérifier que les cinq tables `license_organizations`, `license_subscriptions`, `license_installations`, `license_activation_codes` et `license_events` existent, que RLS est activé et que `anon` / `authenticated` n'ont aucun accès direct.
6. Exécuter les tests SQL `deploy/license-platform/supabase/tests/activation_hardening.sql` et `deploy/license-platform/supabase/tests/operator_api.sql` sur une base de test isolée avant de considérer la base centrale prête.
7. Faire une sauvegarde initiale et effectuer une restauration d'essai dans un projet séparé. Une sauvegarde non restaurée n'est pas une preuve de récupérabilité.

Ne jamais copier des données POS réelles dans ce projet.

## 4. Générer la paire de clés Ed25519 de production

Effectuer cette opération sur un poste sécurisé, jamais dans un runner CI ou un terminal partagé. Créer un dossier temporaire protégé par les permissions du compte système.

```sh
openssl genpkey -algorithm ED25519 -out license-ed25519-private.pem
openssl pkey -in license-ed25519-private.pem -outform DER | tail -c 48 | base64
openssl pkey -in license-ed25519-private.pem -pubout -out license-ed25519-public.pem
openssl pkey -in license-ed25519-private.pem -pubout -outform DER | base64
```

- La sortie de la deuxième commande est la matière privée PKCS#8 attendue par `LICENSE_ED25519_PRIVATE_KEY_PKCS8`.
- La sortie de la quatrième commande est la clé publique DER/SPKI attendue par `OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI`.
- Conserver la clé privée PEM dans un coffre chiffré avec accès restreint et procédure de récupération. Ne jamais la mettre dans GitHub, dans le dépôt, dans l'installateur, ni dans le poste d'un client.
- Ne pas confondre la clé publique SPKI avec la clé privée PKCS#8.
- Vérifier la correspondance de la paire avant de poursuivre. Prévoir une procédure de rotation et de reconstruction des installateurs avant toute perte de clé.

## 5. Configurer Cloudflare sans domaine personnalisé

### 5.1 Phase temporaire sur workers.dev

1. Dans Cloudflare, ouvrir **Workers & Pages** et vérifier/choisir le sous-domaine `workers.dev` du compte. Cloudflare attribue au Worker l'adresse `https://<nom-du-worker>.<sous-domaine-du-compte>.workers.dev`.
2. Le dépôt fournit `deploy/license-platform/worker/wrangler.temporary.toml`, qui active `workers_dev = true` pour ce déploiement temporaire. Le fichier de production `wrangler.toml` reste en `workers_dev = false`.
3. Déployer le Worker avec ce fichier temporaire (voir section 6), puis relever l'URL exacte affichée par Wrangler ou le tableau de bord. Ne pas deviner le sous-domaine du compte.
4. Créer une application Cloudflare Access de type **Self-hosted** qui protège uniquement le chemin `/operator` et `/operator/*` de ce hostname `workers.dev`. Les routes machine `/v1/activations` et `/v1/installations/*/heartbeat` doivent rester accessibles sans connexion interactive ; vérifier explicitement qu'elles ne sont pas couvertes par une règle Access plus large.
5. Configurer une politique Access exigeant MFA et n'autorisant que l'adresse opérateur approuvée. L'issuer de l'équipe doit être l'URL HTTPS `https://<equipe>.cloudflareaccess.com`. Copier l'audience exacte de cette application.
6. Dans **Workers & Pages → omnikes-license-api → Settings / Domains & Routes** (ou l'onglet Access selon l'interface), vérifier que l'accès opérateur est bien protégé sur le hostname `workers.dev`. Cloudflare documente la protection d'un hostname `workers.dev` et des chemins par Access.
7. Ne jamais activer une règle Access qui bloque les routes machine, et ne jamais laisser `/operator` accessible sans Access. Le Worker vérifie en plus la signature RS256, issuer, audience, claims temporels et l'e-mail autorisé ; l'échec d'authentification doit rester refusé.

Cette URL temporaire convient au développement et à la préproduction. Cloudflare indique que `workers.dev` est destiné aux projets personnels/de loisir et recommande un domaine personnalisé ou une route Worker pour les services critiques : ne pas en faire l'adresse commerciale permanente.

### 5.2 Passage ultérieur au domaine officiel

1. Quand le domaine sera acquis et ajouté à Cloudflare, rattacher `licenses.omnikes.com` au **même Worker** comme Custom Domain.
2. Vérifier le certificat TLS et le routage HTTPS avant de changer les clients.
3. Conserver strictement `iss = https://licenses.omnikes.com`, la clé privée Worker et la clé publique embarquée dans les clients. Ne pas régénérer la paire pendant cette migration.
4. Ajouter/protéger les chemins opérateur du domaine officiel par Cloudflare Access (MFA + allowlist). Vérifier que les routes machine restent publiques.
5. Mettre à jour `OMNIKES_LICENSE_API_URL` pour les nouvelles installations et versions clientes. Garder temporairement l'ancienne URL `workers.dev` active pour les installations déjà déployées ; ne la désactiver qu'après migration vérifiée de tous les clients concernés.

Le changement d'URL de transport n'invalide pas les jetons déjà émis puisque leur issuer, leur audience et leur clé de signature restent inchangés.

## 6. Configurer les secrets et déployer le Worker

Depuis `deploy/license-platform/worker` :

```sh
npm install
npm run typecheck
npm run test:entitlements
npx wrangler login
```

Avant le déploiement, vérifier le compte Cloudflare actif et le hostname cible. Définir `ALLOWED_ORIGIN` dans le fichier Wrangler utilisé (`wrangler.temporary.toml` pour la phase temporaire, `wrangler.toml` pour la phase officielle) à l'origine exacte du site public autorisé ; ne pas utiliser `*` en production.

Pour le déploiement temporaire, enregistrer les secrets sur le Worker avec le fichier temporaire. Les valeurs sont saisies de façon interactive et ne doivent pas apparaître dans les arguments shell ou l'historique :

```sh
npx wrangler secret put SUPABASE_URL --config wrangler.temporary.toml
npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY --config wrangler.temporary.toml
npx wrangler secret put PLATFORM_OPERATOR_EMAILS --config wrangler.temporary.toml
npx wrangler secret put CF_ACCESS_TEAM_DOMAIN --config wrangler.temporary.toml
npx wrangler secret put CF_ACCESS_AUD --config wrangler.temporary.toml
npx wrangler secret put LICENSE_ED25519_PRIVATE_KEY_PKCS8 --config wrangler.temporary.toml
```

Vérifier chaque secret dans le tableau de bord Cloudflare sans afficher ni copier sa valeur. Ne pas mettre ces valeurs dans `[vars]`, `.dev.vars` versionné, GitHub Variables ou l'installateur.

Déployer la phase temporaire seulement après validation de la base, du hostname `workers.dev`, de la politique Access et des bindings :

```sh
npx wrangler deploy --config wrangler.temporary.toml
```

L'URL exacte est affichée par Wrangler. Elle suit normalement le format `https://omnikes-license-api.<sous-domaine-du-compte>.workers.dev`. Remplacer les exemples de ce guide par la valeur réellement affichée ; ne pas inventer le sous-domaine du compte.

Pour la phase officielle, après rattachement de `licenses.omnikes.com`, utiliser le fichier `wrangler.toml` (qui conserve `workers_dev = false`) et `npm run deploy`. Ne pas lancer cette commande de production avant la configuration du Custom Domain et d'Access.

Puis contrôler :

- `GET <URL_API_ACTIVE>/health` renvoie HTTP 200 (utiliser l'URL `workers.dev` temporaire ou le domaine officiel selon la phase). Ce endpoint confirme uniquement la liveness du Worker, pas la connexion Supabase.
- Une requête opérateur sans Access JWT est refusée.
- Un e-mail non autorisé est refusé même avec une session Access valide.
- Le portail opérateur est accessible uniquement après MFA et vérification de l'e-mail.
- Une activation sans rate-limit binding opérationnel échoue fermée ; un excès de requêtes renvoie HTTP 429.

## 7. Préparer la génération de l'installateur Windows

Dans les paramètres du dépôt GitHub, créer les **Repository Variables** publiques suivantes :

- `OMNIKES_LICENSE_API_URL=https://omnikes-license-api.<sous-domaine-du-compte>.workers.dev` pour la préproduction temporaire ; remplacer par `https://licenses.omnikes.com` lors de la migration officielle.
- `OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI=<clé publique DER/SPKI base64>`

Ces deux valeurs ne sont pas secrètes. Ne jamais créer de variable ou de secret contenant la clé privée Ed25519 dans le workflow de build.

Après déploiement API et recette initiale, produire un installateur de préproduction intégrant la clé publique correspondant à la clé privée installée dans ce Worker. La variable `OMNIKES_LICENSE_API_URL` doit contenir l'URL `workers.dev` exacte pendant cette phase. Vérifier que l'installateur ne contient ni clé privée, ni clé service-role, ni mot de passe Supabase, ni secret opérateur.

**Continuité lors du changement de domaine :** garder la même paire Ed25519 et le même `iss` stable. Modifier uniquement l'URL API dans les nouveaux builds. Les clients déjà installés continueront d'utiliser leur ancienne URL tant qu'elle reste active ; prévoir leur mise à jour avant de désactiver `workers.dev`.

Ne pas activer les clients existants automatiquement. Toute activation d'une installation existante doit être explicite et opt-in ; aucune réécriture de base POS ne doit être déclenchée par le déploiement central.

## 8. Recette de préproduction obligatoire

Utiliser une organisation de test et des machines de test, jamais une organisation cliente réelle. Conserver les horodatages, identifiants de run et résultats, mais masquer les codes, secrets, JWT et données personnelles.

| Test | Résultat attendu |
|---|---|
| Santé Worker | HTTP 200 ; ne prouve pas Supabase |
| Portail sans Access / sans MFA | Refus |
| E-mail absent de l'allowlist | Refus |
| Création organisation via portail | Organisation et événement d'audit créés |
| Émission d'un code | Code affiché une seule fois ; seul son hash est stocké |
| Activation valide | Installation liée à l'organisation et jeton signé |
| Réutilisation du code sur la même installation | Retry idempotent conforme aux tests SQL |
| Réutilisation du code sur une autre installation | Refus |
| Quota d'installations atteint | Refus, sauf override opérateur explicite |
| Heartbeat avec secret correct | Nouveau jeton signé |
| Heartbeat avec mauvais secret | Refus et événement de sécurité prévu |
| Jeton altéré ou signature invalide | Refus local par le POS |
| Mauvaise organisation / mauvaise installation | Refus local |
| Renouvellement | Nouveau jeton et nouvelles dates/capacités |
| Suspension / expiration / révocation | Lecture/export selon la politique ; pas de suppression de données |
| Coupure Internet/API | Vente locale continue |
| Plus de 7 jours sans rafraîchissement valide | Passage lecture/export conformément au jeton |
| Redémarrage Windows | Service et identité d'installation conservés ; POS local fonctionnel |
| Sauvegarde/restauration Supabase | Restauration validée dans un projet isolé |

Toute défaillance de sécurité, de signature, de séparation des données ou de continuité de caisse bloque la mise en production.

## 9. Exploitation et retour arrière

- Surveiller les erreurs Worker 5xx, erreurs Supabase, refus 401/403, rate limits 429/503, échecs de heartbeat et événements de révocation.
- Définir un responsable d'astreinte, un canal d'alerte et un délai de réponse.
- Exporter régulièrement les données centrales et tester périodiquement la restauration.
- Documenter la rotation des secrets Supabase, Cloudflare Access et Ed25519. La rotation de la clé de signature nécessite une stratégie de compatibilité des clés publiques et une mise à jour des installateurs ; ne pas remplacer la clé à chaud sans cette stratégie.
- En cas de panne API, arrêter les nouvelles activations si nécessaire, mais ne jamais désactiver le POS local ni effacer ses données.
- En cas de compromission de la clé privée, suspendre l'émission de licences, révoquer/renouveler les installations concernées et préparer un installateur contenant la nouvelle clé publique.
- Conserver la version Worker déployée, le commit Git correspondant et les résultats de recette dans le journal de changement.

## 10. Conditions d'autorisation du lancement commercial

Le lancement n'est autorisé que lorsque les points suivants sont tous vrais :

- [ ] Projet Supabase dédié, migrations vérifiées, sauvegarde et restauration testées.
- [ ] Worker temporaire déployé sur `workers.dev` et URL exacte vérifiée (préproduction seulement).
- [ ] Worker déplacé ensuite sur le domaine HTTPS officiel avant lancement commercial durable.
- [ ] Secrets vérifiés et clé privée absente du dépôt et des builds.
- [ ] Cloudflare Access avec MFA, compte opérateur réel et allowlist minimale.
- [ ] Rate limits et alertes opérationnels.
- [ ] Installateur Windows de préproduction vérifié avec la clé publique correspondante.
- [ ] Recette complète de la section 8 réussie.
- [ ] Plan de support, de récupération et de rotation des clés documenté.
- [ ] Autorisation explicite du propriétaire avant l'activation de clients payants.


## Références Cloudflare

- [Workers.dev — sous-domaines et utilisation recommandée](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)
- [Protéger un Worker ou un hostname avec Cloudflare Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)
