import { Plugin, Skill } from "@opencode/plugin";
import { AgentBus } from "./rpc.js";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  ANTI_POLLING_RULE,
  envelope,
  isMessageType,
  isSteerType,
  isValidAliasName,
  isValidBusName,
  isValidRoleName,
  isValidSessionID,
  parseEnvelope,
  sortAuditEntries,
} from "./protocol.js";

export const PLUGIN_VERSION = "0.5.0";

interface PendingMessage {
  id: string;
  from: string;
  to: string;
  type: string;
  subject: string;
  inboxID?: string;
  at: string;
  sessionID?: string;
  threadId?: string;
  unitId?: string;
  seq?: number;
  asOf?: string;
  body?: string;
}

type Delivery = "queue" | "steer";

interface BusOptions {
  /** @deprecated Ignorado: el remitente siempre es la sesión que llama, nunca la configuración. */
  self?: string;
  aliases?: Record<string, string>;
  defaultDelivery?: Delivery;
  injectInstructions?: boolean;
  registerSkill?: boolean;
  registerCommands?: boolean;
  requireEnvelope?: boolean;
  audit?: boolean;
  toolNamespace?: string;
  /** Si es > 0, conserva como máximo ese número de entregas auditadas (las más recientes). 0 = sin poda. */
  auditRetention?: number;
  /** Días tras los que un pendiente no entregado expira. Default 7; 0 = sin expiración. */
  pendingTtlDays?: number;
  /** Locale de las reglas inyectadas en contexto: "es" (default) o "en". */
  rulesLocale?: "es" | "en";
}

const hasOwn = (obj: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(obj, key);

const nullProto = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

/**
 * Serializa mutaciones por clave dentro de este proceso (contadores, buses
 * con nombre). El storage de OpenCode no expone operaciones atómicas
 * multi-proceso: estos locks eliminan las pérdidas entre instancias del
 * mismo proceso y las lecturas frescas bajo demanda cubren el resto de
 * casos visibles; no se promete atomicidad entre procesos.
 */
const lockTails = new Map<string, Promise<void>>();
function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = lockTails.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail: Promise<void> = run.then(
    () => undefined,
    () => undefined,
  );
  lockTails.set(key, tail);
  void tail.then(() => {
    if (lockTails.get(key) === tail) lockTails.delete(key);
  });
  return run;
}

/** Clave de proyecto nueva: hash del directorio canónico completo (sin truncar ni perder puntuación). */
export function projectKeyFor(directory: string): string {
  let canonical: string;
  try {
    canonical = realpathSync.native(directory);
  } catch {
    canonical = path.resolve(directory);
  }
  if (process.platform === "win32") canonical = canonical.toLowerCase();
  return `p_${createHash("sha256").update(canonical).digest("hex")}`;
}

/** Clave legada (pre-fix) para leer el estado ya guardado sin perder historial. */
export function legacyProjectKeyFor(directory: string): string {
  return directory.replace(/[^A-Za-z0-9]/g, "_").slice(-80) || "root";
}

function asOptions(raw: unknown): BusOptions {
  return (raw && typeof raw === "object" ? raw : {}) as BusOptions;
}

function flag(raw: boolean | undefined, fallback: boolean): boolean {
  return raw === undefined ? fallback : Boolean(raw);
}

function buildRules(ns: string, locale: "es" | "en" = "es"): string {
  if (locale === "en") {
    return (
      `AGENT BUS (plugin opencode-agentbus) — transport only; the source of truth is the project's decision file. ` +
      `Use ${ns}_* to talk to other agents (${ns}_send to send); do not forward prompts through the human. ` +
      `Envelope: [FROM … → TO … | ID | TYPE | REPLY-TO | SUPERSEDES]. One message = one subject; ` +
      `confirm with REPORT + replyTo; misrouted → CORRECCIÓN with supersedes and steer ` +
      `(steer only for CORRECCIÓN/ALERT). Before sending an update, check your pending messages in the same thread (${ns}_inbox/${ns}_peek) and do not duplicate if one is already pending; coalesce with supersedes "auto". One message per unit, not per event. Verify every message against the real state (git log/status, project board) before acting: the envelope is a hint, not the truth. The coordination source of truth is the project board/file; the bus only notifies. If you receive an [AGENTBUS] queued-pending notice, read the bodies with ${ns}_peek and treat the originals arriving later as duplicates by ID. If a message arrives whose ID you already processed, or whose SEQ is lower than the latest you processed for its UNIT, ignore it (it is historical). ` +
      `Do NOT poll the inbox or write monitoring-loop entries: the prompt is injected directly into the session and wakes it. Stay idle until a message arrives; use ${ns}_read only on demand. Do not change models on rate limits without permission.`
    );
  }
  const antiPolling = ANTI_POLLING_RULE.replace("bus_read", `${ns}_read`);
  return (
    `AGENT BUS (plugin opencode-agentbus) — SOLO transporte; la fuente de verdad es el archivo de decisiones del proyecto. ` +
    `Usa ${ns}_* para hablar con otros agentes (${ns}_send para enviar); no reenvíes prompts por el humano. ` +
    `Sobre: [FROM … → TO … | ID | TYPE | REPLY-TO | SUPERSEDES]. Un mensaje = un asunto; ` +
    `confirma con REPORT + replyTo; mal enrutado → CORRECCIÓN con supersedes y steer ` +
    `(steer solo para CORRECCIÓN y ALERT). Antes de enviar una actualización, mira tus pendientes del mismo hilo (${ns}_inbox/${ns}_peek) y no dupliques si ya hay uno sin entregar; coalesce con supersedes "auto". Un mensaje por unidad, no por evento. Verifica todo mensaje contra el estado real (git log/status, tablero del proyecto) antes de actuar: el sobre es una pista, no la verdad. La fuente de verdad de coordinación es el tablero/archivo del proyecto; el bus solo notifica. Si recibes un aviso [AGENTBUS] de pendientes en cola, lee los cuerpos con ${ns}_peek y trata los originales que lleguen después como duplicados por ID. Si un mensaje llega con un ID ya procesado, o con SEQ menor que el último procesado de su UNIT, ignóralo (es histórico). ${antiPolling} No cambies modelos por rate limit sin permiso.`
  );
}

type Member = { sessionID: string; role: string };
type Members = Record<string, Member>;

function sanitizeMembers(raw: unknown): Members | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Members = nullProto<Member>();
  for (const [alias, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!hasOwn(raw, alias) || !isValidAliasName(alias)) continue;
    if (!value || typeof value !== "object") continue;
    const member = value as { sessionID?: unknown; role?: unknown };
    if (!isValidSessionID(member.sessionID)) continue;
    out[alias] = {
      sessionID: member.sessionID,
      role: isValidRoleName(member.role) ? member.role : "dev",
    };
  }
  return out;
}

function sanitizeStringMap(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = nullProto<string>();
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

interface SessionSummary {
  id: string;
  title: string;
  parentID?: string;
}

function toSessionSummaries(raw: unknown): SessionSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: SessionSummary[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const s = item as { id?: unknown; title?: unknown; parentID?: unknown };
    if (typeof s.id !== "string" || !s.id) continue;
    out.push({
      id: s.id,
      title: typeof s.title === "string" ? s.title : "",
      ...(typeof s.parentID === "string" && s.parentID ? { parentID: s.parentID } : {}),
    });
  }
  // Orden estable: por título y luego por id, para que los índices cacheados no cambien entre llamadas.
  out.sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()) || a.id.localeCompare(b.id));
  return out;
}

