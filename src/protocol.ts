/** Envelope del bus. Sin dependencias de OpenCode: portable y testeable. */
import { randomUUID } from "node:crypto";

export type MessageType =
  | "QUESTION"
  | "REPORT"
  | "DECISION"
  | "CORRECCIÓN"
  | "CORRECCION"
  | "ALERT"
  | "INFO";

export const MESSAGE_TYPES: readonly MessageType[] = [
  "QUESTION",
  "REPORT",
  "DECISION",
  "CORRECCIÓN",
  "CORRECCION",
  "ALERT",
  "INFO",
];

/** Tipos que pueden pedir entrega prioritaria (`steer`). El resto siempre va en cola. */
export const STEER_TYPES: ReadonlySet<string> = new Set(["CORRECCIÓN", "CORRECCION", "ALERT"]);

export function isSteerType(type: unknown): boolean {
  return typeof type === "string" && STEER_TYPES.has(type);
}

export function isMessageType(type: unknown): type is MessageType {
  return typeof type === "string" && (MESSAGE_TYPES as readonly string[]).includes(type);
}

/**
 * Nombres reservados: colisionan con `Object.prototype` o con palabras con
 * significado propio en el bus (`self`). Nunca son alias válidos.
 */
export const RESERVED_NAMES: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "tostring",
  "hasownproperty",
  "valueof",
  "isprototypeof",
  "propertyisenumerable",
  "tolocalestring",
  "__definegetter__",
  "__definesetter__",
  "__lookupgetter__",
  "__lookupsetter__",
  "self",
]);

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const SESSION_ID = /^ses_[A-Za-z0-9_-]+$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

/** Un sessionID real de OpenCode: `ses_` + sufijo sin espacios ni control. */
export function isValidSessionID(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID.test(value);
}

/**
 * Alias registrable: token corto sin espacios ni caracteres de cabecera,
 * que no sea un sessionID crudo (evita sombrear IDs reales) ni un nombre
 * reservado del prototipo.
 */
export function isValidAliasName(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > 64) return false;
  if (value.startsWith("ses_")) return false;
  if (RESERVED_NAMES.has(value.toLowerCase())) return false;
  return TOKEN.test(value);
}

/** Nombre de bus: token seguro para usar como segmento de clave de storage. */
export function isValidBusName(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > 64) return false;
  if (value === "." || value === "..") return false;
  if (RESERVED_NAMES.has(value.toLowerCase())) return false;
  return TOKEN.test(value);
}

/** Rol: token corto sin saltos ni inyección de cabecera. */
export function isValidRoleName(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(value);
}

/** Nombre que puede aparecer en FROM/TO: un alias válido o un sessionID real. */
function isValidHeaderName(value: unknown): value is string {
  return isValidSessionID(value) || isValidAliasName(value);
}

function assertHeaderName(value: string, field: string): void {
  if (!isValidHeaderName(value)) {
    throw new TypeError(`envelope: ${field} inválido: ${JSON.stringify(value)}`);
  }
}

function assertToken(value: string, field: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || value.length > 128) {
    throw new TypeError(`envelope: ${field} inválido: ${JSON.stringify(value)}`);
  }
}

export interface EnvelopeInput {
  from: string;
  to: string;
  type: MessageType | string;
  subject: string;
  body: string;
  id?: string;
  replyTo?: string;
  supersedes?: string;
  threadId?: string;
  unitId?: string;
  seq?: number;
  /** `<ISO-8601>@<short-sha|ref>`: estado del repo contra el que se escribió el mensaje. */
  asOf?: string;
  now?: Date;
}

export interface Envelope {
  id: string;
  text: string;
  header: string;
}

export interface ParsedEnvelope {
  from: string;
  to: string;
  at: string;
  id: string;
  type: MessageType;
  threadId?: string;
  unitId?: string;
  seq?: number;
  asOf?: string;
  replyTo?: string;
  supersedes?: string;
  subject: string;
  body: string;
  header: string;
}

let sequence = 0;

