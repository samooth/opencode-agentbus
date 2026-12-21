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
    inboxCancels: [] as any[],
    syntheticCalls: [] as any[],
    syntheticFailNext: false,
    getSessions: {} as Record<string, { id: string; title: string }>,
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
      async get(input: { sessionID: string }) {
        const external = shared.getSessions[input.sessionID];
        if (external) return clone(external);
        const listed = shared.sessions.find((s) => s.id === input.sessionID);
        if (listed) return clone(listed);
        throw new Error(`sesión no encontrada: ${input.sessionID}`);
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
      async synthetic(input: any) {
        if (shared.syntheticFailNext) {
          shared.syntheticFailNext = false;
          throw new Error("session not loaded yet (simulado)");
        }
        shared.syntheticCalls.push(input);
        return { id: "msg_synth_mock" };
      },
      inbox: {
        async cancel(input: any) {
          shared.inboxCancels.push(input);
          return {};
        },
        async list() {
          return { data: [] };
        },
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
  assert.equal(data.schemaVersion, "0.5.0");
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

test("report: la auditoría del informe es solo del bus y cuenta las sin metadatos aparte", async () => {
  const { projectKeyFor } = await import("../src/index.ts");
  const shared = makeShared();
  const inst = await start(shared, {}, "/work/proj");
  const prefix = projectKeyFor("/work/proj");
  shared.store.set(`${prefix}/delivered/msg_busok`, {
    at: "2026-01-02T00:00:00.000Z", sessionID: SES_BEAM, inboxID: "msg_busok",
    id: "MSG-bus-ok", from: "lead", to: "beam", type: "INFO", subject: "ENTREGA-DEL-BUS",
  });
  shared.store.set(`${prefix}/delivered/msg_ruido`, {
    at: "2026-01-03T00:00:00.000Z", sessionID: SES_BEAM, inboxID: "msg_ruido",
    id: "", from: "", to: "", type: "", subject: "RUIDO-FUERA-DEL-BUS", metadataMissing: true,
  });
  const md = await inst.handlers.report({ format: "md" }, {});
  assert.match(md.text, /ENTREGA-DEL-BUS/);
  assert.ok(!md.text.includes("RUIDO-FUERA-DEL-BUS"), md.text);
  assert.match(md.text, /sin metadatos \(fuera del bus\): 1/);
  const json = JSON.parse((await inst.handlers.report({ format: "json" }, {})).text);
  assert.equal(json.counters.sinMetadatos, 1);
  assert.equal(json.audit.length, 1);
  assert.equal(json.audit[0].subject, "ENTREGA-DEL-BUS");
  await inst.cleanup();
});

test("formatReportForDialog: texto plano compacto sin Markdown, solo bus, máx. 5", async () => {
  const { formatReportForDialog } = await import("../src/tui.ts");
  const entry = (i: number, id: string) => ({
    at: "2026-01-01T00:00:00.000Z",
    from: "lead",
    to: "beam",
    fromTitle: "Lead session",
    toTitle: "Beam session",
    type: "INFO",
    subject: `asunto-${i}`,
    id,
    inboxID: `msg_${i}`,
    sessionID: SES_BEAM,
  });
  const text = formatReportForDialog({
    project: "/work/proj",
    currentBus: "pruebas",
    schemaVersion: "0.3.0",
    aliases: [{ alias: "lead", sessionID: SES_LEAD, role: "lead", title: "Lead session" }],
    counters: { sent: 7, delivered: 353, reads: 0, pending: 0, auditErrors: 4, sinMetadatos: 300 },
    audit: [
      ...Array.from({ length: 7 }, (_, i) => entry(i, `MSG-${i}`)),
      entry(99, ""),
    ],
  });
  assert.ok(!text.includes("#"), text);
  assert.ok(!text.includes("**"), text);
  assert.ok(!text.includes("`"), text);
  assert.match(text, /Bus: pruebas/);
  assert.match(text, /lead \(lead\) · Lead session → ses_lead0+…/);
  assert.match(text, /sin metadatos \(fuera del bus\): 300/);
  assert.equal((text.match(/^- .*asunto-/gm) ?? []).length, 5);
  assert.match(text, /2026-01-01 00:00 · INFO · asunto-0/);
  assert.match(text, /lead \(Lead session\) → beam \(Beam session\) · MSG-0/);
  assert.match(text, /Generado: \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
});

test("RPC message recupera el texto completo de una entrega de la transcripción", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  const ctx = { error: (type: string, message: string, data: unknown) => ({ type, message, data }) };
  const full = envelope({
    from: "lead", to: "beam", type: "QUESTION", subject: "busca este", body: "cuerpo completo",
    id: "MSG-findme",
  }).text;
  const fullFlat = envelope({
    from: "lead", to: "beam", type: "INFO", subject: "plano", body: "texto directo",
    id: "MSG-flat1",
  }).text;
  shared.messages[SES_BEAM] = [
    { parts: [{ type: "text", text: "mensaje normal sin sobre" }] },
    { parts: [{ type: "text", text: full }] },
    // Forma real del SDK: mensajes de usuario con text directo, sin parts.
    { type: "user", text: fullFlat },
  ];
  const found = await inst.handlers.message({ sessionID: SES_BEAM, id: "MSG-findme" }, ctx);
  assert.equal(found.text, full);
  const foundFlat = await inst.handlers.message({ sessionID: SES_BEAM, id: "MSG-flat1" }, ctx);
  assert.equal(foundFlat.text, fullFlat);

  const missing = await inst.handlers.message({ sessionID: SES_BEAM, id: "MSG-nope" }, ctx);
  assert.equal(missing.type, "not_found");

  const invalid = await inst.handlers.message({ sessionID: "nope", id: "MSG-findme" }, ctx);
  assert.equal(invalid.type, "invalid_session");
  await inst.cleanup();
});

test("buildReportOptions: resumen primero y entregas del bus con fecha y títulos", async () => {
  const { buildReportOptions } = await import("../src/tui.ts");
  const options = buildReportOptions({
    currentBus: "pruebas",
    counters: { sent: 7, delivered: 355, reads: 0, pending: 0, auditErrors: 4, sinMetadatos: 348 },
    audit: [
      {
        at: "2026-12-09T02:31:34.000Z", from: "ses_x", to: "tester1", fromTitle: "lead dev",
        type: "QUESTION", subject: "E2E revalidación", id: "MSG-1", sessionID: SES_BEAM,
      },
      {
        at: "2026-12-09T02:32:00.000Z", from: "", to: "", type: "", subject: "", id: "",
        sessionID: SES_BEAM,
      },
    ],
  });
  assert.equal(options[0].value, "__summary__");
  assert.equal(options.length, 2);
  assert.match(options[1].description ?? "", /2026-12-09 02:31 · QUESTION · ses_x \(lead dev\) → tester1/);
  assert.equal(options[1].value, "MSG-1");
});

test("supersedes auto coalesce el hilo: solo queda el último pendiente y el anterior se marca supersedido", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  await registerBasic(inst);
  const send = inst.tools.get("send")!.execute;
  const first = await send(
    { to: "beam", type: "REPORT", subject: "estado v1", body: "v1", threadId: "hilo1", unitId: "u1" },
    { sessionID: SES_LEAD },
  );
  const second = await send(
    { to: "beam", type: "REPORT", subject: "estado v2", body: "v2", threadId: "hilo1", unitId: "u1", supersedes: "auto" },
    { sessionID: SES_LEAD },
  );
  assert.equal(second.metadata?.error, undefined, JSON.stringify(second));
  assert.deepEqual(second.metadata.superseded, [first.metadata.id]);
  assert.equal(second.metadata.seq, 2, "seq automático por unidad");
  assert.match(shared.promptCalls[1].text, new RegExp(`SUPERSEDES ${first.metadata.id}`));

  const peek = inst.tools.get("peek")!.execute;
  const peekRes = await peek({ threadId: "hilo1" }, { sessionID: SES_LEAD });
  assert.ok(peekRes.content.includes("v2"), peekRes.content);
  assert.ok(!peekRes.content.includes("estado v1"), peekRes.content);

  const sent = [...shared.store.entries()].find(([k]) => k.endsWith(`sent/${first.metadata.id}`))?.[1] as any;
  assert.equal(sent.supersededBy, second.metadata.id);
  assert.ok(shared.inboxCancels.some((c) => c.inboxID === first.metadata.inboxID), JSON.stringify(shared.inboxCancels));

  // Sin threadId explícito, "auto" deriva el hilo del par+asunto y también coalesce.
  const d1 = await send(
    { to: "beam", type: "INFO", subject: "deriva", body: "d1" },
    { sessionID: SES_LEAD },
  );
  const d2 = await send(
    { to: "beam", type: "INFO", subject: "deriva", body: "d2", supersedes: "auto" },
    { sessionID: SES_LEAD },
  );
  assert.deepEqual(d2.metadata.superseded, [d1.metadata.id]);
  assert.match(shared.promptCalls[shared.promptCalls.length - 1].text, /THREAD auto-[0-9a-f]{12}/);
  await inst.cleanup();
});

test("bus_peek ve cuerpos pendientes; bus_cancel y bus_drain los retiran sin entregar", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  await registerBasic(inst);
  const send = inst.tools.get("send")!.execute;
  await send({ to: "beam", type: "INFO", subject: "secreto", body: "cuerpo-secreto", threadId: "t9" }, { sessionID: SES_LEAD });
  await send({ to: "beam", type: "INFO", subject: "otro", body: "cuerpo-2" }, { sessionID: SES_LEAD });

  const peek = inst.tools.get("peek")!.execute;
  const peekRes = await peek({}, { sessionID: SES_LEAD });
  assert.match(peekRes.content, /cuerpo-secreto/);
  assert.match(peekRes.content, /hilo t9/);

  const cancel = inst.tools.get("cancel")!.execute;
  const cancelled = await cancel({ threadId: "t9" }, { sessionID: SES_LEAD });
  assert.match(cancelled.content, /Cancelado/);
  const again = await cancel({ threadId: "t9" }, { sessionID: SES_LEAD });
  assert.equal(again.metadata?.error, "not_found");

  const drain = inst.tools.get("drain")!.execute;
  const drained = await drain({ to: "beam" }, { sessionID: SES_LEAD });
  assert.match(drained.content, /Drenados \(1\)/);
  const empty = await peek({}, { sessionID: SES_LEAD });
  assert.match(empty.content, /sin mensajes pendientes/);
  await inst.cleanup();
});