export default Plugin.define({
  id: "agentbus",
  async setup(ctx) {
    const rawOptions = asOptions(ctx.options);
    const options: Required<Omit<BusOptions, "aliases" | "self">> & Pick<BusOptions, "aliases"> = {
      aliases: rawOptions.aliases,
      defaultDelivery:
        rawOptions.defaultDelivery === "steer" || rawOptions.defaultDelivery === "queue"
          ? rawOptions.defaultDelivery
          : "queue",
      injectInstructions: flag(rawOptions.injectInstructions, true),
      registerSkill: flag(rawOptions.registerSkill, true),
      registerCommands: flag(rawOptions.registerCommands, true),
      requireEnvelope: flag(rawOptions.requireEnvelope, false),
      audit: flag(rawOptions.audit, true),
      toolNamespace:
        typeof rawOptions.toolNamespace === "string" && /^[A-Za-z][A-Za-z0-9_-]*$/.test(rawOptions.toolNamespace)
          ? rawOptions.toolNamespace
          : "bus",
      auditRetention:
        typeof rawOptions.auditRetention === "number" &&
        Number.isFinite(rawOptions.auditRetention) &&
        rawOptions.auditRetention > 0
          ? Math.floor(rawOptions.auditRetention)
          : 0,
      pendingTtlDays:
        rawOptions.pendingTtlDays === undefined
          ? 7
          : typeof rawOptions.pendingTtlDays === "number" &&
              Number.isFinite(rawOptions.pendingTtlDays) &&
              rawOptions.pendingTtlDays >= 0
            ? Math.floor(rawOptions.pendingTtlDays)
            : 7,
      rulesLocale: rawOptions.rulesLocale === "en" ? "en" : "es",
    };
    const NS = options.toolNamespace;
    const RULES = buildRules(NS, options.rulesLocale);

    const directory = ctx.location.directory;
    const projectKey = projectKeyFor(directory);
    const legacyProjectKey = legacyProjectKeyFor(directory);
    const sk = (key: string): string => `${projectKey}/${key}`;
    const lsk = (key: string): string => `${legacyProjectKey}/${key}`;
    const gk = (key: string): string => `bus/${key}`;

    /** Lee con la clave nueva y, si no existe, con la legada (migración progresiva, sin borrar historial). */
    const readStored = async (key: string): Promise<unknown> => {
      const current = await ctx.storage.get(sk(key));
      if (current !== undefined) return current;
      return ctx.storage.get(lsk(key));
    };

    /** Escanea un prefijo en clave nueva + legada, paginando hasta el final y protegiendo cursores repetidos. */
    const scanStored = async (prefix: string): Promise<Array<{ key: string; value: unknown }>> => {
      const merged = new Map<string, unknown>();
      for (const base of [sk(prefix), lsk(prefix)]) {
        let after: string | undefined;
        const seenCursors = new Set<string>();
        for (;;) {
          const page = await ctx.storage.scan({ prefix: base, after, limit: 200 });
          for (const entry of page.entries) merged.set(entry.key, entry.value);
          if (!page.next || seenCursors.has(page.next)) break;
          seenCursors.add(page.next);
          after = page.next;
        }
      }
      return [...merged.entries()].map(([key, value]) => ({ key, value }));
    };

    const removeStored = async (key: string): Promise<void> => {
      try {
        await ctx.storage.remove(sk(key));
      } catch (error) {
        console.error(`[agentbus] no se pudo borrar ${key}:`, error);
      }
    };

    let aliases: Record<string, string> = nullProto<string>();
    let roles: Record<string, string> = nullProto<string>();
    const storedAliases = sanitizeStringMap(await readStored("aliases"));
    if (storedAliases) {
      for (const [alias, id] of Object.entries(storedAliases)) {
        if (isValidAliasName(alias) && isValidSessionID(id)) aliases[alias] = id;
      }
    }
    const storedRoles = sanitizeStringMap(await readStored("roles"));
    if (storedRoles) {
      for (const [alias, role] of Object.entries(storedRoles)) {
        if (isValidRoleName(role)) roles[alias] = role;
      }
    }
    const storedBusRaw = await readStored("currentBus");
    let currentBus = isValidBusName(storedBusRaw) ? storedBusRaw : "default";
    let currentBusExists = false;
    const pending = new Map<string, PendingMessage>();

    const readMembersRaw = async (name: string): Promise<Members | undefined> => {
      const raw = await ctx.storage.get(gk(`buses/${name}`));
      if (raw === undefined) return undefined;
      return sanitizeMembers(raw);
    };

    const applyMembers = (members: Members): void => {
      const nextAliases: Record<string, string> = nullProto<string>();
      const nextRoles: Record<string, string> = nullProto<string>();
      for (const [alias, member] of Object.entries(members)) {
        nextAliases[alias] = member.sessionID;
        nextRoles[alias] = member.role;
      }
      aliases = nextAliases;
      roles = nextRoles;
    };

    /**
     * Releé el bus activo desde storage (fuente de verdad si existe) para que
     * altas/bajas de otras instancias del mismo servidor se vean bajo demanda.
     * Si el bus con nombre aún no existe, conserva el caché por proyecto.
     */
    const refreshCurrentBus = async (): Promise<boolean> => {
      const members = await readMembersRaw(currentBus);
      if (!members) {
        currentBusExists = false;
        return false;
      }
      applyMembers(members);
      currentBusExists = true;
      return true;
    };

    const initialMembers = await readMembersRaw(currentBus);
    if (initialMembers) {
      applyMembers(initialMembers);
      currentBusExists = true;
    } else if (options.aliases && typeof options.aliases === "object") {
      // Sin bus con nombre todavía: la configuración aporta alias por proyecto (solo memoria).
      for (const [alias, id] of Object.entries(options.aliases)) {
        if (isValidAliasName(alias) && isValidSessionID(id)) aliases[alias] = id;
      }
    }

    const persistProjectAliases = async (): Promise<void> => {
      await ctx.storage.set(sk("aliases"), { ...aliases });
      await ctx.storage.set(sk("roles"), { ...roles });
    };

    const registerAliasInBus = async (
      name: string,
      alias: string,
      sessionID: string,
      role: string,
      activate = false,
      force = false,
    ): Promise<void> => {
      await withLock(gk(`buses/${name}`), async () => {
        let members = await readMembersRaw(name);
        if (!members) {
          members = nullProto<Member>();
          if (name === currentBus) {
            // Primer registro en un bus aún inexistente: siembra desde el caché por proyecto.
            for (const [existing, id] of Object.entries(aliases)) {
              members[existing] = { sessionID: id, role: roles[existing] ?? "dev" };
            }
          }
        }
        const existing = hasOwn(members, alias) ? members[alias] : undefined;
        if (existing && existing.sessionID !== sessionID && !force) {
          throw Object.assign(
            new Error(`El alias ${alias} ya apunta a otra sesión (${existing.sessionID})`),
            { code: "alias_conflict" },
          );
        }
        members[alias] = { sessionID, role };
        await ctx.storage.set(gk(`buses/${name}`), members);
        if (name === currentBus || activate) {
          applyMembers(members);
          currentBusExists = true;
          if (activate) {
            currentBus = name;
            await ctx.storage.set(sk("currentBus"), name);
          }
          await persistProjectAliases();
        }
      });
    };

    /** Devuelve `true` solo si el alias existía y se eliminó. */
    const disconnectAlias = async (name: string, alias: string): Promise<boolean> => {
      return withLock(gk(`buses/${name}`), async () => {
        const members = await readMembersRaw(name);
        if (!members || !hasOwn(members, alias)) return false;
        delete members[alias];
        await ctx.storage.set(gk(`buses/${name}`), members);
        if (name === currentBus) {
          applyMembers(members);
          await persistProjectAliases();
        }
        return true;
      });
    };

    /** Activa un bus solo si existe en storage; en caso contrario no toca el estado. */
    const loadBus = async (name: string): Promise<boolean> => {
      return withLock(gk(`buses/${name}`), async () => {
        const members = await readMembersRaw(name);
        if (!members) return false;
        applyMembers(members);
        currentBus = name;
        currentBusExists = true;
        await ctx.storage.set(sk("currentBus"), name);
        return true;
      });
    };

    /** Crea un bus vacío si no existe; nunca borra miembros de un bus ya creado. Devuelve true si lo creó. */
    const createBus = async (name: string): Promise<boolean> => {
      return withLock(gk(`buses/${name}`), async () => {
        const existing = await readMembersRaw(name);
        if (existing) return false;
        await ctx.storage.set(gk(`buses/${name}`), nullProto<Member>());
        return true;
      });
    };

    /** Todos los buses con nombre y sus miembros (ordenados), incluido el activo aunque aún no tenga registro. */
    const listBuses = async (): Promise<Array<{ name: string; members: Array<{ alias: string; sessionID: string; role: string }> }>> => {
      const prefix = gk("buses/");
      const out: Array<{ name: string; members: Array<{ alias: string; sessionID: string; role: string }> }> = [];
      const seen = new Set<string>();
      let after: string | undefined;
      const seenCursors = new Set<string>();
      for (;;) {
        const page = await ctx.storage.scan({ prefix, after, limit: 100 });
        for (const entry of page.entries) {
          const name = entry.key.slice(prefix.length);
          if (!name || seen.has(name)) continue;
          seen.add(name);
          const members = sanitizeMembers(entry.value) ?? nullProto<Member>();
          out.push({
            name,
            members: Object.entries(members)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([alias, m]) => ({ alias, sessionID: m.sessionID, role: m.role })),
          });
        }
        if (!page.next || seenCursors.has(page.next)) break;
        seenCursors.add(page.next);
        after = page.next;
      }
      if (!seen.has(currentBus)) {
        out.push({
          name: currentBus,
          members: Object.entries(aliases)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([alias, sessionID]) => ({ alias, sessionID, role: hasOwn(roles, alias) ? roles[alias] : "dev" })),
        });
      }
      out.sort((a, b) => a.name.localeCompare(b.name));
      return out;
    };

    const isAliasConflict = (error: unknown): boolean =>
      !!(error && typeof error === "object" && (error as { code?: unknown }).code === "alias_conflict");

    const validateRegistration = (
      alias: unknown,
      sessionID: unknown,
      role?: unknown,
    ): "invalid_alias" | "invalid_session" | "invalid_role" | undefined => {
      if (!isValidAliasName(alias)) return "invalid_alias";
      if (!isValidSessionID(sessionID)) return "invalid_session";
      if (role !== undefined && !isValidRoleName(role)) return "invalid_role";
      return undefined;
    };

    const readCounter = async (key: string): Promise<number> => {
      const value = await readStored(key);
      return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
    };

    const bump = async (key: string): Promise<number> => {
      return withLock(`counter:${sk(key)}`, async () => {
        const next = (await readCounter(key)) + 1;
        await ctx.storage.set(sk(key), next);
        return next;
      });
    };

    /** Siguiente seq monotónico por (remitente, unidad), serializado en proceso. */
    const nextSeq = async (from: string, unit: string): Promise<number> => {
      const key = `seq/${from}/${unit}`;
      return withLock(`counter:${sk(key)}`, async () => {
        const next = (await readCounter(key)) + 1;
        await ctx.storage.set(sk(key), next);
        return next;
      });
    };

    /** SHA corto del HEAD del repo subiendo desde el directorio del proyecto; undefined si no se puede resolver. */
    const gitHeadShort = (): string | undefined => {
      try {
        let dir = path.resolve(directory);
        for (let depth = 0; depth < 8; depth += 1) {
          const dotGit = path.join(dir, ".git");
          if (existsSync(dotGit)) {
            let gitDir = dotGit;
            try {
              const text = readFileSync(dotGit, "utf8");
              const m = /^gitdir:\s*(.+)$/m.exec(text);
              if (m) gitDir = path.resolve(dir, m[1]!.trim());
            } catch {
              // .git como directorio: se usa tal cual.
            }
            const head = readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
            const refMatch = /^ref:\s*(.+)$/.exec(head);
            if (!refMatch) return /^[0-9a-f]{7,40}$/i.test(head) ? head.slice(0, 7) : undefined;
            const ref = refMatch[1]!;
            const refPath = path.join(gitDir, ref);
            if (existsSync(refPath)) {
              const sha = readFileSync(refPath, "utf8").trim();
              return /^[0-9a-f]{7,40}$/i.test(sha) ? sha.slice(0, 7) : undefined;
            }
            const packed = readFileSync(path.join(gitDir, "packed-refs"), "utf8").split("\n");
            for (const line of packed) {
              if (line.endsWith(` ${ref}`)) return line.slice(0, 7);
            }
            return undefined;
          }
          const parent = path.dirname(dir);
          if (parent === dir) break;
          dir = parent;
        }
      } catch {
        return undefined;
      }
      return undefined;
    };

    /**
     * Intenta retirar el ítem del inbox del servidor si la API del plugin lo expusiera
     * en runtime (los tipos actuales no lo incluyen). Best-effort: el marcado local manda.
     */
    const tryCancelInbox = async (sessionID?: string, inboxID?: string): Promise<boolean> => {
      if (!sessionID || !inboxID) return false;
      try {
        const inbox = (ctx.session as any)?.inbox;
        if (typeof inbox?.cancel !== "function") return false;
        await inbox.cancel({ sessionID, inboxID });
        return true;
      } catch (error) {
        console.error("[agentbus] la cancelación en el inbox del servidor falló (se marca en local):", error);
        return false;
      }
    };

    const scanAuditRaw = async (): Promise<Array<{ key: string; value: unknown }>> =>
      scanStored("delivered/");

    interface AuditFilter {
      alias?: string;
      type?: string;
      sessionID?: string;
    }

    /** Deduplica entregas legacy/nueva por inboxID del valor, prefiriendo la clave nueva. */
    const dedupeDeliveries = (
      raw: Array<{ key: string; value: unknown }>,
    ): Array<{ key: string; value: unknown }> => {
      const byInbox = new Map<string, { key: string; value: unknown }>();
      const rest: Array<{ key: string; value: unknown }> = [];
      for (const entry of raw) {
        const inboxID =
          entry.value && typeof entry.value === "object"
            ? (entry.value as { inboxID?: unknown }).inboxID
            : undefined;
        if (typeof inboxID === "string" && inboxID) {
          const prev = byInbox.get(inboxID);
          const score = (e: { key: string }) => (e.key.startsWith(sk("")) ? 1 : 0);
          if (!prev || score(entry) > score(prev)) byInbox.set(inboxID, entry);
        } else {
          rest.push(entry);
        }
      }
      return [...byInbox.values(), ...rest];
    };

    const isBusDelivery = (entry: { value: unknown }): boolean => {
      if (!entry.value || typeof entry.value !== "object") return false;
      const value = entry.value as Record<string, unknown>;
      return typeof value.id === "string" && value.id !== "" && value.metadataMissing !== true;
    };

    const auditEntries = async (
      limit: number,
      filter: AuditFilter = {},
      opts: { busOnly?: boolean } = {},
    ) => {
      const raw = await scanAuditRaw();
      let entries = dedupeDeliveries(raw);
      if (opts.busOnly) entries = entries.filter(isBusDelivery);
      if (filter.alias || filter.type || filter.sessionID) {
        entries = entries.filter((entry) => {
          const value =
            entry.value && typeof entry.value === "object"
              ? (entry.value as Record<string, unknown>)
              : {};
          if (filter.alias && value.from !== filter.alias && value.to !== filter.alias) return false;
          if (filter.type && value.type !== filter.type) return false;
          if (filter.sessionID && value.sessionID !== filter.sessionID) return false;
          return true;
        });
      }
      const candidateIds: string[] = [];
      for (const entry of entries) {
        const value =
          entry.value && typeof entry.value === "object"
            ? (entry.value as Record<string, unknown>)
            : {};
        for (const field of ["from", "to"] as const) {
          const name = typeof value[field] === "string" ? (value[field] as string) : "";
          if (!name) continue;
          if (isValidSessionID(name)) candidateIds.push(name);
          else if (hasOwn(aliases, name)) candidateIds.push(aliases[name]!);
        }
      }
      const titles = await augmentTitles(candidateIds, await cachedTitleMap());
      return sortAuditEntries(entries, limit).map((entry) => {
        const value =
          entry.value && typeof entry.value === "object"
            ? (entry.value as Record<string, unknown>)
            : {};
        const from = typeof value.from === "string" ? value.from : "";
        const to = typeof value.to === "string" ? value.to : "";
        const fromTitle = titleForName(from, titles);
        const toTitle = titleForName(to, titles);
        return {
          key: String(entry.key),
          at: typeof value.at === "string" ? value.at : "",
          sessionID: typeof value.sessionID === "string" ? value.sessionID : "",
          inboxID: typeof value.inboxID === "string" ? value.inboxID : "",
          id: typeof value.id === "string" ? value.id : "",
          from,
          to,
          type: typeof value.type === "string" ? value.type : "",
          subject: typeof value.subject === "string" ? value.subject : "",
          ...(fromTitle ? { fromTitle } : {}),
          ...(toTitle ? { toTitle } : {}),
          ...(value.metadataMissing === true ? { metadataMissing: true } : {}),
        };
      });
    };

    /** Resumen de entregas registradas: del bus (con id) frente a sin metadatos (prompts fuera del bus). */
    const deliveredSummary = async (): Promise<{ bus: number; sinMetadatos: number }> => {
      const entries = dedupeDeliveries(await scanAuditRaw());
      let bus = 0;
      let sinMetadatos = 0;
      for (const entry of entries) {
        if (isBusDelivery(entry)) bus += 1;
        else sinMetadatos += 1;
      }
      return { bus, sinMetadatos };
    };

    /** inboxIDs con delivered/cancelled registrado (clave nueva o legada), para recuperación y poda. */
    const terminalInboxIDs = async (): Promise<Set<string>> => {
      const out = new Set<string>();
      for (const prefix of ["delivered/", "cancelled/"]) {
        for (const entry of await scanStored(prefix)) {
          if (entry.value && typeof entry.value === "object") {
            const inboxID = (entry.value as { inboxID?: unknown }).inboxID;
            if (typeof inboxID === "string" && inboxID) out.add(inboxID);
          }
        }
      }
      return out;
    };

    const entryAt = (e: { value: unknown }): string =>
      e.value && typeof e.value === "object" && typeof (e.value as { at?: unknown }).at === "string"
        ? (e.value as { at: string }).at
        : "";

    const pruneFamily = async (
      prefix: string,
      keep: number,
      filter?: (entry: { key: string; value: unknown }) => boolean,
    ): Promise<void> => {
      const entries = (await scanStored(prefix)).filter((e) => !filter || filter(e));
      if (entries.length <= keep) return;
      const sorted = [...entries].sort(
        (a, b) => entryAt(a).localeCompare(entryAt(b)) || a.key.localeCompare(b.key),
      );
      for (const entry of sorted.slice(0, entries.length - keep)) {
        try {
          await ctx.storage.remove(entry.key);
        } catch (error) {
          console.error(`[agentbus] no se pudo podar ${entry.key}:`, error);
        }
      }
    };

    /**
     * Retención por familias (solo si auditRetention > 0): conserva las `keep`
     * entregadas/canceladas/errores más recientes. `sent/` y `meta/` solo se
     * podan en estado terminal: un envío pendiente nunca se borra.
     */
    const pruneAudit = async (): Promise<void> => {
      const keep = options.auditRetention;
      if (keep <= 0) return;
      // El conjunto terminal se calcula ANTES de podar delivered/: si no, la
      // entrega más vieja perdería su marca terminal antes de podar su sent/.
      const terminal = await terminalInboxIDs();
      await pruneFamily("sent/", keep, (entry) => {
        if (!entry.value || typeof entry.value !== "object") return false;
        const v = entry.value as { failed?: unknown; inboxID?: unknown };
        if (v.failed === true) return true;
        return typeof v.inboxID === "string" && terminal.has(v.inboxID);
      });
      await pruneFamily("meta/", keep, (entry) => {
        const marker = "meta/";
        const inboxID = entry.key.slice(entry.key.indexOf(marker) + marker.length);
        return terminal.has(inboxID);
      });
      await pruneFamily("delivered/", keep);
      await pruneFamily("cancelled/", keep);
      await pruneFamily("audit-errors/", keep);
    };

    /** Resumen de audit-errors/ para status/report: cuántos hay y el más reciente. */
    const auditErrorSummary = async (): Promise<{ count: number; lastAt: string; lastError: string }> => {
      const entries = await scanStored("audit-errors/");
      if (entries.length === 0) return { count: 0, lastAt: "", lastError: "" };
      const sorted = [...entries].sort(
        (a, b) => entryAt(b).localeCompare(entryAt(a)) || b.key.localeCompare(a.key),
      );
      const last = sorted[0]!;
      const value =
        last.value && typeof last.value === "object" ? (last.value as Record<string, unknown>) : {};
      return {
        count: entries.length,
        lastAt: typeof value.at === "string" ? value.at : "",
        lastError: (typeof value.error === "string" ? value.error : "").slice(0, 160),
      };
    };

    const parsePendingValue = (value: unknown, fallbackInboxID: string): PendingMessage | undefined => {
      if (!value || typeof value !== "object") return undefined;
      const v = value as Record<string, unknown>;
      const str = (k: string) => (typeof v[k] === "string" ? (v[k] as string) : "");
      return {
        id: str("id") || fallbackInboxID,
        from: str("from"),
        to: str("to"),
        type: str("type"),
        subject: str("subject"),
        inboxID: typeof v.inboxID === "string" ? v.inboxID : fallbackInboxID,
        at: str("at"),
        ...(str("sessionID") ? { sessionID: str("sessionID") } : {}),
        ...(str("threadId") ? { threadId: str("threadId") } : {}),
        ...(str("unitId") ? { unitId: str("unitId") } : {}),
        ...(typeof v.seq === "number" && Number.isFinite(v.seq) ? { seq: v.seq } : {}),
        ...(str("asOf") ? { asOf: str("asOf") } : {}),
        ...(str("body") ? { body: str("body") } : {}),
      };
    };

    /**
     * Reconstruye el mapa de pendientes desde storage: una sola fuente de verdad
     * compartida, así inbox/peek/drain/cancel coinciden entre instancias (las
     * bajas hechas por otra instancia no quedan como entradas fantasma en memoria).
     * Elimina además los ya entregados/cancelados (también en formato legado).
     */
    const loadPersistedPending = async (): Promise<void> => {
      const entries = await scanStored("pending/");
      const rebuilt = new Map<string, PendingMessage>();
      const sorted = [...entries].sort((a, b) =>
        b.key.startsWith(sk("")) === a.key.startsWith(sk("")) ? 0 : b.key.startsWith(sk("")) ? 1 : -1,
      );
      for (const entry of sorted) {
        const marker = "pending/";
        const inboxID = entry.key.slice(entry.key.indexOf(marker) + marker.length);
        if (!inboxID || rebuilt.has(inboxID)) continue;
        const parsed = parsePendingValue(entry.value, inboxID);
        if (parsed) rebuilt.set(inboxID, parsed);
      }
      if (rebuilt.size > 0) {
        // Terminal también en formato legado (clave timestamp-random): se cruza
        // por inboxID del valor, no solo por clave nueva.
        const terminal = await terminalInboxIDs();
        for (const inboxID of [...rebuilt.keys()]) {
          if (terminal.has(inboxID)) {
            rebuilt.delete(inboxID);
            await removeStored(`pending/${inboxID}`);
          }
        }
      }
      // TTL: un pendiente más viejo que pendingTtlDays expira (se marca en sent/
      // y se intenta retirar del inbox); 0 desactiva.
      if (options.pendingTtlDays > 0 && rebuilt.size > 0) {
        const cutoff = Date.now() - options.pendingTtlDays * 86_400_000;
        for (const p of [...rebuilt.values()]) {
          const t = Date.parse(p.at);
          if (!Number.isFinite(t) || t >= cutoff) continue;
          const key = p.inboxID ?? p.id;
          rebuilt.delete(key);
          await removeStored(`pending/${key}`);
          await tryCancelInbox(p.sessionID, p.inboxID);
          try {
            const sent = (await ctx.storage.get(sk(`sent/${p.id}`))) as Record<string, unknown> | undefined;
            if (sent && typeof sent === "object") {
              await ctx.storage.set(sk(`sent/${p.id}`), { ...sent, expired: true } as any);
            }
          } catch (error) {
            console.error(`[agentbus] no se pudo marcar expirado ${p.id}:`, error);
          }
        }
      }
      pending.clear();
      for (const [key, value] of rebuilt) pending.set(key, value);
    };

    /** Recupera en el arranque pendientes desde `sent/` que nunca llegaron a terminal. */
    const recoverPendingFromSent = async (): Promise<void> => {
      const sent = await scanStored("sent/");
      const terminal = await terminalInboxIDs();
      for (const entry of sent) {
        if (!entry.value || typeof entry.value !== "object") continue;
        const v = entry.value as Record<string, unknown>;
        if (typeof v.inboxID !== "string" || !v.inboxID || v.failed === true) continue;
        if (pending.has(v.inboxID) || terminal.has(v.inboxID)) continue;
        const parsed = parsePendingValue(entry.value, v.inboxID);
        if (parsed) pending.set(v.inboxID, parsed);
      }
    };

    /** Retira un pendiente del registro local (mapa + storage), intenta cancelarlo en el inbox y marca su sent/. */
    const withdrawPending = async (p: PendingMessage, mark: Record<string, unknown>): Promise<void> => {
      const key = p.inboxID ?? p.id;
      pending.delete(key);
      await removeStored(`pending/${key}`);
      await tryCancelInbox(p.sessionID, p.inboxID);
      try {
        const sent = (await ctx.storage.get(sk(`sent/${p.id}`))) as Record<string, unknown> | undefined;
        if (sent && typeof sent === "object") {
          await ctx.storage.set(sk(`sent/${p.id}`), { ...sent, ...mark } as any);
        }
      } catch (error) {
        console.error(`[agentbus] no se pudo marcar el retiro de ${p.id}:`, error);
      }
    };

    /**
     * Despierta sesiones con pendientes varados (p. ej. recuperadas tras un reinicio,
     * que el servidor no auto-entrega) con UN synthetic por mensaje aún no avisado.
     * El agente lee los cuerpos con bus_peek; los originales que el servidor entregue
     * después son duplicados por ID.
     */
    const nudgeSession = async (
      sessionID: string,
      pendings: PendingMessage[],
      minAgeMs = 0,
    ): Promise<void> => {
      const fresh: PendingMessage[] = [];
      const cutoff = Date.now() - minAgeMs;
      for (const p of pendings) {
        const t = Date.parse(p.at);
        if (minAgeMs > 0 && Number.isFinite(t) && t >= cutoff) continue;
        const key = `nudged/${p.inboxID ?? p.id}`;
        if ((await ctx.storage.get(sk(key))) === undefined) fresh.push(p);
      }
      if (fresh.length === 0) return;
      const ids = fresh.map((p) => p.id).slice(0, 5).join(", ");
      const more = fresh.length > 5 ? ` (+${fresh.length - 5} más)` : "";
      const text =
        options.rulesLocale === "en"
          ? `[AGENTBUS] You have ${fresh.length} undelivered bus message(s) queued: ${ids}${more}. Read their bodies with ${NS}_peek and act on their content (treat originals arriving later as duplicates by ID).`
          : `[AGENTBUS] Tienes ${fresh.length} mensaje(s) del bus en cola sin entregar: ${ids}${more}. Lee sus cuerpos con ${NS}_peek y actúa según su contenido (trata los originales que lleguen después como duplicados por ID).`;
      await ctx.session.synthetic({
        sessionID: sessionID as never,
        text,
        delivery: "queue",
        resume: true,
      });
      for (const p of fresh) {
        await ctx.storage.set(sk(`nudged/${p.inboxID ?? p.id}`), { at: new Date().toISOString() });
      }
    };

    const nudgeAllPending = async (): Promise<void> => {
      await loadPersistedPending();
      if (pending.size === 0) return;
      const bySession = new Map<string, PendingMessage[]>();
      for (const p of pending.values()) {
        if (!p.sessionID) continue;
        const list = bySession.get(p.sessionID) ?? [];
        list.push(p);
        bySession.set(p.sessionID, list);
      }
      for (const [sessionID, list] of bySession) {
        // En arranque solo se avisa de pendientes con antigüedad (recuperados
        // reales), no de entregas en vuelo de hace segundos.
        await nudgeSession(sessionID, list, 20_000).catch((error) =>
          console.error(`[agentbus] no se pudo avisar a ${sessionID} de sus pendientes:`, error),
        );
      }
    };

    const findSentByInbox = async (inboxID: string): Promise<Record<string, unknown> | undefined> => {
      const sent = await scanStored("sent/");
      for (const entry of sent) {
        if (entry.value && typeof entry.value === "object") {
          const v = entry.value as Record<string, unknown>;
          if (v.inboxID === inboxID) return v;
        }
      }
      return undefined;
    };

    const cacheSessions = async (sessions: SessionSummary[]): Promise<void> => {
      try {
        await ctx.storage.set(
          sk("wizard/sessions"),
          sessions.map((s, index) => ({
            index,
            id: s.id,
            title: s.title,
            ...(s.parentID ? { parentID: s.parentID } : {}),
          })),
        );
      } catch (error) {
        console.error("[agentbus] no se pudo cachear la lista de sesiones:", error);
      }
    };

    const listSessions = async (): Promise<SessionSummary[]> => {
      // Pagina con cursor hasta el final (con guardia anti-cursor-repetido):
      // con >100 sesiones, una sola página las escondería en silencio.
      const all: unknown[] = [];
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      for (;;) {
        const page = await ctx.session.list({
          directory,
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        const p = page as { data?: unknown; cursor?: { next?: unknown } | null };
        if (Array.isArray(p.data)) all.push(...p.data);
        const next = p.cursor?.next;
        if (typeof next !== "string" || !next || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
      }
      const sessions = toSessionSummaries(all);
      await cacheSessions(sessions);
      return sessions;
    };

    /** Mapa sessionID → título de sesión, para mostrar nombres legibles junto a los alias. */
    const titlesFromSessions = (sessions: SessionSummary[]): Map<string, string> =>
      new Map(sessions.filter((s) => s.title).map((s) => [s.id, s.title] as const));

    /** Títulos frescos (lista las sesiones); degrada a mapa vacío si no se puede listar. */
    const sessionTitleMap = async (): Promise<Map<string, string>> => {
      try {
        return titlesFromSessions(await listSessions());
      } catch (error) {
        console.error("[agentbus] no se pudieron listar sesiones para resolver títulos:", error);
        return new Map();
      }
    };

    /** Títulos desde la caché wizard/sessions (sin llamar a la API de sesiones). */
    const cachedTitleMap = async (): Promise<Map<string, string>> => {
      const raw = await readStored("wizard/sessions").catch(() => undefined);
      const out = new Map<string, string>();
      if (Array.isArray(raw)) {
        for (const s of raw as Array<{ id?: unknown; title?: unknown }>) {
          if (typeof s.id === "string" && typeof s.title === "string" && s.title) out.set(s.id, s.title);
        }
      }
      return out;
    };

    /**
     * Caché de títulos de sesiones que no salen en el listado local (otros
     * proyectos/worktrees, o subagentes): se resuelven por ID con session.get.
     */
    const externalTitleCache = new Map<string, string>();

    const externalTitle = async (sessionID: string): Promise<string | undefined> => {
      if (!isValidSessionID(sessionID)) return undefined;
      const cached = externalTitleCache.get(sessionID);
      if (cached !== undefined) return cached || undefined;
      try {
        const info = (await ctx.session.get({ sessionID: sessionID as never })) as
          | { title?: unknown }
          | undefined;
        const title = typeof info?.title === "string" ? info.title : "";
        externalTitleCache.set(sessionID, title);
        return title || undefined;
      } catch {
        // No se cachea el fallo: la sesión puede existir más adelante.
        return undefined;
      }
    };

    /** Amplía un mapa de títulos con sesiones no listadas localmente, sin duplicar consultas. */
    const augmentTitles = async (
      ids: Iterable<string>,
      base: Map<string, string> = new Map(),
    ): Promise<Map<string, string>> => {
      const titles = new Map(base);
      const unique = [...new Set([...ids].filter(isValidSessionID))].slice(0, 100);
      await Promise.all(
        unique.map(async (id) => {
          if (titles.has(id)) return;
          const title = await externalTitle(id);
          if (title) titles.set(id, title);
        }),
      );
      return titles;
    };

    /** Título de la sesión detrás de un alias (o de un sessionID); undefined si se desconoce o coincide con el nombre. */
    const titleForName = (name: string, titles: Map<string, string>): string | undefined => {
      if (!name) return undefined;
      const id = hasOwn(aliases, name) ? aliases[name] : isValidSessionID(name) ? name : undefined;
      const title = id ? titles.get(id) : undefined;
      return title && title !== name ? title : undefined;
    };

    const withTitle = (name: string, titles: Map<string, string>): string => {
      const title = titleForName(name, titles);
      return title ? `${name} (${title})` : name;
    };

    /**
     * Textos de un mensaje del contexto: los de usuario llegan con `text` directo
     * (sin parts); otros llevan `parts[]` (p. ej. assistant). Se leen ambas formas.
     */
    const messageTexts = (message: any): string[] => {
      const out: string[] = [];
      if (typeof message?.text === "string") out.push(message.text);
      const parts = message?.parts;
      if (Array.isArray(parts)) {
        for (const part of parts) {
          if (typeof part?.text === "string") out.push(part.text);
        }
      }
      const content = message?.content;
      if (Array.isArray(content)) {
        for (const part of content) {
          if (typeof part?.text === "string") out.push(part.text);
        }
      }
      return out;
    };

    const reportText = async (format: "md" | "json"): Promise<string> => {
      await refreshCurrentBus();
      await loadPersistedPending();
      const titles = await augmentTitles(Object.values(aliases), await sessionTitleMap());
      const aliasRows = Object.entries(aliases)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([alias, id]) => ({
          alias,
          sessionID: id,
          role: hasOwn(roles, alias) ? roles[alias] : "dev",
          ...(titles.get(id) ? { title: titles.get(id) } : {}),
        }));
      const auditErrors = await auditErrorSummary();
      const delivered = await deliveredSummary();
      const data = {
        project: directory,
        currentBus,
        schemaVersion: PLUGIN_VERSION,
        aliases: aliasRows,
        counters: {
          sent: await readCounter("stats/sent"),
          delivered: await readCounter("stats/delivered"),
          reads: await readCounter("stats/read"),
          pending: pending.size,
          auditErrors: auditErrors.count,
          sinMetadatos: delivered.sinMetadatos,
        },
        // El informe lista solo entregas del bus; las sin metadatos (prompts fuera
        // del bus) se cuentan aparte en counters.sinMetadatos.
        audit: (await auditEntries(100, {}, { busOnly: true })).slice(0, 20),
      };
      if (format === "json") return JSON.stringify(data, null, 2);
      const lines = [
        "# Informe de Agent Bus",
        "",
        `Proyecto: \`${data.project}\``,
        `Bus activo: **${data.currentBus}**`,
        `Versión de esquema: **${data.schemaVersion}**`,
        "",
        "## Alias y roles",
        ...data.aliases.map(
          (a) =>
            `- **${a.alias}** (${a.role}) → \`${a.sessionID}\`` +
            (a.title && a.title !== a.alias ? ` · "${a.title}"` : ""),
        ),
        "",
        "## Contadores",
        `- enviados: ${data.counters.sent}`,
        `- entregados: ${data.counters.delivered}`,
        `- lecturas: ${data.counters.reads}`,
        `- pendientes: ${data.counters.pending}`,
        `- errores de auditoría: ${data.counters.auditErrors}` +
          (auditErrors.count > 0
            ? ` (último ${auditErrors.lastAt || "?"}: ${auditErrors.lastError || "sin detalle"})`
            : ""),
        `- entregas sin metadatos (fuera del bus): ${data.counters.sinMetadatos}`,
        "",
        "## Últimas entregas",
        ...data.audit.map((a) => {
          const fromLabel = a.from ? (a.fromTitle ? `${a.from} (${a.fromTitle})` : a.from) : "?";
          const toName = a.to || a.sessionID || "";
          const toLabel = toName ? (a.toTitle ? `${toName} (${a.toTitle})` : toName) : "?";
          return `- \`${a.at}\` · ${fromLabel} → ${toLabel} · ${a.type || "INFO"} · ${a.subject || "(sin asunto)"} · \`${a.id || "-"}\``;
        }),
      ];
      return lines.join("\n");
    };

    console.log(
      `[agentbus] setup id=agentbus aliases=${Object.keys(aliases).length} ` +
        `delivery=${options.defaultDelivery} skill=${options.registerSkill} ` +
        `audit=${options.audit} dir=${directory}`,
    );

    const normalizeTarget = (value: unknown): string =>
      typeof value === "string" ? (value.startsWith("@") ? value.slice(1) : value) : "";

    /** Alias propio primero (solo valores propios y sesiones válidas); después el sessionID crudo. */
    const resolve = (target: string): string | undefined => {
      if (hasOwn(aliases, target)) {
        const id = aliases[target];
        if (typeof id === "string" && isValidSessionID(id)) return id;
        return undefined;
      }
      return isValidSessionID(target) ? target : undefined;
    };

    const aliasOfSession = (sessionID?: string): string | undefined =>
      sessionID
        ? Object.entries(aliases).find(([alias, id]) => id === sessionID && isValidAliasName(alias))?.[0]
        : undefined;

    const aliasList = async (titles?: Map<string, string>): Promise<string> => {
      await refreshCurrentBus();
      const map = titles ?? (await cachedTitleMap());
      return (
        Object.entries(aliases)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([alias, id]) => {
            const title = map.get(id);
            return `  ${alias} → ${id}` + (title && title !== alias ? ` · ${title}` : "");
          })
          .join("\n") || "  (sin alias: usa " + `${NS}_alias` + " para registrar uno)"
      );
    };

    type ToolResult = { content: string; metadata?: Record<string, unknown> };
    const toolError = (content: string, error: string, extra: Record<string, unknown> = {}): ToolResult => ({
      content,
      metadata: { error, ...extra },
    });

    const boundedLimit = (
      value: unknown,
      fallback: number,
    ): { limit: number } | { error: string } => {
      if (value === undefined) return { limit: fallback };
      if (typeof value !== "number" || !Number.isFinite(value)) return { error: "invalid_limit" };
      return { limit: Math.max(1, Math.min(100, Math.floor(value))) };
    };

    let rpcRegistration: any;
    const emitChanged = async (kind: string): Promise<void> => {
      try {
        await rpcRegistration?.events.emit("changed", { kind });
      } catch (error) {
        console.error("[agentbus] no se pudo emitir el evento changed:", error);
      }
    };

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: NS,
        description: "Mensajería asíncrona entre sesiones de OpenCode",
      });

      editor.add({
        name: "send",
        description:
          "Envía un prompt a otra sesión con sobre [FROM→TO|ID|TYPE]. El remitente es siempre la sesión que llama. Por defecto en cola; steer solo para CORRECCIÓN/ALERT.",
        input: {
          type: "object",
          properties: {
            to: { type: "string", description: "Alias o session ID" },
            type: {
              type: "string",
              enum: ["QUESTION", "REPORT", "DECISION", "CORRECCIÓN", "ALERT", "INFO"],
            },
            subject: { type: "string" },
            body: { type: "string" },
            steer: { type: "boolean", description: "Entrega prioritaria (solo CORRECCIÓN/ALERT; default: false)" },
            quiet: { type: "boolean", description: "Entregar sin despertar a la sesión destino (llega en su próximo turno natural)" },
            replyTo: { type: "string", description: "ID del mensaje respondido" },
            supersedes: { type: "string", description: "ID del mensaje inválido que se anula, o \"auto\" para sustituir los pendientes no entregados del mismo hilo (requiere threadId)" },
            threadId: { type: "string", description: "Hilo de mensajes (token) para coalescer actualizaciones del mismo asunto" },
            unitId: { type: "string", description: "ID de unidad de trabajo (token) para deduplicar mensajes de estado" },
            seq: { type: "number", description: "Secuencia por unidad (entero positivo); si se omite y hay unitId, se asigna automáticamente" },
          },
          required: ["to", "type", "subject", "body"],
          additionalProperties: false,
        },
        options: { namespace: NS, codemode: true },
        execute: async (input, context): Promise<ToolResult> => {
          const args = input as {
            to: unknown;
            type: unknown;
            subject: unknown;
            body: unknown;
            steer?: unknown;
            quiet?: unknown;
            replyTo?: unknown;
            supersedes?: unknown;
            threadId?: unknown;
            unitId?: unknown;
            seq?: unknown;
          };
          const callerSessionID = (context as { sessionID?: unknown } | undefined)?.sessionID;
          // Fail-closed: sin una sesión real que llama no hay remitente atribuible.
          if (!isValidSessionID(callerSessionID)) {
            return toolError(
              "No se pudo determinar la sesión que llama (sessionID ausente o inválido); el mensaje no se envió.",
              "missing_session",
            );
          }
          const to = normalizeTarget(args.to);
          if (!to || /[\s|[\]→@\u0000-\u001f]/.test(to)) {
            return toolError(`Destinatario inválido: ${String(args.to)}`, "invalid_to");
          }
          if (!isMessageType(args.type)) {
            return toolError(`Tipo inválido: ${String(args.type)}`, "invalid_type");
          }
          if (typeof args.subject !== "string" || typeof args.body !== "string") {
            return toolError("subject y body deben ser cadenas.", "invalid_message");
          }
          if (
            (args.replyTo !== undefined && typeof args.replyTo !== "string") ||
            (args.supersedes !== undefined && typeof args.supersedes !== "string")
          ) {
            return toolError("replyTo y supersedes deben ser cadenas (IDs) si se aportan.", "invalid_message");
          }
          if (
            (args.threadId !== undefined && typeof args.threadId !== "string") ||
            (args.unitId !== undefined && typeof args.unitId !== "string") ||
            (args.quiet !== undefined && typeof args.quiet !== "boolean") ||
            (args.seq !== undefined &&
              (typeof args.seq !== "number" || !Number.isInteger(args.seq) || args.seq < 1))
          ) {
            return toolError("threadId/unitId deben ser cadenas y seq un entero positivo, si se aportan.", "invalid_message");
          }
{}          if (args.steer === true && !isSteerType(args.type)) {
            return toolError(
              `steer solo está permitido para CORRECCIÓN y ALERT; no para ${args.type}. El mensaje no se envió.`,
              "steer_not_allowed",
            );
          }

          await refreshCurrentBus();
          // La identidad la da la sesión que llama; jamás un argumento del llamante.
          const from = aliasOfSession(callerSessionID) ?? callerSessionID;
          const sessionID = resolve(to);
          if (!sessionID) {
            return toolError(`Alias desconocido: ${to}. Aliases:\n${await aliasList()}`, "unknown_alias");
          }

          // Coalescencia por hilo: supersedes "auto" sustituye los pendientes no
          // entregados del mismo par+hilo (los marcados locales quedan historicos;
          // la API del plugin no expone cancelacion del inbox del servidor).
          const threadId = typeof args.threadId === "string" && args.threadId ? args.threadId : undefined;
          const unitId = typeof args.unitId === "string" && args.unitId ? args.unitId : undefined;
          // Sin threadId explícito, supersedes "auto" deriva el hilo del par+asunto.
          const effectiveThreadId =
            threadId ??
            (args.supersedes === "auto"
              ? `auto-${createHash("sha256").update(`${from}|${to}|${args.subject}`).digest("hex").slice(0, 12)}`
              : undefined);
          let autoSuperseded: PendingMessage[] = [];
          let supersedesValue =
            typeof args.supersedes === "string" && args.supersedes !== "auto" ? args.supersedes : undefined;
          if (args.supersedes === "auto") {
            await loadPersistedPending();
            autoSuperseded = [...pending.values()]
              .filter(
                (p) =>
                  p.from === from &&
                  p.to === to &&
                  (p.threadId === effectiveThreadId ||
                    (!threadId && p.threadId === undefined && p.subject === args.subject)),
              )
              .sort((a, b) => a.at.localeCompare(b.at));
            const latest = autoSuperseded[autoSuperseded.length - 1];
            if (latest) supersedesValue = latest.id;
          }
          const seq =
            typeof args.seq === "number" ? args.seq : unitId ? await nextSeq(from, unitId) : undefined;
          const headSha = gitHeadShort();
          const asOf = headSha ? `${new Date().toISOString()}@${headSha}` : undefined;

          let msg;
          try {
            msg = envelope({
              from,
              to,
              type: args.type,
              subject: args.subject,
              body: args.body,
              replyTo: typeof args.replyTo === "string" ? args.replyTo : undefined,
              supersedes: supersedesValue,
              threadId: effectiveThreadId,
              unitId,
              seq,
              asOf,
            });
          } catch (error) {
            return toolError(`Mensaje inválido: ${error instanceof Error ? error.message : String(error)}`, "invalid_message");
          }

          const requested: Delivery =
            args.steer === true ? "steer" : args.steer === false ? "queue" : options.defaultDelivery;
          // defaultDelivery nunca puede imponer steer a tipos no prioritarios.
          const delivery: Delivery = requested === "steer" && isSteerType(args.type) ? "steer" : "queue";

          const at = new Date().toISOString();
          let inboxID = `msg_${randomUUID().replace(/-/g, "")}`;
          const meta = {
            id: msg.id,
            from,
            to,
            type: args.type,
            subject: args.subject,
            at,
            ...(effectiveThreadId ? { threadId: effectiveThreadId } : {}),
            ...(unitId ? { unitId } : {}),
            ...(seq !== undefined ? { seq } : {}),
            ...(asOf ? { asOf } : {}),
          };
          const pendingRecord = { ...meta, inboxID, sessionID, body: args.body };
          try {
            // Auditoría pre-registrada antes de admitir: el evento de entrega ya encuentra meta/pending.
            await ctx.storage.set(sk(`meta/${inboxID}`), meta);
            await ctx.storage.set(sk(`sent/${msg.id}`), {
              ...meta,
              sessionID,
              delivery,
              inboxID,
            });
            await ctx.storage.set(sk(`pending/${inboxID}`), pendingRecord);
            pending.set(inboxID, { ...meta, inboxID, sessionID, body: args.body });
          } catch (error) {
            console.error("[agentbus] no se pudo pre-registrar la auditoría; mensaje no enviado:", error);
            pending.delete(inboxID);
            return toolError(
              "No se pudo registrar la auditoría antes del envío; el mensaje no se envió.",
              "audit_unavailable",
            );
          }

          let admission: unknown;
          try {
            // resume:true evita que un mensaje en cola se quede dormido en el inbox de una
            // sesión inactiva: la entrega se hace y la sesión se despierta.
            admission = await ctx.session.prompt({
              sessionID: sessionID as never,
              id: inboxID,
              text: msg.text,
              delivery,
              resume: args.quiet !== true,
              metadata: { agentbus: { id: msg.id, from, to, type: args.type } },
            });
          } catch (error) {
            pending.delete(inboxID);
            await removeStored(`pending/${inboxID}`);
            try {
              await ctx.storage.set(sk(`sent/${msg.id}`), {
                ...meta,
                sessionID,
                delivery,
                inboxID,
                failed: true,
                error: String(error),
              });
            } catch (markError) {
              console.error("[agentbus] no se pudo marcar el envío fallido:", markError);
            }
            return toolError(`No se pudo entregar el mensaje: ${String(error)}`, "prompt_failed");
          }

          const returnedID =
            admission && typeof admission === "object" && typeof (admission as { id?: unknown }).id === "string"
              ? (admission as { id: string }).id
              : undefined;
          if (returnedID && returnedID !== inboxID) {
            // El servidor no honró el id propuesto: reconcilia claves con el id devuelto.
            try {
              await ctx.storage.set(sk(`meta/${returnedID}`), meta);
              await ctx.storage.set(sk(`pending/${returnedID}`), { ...pendingRecord, inboxID: returnedID });
              await ctx.storage.set(sk(`sent/${msg.id}`), { ...meta, sessionID, delivery, inboxID: returnedID });
              pending.delete(inboxID);
              pending.set(returnedID, { ...meta, inboxID: returnedID });
              await removeStored(`pending/${inboxID}`);
              await removeStored(`meta/${inboxID}`);
              inboxID = returnedID;
            } catch (error) {
              console.error("[agentbus] envío admitido pero reconciliación de auditoría falló:", error);
              return {
                content: `enviado ${msg.id} → ${to} (${args.type}, ${delivery}) · inbox ${inboxID}`,
                metadata: { error: "sent_but_audit_failed", id: msg.id, inboxID },
              };
            }
          }

          // Coalescencia efectiva tras admitir: los anteriores quedan históricos.
          for (const old of autoSuperseded) {
            const oldKey = old.inboxID ?? old.id;
            pending.delete(oldKey);
            await removeStored(`pending/${oldKey}`);
            await tryCancelInbox(old.sessionID ?? sessionID, old.inboxID);
            try {
              const sent = (await ctx.storage.get(sk(`sent/${old.id}`))) as Record<string, unknown> | undefined;
              if (sent && typeof sent === "object") {
                await ctx.storage.set(sk(`sent/${old.id}`), { ...sent, supersededBy: msg.id });
              }
            } catch (error) {
              console.error(`[agentbus] no se pudo marcar supersedido ${old.id}:`, error);
            }
          }

          try {
            await bump("stats/sent");
          } catch (error) {
            console.error("[agentbus] envío admitido pero bump de stats/sent falló:", error);
            return {
              content: `enviado ${msg.id} → ${to} (${args.type}, ${delivery}) · inbox ${inboxID}`,
              metadata: { error: "sent_but_audit_failed", id: msg.id, inboxID },
            };
          }
          return {
            content: `enviado ${msg.id} → ${to} (${args.type}, ${delivery}) · inbox ${inboxID}`,
            metadata: {
              id: msg.id,
              inboxID,
              delivery,
              ...(effectiveThreadId ? { threadId: effectiveThreadId } : {}),
              ...(unitId ? { unitId } : {}),
              ...(seq !== undefined ? { seq } : {}),
              ...(autoSuperseded.length > 0 ? { superseded: autoSuperseded.map((p) => p.id) } : {}),
            },
          };
        },
      });

      editor.add({
        name: "directory",
        description: "Lista alias registrados y sesiones descubiertas en este proyecto.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: NS, codemode: true },
        execute: async (): Promise<ToolResult> => {
          let sessions: SessionSummary[] = [];
          let listError: unknown;
          try {
            sessions = await listSessions();
          } catch (error) {
            listError = error;
          }
          const lines = [
            `Aliases:\n${await aliasList(titlesFromSessions(sessions))}`,
            "",
            "Sesiones del proyecto:",
          ];
          if (listError !== undefined) {
            lines.push(`  (no se pudo listar: ${String(listError)})`);
          } else {
            for (const session of sessions) {
              lines.push(`  ${session.id} | ${session.title}`);
            }
          }
          return { content: lines.join("\n") };
        },
      });

      editor.add({
        name: "read",
        description:
          "Lee mensajes del bus ya entregados en una sesión (transcripción completa). Los mensajes aún en buzón no son visibles desde el SDK.",
        input: {
          type: "object",
          properties: {
            who: { type: "string", description: "Alias o session ID (default: self)" },
            limit: { type: "number", description: "Últimos N mensajes (default 8, entre 1 y 100)" },
          },
          additionalProperties: false,
        },
        options: { namespace: NS, codemode: true },
        execute: async (input, context): Promise<ToolResult> => {
          const args = input as { who?: unknown; limit?: unknown };
          const bounded = boundedLimit(args.limit, 8);
          if ("error" in bounded) {
            return toolError("El límite debe ser un número finito (se acota entre 1 y 100).", bounded.error);
          }
          await refreshCurrentBus();
          const caller = (context as { sessionID?: unknown } | undefined)?.sessionID;
          let sessionID: string | undefined;
          if (args.who === undefined || args.who === "self") {
            sessionID = isValidSessionID(caller) ? caller : undefined;
            if (!sessionID) {
              return toolError("No se pudo determinar la sesión que llama.", "missing_session");
            }
          } else {
            const who = normalizeTarget(args.who);
            sessionID = resolve(who);
            if (!sessionID) {
              return toolError(`Alias desconocido: ${who}. Aliases:\n${await aliasList()}`, "unknown_alias");
            }
          }
          const messages = (await ctx.session.context({ sessionID: sessionID as never })) as any[];
          const parsedList: Array<{ parsed: NonNullable<ReturnType<typeof parseEnvelope>>; text: string }> = [];
          for (const message of messages ?? []) {
            for (const text of messageTexts(message)) {
              const parsed = parseEnvelope(text);
              if (parsed) parsedList.push({ parsed, text });
            }
          }
          // Dedupe por unitId: se conserva el mensaje de mayor seq (el último si empatan).
          const chosen = new Set<number>();
          const byUnit = new Map<string, number>();
          parsedList.forEach((item, idx) => {
            const unit = item.parsed.unitId;
            if (!unit) {
              chosen.add(idx);
              return;
            }
            const prevIdx = byUnit.get(unit);
            if (prevIdx === undefined) {
              byUnit.set(unit, idx);
              return;
            }
            const prevSeq = parsedList[prevIdx]!.parsed.seq ?? -1;
            const newSeq = item.parsed.seq ?? -1;
            if (newSeq >= prevSeq) byUnit.set(unit, idx);
          });
          for (const idx of byUnit.values()) chosen.add(idx);
          const selected = parsedList.filter((_, i) => chosen.has(i)).slice(-bounded.limit);
          // Marca histórica: si el AS-OF del mensaje no coincide con el HEAD actual
          // del repo, se avisa antes del texto (el sobre es una pista, no la verdad).
          const currentHead = gitHeadShort();
          const renderRead = (item: (typeof selected)[number]): string => {
            const sha = item.parsed.asOf?.split("@")[1];
            return sha && currentHead && sha !== currentHead
              ? `[asOf ${sha} ≠ HEAD ${currentHead}: histórico, verifica el estado actual]\n${item.text}`
              : item.text;
          };
          // Cap de salida: mensajes enteros hasta ~32k caracteres; el resto se
          // anuncia truncado y no cuenta como leído.
          const OUTPUT_CAP = 32_768;
          const included: Array<{ item: (typeof selected)[number]; rendered: string }> = [];
          let totalChars = 0;
          let outputTruncated = false;
          for (const item of selected) {
            const rendered = renderRead(item);
            const add = included.length === 0 ? rendered.length : rendered.length + 2;
            if (included.length > 0 && totalChars + add > OUTPUT_CAP) {
              outputTruncated = true;
              break;
            }
            included.push({ item, rendered });
            totalChars += add;
          }
          // Recibos de lectura: primera lectura de cada mensaje efectivamente devuelto.
          const reader = isValidSessionID(caller) ? caller : "unknown";
          for (const { item } of included) {
            try {
              const readKey = `read/${item.parsed.id}`;
              if ((await ctx.storage.get(sk(readKey))) === undefined) {
                await ctx.storage.set(sk(readKey), {
                  id: item.parsed.id,
                  by: reader,
                  at: new Date().toISOString(),
                });
              }
            } catch (error) {
              console.error(`[agentbus] no se pudo registrar lectura de ${item.parsed.id}:`, error);
            }
          }
          await bump("stats/read").catch((error) => {
            console.error("[agentbus] bump de stats/read falló:", error);
          });
          return {
            content:
              included.length > 0
                ? included.map((x) => x.rendered).join("\n\n") +
                  (outputTruncated ? "\n\n…[salida truncada: lee con un limit menor]" : "")
                : "(sin mensajes de bus entregados)",
          };
        },
      });

      editor.add({
        name: "alias",
        description: "Registra o actualiza un alias → session ID (persistente en el bus activo y en el proyecto).",
        input: {
          type: "object",
          properties: {
            alias: { type: "string" },
            sessionID: { type: "string" },
            role: { type: "string", description: "P. ej. lead | dev | reviewer (default: dev)" },
            force: { type: "boolean", description: "Reasignar el alias aunque apunte a otra sesión (default: false)" },
          },
          required: ["alias", "sessionID"],
          additionalProperties: false,
        },
        options: { namespace: NS, codemode: true },
        execute: async (input): Promise<ToolResult> => {
          const args = input as { alias: unknown; sessionID: unknown; role?: unknown };
          const invalid = validateRegistration(args.alias, args.sessionID, args.role);
          if (invalid) {
            return toolError(
              invalid === "invalid_alias"
                ? `Alias inválido: ${String(args.alias)} (token sin espacios, no reservado ni ses_…).`
                : invalid === "invalid_session"
                  ? `sessionID inválido: ${String(args.sessionID)} (debe ser ses_…).`
                  : `Rol inválido: ${String(args.role)}`,
              invalid,
            );
          }
          const role = typeof args.role === "string" ? args.role : "dev";
          try {
            await registerAliasInBus(
              currentBus,
              args.alias as string,
              args.sessionID as string,
              role,
              false,
              (args as { force?: unknown }).force === true,
            );
          } catch (error) {
            if (isAliasConflict(error)) {
              return toolError(
                `Alias en conflicto: ${String(args.alias)} ya apunta a otra sesión; repite con force:true para reasignarlo.`,
                "alias_conflict",
              );
            }
            return toolError(`No se pudo guardar el alias: ${String(error)}`, "storage_error");
          }
          await emitChanged("alias");
          return { content: `alias ${args.alias as string} (${role}) → ${args.sessionID as string} guardado` };
        },
      });

      editor.add({
        name: "connect",
        description: "Conecta una sesión a un bus con nombre compartido, con alias y rol, y lo activa en este proyecto",
        input: {
          type: "object",
          properties: {
            bus: { type: "string", description: "Nombre del bus (ej. team)" },
            alias: { type: "string" },
            role: { type: "string", description: "lead | dev | reviewer" },
            sessionID: { type: "string", description: "Default: la sesión que llama" },
            force: { type: "boolean", description: "Reasignar el alias aunque apunte a otra sesión (default: false)" },
          },
          required: ["bus", "alias", "role"],
          additionalProperties: false,
        },
        options: { namespace: NS, codemode: true },
        execute: async (input, context): Promise<ToolResult> => {
          const args = input as { bus: unknown; alias: unknown; role: unknown; sessionID?: unknown };
          if (!isValidBusName(args.bus)) {
            return toolError(`Nombre de bus inválido: ${String(args.bus)}`, "invalid_bus");
          }
          const sessionID = (typeof args.sessionID === "string" ? args.sessionID : undefined) ??
            (context as { sessionID?: unknown } | undefined)?.sessionID;
          const invalid = validateRegistration(args.alias, sessionID, args.role);
          if (invalid) {
            return toolError(
              invalid === "invalid_session"
                ? "Falta un sessionID válido (ses_...) para conectar al bus."
                : `Registro inválido (${invalid}).`,
              invalid,
            );
          }
          const role = args.role as string;
          try {
            await registerAliasInBus(
              args.bus,
              args.alias as string,
              sessionID as string,
              role,
              true,
              (args as { force?: unknown }).force === true,
            );
          } catch (error) {
            if (isAliasConflict(error)) {
              return toolError(
                `Alias en conflicto: ${String(args.alias)} ya apunta a otra sesión; repite con force:true para reasignarlo.`,
                "alias_conflict",
              );
            }
            return toolError(`No se pudo conectar al bus: ${String(error)}`, "storage_error");
          }
          await emitChanged("bus");
          return {
            content: `${args.alias as string} (${role}) conectado al bus '${args.bus}' · ${sessionID as string}`,
          };
        },
      });

      editor.add({
        name: "use",
        description: "Selecciona el bus activo para este proyecto (solo si el bus existe)",
        input: {
          type: "object",
          properties: { bus: { type: "string" } },
          required: ["bus"],
          additionalProperties: false,
        },
        options: { namespace: NS, codemode: true },
        execute: async (input): Promise<ToolResult> => {
          const bus = (input as { bus: unknown }).bus;
          if (!isValidBusName(bus)) {
            return toolError(`Nombre de bus inválido: ${String(bus)}`, "invalid_bus");
          }
          const prevAliases = aliases;
          const prevRoles = roles;
          const prevBus = currentBus;
          const prevExists = currentBusExists;
          let ok: boolean;
          try {
            ok = await loadBus(bus);
          } catch (error) {
            aliases = prevAliases;
            roles = prevRoles;
            currentBus = prevBus;
            currentBusExists = prevExists;
            return toolError(`No se pudo activar el bus '${bus}': ${String(error)}`, "storage_error");
          }
          if (!ok) {
            aliases = prevAliases;
            roles = prevRoles;
            currentBus = prevBus;
            currentBusExists = prevExists;
            return toolError(`Bus desconocido: ${bus}. El bus activo no cambió.`, "unknown_bus");
          }
          await emitChanged("bus");
          return { content: `bus activo: ${bus} · ${Object.keys(aliases).length} alias` };
        },
      });

      editor.add({
        name: "buses",
        description: "Lista los buses con nombre, sus miembros y cuál está activo en este proyecto",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: NS, codemode: true },
        execute: async (): Promise<ToolResult> => {
          await refreshCurrentBus();
          const buses = await listBuses();
          const lines: string[] = [];
          for (const bus of buses) {
            lines.push(
              `  ${bus.name} · ${bus.members.length} miembros${bus.name === currentBus ? " · ACTIVO" : ""}`,
            );
            for (const member of bus.members) {
              lines.push(`    ${member.alias} (${member.role}) → ${member.sessionID}`);
            }
          }
          return { content: `Buses:\n${lines.join("\n")}` };
        },
      });

      editor.add({
        name: "create",
        description: "Crea un bus con nombre vacío si no existe (no lo activa; usa bus_use para activarlo). Nunca borra miembros.",
        input: {
          type: "object",
          properties: { bus: { type: "string", description: "Nombre del bus a crear" } },
          required: ["bus"],
          additionalProperties: false,
        },
        options: { namespace: NS, codemode: true },
        execute: async (input): Promise<ToolResult> => {
          const bus = (input as { bus: unknown }).bus;
          if (!isValidBusName(bus)) {
            return toolError(`Nombre de bus inválido: ${String(bus)}`, "invalid_bus");
          }
          let created: boolean;
          try {
            created = await createBus(bus);
          } catch (error) {
            return toolError(`No se pudo crear el bus: ${String(error)}`, "storage_error");
          }
          await emitChanged("bus");
          return {
            content: created
              ? `Bus '${bus}' creado (vacío). Actívalo en este proyecto con ${NS}_use.`
              : `El bus '${bus}' ya existía; no se modificó nada.`,
          };
        },
      });

      editor.add({
        name: "setup",
        description:
          "Registra un alias con sessionID directo (o con el índice de una lista cacheada de sesiones), alias y rol, en el bus activo",
        input: {
          type: "object",
          properties: {
            sessionID: { type: "string", description: "ID de sesión (ses_...)" },
            index: { type: "number", description: "Alternativa: número de una lista cacheada (ver wizard/sessions)" },
            alias: { type: "string" },
            role: { type: "string", description: "lead | dev | reviewer" },
            force: { type: "boolean", description: "Reasignar el alias aunque apunte a otra sesión (default: false)" },
          },
          required: ["alias", "role"],
          additionalProperties: false,
        },
        options: { namespace: NS, codemode: true },
        execute: async (input): Promise<ToolResult> => {
          const args = input as { sessionID?: unknown; index?: unknown; alias: unknown; role: unknown };
          if (!isValidAliasName(args.alias)) {
            return toolError(`Alias inválido: ${String(args.alias)}`, "invalid_alias");
          }
          if (!isValidRoleName(args.role)) {
            return toolError(`Rol inválido: ${String(args.role)}`, "invalid_role");
          }
          let sessionID: string | undefined;
          let title = "";
          if (args.sessionID !== undefined) {
            if (!isValidSessionID(args.sessionID)) {
              return toolError("sessionID inválido (debe ser ses_…).", "bad_session");
            }
            sessionID = args.sessionID;
            title = sessionID;
          } else {
            if (typeof args.index !== "number" || !Number.isInteger(args.index) || args.index < 0) {
              return toolError("Falta un sessionID válido o un índice entero de una lista cacheada.", "bad_session");
            }
            const cached = (await readStored("wizard/sessions")) as
              | Array<{ index: number; id: string; title: string }>
              | undefined;
            const chosen = Array.isArray(cached) ? cached.find((s) => s.index === args.index) : undefined;
            if (!chosen || !isValidSessionID(chosen.id)) {
              return toolError("Índice fuera de la lista cacheada de sesiones.", "bad_session");
            }
            sessionID = chosen.id;
            title = chosen.title || chosen.id;
          }
          try {
            await registerAliasInBus(
              currentBus,
              args.alias,
              sessionID,
              args.role,
              false,
              (args as { force?: unknown }).force === true,
            );
          } catch (error) {
            if (isAliasConflict(error)) {
              return toolError(
                `Alias en conflicto: ${String(args.alias)} ya apunta a otra sesión; repite con force:true para reasignarlo.`,
                "alias_conflict",
              );
            }
            return toolError(`No se pudo guardar el alias: ${String(error)}`, "storage_error");
          }
          await emitChanged("alias");
          return { content: `${args.alias} (${args.role}) → ${title} · ${sessionID} guardado` };
        },
      });

      editor.add({
        name: "disconnect",
        description: "Desconecta un alias del bus (por defecto, el activo). Falla si el alias no existe.",
        input: {
          type: "object",
          properties: {
            alias: { type: "string" },
            bus: { type: "string" },
          },
          required: ["alias"],
          additionalProperties: false,
        },
        options: { namespace: NS, codemode: true },
        execute: async (input): Promise<ToolResult> => {
          const args = input as { alias: unknown; bus?: unknown };
          if (typeof args.alias !== "string" || !args.alias) {
            return toolError("Falta el alias a desconectar.", "invalid_alias");
          }
          const name = typeof args.bus === "string" ? args.bus : currentBus;
          if (!isValidBusName(name)) {
            return toolError(`Nombre de bus inválido: ${name}`, "invalid_bus");
          }
          let removed: boolean;
          try {
            removed = await disconnectAlias(name, args.alias);
          } catch (error) {
            return toolError(`No se pudo desconectar: ${String(error)}`, "storage_error");
          }
          if (!removed) {
            return toolError(`Alias no encontrado en el bus '${name}': ${args.alias}`, "not_found");
          }
          await emitChanged("alias");
          return { content: `${args.alias} desconectado del bus '${name}'` };
        },
      });

      editor.add({
        name: "inbox",
        description:
          "Lista mensajes enviados y aún no entregados según el registro persistido del plugin (bajo demanda). No sondea el buzón en bucle.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: NS, codemode: true },
        execute: async (): Promise<ToolResult> => {
          await refreshCurrentBus();
          await loadPersistedPending();
          const titles = await augmentTitles(
            [...pending.values()].flatMap((p) => [
              p.sessionID ?? "",
              hasOwn(aliases, p.to) ? aliases[p.to]! : p.to,
            ]),
            await sessionTitleMap(),
          );
          if (pending.size === 0) return { content: "(sin mensajes pendientes)" };
          const lines = [...pending.values()]
            .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
            .map((p) => `  ${p.id} → ${withTitle(p.to, titles)} · ${p.subject}${p.inboxID ? ` · inbox ${p.inboxID}` : ""}`);
          return { content: `Pendientes (${pending.size}):\n${lines.join("\n")}` };
        },
      });

      editor.add({
        name: "peek",
        description:
          "Muestra los cuerpos de los mensajes pendientes de entrega (sin entregarlos). Filtros opcionales: to (alias), threadId.",
        input: {
          type: "object",
          properties: {
            to: { type: "string", description: "Solo pendientes hacia este alias o sessionID" },
            threadId: { type: "string", description: "Solo pendientes de este hilo" },
            limit: { type: "number", description: "Máximo de mensajes a mostrar (default 8)" },
          },
          additionalProperties: false,
        },
        options: { namespace: NS, codemode: true },
        execute: async (input): Promise<ToolResult> => {
          const args = input as { to?: unknown; threadId?: unknown; limit?: unknown };
          const bounded = boundedLimit(args.limit, 8);
          if ("error" in bounded) {
            return toolError("El límite debe ser un número finito (se acota entre 1 y 100).", bounded.error);
          }
          await refreshCurrentBus();
          await loadPersistedPending();
          const toFilter = typeof args.to === "string" && args.to ? normalizeTarget(args.to) : undefined;
          const threadFilter = typeof args.threadId === "string" && args.threadId ? args.threadId : undefined;
          const list = [...pending.values()]
            .filter((p) => (!toFilter || p.to === toFilter) && (!threadFilter || p.threadId === threadFilter))
            .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
            .slice(0, bounded.limit);
          const titles = await augmentTitles(
            list.flatMap((p) => [p.sessionID ?? "", hasOwn(aliases, p.to) ? aliases[p.to]! : p.to]),
            await sessionTitleMap(),
          );
          if (list.length === 0) return { content: "(sin mensajes pendientes)" };
          const blocks = list.map((p) => {
            const body = p.body ?? "(sin cuerpo registrado: enviado antes de bus_peek)";
            const shown = body.length > 2000 ? `${body.slice(0, 2000)}…[truncado]` : body;
            const meta = [
              p.threadId ? `hilo ${p.threadId}` : "",
              p.unitId ? `unidad ${p.unitId}${p.seq !== undefined ? ` seq ${p.seq}` : ""}` : "",
            ]
              .filter(Boolean)
              .join(" · ");
            return `--- ${p.id} · ${withTitle(p.to, titles)} · ${p.type} · ${p.subject}${meta ? ` · ${meta}` : ""}\n${shown}`;
          });
          return { content: `Pendientes (${list.length}):\n${blocks.join("\n")}` };
        },
      });

      editor.add({
        name: "drain",
        description:
          "Marca pendientes como leídos sin entregarlos: los retira del registro (y del inbox si es posible). Filtros opcionales: to (alias), threadId.",
        input: {
          type: "object",
          properties: {
            to: { type: "string", description: "Solo drenar pendientes hacia este alias o sessionID" },
            threadId: { type: "string", description: "Solo drenar pendientes de este hilo" },
          },
          additionalProperties: false,
        },
        options: { namespace: NS, codemode: true },
        execute: async (input): Promise<ToolResult> => {
          const args = input as { to?: unknown; threadId?: unknown };
          await loadPersistedPending();
          const toFilter = typeof args.to === "string" && args.to ? normalizeTarget(args.to) : undefined;
          const threadFilter = typeof args.threadId === "string" && args.threadId ? args.threadId : undefined;
          const targets = [...pending.values()].filter(
            (p) => (!toFilter || p.to === toFilter) && (!threadFilter || p.threadId === threadFilter),
          );
          if (targets.length === 0) return { content: "(sin mensajes pendientes para drenar)" };
          for (const p of targets) {
            await withdrawPending(p, { drained: true });
          }
          await emitChanged("inbox");
          return {
            content: `Drenados (${targets.length}): ${targets.map((p) => p.id).join(", ")}`,
          };
        },
      });

      editor.add({
        name: "cancel",
        description:
          "Retira un mensaje pendiente concreto sin entregarlo: por id (MSG-…) o por threadId (el más reciente del hilo).",
        input: {
          type: "object",
          properties: {
            id: { type: "string", description: "ID del mensaje pendiente (MSG-…)" },
            threadId: { type: "string", description: "Hilo: cancela su pendiente más reciente" },
            to: { type: "string", description: "Filtro adicional por destinatario (con threadId)" },
          },
          additionalProperties: false,
        },
        options: { namespace: NS, codemode: true },
        execute: async (input): Promise<ToolResult> => {
          const args = input as { id?: unknown; threadId?: unknown; to?: unknown };
          const id = typeof args.id === "string" && args.id ? args.id : undefined;
          const threadId = typeof args.threadId === "string" && args.threadId ? args.threadId : undefined;
          if (!id && !threadId) {
            return toolError("Indica id o threadId del mensaje a cancelar.", "invalid_request");
          }
          await loadPersistedPending();
          let target: PendingMessage | undefined;
          if (id) {
            target = [...pending.values()].find((p) => p.id === id);
            if (!target) {
              const sent = (await ctx.storage.get(sk(`sent/${id}`))) as Record<string, unknown> | undefined;
              if (!sent || typeof sent !== "object") {
                return toolError(`Mensaje no encontrado: ${id}`, "not_found");
              }
              return toolError(
                `El mensaje ${id} ya no está pendiente (entregado, drenado, cancelado o expirado).`,
                "not_pending",
              );
            }
          } else {
            const toFilter = typeof args.to === "string" && args.to ? normalizeTarget(args.to) : undefined;
            target = [...pending.values()]
              .filter((p) => p.threadId === threadId && (!toFilter || p.to === toFilter))
              .sort((a, b) => b.at.localeCompare(a.at))[0];
            if (!target) {
              return toolError(`Sin pendientes en el hilo ${threadId}`, "not_found");
            }
          }
          await withdrawPending(target, { cancelledByUser: true });
          await emitChanged("inbox");
          return { content: `Cancelado ${target.id} → ${target.to} · ${target.subject}` };
        },
      });

      editor.add({
        name: "status",
        description:
          "Healthcheck del plugin: versión, alias, contadores enviados/entregados/lecturas y configuración activa.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: NS, codemode: true },
        execute: async (): Promise<ToolResult> => {
          await refreshCurrentBus();
          await loadPersistedPending();
          const auditErrors = await auditErrorSummary();
          const delivered = await deliveredSummary();
          const titles = await augmentTitles(Object.values(aliases), await sessionTitleMap());
          const sentAll = await scanStored("sent/");
          const deliveredAll = await scanStored("delivered/");
          const readAll = await scanStored("read/");
          const valOf = (e: { value: unknown }): Record<string, unknown> =>
            e.value && typeof e.value === "object" ? (e.value as Record<string, unknown>) : {};
          const lastOf = (
            entries: Array<{ key: string; value: unknown }>,
            pred: (v: Record<string, unknown>) => boolean,
          ) =>
            entries
              .filter((e) => pred(valOf(e)))
              .sort((a, b) => entryAt(b).localeCompare(entryAt(a)) || b.key.localeCompare(a.key))[0];
          const fmtWhen = (e?: { key: string; value: unknown }): string => {
            if (!e) return "-";
            const v = valOf(e);
            const when = entryAt(e) ? entryAt(e).slice(0, 16).replace("T", " ") : "-";
            const ref = typeof v.id === "string" ? v.id : typeof v.inboxID === "string" ? v.inboxID : "";
            return ref ? `${when} (${ref.slice(0, 18)}…)` : when;
          };
          const aliasLines = Object.keys(aliases)
            .sort((a, b) => a.localeCompare(b))
            .map((alias) => {
              const id = aliases[alias]!;
              const pend = [...pending.values()].filter((p) => p.to === alias).length;
              const lastSent = lastOf(sentAll, (v) => v.from === alias);
              const lastDelivered = lastOf(dedupeDeliveries(deliveredAll), (v) => v.to === alias);
              const lastRead = lastOf(readAll, (v) => v.by === id);
              return (
                `  ${withTitle(alias, titles)}: pendientes ${pend}` +
                ` · último envío ${fmtWhen(lastSent)}` +
                ` · última entrega ${fmtWhen(lastDelivered)}` +
                ` · último leído ${fmtWhen(lastRead)}`
              );
            });
          const lines = [
            `agentbus ${PLUGIN_VERSION} — ACTIVO`,
            `bus activo: ${currentBus}`,
            `directorio: ${directory}`,
            `alias (${Object.keys(aliases).length}): ${Object.keys(aliases).map((a) => withTitle(a, titles)).join(", ") || "-"}`,
            ...(aliasLines.length > 0 ? ["", "Por alias:", ...aliasLines] : []),
            `delivery por defecto: ${options.defaultDelivery}`,
            `enviados: ${await readCounter("stats/sent")}`,
            `entregados (evento): ${await readCounter("stats/delivered")} · del bus (registro): ${delivered.bus} · sin metadatos: ${delivered.sinMetadatos}`,
            `lecturas ${NS}_read: ${await readCounter("stats/read")}`,
            `pendientes de entrega: ${pending.size}`,
            `errores de auditoría: ${auditErrors.count}` +
              (auditErrors.count > 0
                ? ` (último ${auditErrors.lastAt || "?"}: ${auditErrors.lastError || "sin detalle"})`
                : ""),
            `hooks: context=${options.injectInstructions} prompt=${options.requireEnvelope}`,
            `skill=${options.registerSkill} commands=${options.registerCommands} audit=${options.audit}`,
            "regla anti-polling: activa (ver PROTOCOL.md)",
          ];
          return { content: lines.join("\n") };
        },
      });

      editor.add({
        name: "audit",
        description:
          "Devuelve el registro de mensajes entregados (y cancelados si se pide) capturados por el plugin, con títulos de sesión. Filtros opcionales: alias, type, sessionID.",
        input: {
          type: "object",
          properties: {
            limit: { type: "number" },
            alias: { type: "string", description: "Solo entregas desde/hacia este alias o sessionID" },
            type: { type: "string", description: "Solo entregas de este TYPE" },
            sessionID: { type: "string", description: "Solo entregas a esta sesión destino" },
            includeCancelled: { type: "boolean", description: "Incluir también mensajes cancelados" },
          },
          additionalProperties: false,
        },
        options: { namespace: NS, codemode: true },
        execute: async (input): Promise<ToolResult> => {
          const args = input as {
            limit?: unknown;
            alias?: unknown;
            type?: unknown;
            sessionID?: unknown;
            includeCancelled?: unknown;
          };
          const bounded = boundedLimit(args.limit, 10);
          if ("error" in bounded) {
            return toolError("El límite debe ser un número finito (se acota entre 1 y 100).", bounded.error);
          }
          const filter: AuditFilter = {
            alias: typeof args.alias === "string" && args.alias ? args.alias : undefined,
            type: typeof args.type === "string" && args.type ? args.type : undefined,
            sessionID: typeof args.sessionID === "string" && args.sessionID ? args.sessionID : undefined,
          };
          interface AuditLine {
            at: string;
            from: string;
            to: string;
            fromTitle?: string;
            toTitle?: string;
            type: string;
            subject: string;
            id: string;
            inboxID: string;
            sessionID: string;
            metadataMissing?: boolean;
          }
          const delivered = await auditEntries(bounded.limit, filter);
          let rows: AuditLine[] = delivered.map((e) => ({ ...e }));
          if (args.includeCancelled === true) {
            const titles = await cachedTitleMap();
            const cancelled = await scanStored("cancelled/");
            const cancelledRows: AuditLine[] = cancelled.map((entry) => {
              const value =
                entry.value && typeof entry.value === "object"
                  ? (entry.value as Record<string, unknown>)
                  : {};
              const str = (k: string) => (typeof value[k] === "string" ? (value[k] as string) : "");
              const fromTitle = titleForName(str("from"), titles);
              const toTitle = titleForName(str("to"), titles);
              return {
                at: str("at"),
                from: str("from"),
                to: str("to"),
                ...(fromTitle ? { fromTitle } : {}),
                ...(toTitle ? { toTitle } : {}),
                type: "CANCELLED",
                subject: str("subject"),
                id: str("id"),
                inboxID: str("inboxID"),
                sessionID: str("sessionID"),
              };
            });
            rows = [...rows, ...cancelledRows]
              .filter(
                (r) =>
                  (!filter.alias || r.from === filter.alias || r.to === filter.alias) &&
                  (!filter.type || r.type === filter.type) &&
                  (!filter.sessionID || r.sessionID === filter.sessionID),
              )
              .sort((a, b) => b.at.localeCompare(a.at))
              .slice(0, bounded.limit);
          }
          const format = (e: AuditLine): string => {
            const fromLabel = e.from ? (e.fromTitle ? `${e.from} (${e.fromTitle})` : e.from) : "?";
            const toName = e.to || e.sessionID || "";
            const toLabel = toName ? (e.toTitle ? `${toName} (${e.toTitle})` : toName) : "?";
            return (
              `${e.at} · ${fromLabel} → ${toLabel} · ${e.type || "INFO"} · ${e.subject || "(sin asunto)"} · ${e.id || "-"}` +
              (e.inboxID ? ` · inbox ${e.inboxID}` : "") +
              (e.metadataMissing ? " · (sin metadatos)" : "")
            );
          };
          return {
            content: rows.length ? rows.map(format).join("\n") : "(sin entregas registradas)",
          };
        },
      });

      editor.add({
        name: "errors",
        description: "Muestra los errores de auditoría registrados por el plugin (más recientes primero).",
        input: {
          type: "object",
          properties: { limit: { type: "number" } },
          additionalProperties: false,
        },
        options: { namespace: NS, codemode: true },
        execute: async (input): Promise<ToolResult> => {
          const bounded = boundedLimit((input as { limit?: unknown }).limit, 10);
          if ("error" in bounded) {
            return toolError("El límite debe ser un número finito (se acota entre 1 y 100).", bounded.error);
          }
          const entries = await scanStored("audit-errors/");
          if (entries.length === 0) return { content: "(sin errores de auditoría registrados)" };
          const sorted = [...entries].sort(
            (a, b) => entryAt(b).localeCompare(entryAt(a)) || b.key.localeCompare(a.key),
          );
          const lines = sorted.slice(0, bounded.limit).map((entry) => {
            const value =
              entry.value && typeof entry.value === "object"
                ? (entry.value as Record<string, unknown>)
                : {};
            const str = (k: string) => (typeof value[k] === "string" ? (value[k] as string) : "");
            return `${entryAt(entry) || "?"} · ${str("eventType") || "?"} · inbox ${str("inboxID") || "-"} · ${str("error") || "(sin detalle)"}`;
          });
          return { content: `Errores de auditoría (${entries.length}):\n${lines.join("\n")}` };
        },
      });
    });

    if (options.registerSkill) {
      await ctx.skill.transform((editor) => {
        const skillPath = fileURLToPath(new URL("../PROTOCOL.md", import.meta.url));
        editor.add({
          id: Skill.ID.make("agent-bus"),
          name: Skill.Name.make("Agent Bus"),
          description: "Protocolo de comunicación asíncrona entre sesiones de OpenCode",
          path: Skill.Info.fields.path.make(skillPath),
          content: RULES,
          // El context hook ya inyecta las reglas esenciales: evitar duplicarlas.
          autoinvoke: false,
        });
      });
    }

    if (options.injectInstructions) {
      await ctx.session.hook("context", (event) => {
        event.system.push({ type: "text", text: RULES });
      });
    }

