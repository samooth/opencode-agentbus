> **Note :** Traduction française. Autres versions : [English](README.md) · [Español](README_ES.md) · [Français](README_FR.md) · [中文](README_ZH.md)

**Auteur :** Tomás Díaz <tomas@bsv.direct> · Licence : MIT

# opencode-agentbus

Protocole **portable** de communication entre sessions d'OpenCode V2. Issu d'un flux de travail réel : plusieurs agents travaillent en parallèle et s'écrivent via l'API sans que l'humain fasse le facteur. Pas de polling, pas de boucles de surveillance : le prompt injecté réveille la session.

## Installer dans n'importe quel projet

Option A — paquet publié (recommandé) :

```bash
npm install opencode-agentbus
```

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-agentbus"]
}
```

Option B — plugin local (copiez ce repo ou clonez-le dans le projet) :

```text
tu-proyecto/.opencode/plugins/agentbus/   # ce repo, avec src/index.ts et PROTOCOL.md
```

Option C — depuis `opencode.jsonc` :

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/ruta/absoluta/opencode-agentbus"]
}
```

Options :

```jsonc
{
  "plugins": [{
    "package": "opencode-agentbus",
    "options": {
      "aliases": {
        "lead": "ses_...",
        "beam": "ses_...",
        "particle": "ses_..."
      },
      "defaultDelivery": "queue",
      "requireEnvelope": false,
      "injectInstructions": true,
      "registerSkill": true,
      "registerCommands": true,
      "audit": true,
      "auditRetention": 0,
      "rulesLocale": "es",
      "toolNamespace": "bus"
    }
  }]
}
```

Si vous ne transmettez pas `aliases`, enregistrez-les à chaud avec `bus_alias`. Pour obtenir les ID : `opencode api get /api/session`. L'expéditeur est toujours la session appelante : il n'y a pas d'argument `from`, les envois sans session échouent fermés, et l'option dépréciée `self` est ignorée. `aliases` ne s'applique que tant que le bus actif n'a pas encore de membres stockés. Les noms d'outils suivent `toolNamespace` (`bus_send`, … par défaut). `auditRetention` vaut `0` par défaut (tout conserver) ; une valeur positive élague les entrées d'audit les plus anciennes au-delà de ce nombre dans les enregistrements delivered, sent (terminaux uniquement), cancelled, meta et audit-errors. Avec `requireEnvelope: true`, les prompts qui ne sont pas des enveloppes valides sont rejetés plutôt qu'enveloppés.

## Outils

