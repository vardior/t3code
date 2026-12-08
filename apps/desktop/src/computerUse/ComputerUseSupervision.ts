import * as Electron from "electron";
import { Effect } from "effect";
import { msg } from "gt-i18n";

import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import { m } from "../i18n/messages.ts";

export const supervise = Effect.fn("ComputerUseSupervision.supervise")(function* (
  stop: Effect.Effect<void>,
) {
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const runFork = Effect.runForkWith(yield* Effect.context());
  const stopSession = () => {
    runFork(stop);
  };
  const tray = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const icon = Electron.nativeImage.createFromNamedImage("display", { pointSize: 16 });
        icon.setTemplateImage(true);
        return new Electron.Tray(icon);
      },
      catch: () => "unavailable" as const,
    }),
    (tray) => Effect.sync(() => tray.destroy()),
  );
  yield* Effect.try({
    try: () => {
      const title = m(msg("Computer Use"));
      tray.setTitle(title);
      tray.setToolTip(title);
      tray.setContextMenu(
        Electron.Menu.buildFromTemplate([
          { label: m(msg("Stop Computer Use")), click: stopSession },
        ]),
      );
    },
    catch: () => "unavailable" as const,
  });
  yield* powerMonitor.onSimpleEvent("lock-screen", stopSession);
  yield* powerMonitor.onSimpleEvent("suspend", stopSession);
  yield* Effect.acquireRelease(
    Effect.sync(() => Electron.app.on("before-quit", stopSession)),
    () => Effect.sync(() => Electron.app.removeListener("before-quit", stopSession)),
  );
});