test("TTL: un pendiente más viejo que pendingTtlDays (7 por defecto) expira al cargar", async () => {
  const { projectKeyFor } = await import("../src/index.ts");
  const shared = makeShared();
  const prefix = projectKeyFor("/work/proj");
  const oldAt = new Date(Date.now() - 10 * 86_400_000).toISOString();
  shared.store.set(`${prefix}/pending/msg_old`, {
    id: "MSG-old", from: "lead", to: "beam", type: "INFO", subject: "viejo",
    inboxID: "msg_old", at: oldAt, sessionID: SES_BEAM, body: "x",
  });
  shared.store.set(`${prefix}/sent/MSG-old`, {
    id: "MSG-old", from: "lead", to: "beam", type: "INFO", subject: "viejo",
    inboxID: "msg_old", at: oldAt, sessionID: SES_BEAM,
  });
  const inst = await start(shared);
  const inbox = inst.tools.get("inbox")!.execute;
  const res = await inbox({}, { sessionID: SES_LEAD });
  assert.match(res.content, /sin mensajes pendientes/);
  const sent = shared.store.get(`${prefix}/sent/MSG-old`) as any;
  assert.equal(sent.expired, true);
  await inst.cleanup();
});

test("bus_read deduplica por unitId (gana mayor seq) y deja recibo de lectura", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  await registerBasic(inst);
  const v1 = envelope({ from: "lead", to: "beam", type: "REPORT", subject: "u", body: "cuerpo viejo", unitId: "u1", seq: 1 }).text;
  const v2 = envelope({ from: "lead", to: "beam", type: "REPORT", subject: "u", body: "cuerpo nuevo", unitId: "u1", seq: 2 }).text;
  shared.messages[SES_BEAM] = [
    { type: "user", text: v1 },
    { type: "user", text: v2 },
  ];
  const read = inst.tools.get("read")!.execute;
  const res = await read({ who: "beam", limit: 8 }, { sessionID: SES_LEAD });
  assert.ok(res.content.includes("cuerpo nuevo"), res.content);
  assert.ok(!res.content.includes("cuerpo viejo"), res.content);
  const v2id = v2.match(/\| ID (\S+) \|/)?.[1];
  const receipt = [...shared.store.entries()].find(([k]) => k.includes(`/read/${v2id}`))?.[1] as any;
  assert.equal(receipt.by, SES_LEAD);
  await inst.cleanup();
});

