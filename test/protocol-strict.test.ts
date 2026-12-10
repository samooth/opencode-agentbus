import assert from "node:assert/strict";
import test from "node:test";
import {
  envelope,
  isBusMessage,
  isSteerType,
  isValidAliasName,
  isValidBusName,
  isValidSessionID,
  makeId,
  parseEnvelope,
  sortAuditEntries,
} from "../src/protocol.ts";

const valid = () =>
  envelope({
    from: "lead",
    to: "beam",
    type: "CORRECCIÓN",
    subject: "Mal enrutado",
    body: "Cuerpo\ncon líneas",
    replyTo: "MSG-1-1",
    supersedes: "MSG-1-2",
    id: "MSG-9-9",
    now: new Date("2026-11-24T10:00:00Z"),
  });

test("sobre con THREAD/UNIT/SEQ/AS-OF hace round-trip y se valida", () => {
  const msg = envelope({
    from: "lead",
    to: "beam",
    type: "REPORT",
    subject: "estado",
    body: "cuerpo",
    threadId: "hilo-1",
    unitId: "unidad-7",
    seq: 3,
    asOf: "2026-12-09T02:00:00.000Z@abc1234",
    supersedes: "MSG-1-1",
  });
  const parsed = parseEnvelope(msg.text);
  assert.ok(parsed);
  assert.equal(parsed.threadId, "hilo-1");
  assert.equal(parsed.unitId, "unidad-7");
  assert.equal(parsed.seq, 3);
  assert.equal(parsed.asOf, "2026-12-09T02:00:00.000Z@abc1234");
  assert.match(msg.header, /THREAD hilo-1 \| UNIT unidad-7 \| SEQ 3 \| AS-OF 2026-12-09T02:00:00\.000Z@abc1234 \| SUPERSEDES MSG-1-1/);

  const base = { from: "lead", to: "beam", type: "INFO" as const, subject: "s", body: "b" };
  assert.throws(() => envelope({ ...base, threadId: "con espacio" }));
  assert.throws(() => envelope({ ...base, unitId: "" }));
  assert.throws(() => envelope({ ...base, seq: 0 }));
  assert.throws(() => envelope({ ...base, seq: 1.5 }));
  assert.throws(() => envelope({ ...base, asOf: "sin-arroba" }));
  assert.throws(() => envelope({ ...base, asOf: "2026-12-09@abc1234" }));
});

test("caps: subject >500 y body >64KiB se rechazan; en el límite pasan", () => {
  const base = { from: "lead", to: "beam", type: "INFO" as const, subject: "s", body: "b" };
  assert.throws(() => envelope({ ...base, subject: "x".repeat(501) }));
  assert.throws(() => envelope({ ...base, body: "a".repeat(65_537) }));
  assert.equal(envelope({ ...base, subject: "x".repeat(500) }).id.length > 0, true);
  assert.equal(envelope({ ...base, body: "a".repeat(65_536) }).text.length > 65_536, true);
});

test("makeId lleva sufijo de 8 hex del UUID (no Math.random)", () => {
  assert.match(makeId(), /^MSG-\d+-\d+-[0-9a-z]+-[0-9a-f]{8}$/);
});

test("parseEnvelope hace round-trip de un sobre válido completo", () => {
  const parsed = parseEnvelope(valid().text);
  assert.ok(parsed);
  assert.equal(parsed.from, "lead");
  assert.equal(parsed.to, "beam");
  assert.equal(parsed.type, "CORRECCIÓN");
  assert.equal(parsed.subject, "Mal enrutado");
  assert.equal(parsed.body, "Cuerpo\ncon líneas");
  assert.equal(parsed.id, "MSG-9-9");
  assert.equal(parsed.replyTo, "MSG-1-1");
  assert.equal(parsed.supersedes, "MSG-1-2");
  assert.equal(isBusMessage(valid().text), true);
});

