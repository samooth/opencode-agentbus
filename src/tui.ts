/** Parte TUI del plugin: diálogos de configuración y auditoría, sin inyectar prompts. */
import { Plugin } from "@opencode/plugin/tui";
import { AgentBus } from "./rpc.js";
import { isValidAliasName, isValidBusName } from "./protocol.js";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

type AnyFn = (...args: any[]) => any;
type BusClient = AnyFn & Record<string, any>;

const describe = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object") {
    const e = error as Record<string, unknown>;
    const message = typeof e.message === "string" ? e.message : "";
    const type = typeof e.type === "string" ? e.type : "";
    const data = e.data && typeof e.data === "object" ? (e.data as Record<string, unknown>) : undefined;
    const code = typeof data?.code === "string" ? data.code : "";
    const text = [type && message ? `${type}: ${message}` : message || type, code && code !== type ? `(${code})` : ""]
      .filter(Boolean)
      .join(" ");
    if (text) return text;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
};

/**
 * Muestra un alert en tamaño xlarge. `dialog.alert` no admite size, pero
 * `dialog.set` ajusta la presentación del diálogo activo (medium|large|xlarge).
 */
const withWideDialog = async <T>(context: any, shown: Promise<T>): Promise<T> => {
  try {
    context.ui.dialog.set({ size: "xlarge" });
  } catch {
    // Sin soporte de set(): se queda el tamaño por defecto del host.
  }
  return shown;
};

const alertWide = async (context: any, title: string, message: string): Promise<void> => {
  await withWideDialog(context, context.ui.dialog.alert({ title, message }));
};

/** El RPC está registrado por ubicación: sin `location` cae en el directorio por
 * defecto del servidor y responde `rpc.unavailable`. */
const busFor = (context: any): BusClient => {
  const raw = context.client.rpc(AgentBus);
  const options = { location: context.location ?? context.data?.location?.default?.() };
  return {
    overview: (input: unknown = {}) => raw.overview(input as never, options),
    setAlias: (input: unknown) => raw.setAlias(input as never, options),
    use: (input: unknown) => raw.use(input as never, options),
    disconnect: (input: unknown) => raw.disconnect(input as never, options),
    audit: (input: unknown) => raw.audit(input as never, options),
    message: (input: unknown) => raw.message(input as never, options),
    report: (input: unknown) => raw.report(input as never, options),
  } as unknown as BusClient;
};

interface ReportData {
  project?: string;
  currentBus?: string;
  schemaVersion?: string;
  aliases?: Array<{ alias: string; sessionID: string; role: string; title?: string }>;
  counters?: {
    sent?: number;
    delivered?: number;
    reads?: number;
    pending?: number;
    auditErrors?: number;
    sinMetadatos?: number;
  };
  audit?: Array<{
    at: string;
    from: string;
    to: string;
    fromTitle?: string;
    toTitle?: string;
    type: string;
    subject: string;
    id: string;
    sessionID: string;
    metadataMissing?: boolean;
  }>;
}

/**
 * Informe compacto en texto plano para el diálogo (el alert no renderiza Markdown
 * y la ventana es estrecha): líneas cortas, solo entregas del bus, máx. 5.
 */
