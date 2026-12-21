# Agent Bus — protocolo de comunicación entre sesiones

Este skill lo inyecta el plugin `opencode-agentbus`. El objetivo: que varios agentes trabajen en
paralelo **sin que el humano haga de cartero** y sin interrumpirlo salvo fail-closed.

**Idiomas:** [English](PROTOCOL.md) · [Español](PROTOCOL_ES.md) · [Français](PROTOCOL_FR.md) · [中文](PROTOCOL_ZH.md)

## 1. Transporte

El bus usa la API de OpenCode (`session.prompt`) para entregar prompts a otras sesiones. El plugin
registra las herramientas de mensajería según `toolNamespace` (`bus_*` por defecto, incluidas `bus_create`/`bus_use` para gestionar buses); el API es transporte, **no fuente de verdad**. Los acuerdos se
escriben en el archivo de decisiones del proyecto (por ejemplo `FEEDBACK.md` o `DECISIONS.md`). Las mutaciones de estado compartido se serializan en el proceso; la API de storage no ofrece atomicidad entre procesos, así que no se promete garantía entre procesos.

## 2. Sobre obligatorio

Todo mensaje empieza por una línea con el nombre de quien habla:

```
[FROM @lead → TO @beam | 2026-11-24T10:00:00Z | ID MSG-... | TYPE DECISION | REPLY-TO MSG-... | SUPERSEDES MSG-...]
<asunto>

<cuerpo>

— @lead
```

`TYPE` ∈ `QUESTION | REPORT | DECISION | CORRECCIÓN | ALERT | INFO`. Campos de cabecera opcionales: `THREAD <token>`, `UNIT <token>`, `SEQ <n>`, `AS-OF <iso>@<sha>`. (al parsear también se acepta `CORRECCION` sin acento). El sobre se valida estrictamente (asunto en una sola línea, sin inyección de cabecera en nombres ni IDs, firma final coincidente con `FROM`); con `requireEnvelope`, los sobres mal formados se rechazan en lugar de reescribirse o reatribuirse.

## 3. Entrega

- `queue` (por defecto): el mensaje espera en el buzón y se entrega de uno en uno cuando el agente
  termina su trabajo actual.
- `steer`: interrumpe el trabajo en curso. Solo para `CORRECCIÓN` y `ALERT`.

La herramienta `bus_send` acepta `steer: true` para elegir prioridad; lo rechaza en otros tipos en lugar de degradarlo en silencio, y `defaultDelivery: "steer"` tampoco impone prioridad a tipos no prioritarios. El remitente es siempre la sesión que llama: no existe argumento `from`. Las actualizaciones de estado del mismo hilo deben coalescerse con `supersedes: "auto"` en vez de encolar duplicados; los pendientes expiran tras `pendingTtlDays` (7 por defecto, 0 desactiva) y pueden verse (peek), drenarse o cancelarse sin entregar. Con `quiet: true` el mensaje se admite sin despertar a la sesión destino (llega en su próximo turno natural); `supersedes: "auto"` sin `threadId` explícito deriva uno del par+asunto. `bus_read` marca como históricos los mensajes cuyo HEAD de `AS-OF` ya no coincide con el actual. Los mensajes tienen topes (asunto ≤500 caracteres, cuerpo ≤64 KiB) y los que los superan se rechazan; registrar un alias ya ligado a otra sesión requiere `force: true`.

## 4. Reglas

1. **Un mensaje, un asunto.** No mezclar temas de dos destinatarios: es la causa más común de
   enrutado equivocado.
2. **Confirmar recepción** con `REPORT` y `replyTo` apuntando al ID recibido.
3. **Mensaje mal enrutado**: no lo ejecutes; avisa y reenvía con `supersedes` apuntando al ID
   inválido y prioridad `steer`.
4. **NO POLLING, NO BUCLES DE MONITORIZACIÓN.** El prompt se inyecta directamente en la sesión y la
   despierta: no hace falta sondear el buzón ni reenviarse mensajes a sí mismo. Quédate **inactivo**
   cuando no tengas trabajo; no escribas entradas periódicas de «monitorización final» ni repitas
   tu estado. `bus_read` es solo bajo demanda. Esto ahorra tokens e inferencia.
5. **Fail-closed con criterio:** si un gate falla o un mensaje URGENTE no se atiende, escala al
   humano. No escales por «no hay mensajes nuevos»: eso es funcionamiento normal.
6. **No esperes al humano**: pregunta por el bus y sigue con otra tarea independiente.
7. **El transporte no cambia la propiedad de archivos ni los gates.** Nunca uses `--no-verify` ni
   edites contratos congelados por un mensaje.
8. **No cambies el modelo de una sesión** por rate limit o retry salvo autorización explícita del
   humano; reporta el incidente y espera.

## 5. Cola de trabajo

Cada agente mantiene su propia cola (por ejemplo `docs/LEAD_QUEUE.md`) con ítems
`DONE / NEXT / BLOCKED / ABIERTO`. El bus solo transporta; la cola es el registro durable.

## 6. Historial y auditoría

El plugin pre-registra los metadatos y el registro pendiente de cada mensaje antes de admitirlo, guarda los eventos `session.inbox.delivered` indexados por ID de buzón (idempotente: una reentrega nunca cuenta dos veces) y persiste los pendientes, que se recuperan al reiniciar; los fallos se registran y guardan en `audit-errors/` en lugar de tragarse. `bus_audit` muestra esas entregas. El buzón del servidor se vacía con la API `/api/session/{id}/inbox` cuando los mensajes ya están registrados en el repo. Por defecto el historial se conserva entero; la opción `auditRetention` (0 = sin límite) poda las entregas más antiguas (y los registros sent terminales, meta, cancelled y audit-errors) más allá del conteo configurado. Las vistas de auditoría y estado resuelven los alias a títulos de sesión cuando se conocen; `bus_audit` acepta filtros `alias`/`type`/`sessionID` e `includeCancelled`, y `bus_errors` lista los fallos de auditoría registrados. Los informes listan solo entregas del bus y cuentan aparte las entregas fuera del bus (sin metadatos); el diálogo de la TUI muestra un resumen compacto en texto plano (xlarge) y el informe Markdown completo se escribe en `.opencode/agentbus-report.md`. La lista del informe es interactiva: al elegir una entrega se muestra su mensaje completo. Tras un reinicio, los mensajes en cola no se auto-entregan: el plugin avisa una vez por mensaje a cada sesión afectada (aviso synthetic) al arrancar (con reintentos mientras cargan las sesiones), para que los consuma con `bus_peek`. La entrega en cola ordinaria se deja natural (queue+resume); el aviso cubre solo el caso recuperado tras reinicio.
