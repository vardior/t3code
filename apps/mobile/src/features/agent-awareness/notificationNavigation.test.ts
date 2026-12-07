import type { NotificationResponse } from "expo-notifications";
import { ThreadId } from "@t3tools/contracts";
import * as Notifications from "expo-notifications";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { consumeAndroidLaunchIntent } from "../../native/androidLaunchIntent";
import { installAgentNotificationNavigation } from "./notificationNavigation";
import { consumeLastAgentNotificationResponse } from "./notificationResponseConsumer";

import {
  agentNotificationRouteForBots,
  agentNotificationUrlForBots,
  extractAgentNotificationDeepLink,
  routeAgentNotificationResponseOnce,
} from "./notificationPayload";

const botsForEnvironment = (environmentId: string) =>
  environmentId === "env 1" ? [{ id: "bot/1", homeThreadId: ThreadId.make("home/1") }] : null;
const readyQueue = vi.hoisted(() => [] as Array<() => void>);

vi.mock("expo-notifications", () => ({
  setNotificationHandler: vi.fn(),
  addNotificationResponseReceivedListener: vi.fn(() => ({ remove: vi.fn() })),
  getLastNotificationResponseAsync: vi.fn(),
  clearLastNotificationResponseAsync: vi.fn(),
}));
vi.mock("../../lib/rootNavigation", () => ({
  whenRootNavigationReady: (callback: () => void) => {
    readyQueue.push(callback);
  },
}));
vi.mock("../../native/androidLaunchIntent", () => ({
  consumeAndroidLaunchIntent: vi.fn(),
}));
vi.mock("./androidNotifications", () => ({ setAndroidThreadOnScreen: vi.fn() }));
vi.mock("../../state/server", () => ({ serverEnvironment: {} }));
vi.mock("./notificationBotCache", () => ({
  loadNotificationBotsForEnvironment: () => Promise.resolve(() => []),
}));
vi.mock("./openItemNotifier", () => ({
  handleOpenItemNotificationResponse: () => Promise.resolve(false),
  startOpenItemNotifications: () => vi.fn(),
}));

function responseWithData(data: Record<string, unknown>, identifier = "notification-1") {
  return {
    notification: {
      request: {
        identifier,
        content: {
          data,
        },
      },
    },
  };
}

afterEach(() => {
  readyQueue.length = 0;
  vi.restoreAllMocks();
});

describe("extractAgentNotificationDeepLink", () => {
  it("uses explicit deep links from APNs payload data", () => {
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          deepLink: "/threads/env/thread",
          environmentId: "ignored",
          threadId: "ignored",
        }),
      ),
    ).toBe("/threads/env/thread");
  });

  it("falls back to the thread route from environment and thread ids", () => {
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          environmentId: "env 1",
          threadId: "thread/2",
        }),
      ),
    ).toBe("/threads/env%201/thread%2F2");
  });

  it("ignores malformed or external links", () => {
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "https://example.com" })),
    ).toBeNull();
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "/settings" })),
    ).toBeNull();
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "//example.com" })),
    ).toBeNull();
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "/threads/env/thread?x=1" })),
    ).toBeNull();
    expect(extractAgentNotificationDeepLink({})).toBeNull();
  });
});