test("bus_status incluye sección por alias con pendientes/último envío/entrega/leído", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  await registerBasic(inst);
  const send = inst.tools.get("send")!.execute;
  await send({ to: "beam", type: "INFO", subject: "s", body: "b" }, { sessionID: SES_LEAD });
  const inboxID = shared.promptCalls[0].id;
  shared.pushEvent({ type: "session.inbox.delivered", data: { sessionID: SES_BEAM, inboxID } });
  await waitFor(() => [...shared.store.keys()].some((k) => k.includes(`delivered/${inboxID}`)));
  // beam también envía (para último envío del alias beam en status).
  await send({ to: "lead", type: "REPORT", subject: "respuesta", body: "b" }, { sessionID: SES_BEAM });
  const read = inst.tools.get("read")!.execute;
  shared.messages[SES_BEAM] = [
    { type: "user", text: envelope({ from: "lead", to: "beam", type: "INFO", subject: "s", body: "b", id: shared.promptCalls[0].text.match(/ID (\S+) /)?.[1] }).text },
  ];
  await read({ who: "beam" }, { sessionID: SES_BEAM });

  const status = inst.tools.get("status")!.execute;
  const res = await status({}, { sessionID: SES_LEAD });
  assert.match(res.content, /Por alias:/);
  assert.match(res.content, /beam \(Beam session\): pendientes 0 · último envío 20\d\d-\d\d-\d\d \d\d:\d\d/);
  assert.match(res.content, /último leído 20\d\d-\d\d-\d\d \d\d:\d\d/);
  await inst.cleanup();
});

