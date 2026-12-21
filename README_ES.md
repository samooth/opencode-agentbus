# opencode-agentbus

Protocolo **portable** de comunicación entre sesiones de OpenCode V2. Extraído de un flujo de
trabajo real: varios agentes trabajan en paralelo y se escriben por API sin que el humano haga
de cartero. Sin polling, sin bucles de monitorización: el prompt inyectado despierta a la sesión.

**Idiomas:** [English](README.md) · [Español](README_ES.md) · [Français](README_FR.md) · [中文](README_ZH.md)

**Autor:** Tomás Díaz <tomas@bsv.direct> · Licencia: MIT

## Instalar en cualquier proyecto

Opción A — paquete publicado (recomendado):

```bash
npm install opencode-agentbus
```

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-agentbus"]
}
```

Opción B — plugin local (copia este repo o clónalo dentro del proyecto):

```text
tu-proyecto/.opencode/plugins/agentbus/   # este repo, con src/index.ts y PROTOCOL.md
```

Opción C — desde `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/ruta/absoluta/opencode-agentbus"]
}
```

Opciones:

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

Si no pasas `aliases`, regístralos en caliente con `bus_alias`. Para obtener los IDs:
`opencode api get /api/session`. El remitente es siempre la sesión que llama: no existe argumento `from`, los envíos sin sesión fallan cerrados y la opción obsoleta `self` se ignora. `aliases` solo aplica mientras el bus activo aún no tiene miembros guardados. Los nombres de herramientas siguen a `toolNamespace` (`bus_send`, … por defecto). `auditRetention` vale `0` por defecto (conservar todo); un valor positivo poda las entradas de auditoría más antiguas más allá de ese conteo en los registros delivered, sent (solo terminales), cancelled, meta y audit-errors. Con `requireEnvelope: true`, los prompts que no son sobres válidos se rechazan en lugar de envolverse.

## Herramientas

| Herramienta | Uso |
|---|---|
| `bus_send` | Enviar mensaje con sobre (remitente = sesión que llama; `steer: true` solo para `CORRECCIÓN`/`ALERT`, rechazado en otros tipos) |
| `bus_read` | Leer el texto completo de los mensajes del bus ya entregados en una sesión (el alias debe existir; `limit` 1–100, por defecto 8) |
| `bus_inbox` | Listar mensajes del registro persistido de pendientes del plugin, aún no entregados (bajo demanda, sin polling) |
| `bus_peek` | Ver los cuerpos de los mensajes pendientes (aún no entregados) |
| `bus_drain` | Retirar pendientes sin entregarlos |
| `bus_cancel` | Retirar un pendiente por ID o por hilo |
| `bus_directory` | Listar alias y sesiones del proyecto |
| `bus_alias` | Registrar alias → session ID (persistente) |
| `bus_disconnect` | Desconectar un alias del bus activo (o del indicado en `bus`); falla si el alias no existe |
| `bus_status` | Healthcheck: activo, alias, contadores, pendientes, errores de auditoría y configuración |
| `bus_audit` | Ver entregas capturadas por el plugin, con títulos de sesión (filtros: `alias`, `type`, `sessionID`; `includeCancelled` opcional) |
| `bus_errors` | Ver errores de auditoría registrados por el plugin (más recientes primero) |
| `bus_connect` | Conectar una sesión a un bus con nombre, con alias y rol |
| `bus_use` | Seleccionar el bus activo de este proyecto (falla sin cambios si el bus no existe) |
| `bus_buses` | Listar los buses con nombre y sus miembros |
| `bus_create` | Crear un bus con nombre vacío (no lo activa) |
| `bus_setup` | Registrar un alias desde un `sessionID` (o un índice cacheado), alias y rol |

También registra el skill `agent-bus` (`autoinvoke: false`, se carga con `@agent-bus`) y **una sola**
inyección de reglas en el contexto de cada sesión. Los únicos slash commands son `/bus-connect`,
`/bus-setup` y `/bus-report`. No dupliques el protocolo en los skills del proyecto: el plugin es la
fuente de transporte y el archivo de decisiones del repo es la fuente de los acuerdos.

## Interfaz para la persona

**Remitente:** se resuelve desde el alias de la sesión que llama (o su `sessionID` si no tiene alias); nunca se atribuye silenciosamente al `self` configurado. Cada entrada de auditoría registra `from`, `to`, `type`, `subject`, `id` y fecha.

La parte TUI (`./tui`) ofrece dos slash commands en diálogo: abren modales, nunca escriben datos en
la conversación y no consumen inferencia.

- **`/bus-setup`** — lista numerada de sesiones raíz; la persona elige sesión, alias y rol (`lead`,
  `dev` o `reviewer`). El mismo diálogo permite ver los alias actuales, inspeccionar los miembros de cualquier bus, crear un bus nuevo,
  ver el informe completo y desconectar un alias. Los miembros de otros proyectos, worktrees
  o subagentes se resuelven por ID, así que también se identifican. Se excluyen los subagentes, se marcan las sesiones ya conectadas y el orden
  es estable.
- **`/bus-report`** — estado completo: bus activo, alias/roles, contadores y entregas recientes (resumen compacto en texto plano con fechas en el diálogo; elige una entrega para ver su mensaje completo; informe completo en `.opencode/agentbus-report.md`).
  `audit` es el subconjunto de entregas de este informe.

`/bus-connect <bus> <alias> <rol>` conecta la sesión que llama a un bus con nombre compartido.

Para herramientas externas, el plugin expone un RPC con `overview`, `setAlias`, `disconnect`, `audit`
y `report`:

```bash
opencode api post '/api/rpc/agentbus/report?location[directory]=/ruta/del/proyecto' \
  --data '{"input":{"format":"md"}}'