test("parseEnvelope rechaza sobres truncados o manipulados", () => {
  const candidates = [
    "[FROM @x",
    "[FROM @x]",
    "[FROM @lead | TO @beam | 2026-11-24T10:00:00.000Z | ID MSG-1 | TYPE INFO]\nAsunto\n\nCuerpo\n\n— @mallory",
    "[FROM @lead | TO @beam | no-es-fecha | ID MSG-1 | TYPE INFO]\nAsunto\n\nCuerpo\n\n— @lead",
    "[FROM @lead | TO @beam | 2026-11-24T10:00:00.000Z | ID MSG-1 | TYPE INVENTADO]\nAsunto\n\nCuerpo\n\n— @lead",
    "[FROM @lead | TO @beam | 2026-11-24T10:00:00.000Z | ID MSG-1 | TYPE INFO]\nAsunto\nCuerpo sin línea en blanco\n\n— @lead",
    "hola",
    "",
  ];
  for (const text of candidates) {
    assert.equal(parseEnvelope(text), undefined, `debió rechazar: ${JSON.stringify(text.slice(0, 40))}`);
    assert.equal(isBusMessage(text), false);
  }
});

test("envelope rechaza inyección en cabecera, asunto, tipo e IDs", () => {
  const base = { from: "lead", to: "beam", type: "INFO", subject: "s", body: "b" };
  assert.throws(() => envelope({ ...base, from: "lea d" }));
  assert.throws(() => envelope({ ...base, from: "lead|x" }));
  assert.throws(() => envelope({ ...base, to: "@beam" }));
  assert.throws(() => envelope({ ...base, to: "beam]" }));
  assert.throws(() => envelope({ ...base, subject: "línea1\nFROM @mallory" }));
  assert.throws(() => envelope({ ...base, subject: "  " }));
  assert.throws(() => envelope({ ...base, type: "INVENTADO" }));
  assert.throws(() => envelope({ ...base, replyTo: "MSG 1" }));
  assert.throws(() => envelope({ ...base, supersedes: "MSG|1" }));
  assert.throws(() => envelope({ ...base, id: "" }));
});

test("envelope acepta remitente como sessionID real (ses_…)", () => {
  const msg = envelope({ from: "ses_abc123", to: "beam", type: "INFO", subject: "s", body: "b" });
  assert.equal(parseEnvelope(msg.text)?.from, "ses_abc123");
});

test("isSteerType solo permite CORRECCIÓN/CORRECCION y ALERT", () => {
  assert.equal(isSteerType("CORRECCIÓN"), true);
  assert.equal(isSteerType("CORRECCION"), true);
  assert.equal(isSteerType("ALERT"), true);
  assert.equal(isSteerType("INFO"), false);
  assert.equal(isSteerType("REPORT"), false);
  assert.equal(isSteerType("QUESTION"), false);
});

test("validadores de alias, bus y sesión", () => {
  assert.equal(isValidAliasName("lead"), true);
  assert.equal(isValidAliasName("dev-2"), true);
  assert.equal(isValidAliasName("__proto__"), false);
  assert.equal(isValidAliasName("constructor"), false);
  assert.equal(isValidAliasName("toString"), false);
  assert.equal(isValidAliasName("self"), false);
  assert.equal(isValidAliasName("ses_abc"), false);
  assert.equal(isValidAliasName("con espacios"), false);
  assert.equal(isValidAliasName(""), false);
  assert.equal(isValidAliasName("@lead"), false);

  assert.equal(isValidSessionID("ses_abc123XYZ_-"), true);
  assert.equal(isValidSessionID(""), false);
  assert.equal(isValidSessionID("abc"), false);
  assert.equal(isValidSessionID("ses_"), false);
  assert.equal(isValidSessionID("ses_con espacio"), false);

  assert.equal(isValidBusName("team"), true);
  assert.equal(isValidBusName("../etc"), false);
  assert.equal(isValidBusName("a/b"), false);
  assert.equal(isValidBusName("__proto__"), false);
  assert.equal(isValidBusName(""), false);
});

test("sortAuditEntries acota límites no finitos y ordena de forma estable", () => {
  const entries = Array.from({ length: 15 }, (_, i) => ({
    key: `e${i}`,
    value: { at: "2026-01-01T00:00:00Z" },
  }));
  assert.equal(sortAuditEntries(entries, Number.NaN).length, 10);
  assert.equal(sortAuditEntries(entries, Number.POSITIVE_INFINITY).length, 10);
  assert.equal(sortAuditEntries(entries, 0).length, 1);
  const sorted = sortAuditEntries(entries, 3).map((e) => e.key);
  assert.deepEqual(sorted, ["e0", "e1", "e2"]);
});
