import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type Project,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  RuntimeRequestId,
  type ServerSettings,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { type RelayOwnerNotification, RelayAgentActivityState } from "@t3tools/contracts/relay";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as EnvironmentKeys from "../cloud/environmentKeys.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BotService from "../bots/BotService.ts";
import {
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as AgentAwarenessRelay from "./AgentAwarenessRelay.ts";

const THREAD_ID = ThreadId.make("relay-thread");
const SECOND_THREAD_ID = ThreadId.make("relay-thread-2");
const PROJECT_ID = ProjectId.make("relay-project");
const NOW = "2026-09-04T12:00:00.000Z";

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "running",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

const CHILD_THREAD_ID = ThreadId.make("relay-child-thread");

function waitingChild(
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return shell({
    id: CHILD_THREAD_ID,
    title: "Child",
    lineage: {
      rootThreadId: THREAD_ID,
      parentThreadId: THREAD_ID,
      relationshipToParent: "subagent",
    },
    createdBy: "agent",
    creationSource: "mcp",
    activityRunStatus: "running",
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("child-request"),
      kind: "command",
      createdAt: DateTime.makeUnsafe(NOW),
    },
    ...overrides,
  });
}

const PublishPayload = Schema.Struct({ state: Schema.NullOr(RelayAgentActivityState) });
const decodePublishPayload = Schema.decodeUnknownSync(Schema.fromJsonString(PublishPayload));
const unused = () => Effect.die("Unexpected test dependency call");

describe("startup agent activity", () => {
  it("publishes active work and only terminal runs completed after startup", () => {
    const startedAt = DateTime.toEpochMillis(DateTime.makeUnsafe(NOW));
    const oldCompleted = ThreadId.make("old-completed");
    const newCompleted = ThreadId.make("new-completed");
    const oldFailed = ThreadId.make("old-failed");
    const newFailed = ThreadId.make("new-failed");
    const ids = AgentAwarenessRelay.resolveAgentAwarenessRelayActiveThreadIds({
      environmentId: EnvironmentId.make("relay-env"),
      startedAt,
      projects: [{ id: PROJECT_ID, title: "Project" }],
      threads: [
        shell(),
        shell({
          id: oldCompleted,
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T11:59:00.000Z"),
        }),
        shell({
          id: newCompleted,
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:01.000Z"),
        }),
        shell({
          id: oldFailed,
          status: "failed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T11:59:00.000Z"),
        }),
        shell({
          id: newFailed,
          status: "failed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:01.000Z"),
        }),
        shell({ id: ThreadId.make("idle"), status: "idle" }),
        shell({ id: ThreadId.make("missing-project"), projectId: ProjectId.make("missing") }),
      ],
    });
    assert.deepStrictEqual(ids, [THREAD_ID, newCompleted, newFailed]);
  });
});