test("reconciliación entre instancias: inbox refleja el drain hecho por la otra instancia", async () => {
  const shared = makeShared();
  const a = await start(shared);
  await registerBasic(a);
  const sendA = a.tools.get("send")!.execute;
  await sendA({ to: "beam", type: "INFO", subject: "s", body: "b" }, { sessionID: SES_LEAD });

  const b = await start(shared);
  const drainB = b.tools.get("drain")!.execute;
  const drained = await drainB({}, { sessionID: SES_LEAD });
  assert.match(drained.content, /Drenados \(1\)/);

  const inboxA = a.tools.get("inbox")!.execute;
  const res = await inboxA({}, { sessionID: SES_LEAD });
  assert.match(res.content, /sin mensajes pendientes/);
  await a.cleanup();
  await b.cleanup();
});

test("quiet: true admite con resume:false (sin despertar); por defecto resume:true", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  await registerBasic(inst);
  const send = inst.tools.get("send")!.execute;
  await send({ to: "beam", type: "INFO", subject: "normal", body: "b" }, { sessionID: SES_LEAD });
  assert.equal(shared.promptCalls[0].resume, true);
  await send(
    { to: "beam", type: "INFO", subject: "silencioso", body: "b", quiet: true },
    { sessionID: SES_LEAD },
  );
  assert.equal(shared.promptCalls[1].resume, false);
  const bad = await send(
    { to: "beam", type: "INFO", subject: "s", body: "b", quiet: "si" },
    { sessionID: SES_LEAD },
  );
  assert.equal(bad.metadata?.error, "invalid_message");
  await inst.cleanup();
});

