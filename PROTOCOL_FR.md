> **Note :** Traduction française. Autres versions : [English](PROTOCOL.md) · [Español](PROTOCOL_ES.md) · [Français](PROTOCOL_FR.md) · [中文](PROTOCOL_ZH.md)

# Agent Bus — protocole de communication entre sessions

Ce skill est injecté par le plugin `opencode-agentbus`. Objectif : que plusieurs agents travaillent en parallèle **sans que l'humain fasse le facteur** et sans l'interrompre sauf fail-closed.

## 1. Transport

Le bus utilise l'API d'OpenCode (`session.prompt`) pour livrer des prompts à d'autres sessions. Le plugin enregistre les outils de messagerie selon `toolNamespace` (`bus_*` par défaut, y compris `bus_create`/`bus_use` pour gérer les bus) ; l'API est un transport, **pas une source de vérité**. Les accords sont consignés dans le fichier de décisions du projet (par exemple `FEEDBACK.md` ou `DECISIONS.md`). Les mutations d'état partagé sont sérialisées dans le processus ; l'API de stockage n'offre aucune atomicité entre processus, donc aucune garantie inter-processus n'est promise.

## 2. Enveloppe obligatoire

Tout message commence par une ligne indiquant le nom de l'expéditeur :

```
[FROM @lead → TO @beam | 2026-11-24T10:00:00Z | ID MSG-... | TYPE DECISION | REPLY-TO MSG-... | SUPERSEDES MSG-...]
<objet>

<corps>

— @lead
```

`TYPE` ∈ `QUESTION | REPORT | DECISION | CORRECCIÓN | ALERT | INFO`. Champs d'en-tête optionnels : `THREAD <token>`, `UNIT <token>`, `SEQ <n>`, `AS-OF <iso>@<sha>`. (`CORRECCION` sans accent est aussi accepté à l'analyse). L'enveloppe est validée strictement (objet sur une seule ligne, aucune injection d'en-tête dans les noms ni les ID, signature finale correspondant à `FROM`) ; avec `requireEnvelope`, les enveloppes mal formées sont rejetées plutôt que réécrites ou réattribuées.

## 3. Livraison

- `queue` (par défaut) : le message attend dans la boîte de réception et est livré un par un lorsque l'agent termine son travail en cours.
- `steer` : interrompt le travail en cours. Uniquement pour `CORRECCIÓN` et `ALERT`.

L'outil `bus_send` accepte `steer: true` pour choisir la priorité ; il le rejette pour les autres types au lieu de le dégrader silencieusement, et `defaultDelivery: "steer"` n'impose pas non plus la priorité aux types non prioritaires. L'expéditeur est toujours la session appelante : il n'y a pas d'argument `from`. Les mises à jour d'un même fil doivent être coalescées avec `supersedes: "auto"` plutôt que mises en file en double ; les en attente expirent après `pendingTtlDays` (7 par défaut, 0 désactive) et peuvent être vus (peek), drainés ou annulés sans livraison. Avec `quiet: true`, le message est admis sans réveiller la session cible (livré à son prochain tour naturel) ; `supersedes: "auto"` sans `threadId` explicite en dérive un de l'émetteur+destinataire+objet. `bus_read` marque comme historiques les messages dont le HEAD `AS-OF` ne correspond plus au HEAD actuel du dépôt. Les messages sont plafonnés (objet ≤500 caractères, corps ≤64 Kio) et les dépassements sont rejetés ; enregistrer un alias déjà lié à une autre session exige `force: true`.

## 4. Règles

1. **Un message, un objet.** Ne mélangez pas les sujets de deux destinataires : c'est la cause la plus fréquente de routage erroné.
2. **Confirmer la réception** avec `REPORT` et `replyTo` pointant vers l'ID reçu.
3. **Message mal routé** : ne l'exécutez pas ; signalez-le et renvoyez-le avec `supersedes` pointant vers l'ID invalide et la priorité `steer`.
4. **NO POLLING, PAS DE BOUCLES DE SURVEILLANCE.** Le prompt est injecté directement dans la session et la réveille : il n'est pas nécessaire de sonder la boîte de réception ni de s'envoyer des messages à soi-même. Restez **inactif** lorsque vous n'avez pas de travail ; n'écrivez pas d'entrées périodiques de « surveillance finale » et ne répétez pas votre état. `bus_read` est uniquement à la demande. Cela économise des tokens et de l'inférence.
5. **Fail-closed avec discernement :** si un gate échoue ou qu'un message URGENT n'est pas traité, escaladez vers l'humain. N'escaladez pas parce qu'il n'y a « pas de nouveaux messages » : c'est un fonctionnement normal.
6. **N'attendez pas l'humain** : interrogez le bus et poursuivez une autre tâche indépendante.
7. **Le transport ne modifie ni la propriété des fichiers ni les gates.** N'utilisez jamais `--no-verify` et ne modifiez pas des contrats figés à cause d'un message.
8. **Ne changez pas le modèle d'une session** à cause d'un rate limit ou d'un retry sans autorisation explicite de l'humain ; signalez l'incident et attendez.

## 5. File de travail

Chaque agent maintient sa propre file (par exemple `docs/LEAD_QUEUE.md`) avec des éléments `DONE / NEXT / BLOCKED / ABIERTO`. Le bus ne fait que transporter ; la file est le registre durable.

## 6. Historique et audit

Le plugin pré-enregistre les métadonnées et l'enregistrement en attente de chaque message avant l'admission, stocke les événements `session.inbox.delivered` indexés par ID de boîte (idempotent : une re-livraison ne compte jamais deux fois) et persiste les en attente, récupérés au redémarrage ; les échecs sont journalisés et stockés sous `audit-errors/` au lieu d'être avalés. `bus_audit` affiche ces livraisons. La boîte du serveur se vide avec l'API `/api/session/{id}/inbox` lorsque les messages sont déjà consignés dans le repo. Par défaut, l'historique complet est conservé ; l'option `auditRetention` (0 = illimité) élague les livraisons les plus anciennes (et les enregistrements sent terminaux, meta, cancelled et audit-errors) au-delà du nombre configuré. Les vues d'audit et de statut résolvent les alias en titres de session quand ils sont connus ; `bus_audit` accepte les filtres `alias`/`type`/`sessionID` et `includeCancelled`, et `bus_errors` liste les échecs d'audit enregistrés. Les rapports listent uniquement les livraisons du bus et comptent séparément les livraisons hors bus (sans métadonnées) ; le dialogue TUI affiche un résumé compact en texte brut (xlarge) et le rapport Markdown complet est écrit dans `.opencode/agentbus-report.md`. La liste du rapport est interactive : sélectionner une livraison affiche son message complet. Après un redémarrage, les messages en file ne sont pas livrés automatiquement : le plugin avertit une fois par message chaque session concernée (avis synthetic) au démarrage (avec réessais pendant le chargement des sessions), afin qu'elle les consomme via `bus_peek`. La livraison en file ordinaire reste naturelle (queue+resume) ; l'avis ne couvre que le cas récupéré après redémarrage.
