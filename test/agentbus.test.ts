import assert from "node:assert/strict";
import test from "node:test";
import { envelope } from "../src/protocol.ts";

const plugin = (await import("../src/index.ts")).default as any;

const SES_LEAD = "ses_lead0000000000000001";
const SES_BEAM = "ses_beam0000000000000002";
const SES_THIRD = "ses_third000000000000003";

type ToolDef = { name: string; execute: (input: any, context: any) => Promise<any> };

interface Instance {
  tools: Map<string, ToolDef>;
  commands: Map<string, any>;
  hooks: Map<string, any>;
  handlers: any;
  skill: any;
  contextTexts: string[];
  emitted: any[];
  disposed: boolean;
  cleanup: any;
}

function clone<T>(v: T): T {
  return v === undefined ? v : structuredClone(v);
}

function makeShared() {
  return {
    store: new Map<string, unknown>(),
    promptCalls: [] as any[],
    sessions: [
      { id: SES_LEAD, title: "Lead session" },
      { id: SES_BEAM, title: "Beam session" },
      { id: SES_THIRD, title: "Hija de lead", parentID: SES_LEAD },
    ],
    messages: {} as Record<string, any[]>,
    // Cola de eventos que el test empuja hacia los suscriptores.
    eventQueue: [] as any[],
    eventWaiters: [] as Array<() => void>,
    promptIdOverride: undefined as string | undefined,
    pushEvent(ev: any) {
      this.eventQueue.push(ev);
      this.eventWaiters.splice(0).forEach((w) => w());
    },
  };
}

type Shared = ReturnType<typeof makeShared>;

async function start(shared: Shared, options: Record<string, unknown> = {}, directory = "/work/proj"): Promise<Instance> {
  const inst: Instance = {
    tools: new Map(),
    commands: new Map(),
    hooks: new Map(),
    handlers: null,
    skill: null,
    contextTexts: [],
    emitted: [],
    disposed: false,
    cleanup: null,
  };
  const tick = () => new Promise((r) => setTimeout(r, 1));
  const ctx: any = {
    options,
    location: { directory },
    storage: {
      async get(key: string) {
        await tick();
        return clone(shared.store.get(key));
      },
      async set(key: string, value: unknown) {
        await tick();
        shared.store.set(key, clone(value));
      },
      async remove(key: string) {
        await tick();
        shared.store.delete(key);
      },
      async scan(o: { prefix: string; after?: string; limit?: number }) {
        await tick();
        const keys = [...shared.store.keys()]
          .filter((k) => k.startsWith(o.prefix))
          .filter((k) => !o.after || k > o.after)
          .sort();
        const taken = keys.slice(0, o.limit ?? 100);
        return {
          entries: taken.map((k) => ({ key: k, value: clone(shared.store.get(k)) })),
          next: keys.length > taken.length ? taken[taken.length - 1] : undefined,
        };
      },
    },
    tool: {
      async transform(cb: any) {
        await cb({
          namespace() {},
          add(def: ToolDef) {
            inst.tools.set(def.name, def);
          },
        });
        return { dispose: async () => {} };
      },
    },
    skill: {
      async transform(cb: any) {
        await cb({
          add(skill: any) {
            inst.skill = skill;
          },
        });
        return { dispose: async () => {} };
      },
    },
    command: {
      async transform(cb: any) {
        await cb({
          add(cmd: any) {
            inst.commands.set(cmd.name, cmd);
          },
        });
        return { dispose: async () => {} };
      },
    },
    session: {
      async hook(name: string, cb: any) {
        inst.hooks.set(name, cb);
        return { dispose: async () => {} };
      },
      async prompt(input: any) {
        // Foto de qué claves de auditoría existían ya al admitir el prompt.
        const metaBefore = input?.id ? shared.store.has([...shared.store.keys()].find((k) => k.endsWith(`meta/${input.id}`)) ?? "") : false;
        shared.promptCalls.push({ ...input, metaExistedBefore: metaBefore });
        return { id: shared.promptIdOverride ?? input?.id ?? `msg_mock${shared.promptCalls.length}` };
      },
      async list(input?: { limit?: number; cursor?: string }) {
        const limit = input?.limit ?? 100;
        const start = input?.cursor ? Number(input.cursor) : 0;
        const all = clone(shared.sessions);
        const data = all.slice(start, start + limit);
        const nextStart = start + data.length;
        return { data, cursor: { next: nextStart < all.length ? String(nextStart) : null } };
      },
      async context(input: { sessionID: string }) {
        return clone(shared.messages[input.sessionID] ?? []);
      },
    },
    rpc: {
      async register(_def: any, handlers: any) {
        inst.handlers = handlers;
        return {
          events: {
            async emit(...args: any[]) {
              inst.emitted.push(args);
            },
          },
          async dispose() {
            await new Promise((r) => setTimeout(r, 20));
            inst.disposed = true;
          },
        };
      },
    },
    event: {
      subscribe(opts: { signal?: AbortSignal }) {
        const signal = opts.signal;
        return {
          [Symbol.asyncIterator]() {
            return {
              async next(): Promise<IteratorResult<any>> {
                while (true) {
                  if (signal?.aborted) return { done: true, value: undefined };
                  const ev = shared.eventQueue.shift();
                  if (ev) return { done: false, value: ev };
                  await new Promise<void>((resolve) => {
                    const onAbort = () => resolve();
                    signal?.addEventListener("abort", onAbort, { once: true });
                    shared.eventWaiters.push(() => {
                      signal?.removeEventListener("abort", onAbort);
                      resolve();
                    });
                  });
                }
              },
            };
          },
        };
      },
    },
  };
  inst.cleanup = await plugin.setup(ctx);
  return inst;
}

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, ms = 800): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail("condición no alcanzada en el tiempo esperado");
}

