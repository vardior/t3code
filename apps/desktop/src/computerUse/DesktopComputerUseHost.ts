import {
  DesktopComputerUseCommand,
  DesktopComputerUseEvent,
  type ComputerUseGrant,
  type ComputerUseGrantRef,
  type ComputerUseSelectionResult,
  type ComputerUseWindowChoices,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  Layer,
  Option,
  PubSub,
  Schema,
  Scope,
  Stream,
} from "effect";

import * as SecureRandom from "effect/crypto/SecureRandom";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ComputerUseSupervision from "./ComputerUseSupervision.ts";
import * as CuaDriver from "./CuaDriver.ts";

const grantDurationMs = 15 * 60_000;
const observationDurationMs = 30_000;
const decodeCommand = Schema.decodeUnknownOption(Schema.fromJsonString(DesktopComputerUseCommand));
const encodeEvent = Schema.encodeSync(Schema.fromJsonString(DesktopComputerUseEvent));

type ConfirmWindow = (selected: CuaDriver.DriverWindow) => Effect.Effect<boolean>;

type Observation = {
  readonly id: string;
  readonly expiresAt: number;
  readonly handles: ReadonlyMap<string, string>;
  readonly bounds: CuaDriver.DriverWindow["bounds"];
  readonly width: number;
  readonly height: number;
};

type Grant = {
  readonly driver: CuaDriver.Driver;
  readonly window: CuaDriver.DriverWindow;
  readonly scope: Scope.Closeable;
  readonly ref: ComputerUseGrantRef;
  readonly expiresAt: number;
  providerSessionId?: string;
  observation?: Observation | undefined;
};

type Operation = {
  readonly id: string;
  readonly grant: Grant;
  readonly cancel: Deferred.Deferred<void>;
  readonly activity: ComputerUseGrant["activity"];
};

const label = (text: string, limit: number) =>
  text
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .trim()
    .slice(0, limit);
const sameThread = (a: ScopedThreadRef, b: ScopedThreadRef) =>
  a.threadId === b.threadId && a.environmentId === b.environmentId;
const sameBounds = (a: Observation["bounds"], b: Observation["bounds"]) =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

export class DesktopComputerUseHost extends Context.Service<
  DesktopComputerUseHost,
  {
    readonly listWindows: (ref: ScopedThreadRef) => Effect.Effect<ComputerUseWindowChoices>;
    readonly choose: (
      ref: ScopedThreadRef,
      handle: string,
      confirmWindow: ConfirmWindow,
    ) => Effect.Effect<ComputerUseSelectionResult>;
    readonly stop: (ref: ComputerUseGrantRef) => Effect.Effect<void>;
    readonly disconnect: Effect.Effect<void>;
    readonly handleCommand: (line: string) => Effect.Effect<void>;
    readonly events: Stream.Stream<Uint8Array>;
  }
>()("@t3tools/desktop/computerUse/DesktopComputerUseHost") {}