export function formatReportForDialog(data: ReportData): string {
  const counters = data.counters ?? {};
  const lines: string[] = [
    `Bus: ${data.currentBus ?? "?"} · esquema ${data.schemaVersion ?? "?"}`,
    `Proyecto: ${data.project ?? "?"}`,
    "",
    "ALIAS Y ROLES",
  ];
  for (const a of data.aliases ?? []) {
    const title = a.title && a.title !== a.alias ? ` · ${a.title}` : "";
    lines.push(`${a.alias} (${a.role})${title} → ${a.sessionID.slice(0, 14)}…`);
  }
  if ((data.aliases ?? []).length === 0) lines.push("(sin alias)");
  lines.push(
    "",
    "CONTADORES",
    `enviados ${counters.sent ?? 0} · entregados ${counters.delivered ?? 0} · lecturas ${counters.reads ?? 0} · pendientes ${counters.pending ?? 0}`,
    `errores de auditoría: ${counters.auditErrors ?? 0} · sin metadatos (fuera del bus): ${counters.sinMetadatos ?? 0}`,
  );
  const busEntries = (data.audit ?? []).filter((e) => e.id);
  lines.push("", `ÚLTIMAS ENTREGAS DEL BUS (${busEntries.length})`);
  if (busEntries.length === 0) lines.push("(ninguna)");
  for (const e of busEntries.slice(0, 5)) {
    const fromLabel = e.from ? (e.fromTitle ? `${e.from} (${e.fromTitle})` : e.from) : "?";
    const toLabel = e.to ? (e.toTitle ? `${e.to} (${e.toTitle})` : e.to) : "?";
    const when = e.at && e.at.length >= 16 ? `${e.at.slice(0, 10)} ${e.at.slice(11, 16)}` : (e.at || "?");
    const subject = (e.subject || "(sin asunto)").slice(0, 70);
    lines.push(`- ${when} · ${e.type || "INFO"} · ${subject}`);
    lines.push(`  ${fromLabel} → ${toLabel} · ${e.id.slice(0, 24)}`);
  }
  const generated = new Date().toISOString().slice(0, 16).replace("T", " ");
  lines.push("", `Generado: ${generated} UTC`);
  return lines.join("\n");
}

const fetchReportData = async (bus: BusClient): Promise<ReportData> => {
  const report = await bus.report({ format: "json" });
  return JSON.parse(report.text) as ReportData;
};

/** Escribe el Markdown completo en `<proyecto>/.opencode/agentbus-report.md`; devuelve la ruta si pudo. */
const writeReportFile = async (bus: BusClient, data: ReportData): Promise<string | undefined> => {
  if (!data.project) return undefined;
  try {
    const md = await bus.report({ format: "md" });
    const file = path.join(data.project, ".opencode", "agentbus-report.md");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, md.text.endsWith("\n") ? md.text : `${md.text}\n`);
    return file;
  } catch {
    return undefined;
  }
};

export interface ReportOption {
  title: string;
  value: string;
  description?: string;
}

/** Opciones de la lista interactiva del informe: resumen primero, luego entregas del bus (máx. 15). */
export function buildReportOptions(data: ReportData): ReportOption[] {
  const counters = data.counters ?? {};
  const options: ReportOption[] = [
    {
      title: "Resumen del informe",
      value: "__summary__",
      description: `enviados ${counters.sent ?? 0} · entregados ${counters.delivered ?? 0} · pendientes ${counters.pending ?? 0} · errores ${counters.auditErrors ?? 0}`,
    },
  ];
  for (const e of (data.audit ?? []).filter((x) => x.id).slice(0, 15)) {
    const fromLabel = e.from ? (e.fromTitle ? `${e.from} (${e.fromTitle})` : e.from) : "?";
    const toLabel = e.to ? (e.toTitle ? `${e.to} (${e.toTitle})` : e.to) : e.sessionID || "?";
    const when = e.at && e.at.length >= 16 ? `${e.at.slice(0, 10)} ${e.at.slice(11, 16)}` : e.at || "?";
    options.push({
      title: (e.subject || e.type || "INFO").slice(0, 70),
      value: e.id,
      description: `${when} · ${e.type || "INFO"} · ${fromLabel} → ${toLabel}`,
    });
  }
  return options;
}

/**
 * Informe interactivo: lista de entregas del bus; al elegir una se muestra su
 * texto completo (recuperado de la transcripción vía RPC `message`).
 * La opción «Resumen» muestra el resumen compacto. Esc/cancelar cierra.
 */