test("bus_read marca histórico si el AS-OF no coincide con el HEAD actual", async () => {
  const shared = makeShared();
  const inst = await start(shared, {}, process.cwd());
  await registerBasic(inst);
  const old = envelope({
    from: "lead", to: "beam", type: "REPORT", subject: "viejo", body: "cuerpo viejo",
    asOf: "2026-01-01T00:00:00.000Z@deadbee",
  }).text;
  shared.messages[SES_BEAM] = [{ type: "user", text: old }];
  const read = inst.tools.get("read")!.execute;
  const res = await read({ who: "beam" }, { sessionID: SES_LEAD });
  assert.match(res.content, /\[asOf deadbee ≠ HEAD [0-9a-f]{7}: histórico/);
  await inst.cleanup();
});

test("bus_send rechaza subject/body sobre los caps sin enviar", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  await registerBasic(inst);
  const send = inst.tools.get("send")!.execute;
  const bigSubject = await send(
    { to: "beam", type: "INFO", subject: "x".repeat(501), body: "b" },
    { sessionID: SES_LEAD },
  );
  assert.equal(bigSubject.metadata?.error, "invalid_message");
  const bigBody = await send(
    { to: "beam", type: "INFO", subject: "s", body: "a".repeat(65_537) },
    { sessionID: SES_LEAD },
  );
  assert.equal(bigBody.metadata?.error, "invalid_message");
  assert.equal(shared.promptCalls.length, 0);
  await inst.cleanup();
});

test("bus_read capa la salida total (32k) con marca y recibos solo de lo mostrado", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  await registerBasic(inst);
  const m1 = envelope({ from: "lead", to: "beam", type: "INFO", subject: "uno", body: "a".repeat(20_000) });
  const m2 = envelope({ from: "lead", to: "beam", type: "INFO", subject: "dos", body: "b".repeat(20_000) });
  shared.messages[SES_BEAM] = [
    { type: "user", text: m1.text },
    { type: "user", text: m2.text },
  ];
  const read = inst.tools.get("read")!.execute;
  const res = await read({ who: "beam", limit: 8 }, { sessionID: SES_BEAM });
  assert.ok(res.content.length <= 32_768 + 80, `len=${res.content.length}`);
  assert.match(res.content, /salida truncada/);
  assert.ok(res.content.includes("a".repeat(100)));
  assert.ok([...shared.store.keys()].some((k) => k.includes(`/read/${m1.id}`)));
  assert.ok(![...shared.store.keys()].some((k) => k.includes(`/read/${m2.id}`)));
  await inst.cleanup();
});