export const make = Effect.fn("DesktopComputerUseHost.make")(function* (
  environment: Pick<DesktopEnvironment.DesktopEnvironment["Service"], "platform" | "homeDirectory">,
  openDriver: typeof CuaDriver.open,
  supervise: (stop: Effect.Effect<void>) => Effect.Effect<void, "unavailable", Scope.Scope>,
) {
  const scope = yield* Scope.Scope;
  const driverContext = Context.omit(Scope.Scope)(
    yield* Effect.context<Effect.Services<ReturnType<typeof CuaDriver.open>>>(),
  );
  const events = yield* PubSub.unbounded<DesktopComputerUseEvent>();
  const random = yield* SecureRandom.SecureRandom;
  let grant: Grant | undefined;
  let operation: Operation | undefined;
  let choosing:
    | { readonly ref: ScopedThreadRef; readonly cancel: Deferred.Deferred<void> }
    | undefined;

  let listing = 0;
  let windowChoices:
    | {
        readonly ref: ScopedThreadRef;
        readonly expiresAt: number;
        readonly targets: ReadonlyMap<string, CuaDriver.DriverWindow>;
      }
    | undefined;

  const publishState = Effect.suspend(() =>
    PubSub.publish(events, {
      type: "state",
      grant: grant
        ? {
            ...grant.ref,
            app: label(grant.window.app_name, 128),
            title: label(grant.window.title ?? "", 240),
            expiresAt: grant.expiresAt,
            activity: operation?.grant === grant ? operation.activity : "ready",
          }
        : null,
    }),
  );

  const revoke = Effect.fn("DesktopComputerUseHost.revoke")(function* (current: Grant) {
    if (grant !== current) return;
    grant = undefined;
    if (operation?.grant === current) yield* Deferred.succeed(operation.cancel, undefined);
    yield* publishState;
    yield* Scope.close(current.scope, Exit.void).pipe(Effect.forkIn(scope));
  });

  const stop = Effect.fn("DesktopComputerUseHost.stop")(function* (ref: ComputerUseGrantRef) {
    if (grant?.ref.grantId === ref.grantId && sameThread(grant.ref, ref)) yield* revoke(grant);
  });

  const disconnect = Effect.gen(function* () {
    listing += 1;
    windowChoices = undefined;
    if (choosing) yield* Deferred.succeed(choosing.cancel, undefined);
    if (grant) yield* revoke(grant);
  });

  const listWindows = Effect.fn("DesktopComputerUseHost.listWindows")(function* (
    ref: ScopedThreadRef,
  ) {
    if (environment.platform !== "darwin") return { status: "unavailable" as const };
    if (choosing || grant) return { status: "busy" as const };
    const generation = ++listing;
    windowChoices = undefined;
    return yield* Effect.gen(function* () {
      const driver = yield* openDriver(environment.homeDirectory);
      if (!(yield* driver.permissions)) return { status: "permissions" as const };
      const windows = (yield* driver
        .windows()
        .pipe(Effect.mapError(() => "unavailable" as const))).filter(
        (window) =>
          window.pid > 0 &&
          window.pid !== process.pid &&
          window.window_id > 0 &&
          !!window.title?.trim(),
      );
      if (windows.length === 0) return { status: "no-windows" as const };
      const prefix = yield* random.uuidV4().pipe(Effect.mapError(() => "unavailable" as const));
      const uniqueLabels = new Map<string, CuaDriver.DriverWindow | null>();
      for (const window of windows) {
        const key = `${label(window.app_name, 128)}\u0000${label(window.title ?? "", 240)}`;
        uniqueLabels.set(key, uniqueLabels.has(key) ? null : window);
      }
      const targets = new Map(
        Array.from(uniqueLabels.values())
          .filter((window) => window !== null)
          .slice(0, 200)
          .map((window, index) => [`${prefix}:${index}`, window]),
      );
      const expiresAt = (yield* Clock.currentTimeMillis) + 60_000;
      if (generation !== listing || choosing || grant) return { status: "cancelled" as const };
      if (targets.size === 0) return { status: "no-windows" as const };
      windowChoices = { ref, targets, expiresAt };
      return {
        status: "ready" as const,
        windows: Array.from(targets, ([handle, window]) => ({
          handle,
          app: label(window.app_name, 128),
          title: label(window.title ?? "", 240),
        })),
      };
    }).pipe(
      Effect.provideContext(driverContext),
      Effect.scoped,
      Effect.catch((status) => Effect.succeed({ status })),
    );
  });

  const choose = Effect.fn("DesktopComputerUseHost.choose")(function* (
    ref: ScopedThreadRef,
    handle: string,
    confirmWindow: ConfirmWindow,
  ) {
    if (environment.platform !== "darwin") return "unavailable" as const;
    if (choosing || grant) return "busy" as const;
    const now = yield* Clock.currentTimeMillis;
    if (choosing || grant) return "busy" as const;
    const choices = windowChoices;
    const selected =
      choices && sameThread(choices.ref, ref) && choices.expiresAt > now
        ? choices.targets.get(handle)
        : undefined;
    if (!selected) return "no-windows" as const;
    windowChoices = undefined;
    listing += 1;
    const selection = { ref, cancel: Deferred.makeUnsafe<void>() };
    choosing = selection;
    const driverScope = yield* Scope.fork(scope);
    let admitted = false;
    const pick = Effect.gen(function* () {
      const driver = yield* openDriver(environment.homeDirectory).pipe(
        Scope.provide(driverScope),
        Effect.provideContext(driverContext),
      );
      if (!(yield* driver.permissions)) return "permissions" as const;
      if (!(yield* confirmWindow(selected)) || (yield* Deferred.isDone(selection.cancel))) {
        return "cancelled" as const;
      }
      const candidates = yield* driver
        .windows(selected.pid)
        .pipe(Effect.mapError(() => "no-windows" as const));
      if (
        !candidates.some(
          (window) => window.window_id === selected.window_id && window.title === selected.title,
        )
      ) {
        return "no-windows" as const;
      }
      yield* supervise(disconnect).pipe(Scope.provide(driverScope));
      const grantId = yield* random.uuidV4().pipe(Effect.mapError(() => "unavailable" as const));
      const now = yield* Clock.currentTimeMillis;
      if (yield* Deferred.isDone(selection.cancel)) return "cancelled" as const;
      const current = {
        driver,
        window: selected,
        scope: driverScope,
        ref: { ...ref, grantId },
        expiresAt: now + grantDurationMs,
      };
      admitted = true;
      grant = current;
      yield* publishState;
      yield* Effect.delay(revoke(current), grantDurationMs).pipe(Effect.forkIn(driverScope));
      return "started" as const;
    });
    return yield* Effect.raceFirst(
      pick.pipe(Effect.catch(Effect.succeed)),
      Deferred.await(selection.cancel).pipe(Effect.as("cancelled" as const)),
    ).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          choosing = undefined;
          return admitted ? Effect.void : Scope.close(driverScope, Exit.void);
        }),
      ),
    );
  });

  const perform = Effect.fnUntraced(function* (
    request: Extract<DesktopComputerUseCommand, { type: "observe" | "click" }>,
    current: Grant,
  ): Effect.fn.Return<
    Extract<DesktopComputerUseEvent, { type: "observation" | "action" }>,
    string
  > {
    const { driver, window } = current;
    const observation = current.observation;
    current.observation = undefined;
    const permissions = yield* Effect.result(driver.permissions);
    if (permissions._tag === "Failure" || !permissions.success) {
      yield* revoke(current);
      return yield* Effect.fail(
        permissions._tag === "Failure"
          ? "The Cua Driver connection ended. Check driver setup on the host Mac."
          : "Cua Driver needs Accessibility and Screen Recording access on the host Mac.",
      );
    }
    const matches = (yield* driver.windows(window.pid)).filter(
      (target) => target.pid === window.pid && target.window_id === window.window_id,
    );
    const targetWindow = matches.length === 1 ? matches[0] : undefined;
    if (!targetWindow) {
      yield* revoke(current);
      return yield* Effect.fail("The approved window is no longer available.");
    }
    if (grant !== current || (yield* Clock.currentTimeMillis) >= current.expiresAt) {
      return yield* Effect.fail("Computer Use access ended.");
    }
    if (request.type === "observe") {
      const result = yield* driver.observe(targetWindow);
      const observationId = yield* random
        .uuidV4()
        .pipe(Effect.mapError(() => "Could not create an observation handle."));
      const handles = new Map<string, string>();
      const accessibility = result.degraded_reason ? "unavailable" : "available";
      const elements = (accessibility === "available" ? result.elements : []).map(
        (element, index) => {
          const token = element.element_token;
          const handle =
            token && element.enabled !== false && element.actions?.includes("AXPress")
              ? `${observationId}:${index}`
              : undefined;
          if (handle && token) handles.set(handle, token);
          return {
            role: label(element.role, 80),
            ...(element.label === undefined ? {} : { label: label(element.label, 300) }),
            ...(typeof element.value === "string"
              ? { value: label(element.value, 500) }
              : typeof element.value === "boolean" || typeof element.value === "number"
                ? { value: element.value }
                : {}),
            ...(element.enabled === undefined ? {} : { enabled: element.enabled }),
            ...(element.actions === undefined ? {} : { actions: element.actions.slice(0, 12) }),
            ...(element.frame && result.window_bounds.width > 0 && result.window_bounds.height > 0
              ? {
                  bounds: {
                    x: Math.round(
                      ((element.frame.x - result.window_bounds.x) * result.screenshot.width) /
                        result.window_bounds.width,
                    ),
                    y: Math.round(
                      ((element.frame.y - result.window_bounds.y) * result.screenshot.height) /
                        result.window_bounds.height,
                    ),
                    width: Math.round(
                      (element.frame.w * result.screenshot.width) / result.window_bounds.width,
                    ),
                    height: Math.round(
                      (element.frame.h * result.screenshot.height) / result.window_bounds.height,
                    ),
                  },
                }
              : {}),
            ...(handle === undefined ? {} : { handle }),
          };
        },
      );
      current.observation = {
        id: observationId,
        handles,
        expiresAt: (yield* Clock.currentTimeMillis) + observationDurationMs,
        bounds: result.window_bounds,
        width: result.screenshot.width,
        height: result.screenshot.height,
      };
      return {
        type: "observation" as const,
        requestId: request.requestId,
        result: {
          observationId,
          app: label(targetWindow.app_name, 128),
          title: label(targetWindow.title ?? "", 240),
          accessibility,
          tree: accessibility === "available" ? result.tree_markdown.slice(0, 24_000) : "",
          truncated: result.elements_complete === false || result.tree_markdown.length > 24_000,
          elements,
          screenshot: result.screenshot,
        },
      };
    }
    const { observationId, handle, x, y } = request.target;
    if (
      !observation ||
      observation.id !== observationId ||
      observation.expiresAt <= (yield* Clock.currentTimeMillis) ||
      !sameBounds(observation.bounds, targetWindow.bounds)
    ) {
      return yield* Effect.fail("The observation is stale. Observe the approved window again.");
    }
    const token = handle === undefined ? undefined : observation.handles.get(handle);
    const coordinates =
      handle === undefined &&
      x !== undefined &&
      y !== undefined &&
      x >= 0 &&
      y >= 0 &&
      x < observation.width &&
      y < observation.height;
    const target =
      token !== undefined && x === undefined && y === undefined
        ? { element_token: token }
        : coordinates
          ? { x, y }
          : undefined;
    if (!target) {
      return yield* Effect.fail(
        "Use one current element handle or a point inside the current screenshot.",
      );
    }
    const action = yield* driver.click(targetWindow, target);
    const route = action.route ?? action.path;
    if (!route || action.effect === "refused") {
      return yield* Effect.fail(
        "The driver could not confirm dispatch. Observe the window before retrying.",
      );
    }
    const effect =
      action.effect === "confirmed" || action.effect === "suspected_noop"
        ? action.effect
        : "unverifiable";
    return {
      type: "action" as const,
      requestId: request.requestId,
      result: {
        target: handle === undefined ? ("window-coordinates" as const) : ("element" as const),
        route: label(route, 80),
        delivery: "background" as const,
        effect,
        next: "Observe the window again to verify the effect.",
      },
    };
  });

  const handleCommand = Effect.fn("DesktopComputerUseHost.handleCommand")(function* (line: string) {
    if (line.length > 4096) return;
    const decoded = decodeCommand(line);
    if (Option.isNone(decoded)) return;
    const request = decoded.value;
    if (request.type === "stop") return yield* stop(request);
    if (request.type === "cancel") {
      if (operation?.id === request.requestId) yield* Deferred.succeed(operation.cancel, undefined);
      return;
    }
    const fail = (message: string) =>
      PubSub.publish(events, { type: "error", requestId: request.requestId, message });
    const current = grant;
    if (
      !current ||
      !sameThread(current.ref, request) ||
      current.ref.grantId !== request.grantId ||
      (current.providerSessionId !== undefined &&
        current.providerSessionId !== request.providerSessionId)
    ) {
      yield* fail("Choose a window for this thread in T3 Code on the host Mac.");
      return;
    }
    if (operation) {
      yield* fail("A Computer Use request is already running.");
      return;
    }
    current.providerSessionId = request.providerSessionId;
    const call: Operation = {
      id: request.requestId,
      grant: current,
      cancel: Deferred.makeUnsafe<void>(),
      activity: request.type === "observe" ? "observing" : "clicking",
    };
    operation = call;
    yield* Effect.gen(function* () {
      yield* publishState;
      const result = yield* Effect.raceFirst(
        perform(request, current),
        Deferred.await(call.cancel).pipe(
          Effect.andThen(
            Effect.fail("Computer Use stopped. A dispatched click may already have run."),
          ),
        ),
      ).pipe(Effect.result);
      operation = undefined;
      yield* publishState;
      if (grant !== current) {
        yield* fail("Computer Use access ended. A dispatched click may already have run.");
      } else if (result._tag === "Failure") {
        yield* fail(result.failure);
      } else {
        yield* PubSub.publish(events, result.success);
      }
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          if (operation !== call) return Effect.void;
          operation = undefined;
          return publishState;
        }),
      ),
      Effect.forkIn(scope),
    );
  });

  return DesktopComputerUseHost.of({
    listWindows,
    choose,
    stop,
    disconnect,
    handleCommand,
    events: Stream.fromPubSub(events).pipe(
      Stream.map((event) => `${encodeEvent(event)}\n`),
      Stream.encodeText,
    ),
  });
});

export const layer = Layer.effect(
  DesktopComputerUseHost,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
    return yield* make(environment, CuaDriver.open, (stop) =>
      ComputerUseSupervision.supervise(stop).pipe(
        Effect.provideService(ElectronPowerMonitor.ElectronPowerMonitor, powerMonitor),
        Effect.asVoid,
      ),
    );
  }),
);
