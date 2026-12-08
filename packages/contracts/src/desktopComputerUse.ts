import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId } from "./baseSchemas.ts";

export const ComputerUseElement = Schema.Struct({
  role: Schema.String,
  label: Schema.optionalKey(Schema.String),
  value: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
  enabled: Schema.optionalKey(Schema.Boolean),
  actions: Schema.optionalKey(Schema.Array(Schema.String)),
  bounds: Schema.optionalKey(
    Schema.Struct({
      x: Schema.Finite,
      y: Schema.Finite,
      width: Schema.Finite,
      height: Schema.Finite,
    }),
  ),
  handle: Schema.optionalKey(Schema.String),
});

export const ComputerUseObservation = Schema.Struct({
  observationId: Schema.String,
  app: Schema.String,
  title: Schema.String,
  accessibility: Schema.Literals(["available", "unavailable"]),
  tree: Schema.String,
  truncated: Schema.Boolean,
  elements: Schema.Array(ComputerUseElement),
  screenshot: Schema.Struct({
    data: Schema.String,
    mimeType: Schema.Literal("image/png"),
    width: Schema.Number,
    height: Schema.Number,
  }),
});
export type ComputerUseObservation = typeof ComputerUseObservation.Type;

export const ComputerUseClick = Schema.Struct({
  observationId: Schema.String,
  handle: Schema.optionalKey(Schema.String),
  x: Schema.optionalKey(Schema.Finite),
  y: Schema.optionalKey(Schema.Finite),
});
export type ComputerUseClick = typeof ComputerUseClick.Type;

export const ComputerUseAction = Schema.Struct({
  target: Schema.Literals(["element", "window-coordinates"]),
  route: Schema.String,
  delivery: Schema.Literal("background"),
  effect: Schema.Literals(["confirmed", "unverifiable", "suspected_noop"]),
  next: Schema.String,
});
export type ComputerUseAction = typeof ComputerUseAction.Type;

export const ComputerUseGrantRef = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  grantId: Schema.String,
});
export type ComputerUseGrantRef = typeof ComputerUseGrantRef.Type;

export const ComputerUseGrant = Schema.Struct({
  ...ComputerUseGrantRef.fields,
  app: Schema.String,
  title: Schema.String,
  expiresAt: Schema.Number,
  activity: Schema.Literals(["ready", "observing", "clicking"]),
});
export type ComputerUseGrant = typeof ComputerUseGrant.Type;

const computerUseWindowErrors = [
  "cancelled",
  "unavailable",
  "driver-missing",
  "driver-offline",
  "driver-incompatible",
  "permissions",
  "no-windows",
  "busy",
  "wrong-host",
] as const;

export const ComputerUseSelectionResult = Schema.Literals(["started", ...computerUseWindowErrors]);
export type ComputerUseSelectionResult = typeof ComputerUseSelectionResult.Type;

export const ComputerUseWindowChoice = Schema.Struct({
  handle: Schema.String,
  app: Schema.String,
  title: Schema.String,
});
export type ComputerUseWindowChoice = typeof ComputerUseWindowChoice.Type;

export const ComputerUseWindowChoices = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ready"),
    windows: Schema.Array(ComputerUseWindowChoice),
  }),
  Schema.Struct({
    status: Schema.Literals(computerUseWindowErrors),
  }),
]);
export type ComputerUseWindowChoices = typeof ComputerUseWindowChoices.Type;

const ComputerUseAgentRequest = {
  requestId: Schema.String,
  ...ComputerUseGrantRef.fields,
  providerSessionId: Schema.String,
};

export const DesktopComputerUseCommand = Schema.Union([
  Schema.Struct({ type: Schema.Literal("observe"), ...ComputerUseAgentRequest }),
  Schema.Struct({
    type: Schema.Literal("click"),
    ...ComputerUseAgentRequest,
    target: ComputerUseClick,
  }),
  Schema.Struct({ type: Schema.Literal("cancel"), requestId: Schema.String }),
  Schema.Struct({ type: Schema.Literal("stop"), ...ComputerUseGrantRef.fields }),
]);
export type DesktopComputerUseCommand = typeof DesktopComputerUseCommand.Type;

export const DesktopComputerUseEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("state"), grant: Schema.NullOr(ComputerUseGrant) }),
  Schema.Struct({
    type: Schema.Literal("observation"),
    requestId: Schema.String,
    result: ComputerUseObservation,
  }),
  Schema.Struct({
    type: Schema.Literal("action"),
    requestId: Schema.String,
    result: ComputerUseAction,
  }),
  Schema.Struct({
    type: Schema.Literal("error"),
    requestId: Schema.String,
    message: Schema.String,
  }),
]);
export type DesktopComputerUseEvent = typeof DesktopComputerUseEvent.Type;