const showInteractiveReport = async (context: any, bus: BusClient): Promise<void> => {
  let data: ReportData;
  try {
    data = await fetchReportData(bus);
  } catch (error) {
    await alertWide(context, "Agent Bus · error", describe(error));
    return;
  }
  const file = await writeReportFile(bus, data);
  const entries = (data.audit ?? []).filter((e) => e.id);
  for (;;) {
    const choice: string | undefined = await withWideDialog(
      context,
      context.ui.dialog.select({
        title: `Agent Bus · informe — bus ${data.currentBus ?? "?"}`,
        options: buildReportOptions(data),
      }),
    );
    if (!choice) break;
    if (choice === "__summary__") {
      const text = formatReportForDialog(data) + (file ? `\n\nInforme completo: ${file}` : "");
      await alertWide(context, "Agent Bus · informe", text);
      continue;
    }
    const entry = entries.find((e) => e.id === choice);
    if (!entry) continue;
    try {
      const msg = await bus.message({ sessionID: entry.sessionID, id: entry.id });
      await alertWide(context, entry.subject || "Mensaje del bus", msg.text);
    } catch (error) {
      await alertWide(context, "Agent Bus · error", describe(error));
    }
  }
};

async function configure(context: any, bus: BusClient): Promise<void> {
  while (true) {
    const overview = await bus.overview();
    const choice = await context.ui.dialog.select({
      title: `Agent Bus · bus ${overview.currentBus} · ${overview.aliases.length} alias · ${overview.counters.pending} pendientes · entrega ${overview.delivery}`,
      options: [
        {
          title: "Añadir o actualizar una sesión",
          value: "add",
          description: "Elige una sesión real y asígnale alias y rol",
        },
        {
          title: "Cambiar de bus activo",
          value: "bus",
          description: `Ahora: ${overview.currentBus}. Ver buses y miembros`,
        },
        { title: "Ver alias y roles", value: "view" },
        { title: "Ver informe del bus", value: "report" },
        { title: "Quitar una sesión del bus", value: "remove" },
        { title: "Terminar", value: "done" },
      ],
    });
    if (!choice || choice === "done") break;
    if (choice === "bus") {
      const buses = (overview.buses ?? []) as Array<{
        name: string;
        active: boolean;
        members: Array<{ alias: string }>;
      }>;
      if (buses.length === 0) {
        await context.ui.dialog.alert({
          title: "Agent Bus",
          message: "No hay buses registrados. Crea uno con bus_create o conecta una sesión con bus_connect.",
        });
        continue;
      }
      const busName = await context.ui.dialog.select({
        title: "Bus activo en este proyecto",
        options: buses.map((b) => ({
          title: `${b.active ? "● " : ""}${b.name}`,
          value: b.name,
          description: `${b.members.length} miembros${b.active ? " · ACTIVO" : ""}${b.members.length ? ` · ${b.members.map((m) => m.alias).join(", ")}` : ""}`,
        })),
      });
      if (!busName || busName === overview.currentBus) continue;
      try {
        const switched: any = await bus.use({ bus: busName });
        if (switched && switched.ok === false) {
          await context.ui.dialog.alert({ title: "Agent Bus · error", message: describe(switched) });
          continue;
        }
      } catch (error) {
        await context.ui.dialog.alert({ title: "Agent Bus · error", message: describe(error) });
        continue;
      }
      context.ui.toast.show({ title: "Agent Bus", message: `Bus activo: ${busName}`, variant: "success" });
      continue;
    }
    if (choice === "view") {
      const titleById = new Map<string, string>(
        (overview.sessions as Array<{ id: string; title: string }>).map((s) => [s.id, s.title]),
      );
      const lines = overview.aliases.map((a: any) => {
        const title = typeof a.title === "string" && a.title ? a.title : titleById.get(a.sessionID);
        return `${a.alias} (${a.role}) → ${a.sessionID}` + (title && title !== a.alias ? ` · ${title}` : "");
      });
      await context.ui.dialog.alert({
        title: "Agent Bus · alias",
        message: lines.length ? lines.join("\n") : "Sin alias. Añade una sesión para empezar.",
      });
      continue;
    }
    if (choice === "report") {
      await showInteractiveReport(context, bus);
      continue;
    }
    if (choice === "remove") {
      const names = overview.aliases.map((a: any) => a.alias as string);
      if (names.length === 0) {
        await context.ui.dialog.alert({ title: "Agent Bus", message: "No hay alias conectados." });
        continue;
      }
      const titleById = new Map<string, string>(
        (overview.sessions as Array<{ id: string; title: string }>).map((s) => [s.id, s.title]),
      );
      const alias = await context.ui.dialog.select({
        title: "Alias a desconectar",
        options: names.map((name: string) => {
          const entry = (overview.aliases as Array<{ alias: string; sessionID: string; title?: string }>).find(
            (a) => a.alias === name,
          );
          const title = entry?.title || (entry ? titleById.get(entry.sessionID) : undefined);
          return {
            title: title && title !== name ? `${name} (${title})` : name,
            value: name,
            description: entry?.sessionID ?? "",
          };
        }),
      });
      if (!alias) continue;
      let disconnected: any;
      try {
        disconnected = await bus.disconnect({ alias });
      } catch (error) {
        await context.ui.dialog.alert({ title: "Agent Bus · error", message: describe(error) });
        continue;
      }
      if (disconnected && disconnected.ok === false) {
        await context.ui.dialog.alert({
          title: "Agent Bus",
          message: `El alias ${alias} no existía en el bus; no se desconectó nada.`,
        });
        continue;
      }
      context.ui.toast.show({ title: "Agent Bus", message: `${alias} desconectado`, variant: "success" });
      continue;
    }
    // Solo sesiones raíz (sin parentID), en el orden estable que devuelve el
    // servidor (título → id), numeradas, marcando las ya conectadas a un alias.
    const allSessions = overview.sessions as Array<{ id: string; title: string; parentID?: string }>;
    const sessions = allSessions.filter((s) => !s.parentID);
    const connectedBy = new Map<string, string>(
      (overview.aliases as Array<{ alias: string; sessionID: string }>).map((a) => [a.sessionID, a.alias]),
    );
    if (sessions.length === 0) {
      await context.ui.dialog.alert({
        title: "Agent Bus",
        message: "No hay sesiones raíz en este proyecto. Abre una sesión y vuelve a intentarlo.",
      });
      continue;
    }
    const sessionID = await context.ui.dialog.select({
      title: "Sesiones del proyecto",
      options: sessions.map((s, i) => ({
        title: `${i + 1}. ${connectedBy.has(s.id) ? "● " : ""}${s.title || s.id}`,
        value: s.id,
        description: connectedBy.has(s.id) ? `${s.id} · conectado como ${connectedBy.get(s.id)}` : s.id,
      })),
      search: (query: string, options: Array<{ title: string; value: string }>) =>
        options.filter((o) => `${o.title} ${o.value}`.toLowerCase().includes(query.toLowerCase())),
    });
    if (!sessionID) continue;
    // Bus destino de esta sesión: el activo por defecto, otro existente, o uno nuevo.
    const knownBuses = (overview.buses ?? []) as Array<{ name: string; members: Array<unknown> }>;
    let targetBus: string | undefined = overview.currentBus;
    {
      const picked = await context.ui.dialog.select({
        title: "Bus para esta sesión",
        options: [
          {
            title: `● ${overview.currentBus} (activo)`,
            value: overview.currentBus,
            description: "Bus activo en este proyecto",
          },
          ...knownBuses
            .filter((b) => b.name !== overview.currentBus)
            .map((b) => ({
              title: b.name,
              value: b.name,
              description: `${b.members.length} miembros`,
            })),
          { title: "Crear un bus nuevo…", value: "__new__" },
        ],
      });
      if (!picked) continue;
      if (picked === "__new__") {
        let newBus = await context.ui.dialog.prompt({
          title: "Nombre del nuevo bus",
          description: "Token sin espacios (p. ej. pruebas)",
          placeholder: "pruebas",
        });
        while (newBus && !isValidBusName(newBus)) {
          await context.ui.dialog.alert({
            title: "Nombre de bus no válido",
            message: `"${newBus}" no es válido: usa un solo token sin espacios ni símbolos.`,
          });
          newBus = await context.ui.dialog.prompt({
            title: "Nombre del nuevo bus",
            description: "Token sin espacios (p. ej. pruebas)",
            placeholder: "pruebas",
          });
        }
        if (!newBus) continue;
        targetBus = newBus;
      } else {
        targetBus = picked;
      }
    }
    const askAlias = () =>
      context.ui.dialog.prompt({
        title: "Alias",
        description: "Nombre corto para referirse a la sesión en el bus",
        placeholder: "beam",
      });
    let alias = await askAlias();
    while (alias && !isValidAliasName(alias)) {
      // Validar antes de llamar al RPC: un alias con espacios se rechaza aquí
      // con el motivo, en vez de acabar en un error RPC genérico al final.
      await context.ui.dialog.alert({
        title: "Alias no válido",
        message:
          `"${alias}" no es un alias válido: usa un solo token sin espacios ni símbolos ` +
          `(p. ej. tester1); no puede empezar por ses_ ni ser una palabra reservada (constructor, self…).`,
      });
      alias = await askAlias();
    }
    if (!alias) continue;
    const role = await context.ui.dialog.select({
      title: "Rol de este agente",
      options: [
        { title: "Lead · coordina y decide", value: "lead" },
        { title: "Dev · implementa su área", value: "dev" },
        { title: "Reviewer · revisa sin editar", value: "reviewer" },
      ],
    });
    if (!role) continue;
    try {
      const saved: any = await bus.setAlias({ alias, sessionID, role, bus: targetBus });
      if (saved && saved.ok === false) {
        await context.ui.dialog.alert({
          title: "Agent Bus · error",
          message: describe(saved),
        });
        continue;
      }
    } catch (error) {
      const e = error as any;
      const isConflict =
        e?.type === "alias_conflict" || e?.data?.code === "alias_conflict" || describe(error).includes("alias_conflict");
      if (!isConflict) {
        await context.ui.dialog.alert({ title: "Agent Bus · error", message: describe(error) });
        continue;
      }
      const overwrite = await context.ui.dialog.confirm({
        title: "Alias ocupado",
        message: `${alias} ya apunta a otra sesión.\n¿Sobrescribirlo con la sesión elegida?`,
        label: { confirm: "Sobrescribir", cancel: "Cancelar" },
      });
      if (!overwrite) continue;
      try {
        await bus.setAlias({ alias, sessionID, role, bus: targetBus, force: true });
      } catch (forceError) {
        await context.ui.dialog.alert({ title: "Agent Bus · error", message: describe(forceError) });
        continue;
      }
    }
    context.ui.toast.show({
      title: "Agent Bus",
      message: `${alias} (${role}) → ${(overview.sessions as Array<{ id: string; title: string }>).find((s) => s.id === sessionID)?.title || `${sessionID.slice(0, 18)}…`} guardado en el bus ${targetBus}`,
      variant: "success",
    });
  }
}

export default Plugin.define({
  id: "agentbus.tui",
  setup(context) {
    context.keymap.layer(() => ({
      mode: "global" as const,
      priority: 10,
      commands: [
        {
          id: "agentbus.setup",
          title: "Agent Bus: configurar sesiones y roles",
          palette: true,
          slash: { name: "bus-setup" },
          run: async () => {
            try {
              const bus = busFor(context);
              await configure(context, bus);
            } catch (error) {
              await context.ui.dialog.alert({
                title: "Agent Bus · error",
                message: describe(error),
              });
            }
          },
        },
        {
          id: "agentbus.report",
          title: "Agent Bus: ver informe (alias, contadores, entregas)",
          palette: true,
          slash: { name: "bus-report" },
          run: async () => {
            try {
              const bus = busFor(context);
              await showInteractiveReport(context, bus);
            } catch (error) {
              await context.ui.dialog.alert({
                title: "Agent Bus · error",
                message: describe(error),
              });
            }
          },
        },
      ],
    }));
  },
});
