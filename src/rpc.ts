/** Contrato RPC del plugin: el TUI y clientes externos pueden preguntar al servidor. */
import { Rpc } from "@opencode/plugin/rpc";

const aliasSchema = {
  type: "object",
  properties: {
    alias: { type: "string" },
    sessionID: { type: "string" },
    role: { type: "string" },
    title: { type: "string" },
  },
  required: ["alias", "sessionID", "role"],
  additionalProperties: false,
};

const sessionSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    parentID: { type: "string" },
  },
  required: ["id", "title"],
  additionalProperties: false,
};

/** Error de validación devuelto con `context.error`: el cliente recibe type/message/data, no un rpc.internal genérico. */
const validationErrorSchema = {
  type: "object",
  properties: {
    code: { type: "string" },
  },
  required: ["code"],
  additionalProperties: false,
};

const busSummarySchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    active: { type: "boolean" },
    members: { type: "array", items: aliasSchema },
  },
  required: ["name", "active", "members"],
  additionalProperties: false,
};

const auditSchema = {
  type: "object",
  properties: {
    key: { type: "string" },
    at: { type: "string" },
    sessionID: { type: "string" },
    inboxID: { type: "string" },
    id: { type: "string" },
    from: { type: "string" },
    to: { type: "string" },
    type: { type: "string" },
    subject: { type: "string" },
    fromTitle: { type: "string" },
    toTitle: { type: "string" },
    metadataMissing: { type: "boolean" },
  },
  required: ["key", "at"],
  additionalProperties: false,
};

export const AgentBus = Rpc.define({
  id: "agentbus",
  methods: {
    overview: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
          directory: { type: "string" },
          currentBus: { type: "string" },
          delivery: { type: "string" },
          aliases: { type: "array", items: aliasSchema },
          buses: { type: "array", items: busSummarySchema },
          sessions: { type: "array", items: sessionSchema },
          counters: {
            type: "object",
            properties: {
              sent: { type: "number" },
              delivered: { type: "number" },
              reads: { type: "number" },
              pending: { type: "number" },
            },
            required: ["sent", "delivered", "reads", "pending"],
            additionalProperties: false,
          },
        },
        required: ["directory", "currentBus", "delivery", "aliases", "buses", "sessions", "counters"],
        additionalProperties: false,
      },
    },
    setAlias: {
      input: {
        type: "object",
        properties: {
          alias: { type: "string" },
          sessionID: { type: "string" },
          role: { type: "string" },
          bus: { type: "string" },
          force: { type: "boolean" },
        },
        required: ["alias", "sessionID", "role"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
      errors: {
        invalid_alias: validationErrorSchema,
        invalid_session: validationErrorSchema,
        invalid_role: validationErrorSchema,
        invalid_bus: validationErrorSchema,
        alias_conflict: validationErrorSchema,
      },
    },
    createBus: {
      input: {
        type: "object",
        properties: {
          bus: { type: "string" },
        },
        required: ["bus"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" }, created: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
      errors: {
        invalid_bus: validationErrorSchema,
      },
    },
    use: {
      input: {
        type: "object",
        properties: {
          bus: { type: "string" },
        },
        required: ["bus"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
      errors: {
        invalid_bus: validationErrorSchema,
        unknown_bus: validationErrorSchema,
      },
    },
    disconnect: {
      input: {
        type: "object",
        properties: {
          bus: { type: "string" },
          alias: { type: "string" },
        },
        required: ["alias"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
      errors: {
        invalid_alias: validationErrorSchema,
        invalid_bus: validationErrorSchema,
      },
    },
    audit: {
      input: {
        type: "object",
        properties: {
          limit: { type: "number" },
          alias: { type: "string" },
          type: { type: "string" },
          sessionID: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { entries: { type: "array", items: auditSchema } },
        required: ["entries"],
        additionalProperties: false,
      },
    },
    message: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          id: { type: "string" },
        },
        required: ["sessionID", "id"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
      errors: {
        invalid_session: validationErrorSchema,
        invalid_id: validationErrorSchema,
        not_found: validationErrorSchema,
      },
    },
    report: {
      input: {
        type: "object",
        properties: {
          format: { type: "string", enum: ["md", "json"] },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
    },
  },
  events: {
    changed: {
      schema: {
        type: "object",
        properties: { kind: { type: "string" } },
        required: ["kind"],
        additionalProperties: false,
      },
    },
  },
});