async function registerBasic(inst: Instance) {
  const alias = inst.tools.get("alias")!.execute;
  const r1 = await alias({ alias: "lead", sessionID: SES_LEAD, role: "lead" }, { sessionID: SES_LEAD });
  assert.equal(r1.metadata?.error, undefined, JSON.stringify(r1));
  const r2 = await alias({ alias: "beam", sessionID: SES_BEAM, role: "dev" }, { sessionID: SES_LEAD });
  assert.equal(r2.metadata?.error, undefined, JSON.stringify(r2));
}

function busText(from: string, to: string, subject: string, body: string) {
  return envelope({ from, to, type: "INFO", subject, body }).text;
}

test("bus_send ignora el `from` del llamante y usa la identidad de la sesión", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  await registerBasic(inst);
  const send = inst.tools.get("send")!.execute;
  const before = shared.promptCalls.length;
  const res = await send(
    { to: "beam", type: "INFO", subject: "hola", body: "cuerpo", from: "mallory" },
    { sessionID: SES_LEAD },
  );
  assert.equal(res.metadata?.error, undefined, JSON.stringify(res));
  assert.equal(shared.promptCalls.length, before + 1);
  const text = shared.promptCalls[before].text as string;
  assert.match(text, /^\[FROM @lead /);
  assert.ok(!text.includes("mallory"), text);
});

test("bus_send sin sessionID real falla cerrado (nunca atribuye a lead)", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  await registerBasic(inst);
  const send = inst.tools.get("send")!.execute;
  const res = await send({ to: "beam", type: "INFO", subject: "s", body: "b" }, {});
  assert.equal(res.metadata?.error, "missing_session");
  assert.equal(shared.promptCalls.length, 0);
});

test("bus_send: steer solo en CORRECCIÓN/ALERT; steer:false manda queue", async () => {
  const shared = makeShared();
  const inst = await start(shared, { defaultDelivery: "steer" });
  await registerBasic(inst);
  const send = inst.tools.get("send")!.execute;

  const bad = await send({ to: "beam", type: "INFO", subject: "s", body: "b", steer: true }, { sessionID: SES_LEAD });
  assert.equal(bad.metadata?.error, "steer_not_allowed");
  assert.equal(shared.promptCalls.length, 0);

  const ok = await send({ to: "beam", type: "CORRECCIÓN", subject: "s", body: "b", steer: true }, { sessionID: SES_LEAD });
  assert.equal(ok.metadata?.error, undefined, JSON.stringify(ok));
  assert.equal(shared.promptCalls[0].delivery, "steer");

  // defaultDelivery=steer no puede forzar steer en un INFO; steer:false = queue.
  const q = await send({ to: "beam", type: "INFO", subject: "s", body: "b", steer: false }, { sessionID: SES_LEAD });
  assert.equal(q.metadata?.error, undefined);
  assert.equal(shared.promptCalls[1].delivery, "queue");
});

test("alias peligrosos/desconocidos nunca resuelven por prototipo", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  await registerBasic(inst);
  const send = inst.tools.get("send")!.execute;
  for (const to of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    const res = await send({ to, type: "INFO", subject: "s", body: "b" }, { sessionID: SES_LEAD });
    assert.equal(res.metadata?.error, "unknown_alias", `${to}: ${JSON.stringify(res)}`);
  }
  assert.equal(shared.promptCalls.length, 0);
});