/** ID único incluso si se envían varios mensajes en el mismo segundo/proceso. */
export function makeId(now: Date = new Date()): string {
  sequence += 1;
  return (
    `MSG-${Math.floor(now.getTime() / 1000)}-${process.pid}` +
    `-${sequence.toString(36)}-${randomUUID().replace(/-/g, "").slice(0, 8)}`
  );
}

/** Construye el sobre `[FROM … → TO … | …]`, el cuerpo y la firma final. Valida todo lo que entra en la cabecera. */
export function envelope(input: EnvelopeInput): Envelope {
  assertHeaderName(input.from, "from");
  assertHeaderName(input.to, "to");
  if (!isMessageType(input.type)) {
    throw new TypeError(`envelope: type inválido: ${JSON.stringify(input.type)}`);
  }
  if (typeof input.subject !== "string" || !input.subject.trim() || CONTROL.test(input.subject)) {
    throw new TypeError("envelope: subject debe ser una sola línea no vacía sin caracteres de control");
  }
  if (input.subject.length > 500) {
    throw new TypeError(`envelope: subject supera el máximo de 500 caracteres (${input.subject.length})`);
  }
  if (typeof input.body !== "string") {
    throw new TypeError("envelope: body debe ser una cadena");
  }
  if (new TextEncoder().encode(input.body).length > 65_536) {
    throw new TypeError("envelope: body supera el máximo de 64 KiB; adjunta un fichero y referencia su ruta");
  }
  const now = input.now ?? new Date();
  if (Number.isNaN(now.getTime())) throw new TypeError("envelope: fecha inválida");
  const id = input.id ?? makeId(now);
  assertToken(id, "id");
  if (input.replyTo !== undefined) assertToken(input.replyTo, "replyTo");
  if (input.supersedes !== undefined) assertToken(input.supersedes, "supersedes");
  if (input.threadId !== undefined) assertToken(input.threadId, "threadId");
  if (input.unitId !== undefined) assertToken(input.unitId, "unitId");
  if (input.seq !== undefined && (!Number.isInteger(input.seq) || input.seq < 1 || input.seq > 1_000_000_000)) {
    throw new TypeError(`envelope: seq inválido: ${JSON.stringify(input.seq)}`);
  }
  if (input.asOf !== undefined && !AS_OF_RE.test(input.asOf)) {
    throw new TypeError(`envelope: asOf inválido: ${JSON.stringify(input.asOf)}`);
  }
  const parts = [
    `FROM @${input.from}`,
    `TO @${input.to}`,
    now.toISOString(),
    `ID ${id}`,
    `TYPE ${input.type}`,
  ];
  if (input.threadId) parts.push(`THREAD ${input.threadId}`);
  if (input.unitId) parts.push(`UNIT ${input.unitId}`);
  if (input.seq !== undefined) parts.push(`SEQ ${input.seq}`);
  if (input.asOf) parts.push(`AS-OF ${input.asOf}`);
  if (input.replyTo) parts.push(`REPLY-TO ${input.replyTo}`);
  if (input.supersedes) parts.push(`SUPERSEDES ${input.supersedes}`);
  const header = `[${parts.join(" | ")}]`;
  const text = [
    header,
    input.subject,
    "",
    input.body,
    "",
    `— @${input.from}`,
  ].join("\n");
  return { id, header, text };
}

const AS_OF_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})@[A-Za-z0-9._-]+$/;

const HEADER_RE =
  /^\[FROM @([^\s|[\]]+) \| TO @([^\s|[\]]+) \| (\S+) \| ID ([^\s|[\]]+) \| TYPE ([^\s|[\]]+)(?: \| THREAD ([^\s|[\]]+))?(?: \| UNIT ([^\s|[\]]+))?(?: \| SEQ ([^\s|[\]]+))?(?: \| AS-OF ([^\s|[\]]+))?(?: \| REPLY-TO ([^\s|[\]]+))?(?: \| SUPERSEDES ([^\s|[\]]+))?\]$/;

/**
 * Parsea y valida por completo un sobre del bus: cabecera bien formada,
 * fecha ISO real, tipo conocido, asunto en una línea, línea en blanco tras
 * el asunto y firma final coincidente con FROM. Devuelve `undefined` ante
 * cualquier desviación (nunca fabrica remitente ni destinatario).
 */