const makeTestRelay = Effect.fnUntraced(function* (
  options: {
    readonly respond?: (attempt: number) => Response;
    readonly failSecretRead?: (name: string) => boolean;
    readonly linked?: boolean;
    readonly readShell?: (threadId: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null>;
    readonly domainEvents?: Stream.Stream<OrchestrationV2DomainEvent>;
    readonly notifyAgentThreads?: boolean;
    readonly homeThread?: boolean;
    readonly autoCompaction?: "bot-auto-compact" | "idle-compact";
    readonly sourceCreatedBy?: "agent" | "user";
    readonly sourceCreationSource?: "server" | "user";
    readonly sourceAttachments?: ReadonlyArray<unknown>;
    readonly sourceText?: string;
    readonly scheduledWake?: boolean;
    readonly relayedWake?: boolean;
    readonly ownerNotification?: RelayOwnerNotification;
    readonly catchUpThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  } = {},
) {
  const values = new Map<string, Uint8Array>(
    options.linked === false
      ? []
      : [
          [PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true")],
          [RELAY_URL_SECRET, new TextEncoder().encode("https://relay.example.test")],
          [RELAY_ISSUER_SECRET, new TextEncoder().encode("https://relay.example.test")],
          [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, new TextEncoder().encode("credential-1")],
        ],
  );
  const secretReads: string[] = [];
  const secrets = ServerSecretStore.ServerSecretStore.of({
    get: (name) =>
      Effect.suspend(() => {
        secretReads.push(name);
        if (options.failSecretRead?.(name)) {
          return Effect.fail(
            new ServerSecretStore.SecretStoreReadError({
              resource: name,
              cause: "temporary read failure",
            }),
          );
        }
        return Effect.succeed(Option.fromUndefinedOr(values.get(name)));
      }),
    create: (name, value) => Effect.sync(() => void values.set(name, value)),
    set: (name, value) => Effect.sync(() => void values.set(name, value)),
    remove: (name) => Effect.sync(() => void values.delete(name)),
    getOrCreateRandom: unused,
  });
  const currentShell = yield* Ref.make<OrchestrationV2ThreadShell | null>(shell());
  const currentSettings = yield* Ref.make({
    ...DEFAULT_SERVER_SETTINGS,
    notifyAgentThreads: options.notifyAgentThreads ?? true,
  });
  const settingsChanges = yield* Queue.unbounded<ServerSettings>();
  const publicationEvents = yield* Queue.unbounded<RelayAgentActivityState | null>();
  const settings = ServerSettingsService.ServerSettingsService.of({
    start: Effect.void,
    ready: Effect.void,
    getSettings: Ref.get(currentSettings),
    updateSettings: (patch) =>
      Effect.gen(function* () {
        const next = applyServerSettingsPatch(yield* Ref.get(currentSettings), patch);
        yield* Ref.set(currentSettings, next);
        yield* Queue.offer(settingsChanges, next);
        return next;
      }),
    updateProviderInstance: unused,
    updateProjectMcpServer: unused,
    withSettingsSnapshot: (use) => Ref.get(currentSettings).pipe(Effect.flatMap(use)),
    streamChanges: Stream.fromQueue(settingsChanges),
    subscribeChanges: Effect.succeed(Stream.fromQueue(settingsChanges)),
  });
  const shellReads: ThreadId[] = [];
  const catchUp = { activitySnapshotReads: 0 };
  const threads = ThreadManagementService.ThreadManagementService.of({
    getThreadShell: unused,
    getShellSnapshot: unused,
    getAgentAwarenessSnapshot: (threadId) =>
      threadId === undefined
        ? Effect.sync(() => {
            catchUp.activitySnapshotReads += 1;
            return { threads: options.catchUpThreads ?? [] };
          })
        : Effect.sync(() => shellReads.push(threadId)).pipe(
            Effect.andThen(options.readShell?.(threadId) ?? Ref.get(currentShell)),
            Effect.map((thread) => ({ threads: thread === null ? [] : [thread] })),
          ),
    listActiveSubagentThreadIds: unused,
    listAppOwnedChildThreadIds: unused,
    findAppOwnedTaskThreadId: unused,
    countThreads: unused,
    listActiveShellIndex: () => Effect.succeed([]),
    listOlderSettledThreads: unused,
    readShellSnapshot: unused,
    getThreadTitles: unused,
    getThreadLinkMetadata: unused,
    ensureLegacyTranscript: unused,
    dispatch: unused,
    searchThread: () => Effect.die("unused"),
    searchThreadStream: () => Stream.empty,
    getThreadHistoryPage: () => Effect.die("unused"),
    getTimelinePage: () => Effect.die("Unused timeline read"),
    getMessageCount: () => Effect.die("unused message count"),
    getRunCount: () => Effect.die("unused run count"),
    getMessagesById: () => Effect.die("unused messages by id"),
    getTurnItem: () => Effect.die("unused turn item read"),
    getThreadRecords: () =>
      Effect.succeed({
        runs: [
          {
            id: "latest-run",
            userMessageId: options.autoCompaction
              ? `${options.autoCompaction}:previous-run`
              : "ordinary-message",
          },
        ],
        messages: [
          {
            id: options.autoCompaction
              ? `${options.autoCompaction}:previous-run`
              : "ordinary-message",
            role: "user",
            scheduledTaskId: options.scheduledWake ? ScheduledTaskId.make("wake-task") : undefined,
            senderThreadId: options.relayedWake ? SECOND_THREAD_ID : undefined,
            createdBy:
              options.sourceCreatedBy ??
              (options.autoCompaction || options.relayedWake ? "agent" : "user"),
            creationSource:
              options.sourceCreationSource ?? (options.autoCompaction ? "server" : "user"),
            text: options.sourceText ?? "/compact",
            attachments: options.sourceAttachments ?? [],
          },
        ],
      } as never),
    getWorkspaceMoveBlocker: unused,
    hasUnsettledCheckpointCapture: unused,
    awaitActiveSteerDelivery: unused,
    getThreadProjection: unused,
    getCheckpointContext: unused,
    getThreadSnapshot: unused,
    getThreadTranscript: unused,
    getThreadSnapshotWindow: unused,
    getProjectThreadRecords: () => Effect.die("unused project record read"),
    listProjectThreads: unused,
    sendToThread: unused,
    submitRunOutput: unused,
    assertProviderInstanceEnabled: unused,
    isProviderInstanceEnabledForProject: unused,
    hasReceipt: unused,
    waitForThread: unused,
    settleAfterRun: unused,
    settleThread: unused,
    interruptThread: unused,
    stopWorkflow: () => Effect.die("unused stopWorkflow"),
    forceStopThread: () => Effect.die("unused forceStopThread"),
    awaitBackgroundTasks: unused,
    stopDelegatedTasks: unused,
    getThreadEventSequence: unused,
    recoverDelegatedTask: unused,
    cancelDelegatedTask: unused,
    delegatedTaskResultPending: unused,
    streamStoredEvents: Stream.empty,
    streamStoredEventsFrom: () => Stream.empty,
    streamDomainEvents: options.domainEvents ?? Stream.empty,
    streamDomainEventsFrom: () => Stream.empty,
  });
  const publications: Array<{
    readonly url: string;
    readonly authorization: string | null;
    readonly state: RelayAgentActivityState | null;
  }> = [];
  const fetch: typeof globalThis.fetch = Object.assign(
    (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ) => {
      const body = init?.body;
      if (typeof body !== "string" && !(body instanceof Uint8Array)) {
        return Promise.reject(new Error("Expected a serialized activity publish payload"));
      }
      const payload = decodePublishPayload(
        typeof body === "string" ? body : new TextDecoder().decode(body),
      );
      publications.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
        state: payload.state,
      });
      Queue.offerUnsafe(publicationEvents, payload.state);
      try {
        return Promise.resolve(
          options.respond?.(publications.length) ?? Response.json({ ok: true, deliveries: [] }),
        );
      } catch (error) {
        return Promise.reject(error);
      }
    },
    { preconnect: () => {} },
  );
  const currentProject = yield* Ref.make<Project>({
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace",
    defaultModelSelection: null,
    scripts: [],
    createdAt: NOW,
    updatedAt: NOW,
    deletedAt: null,
  });
  const relay = yield* AgentAwarenessRelay.make.pipe(
    Effect.provide(EnvironmentKeys.layer),
    Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    Effect.provideService(ServerSettingsService.ServerSettingsService, settings),
    Effect.provideService(BotService.BotService, {
      list: unused,
      listJobs: unused,
      get: unused,
      setPaused: unused,
      morning: unused,
      reorderBots: unused,
      streamChanges: Stream.empty,
      isHomeThreadPaused: unused,
      getIdleCompactionThresholds: unused,
      isHomeThread: () => Effect.succeed(options.homeThread ?? false),
      homeThreadIds: unused,
      notifyOwner: unused,
      getOwnerNotification: () => Effect.succeed(options.ownerNotification),
    }),
    Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
    Effect.provideService(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("relay-environment")),
      getDescriptor: unused(),
    }),
    Effect.provideService(ProjectService.ProjectService, {
      create: unused,
      bootstrap: unused,
      update: unused,
      finishClone: unused,
      delete: unused,
      getByWorkspaceRoot: unused,
      workspaceScanDirectory: unused,
      snapshot: Ref.get(currentProject).pipe(
        Effect.map((project) => ({ projects: [project], updatedAt: NOW })),
      ),
      listPage: unused,
      getShell: unused,
      listShells: unused,
      topologyRevision: Effect.succeed(0),
      getById: () => Ref.get(currentProject).pipe(Effect.asSome),
    }),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provide(NodeCrypto.layer),
  );
  return {
    relay,
    secrets,
    secretReads,
    currentShell,
    currentProject,
    shellReads,
    publications,
    catchUp,
    settings,
    publicationEvents,
  };
});