```

Los roles son información para la persona y los clientes; el transporte sigue siendo el sobre del
protocolo y no cambia la propiedad de archivos ni los gates.

## Buses con nombre compartido

Un bus se identifica por nombre (por ejemplo `team`) y puede tener miembros de varios proyectos.
Cada miembro se conecta con un alias y un rol:

```text
/bus-connect team lead lead
```

También están las herramientas `bus.create`, `bus.connect`, `bus.use`, `bus.buses` y `bus.disconnect` (con `bus`) para gestionar la pertenencia. El **bus activo** se guarda
por proyecto; los miembros de cada bus se guardan de forma global, así que otro proyecto puede
`bus.use("team")` y hablar con los mismos alias. Contadores y auditoría siguen separados por
proyecto. Las entradas por proyecto guardadas con la clave legada anterior se siguen leyendo como respaldo y se fusionan en la auditoría; las escrituras nuevas usan una clave hasheada del directorio canónico completo, así que directorios que solo difieren en puntuación ya no colisionan. La pertenencia es por bus: una misma sesión puede estar en varios buses con alias distintos, y mover una sesión consiste en registrarla en el bus nuevo y desconectarla del viejo con `bus.disconnect` + `bus`. `/bus-setup` muestra el bus activo en su título, permite cambiar el bus activo y pregunta el bus destino al añadir una sesión.

## Mensaje

```text
[FROM @lead → TO @beam | 2026-11-24T10:00:00Z | ID MSG-... | TYPE DECISION | REPLY-TO MSG-... | SUPERSEDES MSG-...]
<asunto>

<cuerpo>

— @lead
```

`TYPE` ∈ `QUESTION | REPORT | DECISION | CORRECCIÓN | ALERT | INFO`. Campos de cabecera opcionales: `THREAD <token>`, `UNIT <token>`, `SEQ <n>`, `AS-OF <iso>@<sha>`.

## Reglas de oro

1. Un mensaje, un asunto.
2. Confirmar con `REPORT` + `replyTo`.
3. Mal enrutado → `CORRECCIÓN` con `supersedes` y `steer`.
4. **No polling**: no sondees el buzón ni escribas estados periódicos. Quédate inactivo hasta que
   llegue un prompt; `bus_read` solo bajo demanda.
5. Fail-closed solo ante gates fallidos o urgentes no atendidos; no por silencio normal.
6. El API es transporte; el archivo de decisiones del repo es la fuente de verdad.
7. No cambies modelos por rate limit sin autorización del humano.

El protocolo completo está en `PROTOCOL.md`.

## Desarrollo

```bash
npm install
npm run typecheck
npm test
```

Requiere `@opencode/plugin` 2.4.6. El buzón pendiente del servidor no está expuesto en el SDK del plugin: `bus_read` devuelve el texto completo de los mensajes del bus entregados desde la transcripción (por defecto los últimos 8, `limit` acotado a 1–100), y `bus_inbox` lista el registro persistido de pendientes del propio plugin (recuperado al reiniciar), no el buzón del servidor; para vaciar el buzón del servidor usa la API HTTP `DELETE /api/session/{id}/inbox/{inboxID}`. Con `requireEnvelope: true`, los prompts que no son sobres válidos se rechazan en lugar de envolverse, y un sobre compuesto localmente debe llevar como `FROM` a la sesión que compone. Las mutaciones de estado compartido se serializan en el proceso; la API de storage no ofrece atomicidad entre procesos, así que no se promete garantía entre procesos.


## Solución de problemas

- **La parte TUI no carga (`Cannot find package 'solid-js'`)** — instala explícitamente las peer
  dependencies: `npm install solid-js @opentui/core @opentui/solid`. npm las instala automáticamente
  de forma normal; esto solo ocurre con `legacy-peer-deps=true` o npm < 7.
- **`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` al importar con `node` directamente** — los
  entrypoints son TypeScript por diseño, según el contrato de plugins de OpenCode. Carga el plugin
  desde OpenCode (Bun/tsx), no con `node`.
- **`RPC is unavailable: agentbus` justo después de arrancar el servidor** — los plugins cargan de
  forma asíncrona. Espera un momento y repite.
- **`rpc.unavailable: agentbus` en la TUI** — el RPC se registra por ubicación. Añade el plugin a `~/.config/opencode/opencode.jsonc` (aplica a todos los proyectos) o al `opencode.json(c)` del proyecto — `cli.json` solo carga la parte TUI — y reinicia. Una consulta HTTP sin `location[directory]` también devuelve `rpc.unavailable`; es normal.

El lockfile usa `overrides` para fijar `glob`, `minimatch`, `cross-spawn` y `tar` a versiones parcheadas mientras los rangos transitivos del árbol siguen pidiendo versiones vulnerables. `npm audit` informa 0 vulnerabilidades.
Las overrides aplican a este repo; quien instale desde npm resuelve su propio árbol.