export function parseEnvelope(text: unknown): ParsedEnvelope | undefined {
  if (typeof text !== "string") return undefined;
  const lines = text.split("\n");
  if (lines.length < 5) return undefined;
  const match = HEADER_RE.exec(lines[0] ?? "");
  if (!match) return undefined;
  const [, from, to, at, id, type, threadId, unitId, seqRaw, asOf, replyTo, supersedes] =
    match as unknown as string[];
  if (!isValidHeaderName(from) || !isValidHeaderName(to)) return undefined;
  if (!isMessageType(type)) return undefined;
  const when = new Date(at);
  if (Number.isNaN(when.getTime()) || when.toISOString() !== at) return undefined;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) return undefined;
  if (replyTo !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(replyTo)) return undefined;
  if (supersedes !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(supersedes)) return undefined;
  if (threadId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(threadId)) return undefined;
  if (unitId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(unitId)) return undefined;
  let seq: number | undefined;
  if (seqRaw !== undefined) {
    if (!/^\d+$/.test(seqRaw)) return undefined;
    seq = Number(seqRaw);
    if (!Number.isInteger(seq) || seq < 1 || seq > 1_000_000_000) return undefined;
  }
  if (asOf !== undefined && !AS_OF_RE.test(asOf)) return undefined;
  const subject = lines[1] ?? "";
  if (!subject.trim() || CONTROL.test(subject)) return undefined;
  if (lines[2] !== "") return undefined;
  const signature = lines[lines.length - 1] ?? "";
  if (signature !== `— @${from}`) return undefined;
  // Cuerpo: líneas entre la línea en blanco y la línea vacía previa a la firma.
  const bodyLines = lines.slice(3, -1);
  if (bodyLines.length > 0 && bodyLines[bodyLines.length - 1] === "") bodyLines.pop();
  return {
    from,
    to,
    at,
    id,
    type,
    ...(threadId ? { threadId } : {}),
    ...(unitId ? { unitId } : {}),
    ...(seq !== undefined ? { seq } : {}),
    ...(asOf ? { asOf } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(supersedes ? { supersedes } : {}),
    subject,
    body: bodyLines.join("\n"),
    header: lines[0] ?? "",
  };
}

/** Extrae el header de un mensaje del bus ya validado por completo. */
export function parseHeader(text: string): string | undefined {
  return parseEnvelope(text)?.header;
}

export function isBusMessage(text: unknown): boolean {
  return parseEnvelope(text) !== undefined;
}

/** Entrada de auditoría con fecha ISO y clave estable. */
export interface AuditEntry {
  key: string;
  value: unknown;
}

function auditTime(value: unknown): string {
  if (value && typeof value === "object" && "at" in value) {
    const at = (value as { at?: unknown }).at;
    if (typeof at === "string") return at;
  }
  return "";
}

/**
 * Ordena entregas por fecha descendiente (desempate estable por clave) y
 * aplica un límite acotado. Un límite no finito o inválido cae al default
 * de 10: nunca devuelve el conjunto completo sin querer.
 */
export function sortAuditEntries<T extends AuditEntry>(entries: readonly T[], limit = 10): T[] {
  const requested = typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : 10;
  const size = Math.max(1, Math.min(100, requested));
  return [...entries]
    .sort((a, b) => {
      const byTime = auditTime(b.value).localeCompare(auditTime(a.value));
      return byTime !== 0 ? byTime : String(a.key).localeCompare(String(b.key), undefined, { numeric: true });
    })
    .slice(0, size);
}

/**
 * Regla anti-ruido: con inyección directa el prompt despierta a la sesión.
 * No sondee el buzón en bucle ni escriba entradas de "monitorización" periódicas.
 */
export const ANTI_POLLING_RULE =
  "NO hagas polling del inbox ni escribas entradas de monitorización en bucle: " +
  "el prompt se inyecta directamente en la sesión y la despierta. Quédate inactivo " +
  "hasta que llegue un mensaje; usa bus_read solo bajo demanda.";