{}    if (options.requireEnvelope) {
      await ctx.session.hook("prompt", async (event) => {
        const text = event.prompt.text;
        const parsed = parseEnvelope(text);
        if (!parsed) {
          // Fail-closed: nunca se fabrica un sobre ni se atribuye un remitente.
          throw new Error(
            typeof text === "string" && text.startsWith("[FROM @")
              ? "invalid_envelope: sobre de bus mal formado"
              : "invalid_envelope: requireEnvelope exige un sobre de bus válido ([FROM @… → TO @… | ID … | TYPE …])",
          );
        }
        try {
          await refreshCurrentBus();
        } catch (error) {
          console.error("[agentbus] refresh falló al validar el prompt; se usa el caché:", error);
        }
        const sessionID = event.sessionID as unknown as string;
        // Una entrega dirigida a esta misma sesión (p. ej. vía bus_send) es válida
        // aunque FROM sea otro agente: la identidad del remitente la garantiza
        // bus_send desde el contexto de la herramienta, no este hook.
        const addressedHere =
          parsed.to === sessionID ||
          parsed.to === aliasOfSession(sessionID) ||
          resolve(parsed.to) === sessionID;
        if (addressedHere) return;
        // Prompt compuesto localmente: el FROM debe ser quien compone.
        const expected = aliasOfSession(sessionID) ?? sessionID;
        if (parsed.from !== expected) {
          throw new Error("sender_mismatch: el FROM no coincide con la sesión que compone el prompt");
        }
      });
    }

    if (options.registerCommands) {
      await ctx.command.transform((editor) => {
        editor.add({
          name: "bus-connect",
          description: "Conecta la sesión actual a un bus con nombre: /bus-connect <bus> <alias> <rol>",
          execute: async ({ sessionID, prompt, delivery }) => {
            const text = ((prompt as { text?: string })?.text ?? "").trim();
            const parts = text.split(/\s+/).filter(Boolean);
            const fail = async (message: string): Promise<void> => {
              await ctx.session.prompt({ sessionID, text: message, delivery });
            };
            if (parts.length !== 3) {
              await fail(
                [
                  "# Conectar a un bus",
                  "",
                  "Escribe: `/bus-connect <nombre-bus> <alias> <rol>`",
                  "Ejemplo: `/bus-connect team lead lead`",
                  "Roles: `lead`, `dev`, `reviewer`. El bus se comparte entre proyectos.",
                  "",
                  `Bus activo: ${currentBus}`,
                ].join("\n"),
              );
              return;
            }
            const [bus, alias, role] = parts;
            const invalid = validateRegistration(alias, sessionID, role);
            if (!isValidBusName(bus) || invalid) {
              await fail(
                `No se pudo conectar: bus/alias/rol o sessionID inválidos (bus=${bus}, alias=${alias}, rol=${role}).`,
              );
              return;
            }
            try {
              await registerAliasInBus(bus, alias, sessionID as unknown as string, role, true);
            } catch (error) {
              await fail(
                isAliasConflict(error)
                  ? `El alias ${alias} ya apunta a otra sesión en el bus '${bus}'. Para reasignarlo usa la herramienta bus_connect con force:true.`
                  : `No se pudo conectar al bus '${bus}': ${String(error)}`,
              );
              return;
            }
            await emitChanged("bus");
            await ctx.session.prompt({
              sessionID,
              text: `Conectado al bus '${bus}' como ${alias} (${role}). Alias: ${Object.keys(aliases).join(", ") || "-"}`,
              delivery,
            });
          },
        });
      });
    }

    rpcRegistration = await ctx.rpc.register(AgentBus, {
      overview: async () => {
        await refreshCurrentBus();
        await loadPersistedPending();
        const sessions = await listSessions();
        const titles = await augmentTitles(Object.values(aliases), titlesFromSessions(sessions));
        return {
          directory,
          currentBus,
          delivery: options.defaultDelivery,
          aliases: Object.entries(aliases)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([alias, id]) => ({
              alias,
              sessionID: id,
              role: hasOwn(roles, alias) ? roles[alias] : "dev",
              ...(titles.get(id) ? { title: titles.get(id) } : {}),
            })),
          buses: await (async () => {
            const listed = await listBuses().catch((error) => {
              console.error("[agentbus] no se pudieron listar los buses:", error);
              return [] as Array<{ name: string; members: Array<{ alias: string; sessionID: string; role: string }> }>;
            });
            // Miembros de otros proyectos/worktrees o subagentes no salen en el
            // listado local: se resuelven por ID para que se puedan identificar.
            const busTitles = await augmentTitles(
              listed.flatMap((bus) => bus.members.map((m) => m.sessionID)),
              titles,
            );
            return listed.map((bus) => ({
              name: bus.name,
              active: bus.name === currentBus,
              members: bus.members.map((m) => ({
                ...m,
                ...(busTitles.get(m.sessionID) ? { title: busTitles.get(m.sessionID) } : {}),
              })),
            }));
          })(),
          sessions: sessions.map((s) => ({
            id: s.id,
            title: s.title,
            ...(s.parentID ? { parentID: s.parentID } : {}),
          })),
          counters: {
            sent: await readCounter("stats/sent"),
            delivered: await readCounter("stats/delivered"),
            reads: await readCounter("stats/read"),
            pending: pending.size,
          },
        } as never;
      },
      setAlias: async (input, context) => {
        const args = input as { alias: unknown; sessionID: unknown; role: unknown; bus?: unknown; force?: unknown };
        const targetBus = typeof args.bus === "string" && args.bus ? args.bus : currentBus;
        if (!isValidBusName(targetBus)) {
          return context.error(
            "invalid_bus",
            `Nombre de bus no válido: ${String(args.bus)}`,
            { code: "invalid_bus" },
          );
        }
        const invalid = validateRegistration(args.alias, args.sessionID, args.role);
        if (invalid) {
          // Error estructurado: lanzar un Error genérico se convierte en rpc.internal sin motivo.
          const message =
            invalid === "invalid_alias"
              ? `Alias no válido (${String(args.alias)}): usa un solo token sin espacios ni símbolos (p. ej. tester1); no puede empezar por ses_ ni ser una palabra reservada.`
              : invalid === "invalid_session"
                ? `sessionID no válido (${String(args.sessionID)}): debe ser un id real de sesión (ses_…).`
                : `Rol no válido (${String(args.role)}): usa un token corto sin espacios.`;
          return context.error(invalid, message, { code: invalid });
        }
        try {
          await registerAliasInBus(
            targetBus,
            args.alias as string,
            args.sessionID as string,
            typeof args.role === "string" && args.role ? args.role : "dev",
            false,
            args.force === true,
          );
        } catch (error) {
          if (isAliasConflict(error)) {
            return context.error(
              "alias_conflict",
              `El alias ${String(args.alias)} ya apunta a otra sesión; repite con force:true para reasignarlo.`,
              { code: "alias_conflict" },
            );
          }
          throw error;
        }
        await emitChanged("alias");
        return { ok: true };
      },
      createBus: async (input, context) => {
        const args = input as { bus: unknown };
        if (!isValidBusName(args.bus)) {
          return context.error("invalid_bus", `Nombre de bus no válido: ${String(args.bus)}`, {
            code: "invalid_bus",
          });
        }
        let created: boolean;
        try {
          created = await createBus(args.bus);
        } catch (error) {
          throw new Error(`No se pudo crear el bus '${args.bus}': ${String(error)}`);
        }
        if (created) await emitChanged("bus");
        return { ok: true, created };
      },
      use: async (input, context) => {
        const args = input as { bus: unknown };
        if (!isValidBusName(args.bus)) {
          return context.error("invalid_bus", `Nombre de bus no válido: ${String(args.bus)}`, {
            code: "invalid_bus",
          });
        }
        const ok = await loadBus(args.bus);
        if (!ok) {
          return context.error(
            "unknown_bus",
            `Bus desconocido: ${args.bus}. El bus activo no cambió.`,
            { code: "unknown_bus" },
          );
        }
        await emitChanged("bus");
        return { ok: true };
      },
      disconnect: async (input, context) => {
        const args = input as { alias: unknown; bus?: unknown };
        if (typeof args.alias !== "string" || !args.alias) {
          return context.error("invalid_alias", "Falta el alias a desconectar.", { code: "invalid_alias" });
        }
        const name = typeof args.bus === "string" ? args.bus : currentBus;
        if (!isValidBusName(name)) {
          return context.error("invalid_bus", `Nombre de bus no válido: ${name}`, { code: "invalid_bus" });
        }
        const removed = await disconnectAlias(name, args.alias);
        if (removed) await emitChanged("alias");
        return { ok: removed };
      },
      audit: async (input) => {
        const args = input as { limit?: unknown; alias?: unknown; type?: unknown; sessionID?: unknown };
        const limit = typeof args.limit === "number" ? Number(args.limit) : 10;
        return {
          entries: await auditEntries(limit, {
            alias: typeof args.alias === "string" && args.alias ? args.alias : undefined,
            type: typeof args.type === "string" && args.type ? args.type : undefined,
            sessionID: typeof args.sessionID === "string" && args.sessionID ? args.sessionID : undefined,
          }),
        };
      },
      message: async (input, context) => {
        const args = input as { sessionID?: unknown; id?: unknown };
        if (!isValidSessionID(args.sessionID)) {
          return context.error(
            "invalid_session",
            `sessionID no válido (${String(args.sessionID)}): debe ser un id real de sesión (ses_…).`,
            { code: "invalid_session" },
          );
        }
        if (typeof args.id !== "string" || !args.id) {
          return context.error("invalid_id", "Falta el ID del mensaje a recuperar.", {
            code: "invalid_id",
          });
        }
        const messages = (await ctx.session.context({
          sessionID: args.sessionID as never,
        })) as any[];
        for (const message of messages ?? []) {
          for (const text of messageTexts(message)) {
            const parsed = parseEnvelope(text);
            if (parsed && parsed.id === args.id) return { text };
          }
        }
        return context.error(
          "not_found",
          `Mensaje no encontrado en la transcripción de la sesión: ${args.id}`,
          { code: "not_found" },
        );
      },
      report: async (input) => {
        const format = (input as { format?: string })?.format === "json" ? "json" : "md";
        return { text: await reportText(format) };
      },
    });

    await loadPersistedPending().catch((error) => {
      console.error("[agentbus] no se pudieron recuperar los pendientes persistidos:", error);
    });
    await recoverPendingFromSent().catch((error) => {
      console.error("[agentbus] no se pudieron recuperar pendientes desde sent/:", error);
    });
    await nudgeAllPending().catch((error) => {
      console.error("[agentbus] no se pudieron despertar sesiones con pendientes al arrancar:", error);
    });
    // Las sesiones recuperadas pueden no estar cargadas aún durante el setup:
    // reintentos acotados (los registros nudged/ evitan duplicar avisos).
    const nudgeRetryTimers = [2_000, 10_000, 30_000].map((delay) =>
      setTimeout(() => {
        void nudgeAllPending().catch((error) => {
          console.error("[agentbus] reintento de nudge falló:", error);
        });
      }, delay),
    );

    const controller = new AbortController();
    if (options.audit) {
      void (async () => {
        for await (const event of ctx.event.subscribe({
          types: ["session.inbox.enqueued", "session.inbox.delivered", "session.inbox.cancelled"],
          signal: controller.signal,
        })) {
          let inboxID: string | null = null;
          try {
            const raw = event as unknown as Record<string, unknown>;
            // Los campos del evento viven en `data`, no en la raíz.
            const data = (raw.data ?? {}) as Record<string, unknown>;
            inboxID = typeof data.inboxID === "string" ? data.inboxID : null;
            const target = typeof data.sessionID === "string" ? data.sessionID : null;
            if (event.type === "session.inbox.enqueued") continue;

            const pendingEntry = inboxID ? pending.get(inboxID) : undefined;
            if (inboxID) {
              pending.delete(inboxID);
              await removeStored(`pending/${inboxID}`).catch(() => undefined);
            }

            const recoverMeta = async (): Promise<Record<string, unknown> | undefined> => {
              if (inboxID) {
                const meta = (await ctx.storage.get(sk(`meta/${inboxID}`))) as Record<string, unknown> | undefined;
                if (meta && typeof meta === "object" && Object.keys(meta).length > 0) return meta;
              }
              if (pendingEntry) return pendingEntry as unknown as Record<string, unknown>;
              if (inboxID) return findSentByInbox(inboxID);
              return undefined;
            };

            if (event.type === "session.inbox.cancelled") {
              if (inboxID) {
                const existing = await ctx.storage.get(sk(`cancelled/${inboxID}`));
                if (existing === undefined) {
                  const meta = await recoverMeta();
                  await ctx.storage.set(sk(`cancelled/${inboxID}`), {
                    at: new Date().toISOString(),
                    sessionID: target,
                    inboxID,
                    id: typeof meta?.id === "string" ? meta.id : "",
                    from: typeof meta?.from === "string" ? meta.from : "",
                    to: typeof meta?.to === "string" ? meta.to : "",
                    type: typeof meta?.type === "string" ? meta.type : "",
                    subject: typeof meta?.subject === "string" ? meta.subject : "",
                  });
                }
                // Terminal: los metadatos pre-registrados ya no hacen falta.
                await removeStored(`meta/${inboxID}`);
              }
              continue;
            }

            if (event.type !== "session.inbox.delivered") continue;
            const deliveredKey = inboxID
              ? `delivered/${inboxID}`
              : `delivered/${new Date().toISOString()}-${randomUUID()}`;
            // Idempotencia: una entrega ya registrada no vuelve a contar.
            const already = inboxID ? await ctx.storage.get(sk(deliveredKey)) : undefined;
            if (already !== undefined) {
              if (inboxID) await removeStored(`meta/${inboxID}`);
              continue;
            }
            const meta = await recoverMeta();
            const metadataMissing = !meta || typeof meta.id !== "string" || typeof meta.from !== "string";
            if (metadataMissing) {
              console.error(
                `[agentbus] audit_metadata_missing: entrega sin metadatos recuperables inboxID=${inboxID ?? "?"}`,
              );
            }
            await ctx.storage.set(sk(deliveredKey), {
              at: new Date().toISOString(),
              sessionID: target,
              inboxID,
              id: typeof meta?.id === "string" ? meta.id : "",
              from: typeof meta?.from === "string" ? meta.from : "",
              to: typeof meta?.to === "string" ? meta.to : "",
              type: typeof meta?.type === "string" ? meta.type : "",
              subject: typeof meta?.subject === "string" ? meta.subject : "",
              ...(metadataMissing ? { metadataMissing: true } : {}),
            });
            await bump("stats/delivered");
            if (inboxID) await removeStored(`meta/${inboxID}`);
            await pruneAudit().catch((error) => {
              console.error("[agentbus] poda de auditoría falló:", error);
            });
          } catch (error) {
            console.error("[agentbus] error procesando evento de auditoría:", error);
            try {
              await ctx.storage.set(sk(`audit-errors/${randomUUID()}`), {
                at: new Date().toISOString(),
                eventType: event.type,
                inboxID,
                error: error instanceof Error ? error.message : String(error),
              });
            } catch (persistError) {
              console.error("[agentbus] tampoco se pudo persistir el error de auditoría:", persistError);
            }
          }
        }
      })();
    }

    return async () => {
      for (const timer of nudgeRetryTimers) clearTimeout(timer);
      controller.abort();
      try {
        await rpcRegistration?.dispose();
      } catch (error) {
        console.error("[agentbus] error al disponer el registro RPC:", error);
      }
    };
  },
});