test("bus_alias valida alias, sessionID y rol", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  const alias = inst.tools.get("alias")!.execute;
  const cases: Array<[any, string]> = [
    [{ alias: "__proto__", sessionID: SES_LEAD, role: "dev" }, "invalid_alias"],
    [{ alias: "constructor", sessionID: SES_LEAD, role: "dev" }, "invalid_alias"],
    [{ alias: "ses_lead", sessionID: SES_LEAD, role: "dev" }, "invalid_alias"],
    [{ alias: "ok", sessionID: "no-es-sesion", role: "dev" }, "invalid_session"],
    [{ alias: "ok", sessionID: SES_LEAD, role: "rol\ncon salto" }, "invalid_role"],
  ];
  for (const [input, error] of cases) {
    const res = await alias(input, { sessionID: SES_LEAD });
    assert.equal(res.metadata?.error, error, `${JSON.stringify(input)} → ${JSON.stringify(res)}`);
  }
});

test("bus_read: who desconocido no cae a la sesión llamante; devuelve texto completo; limita", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  await registerBasic(inst);
  shared.messages[SES_BEAM] = [
    { parts: [{ type: "text", text: busText("lead", "beam", "uno", "cuerpo uno") }] },
    { parts: [{ type: "text", text: "mensaje normal" }] },
    { parts: [{ type: "text", text: busText("lead", "beam", "dos", "cuerpo dos") }] },
    { parts: [{ type: "text", text: busText("lead", "beam", "tres", "cuerpo tres") }] },
  ];
  shared.messages[SES_LEAD] = [{ parts: [{ type: "text", text: busText("beam", "lead", "propio", "para lead") }] }];
  const read = inst.tools.get("read")!.execute;

  const unknown = await read({ who: "fantasma" }, { sessionID: SES_LEAD });
  assert.equal(unknown.metadata?.error, "unknown_alias");

  const one = await read({ who: "beam", limit: 0 }, { sessionID: SES_LEAD });
  assert.match(one.content, /tres/);
  assert.match(one.content, /cuerpo tres/); // texto completo, no solo header
  assert.ok(!one.content.includes("cuerpo uno"));

  const nan = await read({ who: "beam", limit: Number.NaN }, { sessionID: SES_LEAD });
  assert.equal(nan.metadata?.error, "invalid_limit");

  const self = await read({}, { sessionID: SES_LEAD });
  assert.match(self.content, /para lead/);
});

test("concurrencia: registros y contadores no pierden actualizaciones", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  const alias = inst.tools.get("alias")!.execute;
  const inputs = Array.from({ length: 8 }, (_, i) => ({
    alias: `agent${i}`,
    sessionID: `ses_agent${i}000000000000`,
    role: "dev",
  }));
  await Promise.all(inputs.map((input) => alias(input, { sessionID: SES_LEAD })));
  const busKeys = [...shared.store.keys()].filter((k) => k.includes("buses/"));
  const members = Object.values(Object.fromEntries(shared.store) as any).find((v: any) => v && typeof v === "object" && "agent0" in v) as any;
  assert.ok(busKeys.length >= 1);
  assert.ok(members, "debe existir el registro de miembros");
  for (const input of inputs) assert.equal(members[input.alias]?.sessionID, input.sessionID, input.alias);

  const send = inst.tools.get("send")!.execute;
  await alias({ alias: "destino", sessionID: SES_BEAM, role: "dev" }, { sessionID: SES_LEAD });
  await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      send({ to: "destino", type: "INFO", subject: `s${i}`, body: "b" }, { sessionID: SES_LEAD }),
    ),
  );
  const sentValues = [...shared.store.entries()].filter(([k]) => k.endsWith("stats/sent"));
  assert.equal(sentValues.length, 1);
  assert.equal(sentValues[0][1], 8);
});

test("otra instancia ve altas/bajas del bus compartido al enviar (refresh bajo demanda)", async () => {
  const shared = makeShared();
  const a = await start(shared, {}, "/work/proj");
  const b = await start(shared, {}, "/work/proj");
  await registerBasic(a);
  const sendB = b.tools.get("send")!.execute;
  const ok = await sendB({ to: "beam", type: "INFO", subject: "s", body: "b" }, { sessionID: SES_LEAD });
  assert.equal(ok.metadata?.error, undefined, JSON.stringify(ok));

  const disconnect = a.tools.get("disconnect")!.execute;
  const gone = await disconnect({ alias: "beam" }, { sessionID: SES_LEAD });
  assert.equal(gone.metadata?.error, undefined, JSON.stringify(gone));
  const after = await sendB({ to: "beam", type: "INFO", subject: "s", body: "b" }, { sessionID: SES_LEAD });
  assert.equal(after.metadata?.error, "unknown_alias");
});

test("bus_use con bus desconocido no borra el estado; bus_disconnect ausente → not_found", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  await registerBasic(inst);
  const use = inst.tools.get("use")!.execute;
  const res = await use({ bus: "no-existe" }, { sessionID: SES_LEAD });
  assert.equal(res.metadata?.error, "unknown_bus");

  const send = inst.tools.get("send")!.execute;
  const ok = await send({ to: "beam", type: "INFO", subject: "s", body: "b" }, { sessionID: SES_LEAD });
  assert.equal(ok.metadata?.error, undefined, "el estado previo debe seguir usable");

  const disconnect = inst.tools.get("disconnect")!.execute;
  const missing = await disconnect({ alias: "fantasma" }, { sessionID: SES_LEAD });
  assert.equal(missing.metadata?.error, "not_found");
});

