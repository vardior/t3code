import * as Notifications from "expo-notifications";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";

import { whenRootNavigationReady } from "../../lib/rootNavigation";
import { consumeAndroidLaunchIntent } from "../../native/androidLaunchIntent";
import { setAndroidThreadOnScreen } from "./androidNotifications";
import { foregroundNotificationBehavior } from "./foregroundNotificationBehavior";
import { loadNotificationBotsForEnvironment } from "./notificationBotCache";
import { handleOpenItemNotificationResponse, startOpenItemNotifications } from "./openItemNotifier";
import {
  agentNotificationRouteForBots,
  agentNotificationUrlForBots,
  botRouteOnScreen,
  routeAgentNotificationResponseOnce,
  threadDeepLinkOnScreen,
} from "./notificationPayload";
import { consumeLastAgentNotificationResponse } from "./notificationResponseConsumer";

function botsForEnvironment(environmentId: string) {
  const result = appAtomRegistry.get(
    serverEnvironment.bots.list({ environmentId: EnvironmentId.make(environmentId), input: {} }),
  );
  return Option.getOrNull(AsyncResult.value(result))?.bots ?? null;
}

export function resolveAgentNotificationUrl(url: string): string {
  return agentNotificationUrlForBots(url, botsForEnvironment);
}

export async function resolveInitialAgentNotificationUrl(url: string): Promise<string> {
  return agentNotificationUrlForBots(
    url,
    await loadNotificationBotsForEnvironment(botsForEnvironment),
  );
}

let pathnameOnScreen = "";

function deepLinkOnScreen(): string | null {
  const botRoute = botRouteOnScreen(pathnameOnScreen);
  return threadDeepLinkOnScreen(
    pathnameOnScreen,
    botRoute ? botsForEnvironment(botRoute.environmentId) : null,
  );
}

/** Called with the workspace pathname on every root navigation state change. */
export function setAgentNotificationPathname(pathname: string): void {
  pathnameOnScreen = pathname;
  setAndroidThreadOnScreen(deepLinkOnScreen());
}

/**
 * App-lifetime notification routing: foreground presentation suppresses the
 * thread already on screen, and taps (including the cold-start tap) open the
 * notification's deep link through `navigate`.
 */
export function installAgentNotificationNavigation(navigate: (href: string) => void): () => void {
  let disposed = false;
  const handledResponseIds = new Set<string>();
  Notifications.setNotificationHandler({
    handleNotification: (notification) =>
      Promise.resolve(foregroundNotificationBehavior(notification, deepLinkOnScreen())),
  });

  let stopOpenItems: (() => void) | null = null;
  void loadNotificationBotsForEnvironment(botsForEnvironment).then((notificationBots) => {
    if (disposed) return;
    stopOpenItems = startOpenItemNotifications((environmentId, threadId) =>
      notificationBots(environmentId).some((bot) => bot.homeThreadId === threadId),
    );
  });

  const handleResponse = async (response: Notifications.NotificationResponse): Promise<void> => {
    const notificationBots = await loadNotificationBotsForEnvironment(botsForEnvironment);
    if (disposed) return;
    const handled = await handleOpenItemNotificationResponse(response, (deepLink) => {
      if (!disposed) navigate(agentNotificationRouteForBots(deepLink, notificationBots));
    });
    if (disposed || handled) return;
    routeAgentNotificationResponseOnce({
      handledResponseIds,
      response,
      navigate,
      botsForEnvironment: notificationBots,
    });
  };
  const subscription = Notifications.addNotificationResponseReceivedListener(handleResponse);
  void consumeLastAgentNotificationResponse({
    getLastResponse: () => Notifications.getLastNotificationResponseAsync(),
    clearLastResponse: async () => {
      await Notifications.clearLastNotificationResponseAsync();
      if (disposed) return;
      // Wait for root navigation readiness so Android's ReactContext has an attached currentActivity.
      whenRootNavigationReady(() => {
        if (disposed) return;
        void consumeAndroidLaunchIntent("notification").catch((error: unknown) => {
          console.warn("[notifications] failed to consume launch notification intent", error);
        });
      });
    },
    handleResponse,
  });

  return () => {
    disposed = true;
    stopOpenItems?.();
    subscription.remove();
    Notifications.setNotificationHandler(null);
  };
}
