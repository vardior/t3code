import {
  ComputerUseGrantRef,
  ComputerUseSelectionResult,
  ComputerUseWindowChoices,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { Effect, Option, Schema } from "effect";
import { msg } from "gt-i18n";

import { DesktopComputerUseHost } from "../../computerUse/DesktopComputerUseHost.ts";
import * as ElectronDialog from "../../electron/ElectronDialog.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { m } from "../../i18n/messages.ts";
import * as channels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";
import { readHostEnvironmentId } from "./localEnvironment.ts";

export const listComputerUseWindows = makeIpcMethod({
  channel: channels.LIST_COMPUTER_USE_WINDOWS_CHANNEL,
  payload: ScopedThreadRef,
  result: ComputerUseWindowChoices,
  handler: Effect.fn("desktop.ipc.computerUse.listWindows")(function* (ref) {
    if ((yield* readHostEnvironmentId()) !== ref.environmentId) return { status: "wrong-host" };
    const main = yield* (yield* ElectronWindow.ElectronWindow).main;
    if (Option.isNone(main) || !main.value.isFocused()) return { status: "cancelled" };
    const host = yield* Effect.serviceOption(DesktopComputerUseHost);
    return Option.isSome(host) ? yield* host.value.listWindows(ref) : { status: "unavailable" };
  }),
});

export const chooseComputerUseWindow = makeIpcMethod({
  channel: channels.CHOOSE_COMPUTER_USE_WINDOW_CHANNEL,
  payload: Schema.Struct({
    ref: ScopedThreadRef,
    handle: Schema.String,
    threadTitle: Schema.String,
  }),
  result: ComputerUseSelectionResult,
  handler: Effect.fn("desktop.ipc.computerUse.choose")(function* ({ ref, handle, threadTitle }) {
    if ((yield* readHostEnvironmentId()) !== ref.environmentId) return "wrong-host" as const;
    const host = yield* Effect.serviceOption(DesktopComputerUseHost);
    if (Option.isNone(host)) return "unavailable" as const;
    const main = yield* (yield* ElectronWindow.ElectronWindow).main;
    if (Option.isNone(main) || !main.value.isFocused()) return "cancelled" as const;
    const window = main.value;
    const dialogs = yield* ElectronDialog.ElectronDialog;
    return yield* host.value.choose(ref, handle, (target) =>
      Effect.gen(function* () {
        if (window.isDestroyed()) return false;
        const consent = yield* dialogs
          .showMessageBox(
            {
              type: "question",
              message: m(msg("Allow Computer Use in this window?")),
              detail: m(
                msg`The agent in ${{ thread: threadTitle.slice(0, 160) }} can see and click in ${{ window: (target.title ?? target.app_name).slice(0, 180) }} for 15 minutes. Screenshots are sent to the agent's provider. You can stop access in the thread.`,
              ),
              buttons: [m(msg("Cancel")), m(msg("Allow"))],
              defaultId: 0,
              cancelId: 0,
            },
            window,
          )
          .pipe(Effect.option);
        return Option.isSome(consent) && consent.value.response === 1 && !window.isDestroyed();
      }),
    );
  }),
});

export const stopComputerUse = makeIpcMethod({
  channel: channels.STOP_COMPUTER_USE_CHANNEL,
  payload: ComputerUseGrantRef,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.computerUse.stop")(function* (ref) {
    if ((yield* readHostEnvironmentId()) === ref.environmentId) {
      const host = yield* Effect.serviceOption(DesktopComputerUseHost);
      if (Option.isSome(host)) yield* host.value.stop(ref);
    }
  }),
});
