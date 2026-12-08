import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import {
  type ComputerUseSelectionResult,
  type ComputerUseWindowChoice,
  type EnvironmentId,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { MonitorDotIcon } from "lucide-react";
import { useState } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { hostEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { toastManager } from "../ui/toast";

const driverSetupGuide = "https://cua.ai/docs/cua-driver/guides/operate";

type DriverSetupStatus = Extract<
  ComputerUseSelectionResult,
  "driver-missing" | "driver-offline" | "driver-incompatible" | "permissions"
>;

const grants = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "computerUse.grant",
  tag: WS_METHODS.subscribeComputerUse,
});

const stop = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "computerUse.stop",
  tag: WS_METHODS.stopComputerUse,
});

export function ComputerUseControl({
  environmentId,
  threadId,
  title,
  linkedThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly linkedThread: boolean;
}) {
  const gt = useGT();
  const [choosing, setChoosing] = useState(false);
  const [windows, setWindows] = useState<readonly ComputerUseWindowChoice[] | null>(null);
  const [setupStatus, setSetupStatus] = useState<DriverSetupStatus | null>(null);
  const hostId = useAtomValue(hostEnvironmentIdAtom);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const { data: grant } = useEnvironmentQuery(
    config?.computerUseHost ? grants({ environmentId, input: { threadId } }) : null,
  );
  const stopRemotely = useOrchestrationCommand(stop);
  const bridge = window.desktopBridge;
  const ref = scopeThreadRef(environmentId, threadId);
  const choose = bridge?.chooseComputerUseWindow;
  const list = bridge?.listComputerUseWindows;
  const hostOwnsThread = hostId === environmentId;

  if (grant) {
    const activity =
      grant.activity === "observing"
        ? gt`Observing window`
        : grant.activity === "clicking"
          ? gt`Clicking window`
          : gt`Window access on`;
    return (
      <div
        aria-live="polite"
        className="[-webkit-app-region:no-drag] flex min-w-0 shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
      >
        <MonitorDotIcon className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />
        <span className="sr-only">{activity}</span>
        <span className="hidden max-w-44 truncate sm:inline" aria-hidden="true">
          {grant.activity === "ready" ? grant.title || grant.app : activity}
        </span>
        <SharedTooltipTrigger
          label={grant.title || grant.app}
          render={
            <Button
              type="button"
              variant="destructive"
              size="xs"
              onClick={() => {
                if (hostOwnsThread && bridge?.stopComputerUse) {
                  void bridge.stopComputerUse({ ...ref, grantId: grant.grantId }).catch(() => {
                    toastManager.add({ type: "error", title: gt`Could not stop Computer Use` });
                  });
                  return;
                }
                void stopRemotely({
                  environmentId,
                  input: { threadId, grantId: grant.grantId },
                }).catch(() => {});
              }}
            />
          }
        >
          {gt`Stop Computer Use`}
        </SharedTooltipTrigger>
      </div>
    );
  }

  if (!choose || !list || !hostOwnsThread || !config?.computerUseHost || linkedThread) return null;

  const showError = (result: ComputerUseSelectionResult) => {
    if (
      result === "driver-missing" ||
      result === "driver-offline" ||
      result === "driver-incompatible" ||
      result === "permissions"
    ) {
      setSetupStatus(result);
      return;
    }
    if (result === "started" || result === "cancelled") return;
    const description =
      result === "busy"
        ? gt`Stop the existing Computer Use session first.`
        : result === "no-windows"
          ? gt`Open the window you want the agent to use and refresh the picker.`
          : result === "wrong-host"
            ? gt`Open this thread in T3 Code on the Mac that hosts it.`
            : undefined;
    toastManager.add({
      type: "error",
      title: gt`Could not start Computer Use`,
      ...(description === undefined ? {} : { description }),
    });
  };

  const loadWindows = () => {
    setChoosing(true);
    void list(ref)
      .then((result) => {
        if (result.status === "ready") {
          setSetupStatus(null);
          setWindows(result.windows);
        } else {
          showError(result.status);
        }
      })
      .catch(() => showError("unavailable"))
      .finally(() => setChoosing(false));
  };

  const setupDescription =
    setupStatus === "driver-missing"
      ? gt`Install CuaDriver.app in Applications and run cua-driver permissions grant on this Mac.`
      : setupStatus === "driver-incompatible"
        ? gt`Update the standalone Cua Driver on this Mac and check again.`
        : gt`Run cua-driver permissions grant on this Mac and allow Accessibility and Screen Recording for CuaDriver.`;

  const selectWindow = (handle: string) => {
    setWindows(null);
    setChoosing(true);
    void choose({ ref, handle, threadTitle: title })
      .then(showError)
      .catch(() => showError("unavailable"))
      .finally(() => setChoosing(false));
  };

  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="[-webkit-app-region:no-drag] shrink-0"
        disabled={choosing}
        onClick={loadWindows}
      >
        <MonitorDotIcon aria-hidden="true" />
        {gt`Computer Use`}
      </Button>
      <Dialog
        open={windows !== null || setupStatus !== null}
        onOpenChange={(open) => {
          if (!open) {
            setSetupStatus(null);
            setWindows(null);
          }
        }}
      >
        <DialogPopup>
          {setupStatus !== null ? (
            <>
              <DialogHeader>
                <DialogTitle>{gt`Set up Computer Use`}</DialogTitle>
                <DialogDescription>{setupDescription}</DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button
                  variant="outline"
                  onClick={() => {
                    void bridge.openExternal(driverSetupGuide);
                  }}
                >
                  {gt`Cua Driver setup guide`}
                </Button>
                <Button disabled={choosing} onClick={loadWindows}>{gt`Check again`}</Button>
              </DialogFooter>
            </>
          ) : (
            <>
              <DialogHeader>
                <DialogTitle>{gt`Choose a window`}</DialogTitle>
                <DialogDescription>{gt`Select the Mac window this thread can see and click.`}</DialogDescription>
              </DialogHeader>
              <div className="flex max-h-80 flex-col gap-1 overflow-y-auto p-2">
                {windows?.map((window) => (
                  <Button
                    key={window.handle}
                    type="button"
                    variant="ghost"
                    className="w-full justify-start"
                    onClick={() => selectWindow(window.handle)}
                  >
                    <span className="truncate" dir="auto">
                      {window.title}
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground" dir="auto">
                      {window.app}
                    </span>
                  </Button>
                ))}
              </div>
            </>
          )}
        </DialogPopup>
      </Dialog>
    </>
  );
}
