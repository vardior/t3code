import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DesktopComputerUseCommand,
  DesktopComputerUseEvent,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { Deferred, Effect, Layer, Queue, Schema, Stream } from "effect";

import type { Driver, DriverWindow } from "./CuaDriver.ts";
import * as DesktopComputerUseHost from "./DesktopComputerUseHost.ts";

const encodeCommand = Schema.encodeSync(Schema.fromJsonString(DesktopComputerUseCommand));
const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(DesktopComputerUseEvent));
const bounds = { x: 0, y: 0, width: 200, height: 100 };
const window: DriverWindow = {
  pid: 9876,
  window_id: 42,
  app_name: "Fixture",
  title: "Fixture",
  bounds,
};
const ref = { environmentId: EnvironmentId.make("test-mac"), threadId: ThreadId.make("consented") };
const environment = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer);

describe("DesktopComputerUseHost", () => {
  it.effect(
    "admits only the consenting thread and current observation, and drops an in-flight capture on stop",
    () =>
      Effect.gen(function* () {
        const captureStarted = yield* Deferred.make<void>();
        let holdCapture = false;
        const driver = {
          permissions: Effect.succeed(true),
          windows: () => Effect.succeed([window]),
          observe: () =>
            Effect.suspend(() =>
              holdCapture
                ? Deferred.succeed(captureStarted, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.succeed({
                    pid: window.pid,
                    window_id: window.window_id,
                    window_bounds: bounds,
                    screenshot_frame_valid: true as const,
                    screenshot_width: 200,
                    screenshot_height: 100,
                    screenshot: {
                      data: "fixture",
                      mimeType: "image/png" as const,
                      width: 200,
                      height: 100,
                    },
                    tree_markdown: "Show details",
                    elements: [
                      {
                        role: "AXButton",
                        label: "Show details",
                        actions: ["AXPress"],
                        element_token: "driver-only",
                      },
                    ],
                  }),
            ),
          click: () => Effect.die("Invalid clicks must never reach the driver"),
        } satisfies Driver;
        const host = yield* DesktopComputerUseHost.make(
          { platform: "darwin", homeDirectory: "/fixture" },
          () => Effect.succeed(driver),
          () => Effect.void,
        );
        const startedGrant =
          yield* Deferred.make<
            NonNullable<Extract<DesktopComputerUseEvent, { type: "state" }>["grant"]>
          >();
        const responses =
          yield* Queue.unbounded<Exclude<DesktopComputerUseEvent, { type: "state" }>>();
        yield* host.events.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.map((line) => decodeEvent(line)),
          Stream.runForEach((event) =>
            event.type === "state"
              ? event.grant
                ? Deferred.succeed(startedGrant, event.grant).pipe(Effect.asVoid)
                : Effect.void
              : Queue.offer(responses, event).pipe(Effect.asVoid),
          ),
          Effect.forkScoped({ startImmediately: true }),
        );

        const send = (command: DesktopComputerUseCommand) =>
          host.handleCommand(encodeCommand(command));
        const choices = yield* host.listWindows(ref);
        expect(choices.status).toBe("ready");
        if (choices.status !== "ready" || !choices.windows[0])
          return yield* Effect.die("Missing fixture");
        const handle = choices.windows[0].handle;
        expect(
          yield* host.choose({ ...ref, threadId: ThreadId.make("other") }, handle, () =>
            Effect.succeed(true),
          ),
        ).toBe("no-windows");
        expect(yield* host.choose(ref, handle, () => Effect.succeed(true))).toBe("started");
        const { grantId } = yield* Deferred.await(startedGrant);
        const caller = { ...ref, grantId, providerSessionId: "provider-session" };
        yield* host.stop({ ...ref, grantId: "stale-grant" });

        yield* send({
          type: "observe",
          requestId: "other",
          ...caller,
          threadId: ThreadId.make("other"),
        });
        expect(yield* Queue.take(responses)).toMatchObject({ type: "error", requestId: "other" });

        yield* send({ type: "observe", requestId: "first", ...caller });
        const first = yield* Queue.take(responses);
        expect(first.type).toBe("observation");
        if (first.type !== "observation") return yield* Effect.die("Missing observation");
        const oldHandle = first.result.elements[0]?.handle;
        if (oldHandle === undefined) return yield* Effect.die("Missing element handle");
        expect(oldHandle).not.toBe("driver-only");

        yield* send({ type: "observe", requestId: "second", ...caller });
        expect(yield* Queue.take(responses)).toMatchObject({
          type: "observation",
          requestId: "second",
        });
        yield* send({
          type: "click",
          requestId: "stale",
          ...caller,
          target: { observationId: first.result.observationId, handle: oldHandle },
        });
        expect(yield* Queue.take(responses)).toMatchObject({
          type: "error",
          requestId: "stale",
          message: expect.stringContaining("stale"),
        });

        holdCapture = true;
        yield* send({ type: "observe", requestId: "held", ...caller });
        yield* Deferred.await(captureStarted);
        yield* host.stop({ ...ref, grantId });
        expect(yield* Queue.take(responses)).toMatchObject({ type: "error", requestId: "held" });
        yield* send({ type: "observe", requestId: "after-stop", ...caller });
        expect(yield* Queue.take(responses)).toMatchObject({
          type: "error",
          requestId: "after-stop",
        });
      }).pipe(Effect.provide(environment)),
  );
});