describe("routeAgentNotificationResponseOnce", () => {
  it("retries a failed initial response and deduplicates it after navigation succeeds", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = responseWithData({ deepLink: "/threads/env/thread" }) as NotificationResponse;
    const handledResponseIds = new Set<string>();
    const navigate = vi.fn().mockImplementationOnce(() => {
      throw new Error("navigation not ready");
    });
    const clearLastResponse = vi.fn(() => Promise.resolve());
    const consume = () =>
      consumeLastAgentNotificationResponse({
        getLastResponse: () => Promise.resolve(response),
        clearLastResponse,
        handleResponse: (response) =>
          routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate }),
      });

    await consume();
    expect(handledResponseIds.size).toBe(0);
    expect(clearLastResponse).not.toHaveBeenCalled();

    await consume();
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(navigate).toHaveBeenLastCalledWith("/threads/env/thread");
    expect(clearLastResponse).toHaveBeenCalledOnce();

    routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate });
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it("routes warm and cold bot home-thread responses to the bot chat once", async () => {
    const handledResponseIds = new Set<string>();
    const navigate = vi.fn();
    const response = responseWithData({ deepLink: "/threads/env%201/home%2F1" });
    const handleResponse = (response: unknown) =>
      routeAgentNotificationResponseOnce({
        handledResponseIds,
        response,
        navigate,
        botsForEnvironment,
      });

    handleResponse(response);
    await consumeLastAgentNotificationResponse({
      getLastResponse: () => Promise.resolve(response as NotificationResponse),
      clearLastResponse: () => Promise.resolve(),
      handleResponse,
    });

    expect(navigate).toHaveBeenCalledExactlyOnceWith("/bots/env%201/bot%2F1");
  });

  it("routes a cold-start bot notification through the last-response consumer", async () => {
    const navigate = vi.fn();
    await consumeLastAgentNotificationResponse({
      getLastResponse: () =>
        Promise.resolve(
          responseWithData({ environmentId: "env 1", threadId: "home/1" }) as NotificationResponse,
        ),
      clearLastResponse: () => Promise.resolve(),
      handleResponse: (response) =>
        routeAgentNotificationResponseOnce({
          handledResponseIds: new Set(),
          response,
          navigate,
          botsForEnvironment,
        }),
    });
    expect(navigate).toHaveBeenCalledExactlyOnceWith("/bots/env%201/bot%2F1");
  });
});

describe("agentNotificationRouteForBots", () => {
  it("maps a home thread using bots from the notification's environment", () => {
    expect(agentNotificationRouteForBots("/threads/env%201/home%2F1", botsForEnvironment)).toBe(
      "/bots/env%201/bot%2F1",
    );
    expect(agentNotificationRouteForBots("/threads/other/home%2F1", botsForEnvironment)).toBe(
      "/threads/other/home%2F1",
    );
  });

  it("keeps the thread route for unknown threads and unavailable bots lists", () => {
    expect(agentNotificationRouteForBots("/threads/env%201/ordinary", botsForEnvironment)).toBe(
      "/threads/env%201/ordinary",
    );
    expect(agentNotificationRouteForBots("/threads/env%201/home%2F1", () => null)).toBe(
      "/threads/env%201/home%2F1",
    );
    expect(agentNotificationRouteForBots("/threads/env%201/home%2F1", () => [])).toBe(
      "/threads/env%201/home%2F1",
    );
  });
});

describe("agentNotificationUrlForBots", () => {
  it.each(["t3code", "t3code-dev", "t3code-preview"])(
    "maps native notification links for %s",
    (scheme) => {
      expect(
        agentNotificationUrlForBots(`${scheme}://threads/env%201/home%2F1`, botsForEnvironment),
      ).toBe(`${scheme}://bots/env%201/bot%2F1`);
    },
  );

  it.each([
    "https://example.com/threads/env%201/home%2F1",
    "t3code-dev://threads/env%201/home%2F1?x=1",
    "t3code-dev://threads/env%201/%invalid",
    "t3code-dev://threads/other/home%2F1",
    "t3code-dev://bots/env%201/bot%2F1",
    "t3code-dev://connections/new?autoConnect=1",
  ])("preserves other links: %s", (url) => {
    expect(agentNotificationUrlForBots(url, botsForEnvironment)).toBe(url);
  });
});

