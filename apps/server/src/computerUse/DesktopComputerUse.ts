import * as NodeNet from "node:net";
import * as NodeStream from "@effect/platform-node/NodeStream";
import {
  DesktopComputerUseCommand,
  DesktopComputerUseEvent,
  OrchestratorMcpFailure,
  type ComputerUseAction,
  type ComputerUseClick,
  type ComputerUseGrant,
  type ComputerUseObservation,
  type ComputerUseGrantRef,
} from "@t3tools/contracts";
import {
  Context,
  Deferred,
  Effect,
  Layer,
  Option,
  Schema,
  Semaphore,
  Stream,
  SubscriptionRef,
} from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Ndjson from "effect/encoding/Ndjson";

import * as ServerConfig from "../config.ts";
import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import { writeAllToFileDescriptor } from "../resourceTelemetry/DesktopTelemetryReceiver.ts";

const decodeEvent = Schema.decodeUnknownOption(DesktopComputerUseEvent);
const encodeCommand = Schema.encodeSync(Schema.fromJsonString(DesktopComputerUseCommand));
const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });
const unavailable = () =>
  failure("Computer Use requires a local window grant in T3 Code on a Mac.");

type Response = Exclude<DesktopComputerUseEvent, { type: "state" }>;

export class DesktopComputerUse extends Context.Service<
  DesktopComputerUse,
  {
    readonly available: boolean;
    readonly observe: (
      scope: McpThreadInvocationScope,
    ) => Effect.Effect<ComputerUseObservation, OrchestratorMcpFailure>;
    readonly click: (
      scope: McpThreadInvocationScope,
      target: ComputerUseClick,
    ) => Effect.Effect<ComputerUseAction, OrchestratorMcpFailure>;
    readonly stop: (ref: ComputerUseGrantRef) => Effect.Effect<void, OrchestratorMcpFailure>;
    readonly grants: Stream.Stream<ComputerUseGrant | null>;
  }
>()("t3/computerUse/DesktopComputerUse") {}

const make = Effect.gen(function* () {
  const { desktopComputerUseFd: input, desktopComputerUseControlFd: output } =
    yield* ServerConfig.ServerConfig;
  if (input === undefined || output === undefined) {
    return DesktopComputerUse.of({
      available: false,
      observe: Effect.fn("DesktopComputerUse.observe")(() => Effect.fail(unavailable())),
      click: Effect.fn("DesktopComputerUse.click")(() => Effect.fail(unavailable())),
      grants: Stream.make(null),
      stop: Effect.fn("DesktopComputerUse.stop")(() => Effect.void),
    });
  }

  const random = yield* SecureRandom.SecureRandom;
  const state = yield* SubscriptionRef.make<ComputerUseGrant | null>(null);
  const writeLock = yield* Semaphore.make(1);
  let pending:
    | {
        readonly requestId: string;
        readonly response: Deferred.Deferred<Response, OrchestratorMcpFailure>;
      }
    | undefined;
  let connected = true;
  const readable = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeNet.Socket({ fd: input, readable: true, writable: false })),
    (socket) => Effect.sync(() => socket.destroy()),
  );

  yield* NodeStream.fromReadable<Uint8Array, OrchestratorMcpFailure>({
    evaluate: () => readable,
    onError: () => unavailable(),
  }).pipe(
    Stream.pipeThroughChannel(Ndjson.decode({ ignoreEmptyLines: true })),
    Stream.runForEach((raw) =>
      Effect.suspend(() => {
        const event = Option.getOrUndefined(decodeEvent(raw));
        if (event === undefined) return Effect.void;
        if (event.type === "state") return SubscriptionRef.set(state, event.grant);
        return pending?.requestId === event.requestId
          ? Deferred.succeed(pending.response, event).pipe(Effect.asVoid)
          : Effect.void;
      }),
    ),
    Effect.ignore,
    Effect.ensuring(
      Effect.gen(function* () {
        connected = false;
        if (pending) yield* Deferred.fail(pending.response, unavailable());
        yield* SubscriptionRef.set(state, null);
      }),
    ),
    Effect.forkScoped,
  );

  const write = (command: DesktopComputerUseCommand) =>
    writeLock.withPermits(1)(
      writeAllToFileDescriptor(output, Buffer.from(`${encodeCommand(command)}\n`)).pipe(
        Effect.mapError(() => unavailable()),
      ),
    );

  const call = Effect.fnUntraced(function* (
    scope: McpThreadInvocationScope,
    target?: ComputerUseClick,
  ) {
    if (!connected || scope.client || scope.thread.subagent) return yield* unavailable();
    const grant = yield* SubscriptionRef.get(state);
    if (grant?.threadId !== scope.thread.threadId || grant.environmentId !== scope.environmentId) {
      return yield* unavailable();
    }
    const requestId = yield* random.uuidV4().pipe(Effect.mapError(() => unavailable()));
    if (pending) return yield* failure("A Computer Use request is already running.");
    const response = Deferred.makeUnsafe<Response, OrchestratorMcpFailure>();
    const args = {
      requestId,
      grantId: grant.grantId,
      environmentId: scope.environmentId,
      threadId: scope.thread.threadId,
      providerSessionId: scope.thread.providerSessionId,
    };
    pending = { requestId, response };
    return yield* write(
      target ? { type: "click", target, ...args } : { type: "observe", ...args },
    ).pipe(
      Effect.andThen(Deferred.await(response)),
      Effect.onInterrupt(() => write({ type: "cancel", requestId }).pipe(Effect.ignore)),
      Effect.timeout("25 seconds"),
      Effect.mapError((error) =>
        error._tag === "TimeoutError"
          ? failure("Computer Use timed out. Observe the window before retrying a click.")
          : error,
      ),
      Effect.ensuring(
        Effect.sync(() => {
          pending = undefined;
        }),
      ),
      Effect.filterOrFail(
        (result) => result.type !== "error",
        (result) => (result.type === "error" ? failure(result.message) : unavailable()),
      ),
    );
  });

  return DesktopComputerUse.of({
    available: true,
    observe: Effect.fn("DesktopComputerUse.observe")(function* (scope) {
      const event = yield* call(scope);
      return event.type === "observation" ? event.result : yield* unavailable();
    }),
    click: Effect.fn("DesktopComputerUse.click")(function* (scope, target) {
      const event = yield* call(scope, target);
      return event.type === "action" ? event.result : yield* unavailable();
    }),
    grants: SubscriptionRef.changes(state),
    stop: Effect.fn("DesktopComputerUse.stop")(function* (ref) {
      const grant = yield* SubscriptionRef.get(state);
      if (
        grant?.grantId !== ref.grantId ||
        grant.threadId !== ref.threadId ||
        grant.environmentId !== ref.environmentId
      )
        return;
      yield* write({ type: "stop", ...ref });
      yield* SubscriptionRef.changes(state).pipe(
        Stream.filter((current) => current?.grantId !== ref.grantId),
        Stream.runHead,
        Effect.timeout("5 seconds"),
        Effect.mapError(() => failure("The Mac did not confirm that Computer Use stopped.")),
      );
    }),
  });
});

export const layer = Layer.effect(DesktopComputerUse, make);