| Outil | Usage |
|---|---|
| `bus_send` | Envoyer un message avec enveloppe (expéditeur = session appelante ; `steer: true` uniquement pour `CORRECCIÓN`/`ALERT`, rejeté sinon) |
| `bus_read` | Lire le texte complet des messages du bus déjà livrés dans une session (l'alias doit exister ; `limit` 1–100, défaut 8) |
| `bus_inbox` | Lister les messages du registre persistant des en attente du plugin, pas encore livrés (à la demande, sans polling) |
| `bus_peek` | Voir les corps des messages en attente (pas encore livrés) |
| `bus_drain` | Retirer les en attente sans les livrer |
| `bus_cancel` | Retirer un en attente par ID ou par fil |
| `bus_directory` | Lister les alias et les sessions du projet |
| `bus_alias` | Enregistrer alias → session ID (persistant) |
| `bus_disconnect` | Déconnecter un alias du bus actif (ou du bus indiqué dans `bus`) ; échoue si l'alias est absent |
| `bus_status` | Healthcheck : actif, alias, compteurs, messages en attente, erreurs d'audit et configuration |
| `bus_audit` | Voir les livraisons capturées par le plugin, avec titres de session (filtres : `alias`, `type`, `sessionID` ; `includeCancelled` optionnel) |
| `bus_errors` | Voir les erreurs d'audit enregistrées par le plugin (les plus récentes d'abord) |
| `bus_connect` | Connecter une session à un bus nommé avec alias et rôle |
| `bus_use` | Sélectionner le bus actif de ce projet (échoue sans changement si le bus n'existe pas) |
| `bus_buses` | Lister les buses nommés et leurs membres |
| `bus_create` | Créer un bus nommé vide (ne l'active pas) |
| `bus_setup` | Enregistrer un alias depuis un `sessionID` (ou un index en cache), alias et rôle |

Il enregistre également le skill `agent-bus` (`autoinvoke: false`, chargé avec `@agent-bus`) et
**une seule** injection de règles dans le contexte de chaque session. Les seules commandes slash sont
`/bus-connect`, `/bus-setup` et `/bus-report`. Ne dupliquez pas le protocole dans les skills du
projet : le plugin est la source du transport et le fichier de décisions du repo est la source des
accords.

## Interface pour l'humain

**Expéditeur :** résolu depuis l'alias de la session appelante (ou son `sessionID` si elle n'a pas d'alias) ; il n'est jamais attribué silencieusement au `self` configuré. Chaque entrée d'audit enregistre `from`, `to`, `type`, `subject`, `id` et l'horodatage.

La partie TUI (`./tui`) fournit deux commandes slash en dialogue : elles ouvrent des modales,
n'écrivent jamais dans la conversation et ne consomment pas d'inférence.

- **`/bus-setup`** — liste numérotée des sessions racines ; la personne choisit une session, un alias
  et un rôle (`lead`, `dev` ou `reviewer`). Le même dialogue permet de voir les alias actuels, d'inspecter les membres de n'importe quel bus, de créer un nouveau bus,
  d'afficher le rapport complet et de déconnecter un alias. Les membres situés dans d'autres projets,
  worktrees ou sessions de sous-agent sont résolus par ID et donc identifiés eux aussi. Les sous-agents sont exclus, les sessions déjà
  connectées sont marquées et l'ordre est stable.
- **`/bus-report`** — état complet : bus actif, alias/rôles, compteurs et livraisons récentes (résumé compact en texte brut daté dans le dialogue ; sélectionnez une livraison pour lire son message complet ; rapport complet dans `.opencode/agentbus-report.md`).
  `audit` en est le sous-ensemble « livraisons seulement ».

`/bus-connect <bus> <alias> <rôle>` connecte la session appelante à un bus nommé partagé.

Pour les outils externes, le plugin expose un RPC avec `overview`, `setAlias`, `disconnect`, `audit`
et `report` :

```bash
opencode api post '/api/rpc/agentbus/report?location[directory]=/ruta/del/proyecto' \
  --data '{"input":{"format":"md"}}'
```

Les rôles sont des informations pour l'humain et les clients ; le transport reste l'enveloppe du protocole et ne modifie ni la propriété des fichiers ni les gates.

## Bus nommés partagés

Un bus s'identifie par son nom (par exemple `team`) et peut avoir des membres issus de plusieurs projets. Chaque membre se connecte avec un alias et un rôle :

```text
/bus-connect team lead lead
```

Les outils `bus.create`, `bus.connect`, `bus.use`, `bus.buses` et `bus.disconnect` (avec `bus`) gèrent aussi l'appartenance. Le **bus actif** est enregistré par projet ; les membres de chaque bus sont enregistrés globalement, si bien qu'un autre projet peut `bus.use("team")` et communiquer avec les mêmes alias. Les compteurs et l'audit restent séparés par projet. Les anciennes entrées par projet sont toujours lues en secours et fusionnées dans l'audit ; les nouvelles écritures utilisent une clé hachée du répertoire canonique complet, de sorte que des répertoires ne différant que par la ponctuation ne collisionnent plus. L'appartenance est par bus : une même session peut appartenir à plusieurs bus sous des alias différents, et déplacer une session consiste à l'enregistrer dans le nouveau bus puis à la déconnecter de l'ancien avec `bus.disconnect` + `bus`. `/bus-setup` affiche le bus actif dans son titre, permet de changer de bus actif et demande le bus cible lors de l'ajout d'une session.

## Message

```text
[FROM @lead → TO @beam | 2026-11-24T10:00:00Z | ID MSG-... | TYPE DECISION | REPLY-TO MSG-... | SUPERSEDES MSG-...]
<objet>

<corps>

— @lead
```

`TYPE` ∈ `QUESTION | REPORT | DECISION | CORRECCIÓN | ALERT | INFO`. Champs d'en-tête optionnels : `THREAD <token>`, `UNIT <token>`, `SEQ <n>`, `AS-OF <iso>@<sha>`.

## Règles d'or

1. Un message, un objet.
2. Confirmer avec `REPORT` + `replyTo`.
3. Mal routé → `CORRECCIÓN` avec `supersedes` et `steer`.
4. **Pas de polling** : ne sondez pas la boîte de réception et n'écrivez pas d'états périodiques. Restez inactif jusqu'à l'arrivée d'un prompt ; `bus_read` uniquement à la demande.
5. Fail-closed uniquement en cas de gates échoués ou d'urgences non traitées ; pas pour un silence normal.
6. L'API est un transport ; le fichier de décisions du repo est la source de vérité.
7. Ne changez pas de modèle à cause d'un rate limit sans l'autorisation de l'humain.

Le protocole complet se trouve dans `PROTOCOL.md`.

## Développement

```bash
npm install
npm run typecheck
npm test
```

Nécessite `@opencode/plugin` 2.4.6. La boîte de réception en attente du serveur n'est pas exposée dans le SDK du plugin : `bus_read` renvoie le texte complet des messages du bus livrés depuis la transcription (défaut : les 8 derniers, `limit` borné à 1–100), et `bus_inbox` liste le registre persistant des en attente du plugin lui-même (récupéré au redémarrage), pas la boîte du serveur ; pour vider la boîte du serveur, utilisez l'API HTTP `DELETE /api/session/{id}/inbox/{inboxID}`. Avec `requireEnvelope: true`, les prompts qui ne sont pas des enveloppes valides sont rejetés plutôt qu'enveloppés, et une enveloppe composée localement doit porter la session qui compose comme `FROM`. Les mutations d'état partagé sont sérialisées dans le processus ; l'API de stockage n'offre aucune atomicité entre processus, donc aucune garantie inter-processus n'est promise.


## Dépannage

- **La partie TUI ne se charge pas (`Cannot find package 'solid-js'`)** — installez explicitement les
  dépendances peers : `npm install solid-js @opentui/core @opentui/solid`. npm les installe
  normalement automatiquement ; cela ne se produit qu'avec `legacy-peer-deps=true` ou npm < 7.
- **`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` lors d'un import `node` direct** — les points
  d'entrée sont en TypeScript par conception, conformément au contrat des plugins OpenCode. Chargez
  le plugin depuis OpenCode (Bun/tsx), pas directement avec `node`.
- **`RPC is unavailable: agentbus` juste après le démarrage du serveur** — les plugins se chargent
  de façon asynchrone. Patientez un instant et réessayez.
- **`rpc.unavailable: agentbus` dans la TUI** — le RPC est enregistré par emplacement. Ajoutez le plugin à `~/.config/opencode/opencode.jsonc` (s'applique à tous les projets) ou au `opencode.json(c)` du projet — `cli.json` ne charge que la partie TUI — et redémarrez. Une requête HTTP sans `location[directory]` renvoie aussi `rpc.unavailable` : c'est normal.

Le lockfile utilise `overrides` pour épingler `glob`, `minimatch`, `cross-spawn` et `tar` à des versions corrigées tant que des plages transitives de l'arbre demandent encore des versions vulnérables. `npm audit` signale 0 vulnérabilité.
Les overrides s'appliquent à ce dépôt ; les consommateurs npm résolvent leur propre arbre.