test("conflicto de alias: reasignar a otra sesión exige force (tool y RPC)", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  await registerBasic(inst);
  const alias = inst.tools.get("alias")!.execute;

  // Misma sesión: sin fricción.
  const same = await alias({ alias: "lead", sessionID: SES_LEAD, role: "lead" }, { sessionID: SES_LEAD });
  assert.equal(same.metadata?.error, undefined, JSON.stringify(same));

  // Otra sesión sin force: conflicto, sin cambio.
  const conflict = await alias({ alias: "lead", sessionID: SES_BEAM, role: "dev" }, { sessionID: SES_LEAD });
  assert.equal(conflict.metadata?.error, "alias_conflict");

  // Con force: reasigna y los envíos a lead van a la nueva sesión.
  const forced = await alias(
    { alias: "lead", sessionID: SES_BEAM, role: "dev", force: true },
    { sessionID: SES_LEAD },
  );
  assert.equal(forced.metadata?.error, undefined, JSON.stringify(forced));
  const send = inst.tools.get("send")!.execute;
  await send({ to: "lead", type: "INFO", subject: "s", body: "b" }, { sessionID: SES_BEAM });
  assert.equal(shared.promptCalls[shared.promptCalls.length - 1].sessionID, SES_BEAM);

  const ctx = { error: (type: string, message: string, data: unknown) => ({ type, message, data }) };
  const rpcConflict = await inst.handlers.setAlias(
    { alias: "lead", sessionID: SES_THIRD, role: "dev" }, ctx,
  );
  assert.equal(rpcConflict.type, "alias_conflict");
  const rpcForced = await inst.handlers.setAlias(
    { alias: "lead", sessionID: SES_THIRD, role: "dev", force: true }, ctx,
  );
  assert.deepEqual(rpcForced, { ok: true });
  await inst.cleanup();
});

test("rulesLocale en: las reglas inyectadas salen en inglés; locale inválido cae a es", async () => {
  const sharedEn = makeShared();
  const en = await start(sharedEn, { rulesLocale: "en" });
  const evEn: any = { system: [] };
  await en.hooks.get("context")(evEn);
  const textEn = evEn.system.map((s: any) => s.text).join("\n");
  assert.match(textEn, /transport only/);
  assert.match(textEn, /Do NOT poll/);
  assert.ok(!textEn.includes("SOLO transporte"));
  await en.cleanup();

  const sharedFr = makeShared();
  const fr = await start(sharedFr, { rulesLocale: "fr" });
  const evFr: any = { system: [] };
  await fr.hooks.get("context")(evFr);
  assert.match(evFr.system.map((s: any) => s.text).join("\n"), /SOLO transporte/);
  await fr.cleanup();
});

test("nudge al arrancar: sesión con pendientes varados recibe synthetic una sola vez", async () => {
  const { projectKeyFor } = await import("../src/index.ts");
  const shared = makeShared();
  const prefix = projectKeyFor("/work/proj");
  shared.store.set(`${prefix}/pending/msg_varado`, {
    id: "MSG-varado", from: "lead", to: "beam", type: "INFO", subject: "varado",
    inboxID: "msg_varado", at: new Date(Date.now() - 300_000).toISOString(), sessionID: SES_BEAM, body: "cuerpo varado",
  });
  const inst = await start(shared);
  assert.equal(shared.syntheticCalls.length, 1);
  assert.equal(shared.syntheticCalls[0].sessionID, SES_BEAM);
  assert.match(shared.syntheticCalls[0].text, /MSG-varado/);
  assert.match(shared.syntheticCalls[0].text, /bus_peek/);

  const inst2 = await start(shared);
  assert.equal(shared.syntheticCalls.length, 1, "no re-avisa en un segundo arranque");
  await inst.cleanup();
  await inst2.cleanup();
});

test("sin nudge en idle: no se registra hook experimental.idle", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  await registerBasic(inst);
  const send = inst.tools.get("send")!.execute;
  await send({ to: "beam", type: "INFO", subject: "s", body: "b" }, { sessionID: SES_LEAD });
  assert.equal(shared.syntheticCalls.length, 0);
  // Envejecer el pendiente: el nudge de idle solo avisa de varados con antigüedad.
  const pendingKey = [...shared.store.keys()].find((k) => k.includes("/pending/"))!;
  shared.store.set(pendingKey, {
    ...(shared.store.get(pendingKey) as any),
    at: new Date(Date.now() - 300_000).toISOString(),
  });

  // Sin hook de idle: el transporte natural queue+resume no se fuerza por turno
  // (el nudge queda solo para el arranque, caso recuperación tras reinicio).
  assert.equal(inst.hooks.get("experimental.idle"), undefined);
  assert.equal(shared.syntheticCalls.length, 0);
  await inst.cleanup();
});