describe("installAgentNotificationNavigation", () => {
  const flushReady = () => {
    for (const callback of readyQueue.splice(0)) callback();
  };

  it.each([false, true])(
    "waits for root navigation readiness to consume the cold-start notification intent and keeps routing when cleanup rejects: %s",
    async (cleanupRejects) => {
      const response = responseWithData({ deepLink: "/threads/env/cold" }) as NotificationResponse;
      const getLastResponse = vi.mocked(Notifications.getLastNotificationResponseAsync);
      const clearLastResponse = vi.mocked(Notifications.clearLastNotificationResponseAsync);
      const consumeLaunchIntent = vi.mocked(consumeAndroidLaunchIntent);
      getLastResponse.mockReset().mockResolvedValue(response);
      const clearCalled = Promise.withResolvers<void>();
      clearLastResponse.mockReset().mockImplementation(async () => clearCalled.resolve());
      consumeLaunchIntent.mockReset().mockImplementation(async () => {
        if (cleanupRejects) throw new Error("native bridge failed");
        return true;
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const navigate = vi.fn();
      const dispose = installAgentNotificationNavigation(navigate);

      try {
        await clearCalled.promise;
        expect(navigate).toHaveBeenCalledExactlyOnceWith("/threads/env/cold");
        expect(clearLastResponse).toHaveBeenCalledOnce();
        expect(consumeLaunchIntent).not.toHaveBeenCalled();

        await clearLastResponse.mock.results[0]!.value;
        await Promise.resolve();
        expect(consumeLaunchIntent).not.toHaveBeenCalled();

        flushReady();
        expect(consumeLaunchIntent).toHaveBeenCalledExactlyOnceWith("notification");
        await consumeLaunchIntent.mock.results[0]!.value.catch(() => {});
        expect(warn).toHaveBeenCalledTimes(cleanupRejects ? 1 : 0);

        const handleResponse = vi
          .mocked(Notifications.addNotificationResponseReceivedListener)
          .mock.calls.at(-1)![0];
        await handleResponse(response);
        expect(navigate).toHaveBeenCalledTimes(1);
        await handleResponse(
          responseWithData(
            { deepLink: "/threads/env/warm" },
            "notification-2",
          ) as NotificationResponse,
        );
        expect(navigate).toHaveBeenCalledTimes(2);
        expect(navigate).toHaveBeenLastCalledWith("/threads/env/warm");
      } finally {
        dispose();
      }
    },
  );

  it("skips consuming the cold-start notification intent if disposed before root navigation is ready", async () => {
    const response = responseWithData({
      deepLink: "/threads/env/disposed",
    }) as NotificationResponse;
    const getLastResponse = vi.mocked(Notifications.getLastNotificationResponseAsync);
    const clearLastResponse = vi.mocked(Notifications.clearLastNotificationResponseAsync);
    const consumeLaunchIntent = vi.mocked(consumeAndroidLaunchIntent);
    getLastResponse.mockReset().mockResolvedValue(response);
    const clearCalled = Promise.withResolvers<void>();
    clearLastResponse.mockReset().mockImplementation(async () => clearCalled.resolve());
    consumeLaunchIntent.mockReset().mockResolvedValue(true);

    const navigate = vi.fn();
    const disposeAfterClear = installAgentNotificationNavigation(navigate);
    await clearCalled.promise;
    await clearLastResponse.mock.results[0]!.value;
    await Promise.resolve();
    expect(consumeLaunchIntent).not.toHaveBeenCalled();

    disposeAfterClear();
    flushReady();
    expect(consumeLaunchIntent).not.toHaveBeenCalled();

    const pendingClear = Promise.withResolvers<void>();
    const clearStarted = Promise.withResolvers<void>();
    getLastResponse.mockReset().mockResolvedValue(response);
    clearLastResponse.mockReset().mockImplementation(() => {
      clearStarted.resolve();
      return pendingClear.promise;
    });
    consumeLaunchIntent.mockReset().mockResolvedValue(true);

    const disposeDuringClear = installAgentNotificationNavigation(navigate);
    await clearStarted.promise;
    disposeDuringClear();
    pendingClear.resolve();
    await clearLastResponse.mock.results[0]!.value;
    await Promise.resolve();
    expect(readyQueue).toHaveLength(0);
    flushReady();
    expect(consumeLaunchIntent).not.toHaveBeenCalled();
  });
});