describe("AgentAwarenessRelay", () => {
  it("ignores transcript and tool updates but retains activity and metadata changes", () => {
    for (const type of [
      "message.updated",
      "turn-item.updated",
      "provider-turn.updated",
      "thread.visited",
      "thread.pinned",
    ] as const) {
      assert.isFalse(AgentAwarenessRelay.shouldPublishAgentAwarenessEvent({ type }));
    }
    for (const type of [
      "run.created",
      "run.updated",
      "runtime-request.updated",
      "subagent.updated",
      "provider-thread.updated",
      "thread.metadata-updated",
      "thread.model-selection-updated",
      "thread.provider-switched",
      "thread.archived",
      "thread.unarchived",
      "thread.deleted",
    ] as const) {
      assert.isTrue(AgentAwarenessRelay.shouldPublishAgentAwarenessEvent({ type }));
    }
  });

  it("does not publish imported thread creation as new agent activity", () => {
    assert.isFalse(
      AgentAwarenessRelay.shouldPublishAgentAwarenessEvent({
        type: "thread.created",
        payload: { historyOrigin: "v1_import" },
      }),
    );
    assert.isTrue(
      AgentAwarenessRelay.shouldPublishAgentAwarenessEvent({ type: "thread.created", payload: {} }),
    );
  });

  it.effect("publishes ordinary threads with agent notifications enabled by default", () =>
    Effect.gen(function* () {
      const { relay, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications[0]?.state?.phase, "running");
    }),
  );

  it.effect("keeps ordinary threads absent while agent notifications are disabled", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay({
        notifyAgentThreads: false,
      });
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, shell({ title: "Updated ordinary thread" }));
      yield* relay.publishThread(THREAD_ID);
      assert.deepStrictEqual(publications, []);
    }),
  );

  it.effect(
    "clears published activity on disable and republishes on enable without thread events",
    () =>
      Effect.gen(function* () {
        const { relay, settings, publicationEvents, publications } = yield* makeTestRelay({
          catchUpThreads: [shell()],
        });
        yield* relay.start();
        yield* relay.publishThread(THREAD_ID);
        assert.equal((yield* Queue.take(publicationEvents))?.phase, "running");
        yield* settings.updateSettings({ notifyAgentThreads: false });
        assert.isNull(yield* Queue.take(publicationEvents));
        yield* relay.drain;
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 2);
        yield* settings.updateSettings({ notifyAgentThreads: true });
        assert.equal((yield* Queue.take(publicationEvents))?.phase, "running");
        yield* relay.drain;
        assert.deepStrictEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["running", null, "running"],
        );
      }),
  );

  it.effect.each(
    (["bot-auto-compact", "idle-compact"] as const).flatMap((autoCompaction) => [
      { homeThread: true, autoCompaction, sourceText: "/compact", expected: 0 },
      { homeThread: true, sourceText: "/compact", expected: 1 },
      { homeThread: true, autoCompaction, sourceText: "Wake up", expected: 1 },
      { homeThread: false, autoCompaction, sourceText: "/compact", expected: 1 },
      { homeThread: true, autoCompaction, sourceCreatedBy: "user" as const, expected: 1 },
      { homeThread: true, autoCompaction, sourceCreationSource: "user" as const, expected: 1 },
      { homeThread: true, autoCompaction, sourceAttachments: [{}], expected: 1 },
    ]),
  )("suppresses only automatic bot compaction: %j", (input) =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay(input);
      yield* Ref.set(currentShell, shell({ latestRunId: RunId.make("latest-run") }));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, input.expected);
    }),
  );

  it.effect.each([
    { homeThread: true, scheduledWake: false, status: "completed", expected: "completed" },
    { homeThread: true, scheduledWake: true, status: "completed", expected: null },
    { homeThread: true, relayedWake: true, status: "completed", expected: null },
    { homeThread: true, scheduledWake: true, status: "failed", expected: "failed" },
    { homeThread: false, scheduledWake: true, status: "completed", expected: "completed" },
    { homeThread: false, relayedWake: true, status: "completed", expected: "completed" },
  ] as const)("applies bot completion policy: %j", (input) =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay(input);
      yield* Ref.set(currentShell, shell({ latestRunId: RunId.make("latest-run") }));
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(
        currentShell,
        shell({ latestRunId: RunId.make("latest-run"), status: input.status }),
      );
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepStrictEqual(
        publications.map(({ state }) => state?.phase ?? null),
        ["running", input.expected],
      );
    }),
  );

  it.effect.each(["user_input", "command"] as const)(
    "preserves %s notifications for wakes",
    (kind) =>
      Effect.gen(function* () {
        const { relay, currentShell, publications } = yield* makeTestRelay({
          homeThread: true,
          scheduledWake: true,
        });
        yield* Ref.set(currentShell, shell({ latestRunId: RunId.make("latest-run") }));
        yield* relay.publishThread(THREAD_ID);
        yield* Ref.set(
          currentShell,
          shell({
            latestRunId: RunId.make("latest-run"),
            status: "waiting",
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("wake-input"),
              kind,
              createdAt: DateTime.makeUnsafe(NOW),
            },
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        assert.equal(
          publications[1]?.state?.phase,
          kind === "user_input" ? "waiting_for_input" : "waiting_for_approval",
        );
      }),
  );

  it.effect("uses the requested notification for a wake completion", () =>
    Effect.gen(function* () {
      const ownerNotification = {
        title: "Action needed",
        body: "Please review the failed deployment.",
      };
      const { relay, currentShell, publications } = yield* makeTestRelay({
        homeThread: true,
        scheduledWake: true,
        ownerNotification,
      });
      yield* Ref.set(currentShell, shell({ latestRunId: RunId.make("latest-run") }));
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(
        currentShell,
        shell({ latestRunId: RunId.make("latest-run"), status: "completed" }),
      );
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications[1]?.state?.phase, "completed");
      assert.deepStrictEqual(publications[1]?.state?.ownerNotification, ownerNotification);
    }),
  );

  it.effect.each([
    { status: "failed", phase: "failed" },
    { status: "interrupted", phase: "completed" },
    { status: "cancelled", phase: "completed" },
  ] as const)("pushes the requested notification when a run ends $status", ({ status, phase }) =>
    Effect.gen(function* () {
      const ownerNotification = { title: "Merge?", body: "CI is green." };
      const { relay, currentShell, publications } = yield* makeTestRelay({
        homeThread: true,
        scheduledWake: true,
        ownerNotification,
      });
      yield* Ref.set(currentShell, shell({ latestRunId: RunId.make("latest-run") }));
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, shell({ latestRunId: RunId.make("latest-run"), status }));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications[1]?.state?.phase, phase);
      assert.deepStrictEqual(publications[1]?.state?.ownerNotification, ownerNotification);
    }),
  );

  it.effect("clears a stopped run without a requested notification", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay({
        homeThread: true,
        scheduledWake: true,
      });
      yield* Ref.set(currentShell, shell({ latestRunId: RunId.make("latest-run") }));
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(
        currentShell,
        shell({ latestRunId: RunId.make("latest-run"), status: "interrupted" }),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.deepStrictEqual(
        publications.map(({ state }) => state?.phase ?? null),
        ["running"],
      );
    }),
  );

  it.effect.each(["bot-auto-compact", "idle-compact"] as const)(
    "%s suppresses running, completion, and failure even with an explicit notification",
    (autoCompaction) =>
      Effect.gen(function* () {
        const { relay, currentShell, publications } = yield* makeTestRelay({
          homeThread: true,
          autoCompaction,
          ownerNotification: { body: "Notify" },
        });
        for (const status of ["running", "completed", "failed"] as const) {
          yield* Ref.set(currentShell, shell({ latestRunId: RunId.make("latest-run"), status }));
          yield* relay.publishThread(THREAD_ID);
        }
        assert.equal(publications.length, 0);
      }),
  );

  it.effect("publishes bot home threads while agent notifications are disabled", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay({
        notifyAgentThreads: false,
        homeThread: true,
      });
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(
        currentShell,
        shell({
          title: "Bot needs input",
          status: "waiting",
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("bot-input"),
            kind: "user_input",
            createdAt: DateTime.makeUnsafe(NOW),
          },
        }),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.deepStrictEqual(
        publications.map((publication) => publication.state?.phase),
        ["running", "waiting_for_input"],
      );
    }),
  );

  it.effect("publishes the parent as needing approval while its subagent waits", () =>
    Effect.gen(function* () {
      const shells = yield* Ref.make(
        new Map<ThreadId, OrchestrationV2ThreadShell>([
          [THREAD_ID, shell({ status: "running" })],
          [CHILD_THREAD_ID, waitingChild({ pendingRuntimeRequest: null })],
        ]),
      );
      const setShell = (next: OrchestrationV2ThreadShell) =>
        Ref.update(shells, (current) => new Map(current).set(next.id, next));
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) =>
          Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* setShell(shell({ status: "completed" }));
      yield* setShell(waitingChild());
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 2);
      assert.isTrue(publications[1]?.url.includes(`/threads/${THREAD_ID}/`) ?? false);
      assert.equal(publications[1]?.state?.phase, "waiting_for_approval");

      // A rename keeps the same request's alert time, so the phone doesn't re-alert.
      yield* setShell(
        shell({
          status: "completed",
          title: "Renamed thread",
          updatedAt: DateTime.makeUnsafe("2026-09-04T12:01:00.000Z"),
        }),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 3);
      assert.equal(publications[2]?.state?.threadTitle, "Renamed thread");
      assert.equal(publications[2]?.state?.updatedAt, publications[1]?.state?.updatedAt);

      yield* setShell(waitingChild({ pendingRuntimeRequest: null }));
      yield* relay.publishThread(CHILD_THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 4);
      assert.equal(publications[3]?.state?.phase, "completed");
    }),
  );

  it.effect("alerts once while a finished subagent waits on the user to act", () =>
    Effect.gen(function* () {
      const login = { taskId: "login", kind: "command" as const, awaited: true as const };
      const shells = yield* Ref.make(
        new Map<ThreadId, OrchestrationV2ThreadShell>([
          [
            THREAD_ID,
            shell({
              status: "completed",
              pendingBackgroundTasks: [
                { taskId: "child", kind: "subagent", childThreadId: CHILD_THREAD_ID },
              ],
            }),
          ],
          [CHILD_THREAD_ID, waitingChild({ activityRunStatus: null, pendingRuntimeRequest: null })],
        ]),
      );
      const setChild = (overrides: Partial<OrchestrationV2ThreadShell>) =>
        Ref.update(shells, (current) =>
          new Map(current).set(
            CHILD_THREAD_ID,
            waitingChild({ activityRunStatus: null, pendingRuntimeRequest: null, ...overrides }),
          ),
        );
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) =>
          Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* setChild({ pendingBackgroundTasks: [{ ...login, needsUserAction: true }] });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running", "waiting_for_input"],
      );

      // Roster churn on the same wait does not alert again.
      yield* setChild({
        pendingBackgroundTasks: [
          { ...login, needsUserAction: true },
          { taskId: "dev", kind: "command" },
        ],
        updatedAt: DateTime.makeUnsafe("2026-09-04T12:01:00.000Z"),
      });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 2);

      // A newer mark behind the first one in the roster is a new wait and alerts again.
      yield* setChild({
        pendingBackgroundTasks: [
          { ...login, needsUserAction: true, needsUserActionAt: "2026-09-04T12:00:10.000Z" },
          {
            taskId: "dev",
            kind: "command",
            awaited: true,
            needsUserAction: true,
            needsUserActionAt: "2026-09-04T12:00:20.000Z",
          },
        ],
        updatedAt: DateTime.makeUnsafe("2026-09-04T12:02:00.000Z"),
      });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 3);
      assert.equal(publications[2]?.state?.phase, "waiting_for_input");
      assert.equal(publications[2]?.state?.updatedAt, "2026-09-04T12:02:00.000Z");

      yield* setChild({ pendingBackgroundTasks: [] });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 4);
      assert.equal(publications[3]?.state?.phase, "running");
    }),
  );

  it.effect("publishes the parent as needing input when its subagent raises a secret card", () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe(NOW);
      const child = waitingChild({
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("child-secret-card"),
          kind: "user_input",
          createdAt: now,
          blocking: true,
          userOnly: true,
        },
      });
      const parent = shell({ status: "completed" });
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) => Effect.succeed(threadId === child.id ? child : parent),
        domainEvents: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
        ),
      });
      yield* relay.start();
      yield* Queue.take(pulls);
      const runId = RunId.make("run:child-secret-card");
      // Recording a secret card emits only this event for the child.
      yield* Queue.offer(events, {
        id: EventId.make("event:child-secret-card"),
        type: "turn-item.updated",
        threadId: CHILD_THREAD_ID,
        runId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("child-secret-card"),
          threadId: CHILD_THREAD_ID,
          runId,
          nodeId: NodeId.make("node:child-secret-card"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: "SMS code",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "secret_request",
          label: "SMS code",
          reason: "The agent needs the code.",
          secretStatus: "pending",
        },
      });
      yield* Queue.take(pulls);
      yield* relay.drain;
      assert.equal(publications.length, 1);
      assert.isTrue(publications[0]?.url.includes(`/threads/${THREAD_ID}/`) ?? false);
      assert.equal(publications[0]?.state?.phase, "waiting_for_input");
    }),
  );

  it.effect("coalesces queued updates and reruns a thread dirtied during publishing", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const rerunStarted = yield* Deferred.make<void>();
      const releaseRerun = yield* Deferred.make<void>();
      const processed: Array<{ threadId: ThreadId; revision: number }> = [];
      let revision = 1;
      const worker = yield* AgentAwarenessRelay.makeAgentAwarenessPublishWorker((threadId) =>
        Effect.gen(function* () {
          const currentRevision = revision;
          const index = processed.length;
          processed.push({ threadId, revision: currentRevision });
          if (index === 0) {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
          } else if (threadId === THREAD_ID) {
            yield* Deferred.succeed(rerunStarted, undefined);
            yield* Deferred.await(releaseRerun);
          }
        }),
      );
      yield* worker.enqueue(THREAD_ID);
      yield* Deferred.await(started);
      revision = 2;
      for (let i = 0; i < 100; i++) {
        yield* worker.enqueue(SECOND_THREAD_ID);
        yield* worker.enqueue(THREAD_ID);
      }
      const drained = yield* Deferred.make<void>();
      const draining = yield* worker.drain.pipe(
        Effect.andThen(Deferred.succeed(drained, undefined)),
        Effect.forkChild,
      );
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(rerunStarted);
      assert.isFalse(yield* Deferred.isDone(drained));
      yield* Deferred.succeed(releaseRerun, undefined);
      yield* Fiber.join(draining);
      assert.deepEqual(processed, [
        { threadId: THREAD_ID, revision: 1 },
        { threadId: SECOND_THREAD_ID, revision: 2 },
        { threadId: THREAD_ID, revision: 2 },
      ]);
    }),
  );

  it.effect("deduplicates state and republishes title changes", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(
        currentShell,
        shell({ updatedAt: DateTime.makeUnsafe("2026-09-04T13:00:00Z") }),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);
      yield* Ref.set(currentShell, shell({ title: "Renamed thread" }));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);
      assert.equal(publications[1]?.state?.threadTitle, "Renamed thread");
    }),
  );

  it.effect(
    "re-publishes a long running thread every few minutes so its card never goes stale",
    () =>
      Effect.gen(function* () {
        const { relay, publications } = yield* makeTestRelay({
          respond: (attempt) =>
            attempt === 3
              ? new Response("unavailable", { status: 503 })
              : Response.json({ ok: true, deliveries: [] }),
        });
        yield* relay.start();
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 1);

        yield* TestClock.adjust("3 minutes");
        yield* relay.drain;
        assert.equal(publications.length, 1);

        yield* TestClock.adjust("1 minute");
        yield* relay.drain;
        assert.equal(publications.length, 2);
        assert.equal(publications[1]?.state?.phase, "running");
        assert.notEqual(publications[1]?.state?.updatedAt, publications[0]?.state?.updatedAt);

        // A heartbeat the relay rejects is retried, not left for the next sweep.
        yield* TestClock.adjust("4 minutes");
        yield* relay.drain;
        assert.equal(publications.length, 3);
        yield* TestClock.adjust("1 second");
        yield* relay.drain;
        assert.equal(publications.length, 4);
        assert.equal(publications[3]?.state?.phase, "running");
      }),
  );

  it.effect(
    "re-reads a waiting thread without repeating its alert, so renames still reach it",
    () =>
      Effect.gen(function* () {
        const { relay, currentShell, currentProject, publications } = yield* makeTestRelay();
        yield* relay.start();
        yield* Ref.set(
          currentShell,
          shell({
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("parent-request"),
              kind: "command",
              createdAt: DateTime.makeUnsafe(NOW),
            },
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications[0]?.state?.phase, "waiting_for_approval");
        const before = publications.length;
        // A later thread event moves the thread's time without changing the wait.
        yield* Ref.update(currentShell, (thread) =>
          thread === null
            ? null
            : { ...thread, updatedAt: DateTime.makeUnsafe("2026-09-04T12:00:00.013Z") },
        );
        yield* TestClock.adjust("12 minutes");
        yield* relay.drain;
        assert.equal(publications.length, before);

        // A project rename emits no thread event; the sweep picks it up with the wait's own time.
        yield* Ref.update(currentProject, (project) => ({ ...project, title: "Renamed project" }));
        yield* TestClock.adjust("4 minutes");
        yield* relay.drain;
        assert.equal(publications.length, before + 1);
        assert.equal(publications[before]?.state?.projectTitle, "Renamed project");
        assert.equal(publications[before]?.state?.updatedAt, publications[0]?.state?.updatedAt);
      }),
  );

  it.effect.each(["completed"] as const)(
    "publishes a tombstone when a %s thread is settled through a domain event",
    (status) =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const pulls = yield* Queue.unbounded<void>();
        const { relay, currentShell, publications } = yield* makeTestRelay({
          domainEvents: Stream.fromEffectRepeat(
            Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
          ),
        });
        yield* relay.start();
        yield* Queue.take(pulls);
        yield* relay.publishThread(THREAD_ID);
        const terminal = shell({ status });
        yield* Ref.set(currentShell, terminal);
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(publications[1]?.state?.phase, status);

        const now = yield* DateTime.now;
        const settled = {
          ...terminal,
          settledOverride: "settled" as const,
          settledAt: now,
          lastVisitedAt: null,
        };
        yield* Ref.set(currentShell, settled);
        yield* Queue.offer(events, {
          id: EventId.make("event:settled"),
          type: "thread.settled",
          threadId: THREAD_ID,
          occurredAt: now,
          payload: settled,
        });
        yield* Queue.take(pulls);
        yield* relay.drain;
        assert.equal(publications.length, 2);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(publications.length, 3);
        assert.equal(publications[2]?.state, null);
      }),
  );

  it.effect("holds a completion through a continuation gap, then publishes it once", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, shell({ status: "completed" }));
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, shell());
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running"],
      );

      yield* Ref.set(currentShell, shell({ status: "completed" }));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running", "completed"],
      );
    }),
  );

  it.effect("still publishes a completion when the thread settles during the hold", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      const completed = shell({ status: "completed" });
      yield* Ref.set(currentShell, completed);
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, {
        ...completed,
        settledOverride: "settled",
        settledAt: yield* DateTime.now,
        lastVisitedAt: null,
      });
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        ["running", "completed"],
      );

      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        ["running", "completed", null],
      );
    }),
  );

  it.effect("retries a failed completion even after the thread settles", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay({
        respond: (attempt) =>
          attempt === 2
            ? new Response("unavailable", { status: 503 })
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      const completed = shell({ status: "completed" });
      yield* Ref.set(currentShell, completed);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      yield* Ref.set(currentShell, {
        ...completed,
        settledOverride: "settled",
        settledAt: yield* DateTime.now,
        lastVisitedAt: null,
      });
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        ["running", "completed", "completed"],
      );

      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.at(-1)?.state ?? null, null);
    }),
  );

  it.effect("stops publishing after the relay rejects the link until it is relinked", () =>
    Effect.gen(function* () {
      let rejectLink = true;
      const { relay, secrets, publications } = yield* makeTestRelay({
        respond: () =>
          rejectLink
            ? Response.json(
                {
                  _tag: "RelayAuthInvalidError",
                  code: "auth_invalid",
                  reason: "not_authorized",
                  traceId: "trace",
                },
                { status: 401 },
              )
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("10 minutes");
      yield* relay.publishThread(THREAD_ID);
      yield* relay.drain;
      assert.equal(publications.length, 1);

      rejectLink = false;
      yield* secrets.set(
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        new TextEncoder().encode("credential-2"),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);
    }),
  );

  it.effect("pauses all publishing for the relay's retry-after, then publishes once", () =>
    Effect.gen(function* () {
      let rateLimited = true;
      const { relay, publications } = yield* makeTestRelay({
        respond: () =>
          rateLimited
            ? Response.json(
                {
                  _tag: "RelayAgentActivityPublishRateLimitedError",
                  code: "agent_activity_publish_rate_limited",
                  retryAfterSeconds: 60,
                  traceId: "trace",
                },
                { status: 429 },
              )
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);

      // Neither the usual 1 s retry nor a fresh update reaches the relay during the pause.
      rateLimited = false;
      yield* TestClock.adjust("30 seconds");
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);

      yield* TestClock.adjust("30 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 2);
    }),
  );
});

it.effect("catches up after startup without polling after success", () =>
  Effect.gen(function* () {
    const { relay, secrets, secretReads, catchUp, publications } = yield* makeTestRelay({
      catchUpThreads: [shell()],
    });
    yield* relay.start();
    yield* TestClock.adjust("1 second");
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 1);
    assert.equal(publications.length, 1);
    assert.include(publications[0]?.state, {
      threadId: THREAD_ID,
      projectTitle: "Project",
      threadTitle: "Thread",
      phase: "running",
    });

    yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("false"));
    yield* relay.requestCatchUp();
    yield* TestClock.adjust("1 second");
    assert.equal(catchUp.activitySnapshotReads, 1);

    yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
    yield* relay.requestCatchUp();
    yield* TestClock.adjust("1 second");
    assert.equal(catchUp.activitySnapshotReads, 2);

    const readsBeforeIdle = secretReads.length;
    // Stay under the heartbeat interval: a running thread is re-published every few minutes.
    yield* TestClock.adjust("3 minutes");
    assert.equal(catchUp.activitySnapshotReads, 2);
    assert.equal(secretReads.length, readsBeforeIdle);

    yield* secrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-2"),
    );
    yield* relay.requestCatchUp();
    yield* TestClock.adjust("1 second");
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 3);
    assert.equal(publications.length, 2);
    assert.equal(publications[1]?.state?.threadId, THREAD_ID);
  }),
);