test("nudge con reintento: si la sesión aún no está cargada al arrancar, el timer la despierta", async () => {
  const { projectKeyFor } = await import("../src/index.ts");
  const shared = makeShared();
  const prefix = projectKeyFor("/work/proj");
  shared.store.set(`${prefix}/pending/msg_tarde`, {
    id: "MSG-tarde", from: "lead", to: "beam", type: "INFO", subject: "tarde",
    inboxID: "msg_tarde", at: new Date(Date.now() - 3_600_000).toISOString(), sessionID: SES_BEAM, body: "x",
  });
  shared.syntheticFailNext = true;
  const inst = await start(shared);
  assert.equal(shared.syntheticCalls.length, 0, "el primer intento falla simulado");
  await waitFor(() => shared.syntheticCalls.length === 1, 6_000);
  assert.equal(shared.syntheticCalls[0].sessionID, SES_BEAM);
  await inst.cleanup();
});

test("títulos de sesiones ajenas al proyecto (p. ej. worktree) se resuelven por ID", async () => {
  const shared = makeShared();
  const externalID = "ses_external0000000000001";
  shared.getSessions[externalID] = { id: externalID, title: "zig-ai auditor" };
  const inst = await start(shared);
  await registerBasic(inst);
  const alias = inst.tools.get("alias")!.execute;
  const reg = await alias({ alias: "auditor", sessionID: externalID, role: "reviewer" }, { sessionID: SES_LEAD });
  assert.equal(reg.metadata?.error, undefined, JSON.stringify(reg));

  const overview = await inst.handlers.overview({}, {});
  const row = overview.aliases.find((a: any) => a.alias === "auditor");
  assert.equal(row?.title, "zig-ai auditor");
  const bus = overview.buses.find((b: any) => b.active);
  const member = bus.members.find((m: any) => m.alias === "auditor");
  assert.equal(member?.title, "zig-ai auditor");

  // Otra sesión no listada también aparece en el texto del alias del bus activo.
  const status = inst.tools.get("status")!.execute;
  const res = await status({}, { sessionID: SES_LEAD });
  assert.match(res.content, /auditor \(zig-ai auditor\)/);

  // Una segunda consulta usa la caché (get no se repite): borrar el externo no cambia nada.
  delete shared.getSessions[externalID];
  const overview2 = await inst.handlers.overview({}, {});
  assert.equal(overview2.aliases.find((a: any) => a.alias === "auditor")?.title, "zig-ai auditor");
  await inst.cleanup();
});

test("buildMainMenuOptions: categorías y orden estable", async () => {
  const { buildMainMenuOptions } = await import("../src/tui.ts");
  const options = buildMainMenuOptions({ currentBus: "pruebas", aliases: [], counters: { pending: 0 } });
  assert.deepEqual(
    options.map((o: any) => o.value),
    ["add", "bus", "members", "remove", "view", "report", "done"],
  );
  assert.deepEqual(
    options.map((o: any) => o.category),
    ["GESTIÓN", "GESTIÓN", "GESTIÓN", "GESTIÓN", "CONSULTA", "CONSULTA", "SALIR"],
  );
  assert.match(options[1].description ?? "", /pruebas/);
});