test("bus_setup valida sesión, persiste en el bus y admite índice cacheado", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  const setupTool = inst.tools.get("setup")!.execute;
  const bad = await setupTool({ alias: "x", role: "dev", sessionID: "inventada" }, { sessionID: SES_LEAD });
  assert.equal(bad.metadata?.error, "bad_session");

  // El overview cachea las sesiones indexadas (wizard/sessions).
  const overview = await inst.handlers.overview({}, {});
  assert.ok(overview.sessions.length >= 2);
  const byIndex = await setupTool({ alias: "porindice", role: "dev", index: 1 }, { sessionID: SES_LEAD });
  assert.equal(byIndex.metadata?.error, undefined, JSON.stringify(byIndex));

  const members = Object.values(Object.fromEntries(shared.store) as any).find(
    (v: any) => v && typeof v === "object" && "porindice" in v,
  ) as any;
  assert.ok(members?.porindice, "bus_setup debe persistir en el bus con nombre");
});

test("projectKey: directorios que solo difieren en puntuación no comparten estado", async () => {
  const shared = makeShared();
  const one = await start(shared, {}, "/tmp/foo-bar");
  const two = await start(shared, {}, "/tmp/foo/bar");
  await registerBasic(one);
  const send = one.tools.get("send")!.execute;
  await send({ to: "beam", type: "INFO", subject: "s", body: "b" }, { sessionID: SES_LEAD });

  const statusTwo = two.tools.get("status")!.execute;
  const res = await statusTwo({}, { sessionID: SES_LEAD });
  assert.match(res.content, /enviados: 0(?!0)/);
});

test("auditoría: meta pre-registrada, delivered idempotente y pending persistido", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  await registerBasic(inst);
  const send = inst.tools.get("send")!.execute;
  const res = await send({ to: "beam", type: "INFO", subject: "auditable", body: "b" }, { sessionID: SES_LEAD });
  assert.equal(res.metadata?.error, undefined, JSON.stringify(res));

  const call = shared.promptCalls[0];
  assert.ok(call.id, "se debe pre-generar el inboxID");
  assert.equal(call.metaExistedBefore, true, "meta/<inboxID> debe existir antes de session.prompt");
  const pendingKeys = [...shared.store.keys()].filter((k) => k.includes(`pending/${call.id}`));
  assert.equal(pendingKeys.length, 1, "pending debe persistirse");

  const delivered = { type: "session.inbox.delivered", data: { sessionID: SES_BEAM, inboxID: call.id } };
  shared.pushEvent(delivered);
  await waitFor(() => [...shared.store.keys()].some((k) => k.includes(`delivered/${call.id}`)));
  shared.pushEvent(delivered); // duplicado: no debe contar dos veces
  await tick(60);

  const audit = await inst.handlers.audit({ limit: 10 }, {});
  assert.equal(audit.entries.length, 1);
  assert.equal(audit.entries[0].subject, "auditable");
  assert.equal(audit.entries[0].from, "lead");
  const deliveredCounter = [...shared.store.entries()].find(([k]) => k.endsWith("stats/delivered"))?.[1];
  assert.equal(deliveredCounter, 1);
});

test("requireEnvelope: rechaza texto plano y suplantación local; acepta entregas al propio buzón", async () => {
  const shared = makeShared();
  const inst = await start(shared, { requireEnvelope: true });
  await registerBasic(inst);
  const hook = inst.hooks.get("prompt");
  assert.ok(hook);

  await assert.rejects(() => hook({ sessionID: SES_LEAD, prompt: { text: "hola sin sobre" } }), /invalid_envelope/);
  await assert.rejects(
    () => hook({ sessionID: SES_LEAD, prompt: { text: "[FROM @mallory | TO @beam | 2026-01-01T00:00:00.000Z | ID MSG-1 | TYPE INFO]\ns\n\ncuerpo\n\n— @mallory" } }),
    /sender_mismatch/,
  );

  const own = envelope({ from: "lead", to: "beam", type: "INFO", subject: "s", body: "b" }).text;
  await hook({ sessionID: SES_LEAD, prompt: { text: own } }); // no debe lanzar

  // Entrega entrante: TO es esta sesión aunque FROM sea otro agente.
  const incoming = envelope({ from: "beam", to: "lead", type: "REPORT", subject: "s", body: "b" }).text;
  await hook({ sessionID: SES_LEAD, prompt: { text: incoming } });
});

