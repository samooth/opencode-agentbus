# E2E manual contra un servidor OpenCode real (Lote 2 / P0)

Verificación de las hipótesis de las que depende la auditoría del plugin frente a un
servidor OpenCode real. No forma parte de `npm test` (requiere un servidor vivo con el
plugin cargado). Ejecutar tras cambios en `bus_send`, en el handler de eventos de
inbox, en el hook `prompt` o tras subir `@opencode/plugin`.

## Prerrequisitos

- Servidor OpenCode en marcha con el plugin cargado (reiniciado tras cualquier cambio
  de código; en esta instalación el plugin se recarga en caliente al cambiar archivos).
- Dos sesiones en el mismo proyecto/bus: remitente y destino (p. ej. alias `tester1`).
- CLI `opencode api` disponible para consultar el RPC `agentbus`.

## A. Identidad de entrega (admission.id ≡ delivered.inboxID)

1. Desde la sesión remitente, `bus_send` con `type: QUESTION` al destino. Anotar el
   `MSG-…` y el `inbox msg_…` devueltos por la herramienta.
2. Consultar el RPC de auditoría y localizar la entrada con ese `id`:

   ```bash
   opencode api post '/api/rpc/agentbus/audit?location[directory]=/ruta/del/proyecto' \
     --data '{"input":{"limit":5}}'
   ```

3. Comprobar: la clave es `delivered/<inboxID>` con el mismo `inboxID` que devolvió
   `bus_send` (el servidor honra el id propuesto), y los campos `from`, `to`, `type`,
   `subject`, `id`, `sessionID` están poblados (sin `metadataMissing`).

**Registrado 2026-12-09:** `MSG-1796781885-156323-1-02837889` →
`inbox msg_19283678e45f4f10ac3296d78c04594d`, clave
`delivered/msg_19283678e45f4f10ac3296d78c04594d`, from = sesión remitente,
to = `tester1`, type = `QUESTION`, subject poblado. ✅

## B. queue + resume despierta una sesión dormida

Destino en idle; enviar con `delivery: queue` (defecto). Éxito = la entrada delivered
existe sin intervención manual y el destino responde con un `REPORT` (su `bus_send`
incrementa `stats/sent`).

**Registrado 2026-12-09:** tester1 en idle recibió el sobre de A, lo entregó el servidor
y respondió por el bus (reply entregado a la sesión remitente al terminar su turno). ✅

## C. Hook requireEnvelope en vivo (manual, requiere reinicio)

No ejecutable sin reiniciar el servidor con la opción activa:

1. Añadir `"options": {"requireEnvelope": true}` a la configuración del plugin.
2. Reiniciar OpenCode.
3. En una sesión, intentar un prompt de texto plano → debe ser rechazado
   (`invalid_envelope`).
4. Enviar un sobre válido compuesto en esa sesión (FROM = su alias) a otra sesión →
   aceptado; con FROM suplantado a un tercero → `sender_mismatch`.
5. Enviar un bus real entre sesiones → la entrega llega (el hook no rechaza bus_send).

La lógica del hook está cubierta en proceso por
`E2E hook: el texto de un bus_send real pasa requireEnvelope solo en la sesión destino`
(`test/agentbus.test.ts`), incluida la interacción con texto real de `bus_send`.

**Registrado 2026-12-11 (parcial):** se activó la opción en la config global y, tras
reiniciar, los prompts normales de texto plano quedaron rechazados en vivo (el usuario
tuvo que restaurar el backup para poder prompts): el servidor invoca el hook y este
rechaza lo que no es un sobre válido. La prueba no llegó a ejecutarse con la opción
activa para (3), así que el paso de entregas `bus_send` bajo el hook sigue verificado
solo en proceso; para completarlo sin afectar las sesiones normales, repetir el
experimento con la opción solo en un proyecto desechable (`opencode.jsonc` local en
un directorio temporal) en vez de en la config global.

**Completado 2026-12-13 en proyecto desechable** (`/tmp/opencode/hooktest`, sesión
propia, sin tocar la config global): prompt plano → **rechazado al admitir**
(HTTP 500, `invalid_envelope` en `SessionPrompt.prepare`, inbox vacío, sin turno);
sobre válido dirigido a la sesión → admitido y entregado. Conclusión clave: el hook
`prompt` corre en la **admisión**, no en la entrega — por tanto no puede descartar
ítems ya encolados al llegar su turno de entrega. Descartar al entregar y entregar
en lote requieren API de inbox en el plugin (`session.inbox.list/cancel`, hoy fuera
del dominio `SessionDomain`) o un hook de pre-entrega: petición upstream pendiente
de redactar/enviar cuando se decida.

## D. session.context sin cursor (limitación aceptada)

Los tipos del SDK (`SessionContextInput`) solo aceptan `sessionID`: no hay
cursor/limit. `bus_read` seguirá siendo O(total) por lectura; el cap de salida es el
mitigado disponible. Reevaluar si el SDK expone paginación de contexto.

## E. Reconciliación si el servidor no honra el id propuesto

Cubierto en proceso por
`E2E identidad: si el servidor devuelve otro inboxID, se reconcilian meta/pending/audit`.
En vivo no ocurrió: el servidor honró el id propuesto (ver A).