test("RPC createBus: crea un bus vacío y valida el nombre", async () => {
  const shared = makeShared();
  const inst = await start(shared);
  const ctx = { error: (type: string, message: string, data: unknown) => ({ type, message, data }) };

  const bad = await inst.handlers.createBus({ bus: "con espacio" }, ctx);
  assert.equal(bad.type, "invalid_bus");
  const bad2 = await inst.handlers.createBus({ bus: "__proto__" }, ctx);
  assert.equal(bad2.type, "invalid_bus");

  const ok = await inst.handlers.createBus({ bus: "nuevo" }, ctx);
  assert.deepEqual(ok, { ok: true, created: true });
  const again = await inst.handlers.createBus({ bus: "nuevo" }, ctx);
  assert.deepEqual(again, { ok: true, created: false }, "un bus existente no se recrea ni vacía");
  const overview = await inst.handlers.overview({}, {});
  assert.ok(overview.buses.find((b: any) => b.name === "nuevo"));
  assert.equal(overview.currentBus, "default", "crear no activa");
  await inst.cleanup();
});

test("buildBusPickerOptions: activo primero, resto ordenado y opción de crear bus", async () => {
  const { buildBusPickerOptions } = await import("../src/tui.ts");
  const options = buildBusPickerOptions(
    [
      { name: "zeta", active: false, members: [] },
      { name: "activo", active: true, members: [{ alias: "dev", sessionID: SES_LEAD, role: "dev", title: "Sesión dev" }] },
      { name: "alfa", active: false, members: [] },
    ],
    { includeNew: true },
  );
  assert.deepEqual(
    options.map((o: any) => o.value),
    ["activo", "alfa", "zeta", "__new__"],
  );
  assert.equal(options[0].category, "ACTIVO");
  assert.match(options[0].description ?? "", /dev \(Sesión dev\)/);
  assert.equal(options[options.length - 1].category, "NUEVO");
});

test("resolveLocation: usa location de contexto, luego default(), y cae a cwd", async () => {
  const { resolveLocation } = await import("../src/tui.ts");
  assert.deepEqual(resolveLocation({ location: { directory: "/proj" } }, "/cwd"), { directory: "/proj" });
  assert.deepEqual(
    resolveLocation({ data: { location: { default: () => ({ directory: "/default" }) } } }, "/cwd"),
    { directory: "/default" },
  );
  assert.deepEqual(resolveLocation({}, "/cwd"), { directory: "/cwd" });
  assert.deepEqual(resolveLocation({ location: { directory: "" } }, "/cwd"), { directory: "/cwd" });
});

test("buildAliasOptions: ordenado, agrupado por rol, con título y sesión en el pie", async () => {
  const { buildAliasOptions } = await import("../src/tui.ts");
  const options = buildAliasOptions([
    { alias: "zeta", sessionID: SES_THIRD, role: "dev" },
    { alias: "auditor", sessionID: SES_LEAD, role: "reviewer", title: "zig-ai auditor" },
    { alias: "tester1", sessionID: SES_BEAM, role: "dev", title: "tester1" },
  ]);
  assert.deepEqual(options.map((o: any) => o.value), ["auditor", "tester1", "zeta"]);
  assert.equal(options[0].category, "REVIEWER");
  assert.equal(options[0].description, "reviewer · zig-ai auditor");
  assert.equal(options[0].footer, SES_LEAD);
  assert.equal(options[1].description, "dev", "el título igual al alias no se duplica");
  assert.equal(options[1].category, "DEV");
});

test("formatBusMembers: alias con título, sin duplicar cuando coincide, y +N restantes", async () => {
  const { formatBusMembers } = await import("../src/tui.ts");
  const text = formatBusMembers(
    [
      { alias: "auditor", sessionID: SES_LEAD, role: "reviewer", title: "zig-ai auditor" },
      { alias: "tester1", sessionID: SES_BEAM, role: "dev", title: "tester1" },
      { alias: "dev", sessionID: SES_THIRD, role: "dev" },
      { alias: "extra", sessionID: SES_THIRD, role: "dev" },
    ],
    3,
  );
  assert.equal(text, "auditor (zig-ai auditor), tester1, dev +1");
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
