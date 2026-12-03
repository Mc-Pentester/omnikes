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

Domaine API prévu : `https://licenses.omnikes.com`. Le code de signature émet actuellement ce domaine comme valeur `iss`. Il faut donc utiliser ce domaine exact avant toute émission de licence de production. Ne pas émettre de jeton de production depuis un domaine provisoire.

## 2. Pré-requis à obtenir avant toute commande de déploiement

- Accès administrateur à un compte Cloudflare contrôlant `omnikes.com` et les DNS.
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

## 5. Configurer Cloudflare et le domaine API

1. Dans Cloudflare, rattacher `licenses.omnikes.com` au Worker `omnikes-license-api` comme domaine personnalisé ou route Worker HTTPS.
2. Vérifier que le certificat TLS est actif et que le domaine pointe vers le Worker. Le fichier `wrangler.toml` désactive `workers.dev` : ne pas réactiver un endpoint public de contournement.
3. Garder l'issuer JWT applicatif sur `https://licenses.omnikes.com`, identique au domaine déclaré dans les claims `iss` du Worker.
4. Vérifier que les quatre bindings de rate limiting déclarés dans `wrangler.toml` sont bien créés et actifs. Les limites sont approximatives par emplacement Cloudflare, pas un quota global strict.
5. Créer une application Cloudflare Access qui protège les chemins `/operator` et `/operator/*` sur le domaine API. Ne pas protéger les routes machine `/v1/activations` et `/v1/installations/*/heartbeat` par une authentification interactive.
6. Configurer une politique Access qui exige MFA et n'autorise que l'adresse opérateur approuvée. L'issuer de l'équipe doit être l'URL HTTPS `https://<equipe>.cloudflareaccess.com`.
7. Copier l'audience exacte de cette application Access. Ne pas utiliser l'audience d'une autre application.
8. Le Worker vérifie la signature RS256, issuer, audience, claims temporels et l'e-mail autorisé. Un échec d'authentification doit rester refusé.

## 6. Configurer les secrets et déployer le Worker

Depuis `deploy/license-platform/worker` :

```sh
npm install
npm run typecheck
npm run test:entitlements
npx wrangler login
```

Avant le déploiement, vérifier le compte Cloudflare actif et le domaine cible. Définir `ALLOWED_ORIGIN` dans `wrangler.toml` à l'origine exacte du site public autorisé ; ne pas utiliser `*` en production.

Enregistrer les secrets de production avec Wrangler (les valeurs sont saisies de façon interactive et ne doivent pas apparaître dans les arguments shell ou l'historique) :

```sh
npx wrangler secret put SUPABASE_URL
npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY
npx wrangler secret put PLATFORM_OPERATOR_EMAILS
npx wrangler secret put CF_ACCESS_TEAM_DOMAIN
npx wrangler secret put CF_ACCESS_AUD
npx wrangler secret put LICENSE_ED25519_PRIVATE_KEY_PKCS8
```

Vérifier chaque secret dans le tableau de bord Cloudflare sans afficher ni copier sa valeur. Ne pas mettre ces valeurs dans `[vars]`, `.dev.vars` versionné, GitHub Variables ou l'installateur.

Déployer seulement après validation de la base, du domaine, de la politique Access et des bindings :

```sh
npm run deploy
```

Puis contrôler :

- `GET https://licenses.omnikes.com/health` renvoie HTTP 200. Ce endpoint confirme uniquement la liveness du Worker, pas la connexion Supabase.
- Une requête opérateur sans Access JWT est refusée.
- Un e-mail non autorisé est refusé même avec une session Access valide.
- Le portail opérateur est accessible uniquement après MFA et vérification de l'e-mail.
- Une activation sans rate-limit binding opérationnel échoue fermée ; un excès de requêtes renvoie HTTP 429.

## 7. Préparer la génération de l'installateur Windows

Dans les paramètres du dépôt GitHub, créer les **Repository Variables** publiques suivantes :

- `OMNIKES_LICENSE_API_URL=https://licenses.omnikes.com`
- `OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI=<clé publique DER/SPKI base64>`

Ces deux valeurs ne sont pas secrètes. Ne jamais créer de variable ou de secret contenant la clé privée Ed25519 dans le workflow de build.

Après déploiement API et recette initiale, produire un installateur de préproduction intégrant la clé publique correspondante. Vérifier que l'installateur ne contient ni clé privée, ni clé service-role, ni mot de passe Supabase, ni secret opérateur.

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
- [ ] Worker déployé sur le domaine HTTPS officiel.
- [ ] Secrets vérifiés et clé privée absente du dépôt et des builds.
- [ ] Cloudflare Access avec MFA, compte opérateur réel et allowlist minimale.
- [ ] Rate limits et alertes opérationnels.
- [ ] Installateur Windows de préproduction vérifié avec la clé publique correspondante.
- [ ] Recette complète de la section 8 réussie.
- [ ] Plan de support, de récupération et de rotation des clés documenté.
- [ ] Autorisation explicite du propriétaire avant l'activation de clients payants.