test("overview sin `self` inventado y con parentID; report con schemaVersion real", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  const overview = await inst.handlers.overview({}, {});
  assert.equal("self" in overview, false);
  const child = overview.sessions.find((s: any) => s.id === SES_THIRD);
  assert.equal(child?.parentID, SES_LEAD);

  const report = await inst.handlers.report({ format: "json" }, {});
  const data = JSON.parse(report.text);
  assert.equal(data.schemaVersion, "0.3.0");
  assert.equal("schemaHash" in data, false);
});

test("cleanup espera a dispose del RPC", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  await inst.cleanup();
  assert.equal(inst.disposed, true);
});

test("auditoría pagina delivered/ hasta el final (sin truncar a un número de páginas)", async () => {
  const { projectKeyFor } = await import("../src/index.ts");
  const shared = makeShared();
  const inst = await start(shared, {}, "/work/proj");
  const prefix = `${projectKeyFor("/work/proj")}/delivered/`;
  for (let i = 1; i <= 205; i += 1) {
    const key = `${prefix}a${String(i).padStart(3, "0")}`;
    shared.store.set(key, {
      at: `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      sessionID: SES_BEAM,
      inboxID: `msg_seed${i}`,
      id: `MSG-seed-${i}`,
      from: "lead",
      to: "beam",
      type: "INFO",
      subject: `seed-${i}`,
    });
  }
  const audit = await inst.handlers.audit({ limit: 100 }, {});
  assert.equal(audit.entries.length, 100);
  assert.equal(audit.entries[0].subject, "seed-205");
  await inst.cleanup();
});

test("auditRetention poda las entregas más antiguas solo si se configura", async () => {
  const shared = makeShared();
  const inst = await start(shared, { auditRetention: 2 });
  await registerBasic(inst);
  const send = inst.tools.get("send")!.execute;
  const ids: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    await send({ to: "beam", type: "INFO", subject: `ret-${i}`, body: "b" }, { sessionID: SES_LEAD });
    ids.push(shared.promptCalls[shared.promptCalls.length - 1].id);
  }
  for (const id of ids) shared.pushEvent({ type: "session.inbox.delivered", data: { sessionID: SES_BEAM, inboxID: id } });
  await waitFor(() => {
    const auditKeys = [...shared.store.keys()].filter((k) => k.includes("/delivered/"));
    return auditKeys.length === 2;
  });
  const audit = await inst.handlers.audit({ limit: 10 }, {});
  assert.equal(audit.entries.length, 2);
  await inst.cleanup();
});

test("RPC setAlias/disconnect devuelven errores estructurados, no rpc.internal genérico", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  const ctx = {
    error: (type: string, message: string, data: unknown) => ({ type, message, data }),
  };

  const bad = await inst.handlers.setAlias(
    { alias: "tester 1", sessionID: SES_LEAD, role: "dev" },
    ctx,
  );
  assert.equal(bad.type, "invalid_alias");
  assert.match(bad.message, /token|espacios/i);
  assert.equal(bad.data?.code, "invalid_alias");

  const ok = await inst.handlers.setAlias({ alias: "tester1", sessionID: SES_LEAD, role: "dev" }, ctx);
  assert.deepEqual(ok, { ok: true });

  const noAlias = await inst.handlers.disconnect({ alias: "" }, ctx);
  assert.equal(noAlias.type, "invalid_alias");

  const missing = await inst.handlers.disconnect({ alias: "fantasma" }, ctx);
  assert.deepEqual(missing, { ok: false });
  await inst.cleanup();
});

test("gestión de buses: overview los lista, setAlias registra en otro bus sin activarlo y use lo activa", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  await registerBasic(inst);
  const ctx = { error: (type: string, message: string, data: unknown) => ({ type, message, data }) };

  const before = await inst.handlers.overview({}, {});
  const defaultBus = before.buses.find((b: any) => b.name === "default");
  assert.ok(defaultBus);
  assert.equal(defaultBus.active, true);
  assert.deepEqual(defaultBus.members.map((m: any) => m.alias), ["beam", "lead"]);

  const created = await inst.handlers.setAlias(
    { alias: "tester1", sessionID: SES_THIRD, role: "dev", bus: "pruebas" },
    ctx,
  );
  assert.deepEqual(created, { ok: true });

  const middle = await inst.handlers.overview({}, {});
  assert.equal(middle.currentBus, "default", "registrar en otro bus no debe activarlo");
  const pruebas = middle.buses.find((b: any) => b.name === "pruebas");
  assert.ok(pruebas);
  assert.equal(pruebas.active, false);
  assert.deepEqual(pruebas.members.map((m: any) => m.alias), ["tester1"]);

  // Aislamiento: en el bus activo (default) tester1 aún es desconocido.
  const send = inst.tools.get("send")!.execute;
  const blocked = await send({ to: "tester1", type: "INFO", subject: "s", body: "b" }, { sessionID: SES_LEAD });
  assert.equal(blocked.metadata?.error, "unknown_alias");

  const badUse = await inst.handlers.use({ bus: "no-existe" }, ctx);
  assert.equal(badUse.type, "unknown_bus");

  const used = await inst.handlers.use({ bus: "pruebas" }, ctx);
  assert.deepEqual(used, { ok: true });
  const after = await inst.handlers.overview({}, {});
  assert.equal(after.currentBus, "pruebas");

  const ok = await send({ to: "tester1", type: "INFO", subject: "s", body: "b" }, { sessionID: SES_LEAD });
  assert.equal(ok.metadata?.error, undefined, JSON.stringify(ok));
  await inst.cleanup();
});

test("bus_create crea un bus vacío sin borrar miembros; bus_buses lista miembros por bus", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  const create = inst.tools.get("create")!.execute;
  const first = await create({ bus: "pruebas" }, { sessionID: SES_LEAD });
  assert.match(first.content, /creado/);

  const use = inst.tools.get("use")!.execute;
  const used = await use({ bus: "pruebas" }, { sessionID: SES_LEAD });
  assert.equal(used.metadata?.error, undefined, JSON.stringify(used));

  await registerBasic(inst);
  const again = await create({ bus: "pruebas" }, { sessionID: SES_LEAD });
  assert.match(again.content, /ya existía/);

  const overview = await inst.handlers.overview({}, {});
  const pruebas = overview.buses.find((b: any) => b.name === "pruebas");
  assert.deepEqual(pruebas.members.map((m: any) => m.alias), ["beam", "lead"]);

  const bad = await create({ bus: "con espacio" }, { sessionID: SES_LEAD });
  assert.equal(bad.metadata?.error, "invalid_bus");

  const busesTool = inst.tools.get("buses")!.execute;
  const listing = await busesTool({}, { sessionID: SES_LEAD });
  assert.match(listing.content, /pruebas · 2 miembros · ACTIVO/);
  assert.match(listing.content, /beam \(dev\) → ses_beam/);
  await inst.cleanup();
});

test("overview pagina session.list con cursor hasta el final (>100 sesiones)", async () => {
  const shared = makeShared();
  shared.sessions = Array.from({ length: 205 }, (_, i) => ({
    id: `ses_page${String(i).padStart(3, "0")}000000000000`,
    title: `Sesión ${i}`,
  }));
  const inst = await start(shared);
  const overview = await inst.handlers.overview({}, {});
  assert.equal(overview.sessions.length, 205);
  assert.ok(overview.sessions.some((s: any) => s.id.startsWith("ses_page204")));
  await inst.cleanup();
});

test("retención: meta se borra al entregar y sent solo se poda en terminal", async () => {
  const shared = makeShared();
  const inst = await start(shared, { auditRetention: 2 });
  await registerBasic(inst);
  const send = inst.tools.get("send")!.execute;
  const ids: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    await send({ to: "beam", type: "INFO", subject: `ret-${i}`, body: "b" }, { sessionID: SES_LEAD });
    ids.push(shared.promptCalls[shared.promptCalls.length - 1].id);
  }
  // Antes de entregar: meta y sent existen para los 3.
  assert.equal([...shared.store.keys()].filter((k) => k.includes("/meta/")).length, 3);
  for (const id of ids) {
    shared.pushEvent({ type: "session.inbox.delivered", data: { sessionID: SES_BEAM, inboxID: id } });
  }
  await waitFor(() => [...shared.store.keys()].filter((k) => k.includes("/meta/")).length === 0);
  await tick(40);
  const sentKeys = [...shared.store.keys()].filter((k) => k.includes("/sent/"));
  assert.equal(sentKeys.length, 2, "sent terminal podado a auditRetention; nunca pendientes");
  await inst.cleanup();
});

test("auditoría deduplica entregas legacy/nueva por inboxID prefiriendo la clave nueva", async () => {
  const { projectKeyFor, legacyProjectKeyFor } = await import("../src/index.ts");
  const shared = makeShared();
  const inst = await start(shared, {}, "/work/proj");
  const base = { sessionID: SES_BEAM, inboxID: "msg_dup1", id: "MSG-dup", from: "lead", to: "beam", type: "INFO" };
  shared.store.set(`${legacyProjectKeyFor("/work/proj")}/delivered/2026-01-01T00:00:00.000Z-abc123`, {
    ...base, at: "2026-01-01T00:00:00.000Z", subject: "legado",
  });
  shared.store.set(`${projectKeyFor("/work/proj")}/delivered/msg_dup1`, {
    ...base, at: "2026-01-01T00:00:01.000Z", subject: "nuevo",
  });
  const audit = await inst.handlers.audit({ limit: 10 }, {});
  const matches = audit.entries.filter((e: any) => e.inboxID === "msg_dup1");
  assert.equal(matches.length, 1);
  assert.equal(matches[0].subject, "nuevo");
  await inst.cleanup();
});

test("bus_send rechaza replyTo/supersedes no-cadena (invalid_message, sin enviar)", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  await registerBasic(inst);
  const send = inst.tools.get("send")!.execute;
  for (const extra of [{ replyTo: 123 }, { supersedes: true }]) {
    const res = await send(
      { to: "beam", type: "INFO", subject: "s", body: "b", ...extra },
      { sessionID: SES_LEAD },
    );
    assert.equal(res.metadata?.error, "invalid_message", JSON.stringify(extra));
  }
  assert.equal(shared.promptCalls.length, 0);
  await inst.cleanup();
});

test("bus_status muestra el resumen de audit-errors", async () => {
  const { projectKeyFor } = await import("../src/index.ts");
  const shared = makeShared();
  shared.store.set(`${projectKeyFor("/work/proj")}/audit-errors/err1`, {
    at: "2026-01-02T00:00:00.000Z",
    eventType: "session.inbox.delivered",
    inboxID: "msg_x",
    error: "boom de auditoría",
  });
  const inst = await start(shared);
  const status = inst.tools.get("status")!.execute;
  const res = await status({}, { sessionID: SES_LEAD });
  assert.match(res.content, /errores de auditoría: 1/);
  assert.match(res.content, /boom de auditoría/);
  await inst.cleanup();
});

test("E2E identidad: si el servidor devuelve otro inboxID, se reconcilian meta/pending/audit", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  await registerBasic(inst);
  shared.promptIdOverride = "msg_server999";
  const send = inst.tools.get("send")!.execute;
  const res = await send({ to: "beam", type: "INFO", subject: "identidad", body: "b" }, { sessionID: SES_LEAD });
  assert.equal(res.metadata?.error, undefined, JSON.stringify(res));
  assert.equal(res.metadata.inboxID, "msg_server999");
  const proposed = shared.promptCalls[0].id;
  assert.notEqual(proposed, "msg_server999");
  assert.ok(shared.store.has([...shared.store.keys()].find((k) => k.endsWith(`meta/msg_server999`)) ?? "__none__"));
  assert.ok(shared.store.has([...shared.store.keys()].find((k) => k.endsWith(`pending/msg_server999`)) ?? "__none__"));
  assert.equal([...shared.store.keys()].some((k) => k.endsWith(`pending/${proposed}`)), false);

  shared.pushEvent({ type: "session.inbox.delivered", data: { sessionID: SES_BEAM, inboxID: "msg_server999" } });
  await waitFor(() => [...shared.store.keys()].some((k) => k.includes("delivered/msg_server999")));
  const audit = await inst.handlers.audit({ limit: 5 }, {});
  assert.equal(audit.entries[0].inboxID, "msg_server999");
  assert.equal(audit.entries[0].subject, "identidad");
  assert.equal(audit.entries[0].from, "lead");
  await inst.cleanup();
});

test("E2E hook: el texto de un bus_send real pasa requireEnvelope solo en la sesión destino", async () => {
  const shared = makeShared();
  const inst = await start(shared, { requireEnvelope: true });
  await registerBasic(inst);
  const send = inst.tools.get("send")!.execute;
  const res = await send({ to: "beam", type: "INFO", subject: "hook", body: "b" }, { sessionID: SES_LEAD });
  assert.equal(res.metadata?.error, undefined, JSON.stringify(res));
  const text = shared.promptCalls[0].text as string;
  const hook = inst.hooks.get("prompt");

  // Entrega al buzón destino: válida aunque FROM sea otro agente.
  await hook({ sessionID: SES_BEAM, prompt: { text } });
  // Tercera sesión sin relación: ni destino ni remitente → sender_mismatch.
  await assert.rejects(() => hook({ sessionID: SES_THIRD, prompt: { text } }), /sender_mismatch/);
  await inst.cleanup();
});

test("títulos de sesión junto a los alias en overview, directory, status y report", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  await registerBasic(inst);

  const overview = await inst.handlers.overview({}, {});
  const lead = overview.aliases.find((a: any) => a.alias === "lead");
  assert.equal(lead.title, "Lead session");

  const directory = inst.tools.get("directory")!.execute;
  const dirRes = await directory({}, { sessionID: SES_LEAD });
  assert.match(dirRes.content, /lead → .*Lead session/);

  const status = inst.tools.get("status")!.execute;
  const statusRes = await status({}, { sessionID: SES_LEAD });
  assert.match(statusRes.content, /lead \(Lead session\)/);

  const report = await inst.handlers.report({ format: "json" }, {});
  const data = JSON.parse(report.text);
  assert.equal(data.aliases.find((a: any) => a.alias === "lead").title, "Lead session");
  await inst.cleanup();
});

test("auditoría: títulos from/to, filtro por alias y marca sin metadatos", async () => {
  const { projectKeyFor } = await import("../src/index.ts");
  const shared = makeShared();
  const inst = await start(shared);
  await registerBasic(inst);
  const send = inst.tools.get("send")!.execute;
  await send({ to: "beam", type: "INFO", subject: "con titulo", body: "b" }, { sessionID: SES_LEAD });
  const inboxID = shared.promptCalls[0].id;
  shared.pushEvent({ type: "session.inbox.delivered", data: { sessionID: SES_BEAM, inboxID } });
  await waitFor(() => [...shared.store.keys()].some((k) => k.includes(`delivered/${inboxID}`)));

  const all = await inst.handlers.audit({ limit: 10 }, {});
  const entry = all.entries.find((e: any) => e.inboxID === inboxID);
  assert.equal(entry.fromTitle, "Lead session");
  assert.equal(entry.toTitle, "Beam session");

  const filtered = await inst.handlers.audit({ limit: 10, alias: "beam" }, {});
  assert.equal(filtered.entries.length, 1);
  const none = await inst.handlers.audit({ limit: 10, alias: "nadie" }, {});
  assert.equal(none.entries.length, 0);

  shared.store.set(`${projectKeyFor("/work/proj")}/delivered/msg_sinmeta`, {
    at: "2026-01-03T00:00:00.000Z",
    sessionID: SES_BEAM,
    inboxID: "msg_sinmeta",
    id: "",
    from: "",
    to: "",
    type: "",
    subject: "",
    metadataMissing: true,
  });
  const auditTool = inst.tools.get("audit")!.execute;
  const toolRes = await auditTool({ limit: 10 }, { sessionID: SES_LEAD });
  assert.match(toolRes.content, /\(sin metadatos\)/);
  assert.match(toolRes.content, /lead \(Lead session\) → beam \(Beam session\)/);
  await inst.cleanup();
});

test("bus_audit includeCancelled muestra cancelados; bus_errors lista errores recientes primero", async () => {
  const { projectKeyFor } = await import("../src/index.ts");
  const shared = makeShared();
  const inst = await start(shared);
  await registerBasic(inst);
  const send = inst.tools.get("send")!.execute;
  await send({ to: "beam", type: "INFO", subject: "a cancelar", body: "b" }, { sessionID: SES_LEAD });
  const inboxID = shared.promptCalls[0].id;

  const auditTool = inst.tools.get("audit")!.execute;
  const before = await auditTool({ limit: 10, includeCancelled: true }, { sessionID: SES_LEAD });
  assert.ok(!before.content.includes("CANCELLED"));

  shared.pushEvent({ type: "session.inbox.cancelled", data: { sessionID: SES_BEAM, inboxID } });
  await waitFor(() => [...shared.store.keys()].some((k) => k.includes(`cancelled/${inboxID}`)));
  const after = await auditTool({ limit: 10, includeCancelled: true }, { sessionID: SES_LEAD });
  assert.match(after.content, /CANCELLED/);
  assert.match(after.content, /a cancelar/);

  const prefix = projectKeyFor("/work/proj");
  shared.store.set(`${prefix}/audit-errors/e1`, {
    at: "2026-01-01T00:00:00.000Z", eventType: "session.inbox.delivered", inboxID: "msg_1", error: "error viejo",
  });
  shared.store.set(`${prefix}/audit-errors/e2`, {
    at: "2026-01-02T00:00:00.000Z", eventType: "session.inbox.delivered", inboxID: "msg_2", error: "error nuevo",
  });
  const errorsTool = inst.tools.get("errors")!.execute;
  const res = await errorsTool({ limit: 10 }, { sessionID: SES_LEAD });
  assert.match(res.content, /Errores de auditoría \(2\)/);
  assert.ok(res.content.indexOf("error nuevo") < res.content.indexOf("error viejo"), res.content);
  await inst.cleanup();
});

test("toolNamespace dinámico llega a las instrucciones; asunto con salto se rechaza", async () => {
  const shared = makeShared();
  const inst = await start(shared, { toolNamespace: "msg", requireEnvelope: false });
  const hook = inst.hooks.get("context");
  const event: any = { system: [] };
  await hook(event);
  const text = event.system.map((s: any) => s.text).join("\n");
  assert.match(text, /msg_send/);
  assert.ok(!/(^|[^\w])bus_send/.test(text), text);

  await registerBasic(inst);
  const send = inst.tools.get("send")!.execute;
  const res = await send({ to: "beam", type: "INFO", subject: "a\nb", body: "b" }, { sessionID: SES_LEAD });
  assert.ok(res.metadata?.error);
  assert.equal(shared.promptCalls.length, 0);
});
