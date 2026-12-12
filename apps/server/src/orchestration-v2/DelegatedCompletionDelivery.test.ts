import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2Run,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import {
  derivePendingBackgroundWork,
  pendingBackgroundTurnItems,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Ref from "effect/Ref";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} satisfies ModelSelection;
const driver = ProviderDriverKind.make("codex");
const adapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for delegated settlement"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const seedParentWithTerminalTask = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly taskId: NodeId;
  readonly deliveryState: "pending" | "delivered" | "claimed" | "acknowledged" | "disposed";
  readonly completionWake?: "always" | "settled_only";
  readonly deliveryTaskIds?: ReadonlyArray<NodeId>;
  readonly parentRunStatus?: "running" | "completed" | "rolled_back";
  readonly siblingTasks?: ReadonlyArray<{
    readonly id: NodeId;
    readonly deliveryState: "delivered" | "claimed";
  }>;
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const providerThreadId = ProviderThreadId.make(
      `provider-thread:${String(input.threadId).replace("thread:", "")}`,
    );

    const projectTimestamp = DateTime.formatIso(input.now);
    yield* projects.apply({
      sequence: 0,
      eventId: EventId.make(`event:seed-project:${input.threadId}`),
      aggregateKind: "project",
      aggregateId: input.projectId,
      occurredAt: projectTimestamp,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: "Delegated completion delivery",
        workspaceRoot: `/workspace/${input.projectId}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: projectTimestamp,
        updatedAt: projectTimestamp,
      },
    });

    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:seed-create:${input.threadId}`),
      threadId: input.threadId,
      projectId: input.projectId,
      title: "Delegated completion delivery",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });

    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-projection:${input.threadId}`),
      events: [
        {
          id: EventId.make(`event:seed-provider-thread:${input.threadId}`),
          type: "provider-thread.updated",
          threadId: input.threadId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId: null,
            appThreadId: input.threadId,
            ownerNodeId: input.rootNodeId,
            nativeThreadRef: {
              driver,
              nativeId: `native:${input.threadId}`,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: input.now,
            updatedAt: input.now,
          },
        },
        {
          id: EventId.make(`event:seed-run:${input.threadId}`),
          type: "run.updated",
          threadId: input.threadId,
          runId: input.runId,
          nodeId: input.rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: input.runId,
            threadId: input.threadId,
            ordinal: 1,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`message:seed-user:${input.threadId}`),
            rootNodeId: input.rootNodeId,
            activeAttemptId: null,
            status: input.parentRunStatus ?? "running",
            requestedAt: input.now,
            startedAt: input.now,
            completedAt: (input.parentRunStatus ?? "running") === "running" ? null : input.now,
            checkpointId: null,
            contextHandoffId: null,
            delegatedCompletion: {
              disposition: "open",
              nextGeneration: 2,
              delivery:
                input.deliveryTaskIds === undefined
                  ? null
                  : {
                      generation: 1,
                      messageId: MessageId.make(`message:delegated-delivery:${input.threadId}`),
                      taskIds: input.deliveryTaskIds,
                    },
            },
          },
        },
        ...[
          { id: input.taskId, deliveryState: input.deliveryState },
          ...(input.siblingTasks ?? []),
        ].map((task) => ({
          id: EventId.make(`event:seed-task:${input.threadId}:${task.id}`),
          type: "subagent.updated" as const,
          threadId: input.threadId,
          runId: input.runId,
          nodeId: task.id,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: task.id,
            threadId: input.threadId,
            runId: input.runId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned" as const,
            createdBy: "agent" as const,
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "Inspect the delivered ownership edge.",
            title: null,
            model: null,
            completionWake: input.completionWake ?? "settled_only",
            completionDelivery: {
              state: task.deliveryState,
              observedByRunId: task.deliveryState === "acknowledged" ? input.runId : null,
            },
            status: "completed" as const,
            result: "child finished",
            startedAt: input.now,
            completedAt: input.now,
            updatedAt: input.now,
          },
        })),
      ],
    });
  });

const reconcileCommandId = (name: string) => CommandId.make(`command:runtime-reconcile:${name}`);

const runEvent = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly now: DateTime.Utc;
  readonly providerThreadId?: ProviderThreadId;
  readonly userMessageId?: MessageId;
  readonly delegatedCompletion?: OrchestrationV2Run["delegatedCompletion"];
}) => ({
  id: EventId.make(`event:${input.runId}:${input.status}`),
  type: "run.updated" as const,
  threadId: input.threadId,
  runId: input.runId,
  providerInstanceId: modelSelection.instanceId,
  occurredAt: input.now,
  payload: {
    id: input.runId,
    threadId: input.threadId,
    ordinal: input.ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: input.providerThreadId ?? null,
    userMessageId: input.userMessageId ?? MessageId.make(`message:${input.runId}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: input.status,
    requestedAt: input.now,
    startedAt: input.now,
    completedAt: input.status === "running" ? null : input.now,
    checkpointId: null,
    contextHandoffId: null,
    ...(input.delegatedCompletion === undefined
      ? {}
      : { delegatedCompletion: input.delegatedCompletion }),
  },
});

const seedRestartCancelledChild = (input: {
  readonly parentThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly parentRunId: RunId;
  readonly rootNodeId: NodeId;
  readonly name: string;
  readonly completionWake: "always" | "settled_only";
  readonly continuationPending: boolean;
  readonly runStatus?: "cancelled" | "completed" | "interrupted";
  readonly lostWork?: OrchestrationV2Run["restartCancelledBackgroundWork"];
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const taskId = NodeId.make(`node:${input.name}`);
    const childThreadId = ThreadId.make(`thread:${input.name}`);
    const childRunId = RunId.make(`run:${input.name}:1`);
    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-child:${input.name}`),
      events: [
        {
          id: EventId.make(`event:${input.name}:thread`),
          type: "thread.created",
          threadId: childThreadId,
          occurredAt: input.now,
          payload: {
            createdBy: "agent",
            creationSource: "server",
            id: childThreadId,
            projectId: input.projectId,
            title: input.name,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: input.parentThreadId,
              relationshipToParent: "subagent",
              rootThreadId: input.parentThreadId,
            },
            forkedFrom: { type: "node", nodeId: taskId },
            createdAt: input.now,
            updatedAt: input.now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        },
        {
          id: EventId.make(`event:${input.name}:task`),
          type: "subagent.updated",
          threadId: input.parentThreadId,
          runId: input.parentRunId,
          nodeId: taskId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: taskId,
            threadId: input.parentThreadId,
            runId: input.parentRunId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId,
            nativeTaskRef: null,
            prompt: `Run ${input.name}.`,
            title: null,
            model: null,
            completionWake: input.completionWake,
            status: "running",
            result: null,
            startedAt: input.now,
            completedAt: null,
            updatedAt: input.now,
          },
        },
      ],
    });
    const childRun = runEvent({
      threadId: childThreadId,
      runId: childRunId,
      ordinal: 1,
      status: input.runStatus ?? "cancelled",
      now: input.now,
    });
    yield* eventSink.writeWithEffects({
      commandId: reconcileCommandId(input.name),
      events: [
        input.lostWork === undefined
          ? childRun
          : {
              ...childRun,
              payload: { ...childRun.payload, restartCancelledBackgroundWork: input.lostWork },
            },
      ],
      effects: input.continuationPending
        ? [
            {
              id: `effect:restart-continuation:${childRunId}`,
              commandId: reconcileCommandId(input.name),
              threadId: childThreadId,
              request: { type: "provider-runtime.continue", sourceRunId: childRunId },
            },
          ]
        : [],
    });
    return { taskId, childThreadId, childRunId };
  });

it.effect.each([
  "native-completed",
  "native-interrupted-disposed",
  "roster-cleared",
  "app-owned-completed",
  "app-owned-acknowledged",
  "recovery",
] as const)("settles delegated work after %s without another child run event", (transition) => {
  return Effect.gen(function* () {
    const offers = yield* Ref.make<ProviderContinuationRequests.ProviderContinuationRequest[]>([]);
    const offered = yield* Deferred.make<void>();
    const layerReplay = ProviderReplayHarness.layerWithRegistry(
      { name: "delegated-completion-settlement" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        runEffectWorker: false,
        databaseLayer: SqlitePersistence.layerMemory,
        continuationRequests: Layer.succeed(
          ProviderContinuationRequests.ProviderContinuationRequests,
          {
            offer: (request) =>
              Ref.update(offers, (current) => [...current, request]).pipe(
                Effect.andThen(Deferred.succeed(offered, undefined)),
                Effect.asVoid,
              ),
            take: Effect.never,
          },
        ),
      },
    );
    const layerTest = Layer.merge(
      layerReplay,
      ProjectStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const parentThreadId = ThreadId.make(`thread:settlement-${transition}`);
      const projectId = ProjectId.make(`project:settlement-${transition}`);
      const parentRunId = RunId.make(`run:settlement-${transition}`);
      const rootNodeId = NodeId.make(`node:settlement-${transition}`);
      yield* seedParentWithTerminalTask({
        threadId: parentThreadId,
        projectId,
        runId: parentRunId,
        rootNodeId,
        taskId: NodeId.make(`node:settlement-seed-${transition}`),
        deliveryState: "acknowledged",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId,
        projectId,
        parentRunId,
        rootNodeId,
        name: `settlement-child-${transition}`,
        completionWake: "always",
        continuationPending: false,
        now,
      });
      const control = yield* seedRestartCancelledChild({
        parentThreadId,
        projectId,
        parentRunId,
        rootNodeId,
        name: `settlement-control-${transition}`,
        completionWake: "settled_only",
        continuationPending: false,
        now,
      });
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const task = parent.subagents.find((row) => row.id === child.taskId)!;
      const disposed = transition === "native-interrupted-disposed" || transition === "recovery";
      const nested = {
        ...task,
        id: NodeId.make(`node:nested-${transition}`),
        threadId: child.childThreadId,
        runId: child.childRunId,
        childThreadId: null,
        origin: transition.startsWith("app-owned")
          ? ("app_owned" as const)
          : ("provider_native" as const),
        ...(transition === "app-owned-acknowledged"
          ? {
              status: "completed" as const,
              completionDelivery: { state: "pending" as const, observedByRunId: null },
            }
          : {}),
      };
      const providerThread = {
        ...parent.providerThreads[0]!,
        id: ProviderThreadId.make(`provider-thread:settlement-child-${transition}`),
        appThreadId: child.childThreadId,
        pendingBackgroundTasks: [
          { taskId: "background-command", kind: "command" as const, awaited: true as const },
        ],
      };
      const parentRun = parent.runs.find((row) => row.id === parentRunId)!;
      yield* eventSink.write({
        commandId: reconcileCommandId(`settlement-setup-${transition}`),
        events: [
          {
            ...runEvent({
              threadId: parentThreadId,
              runId: parentRunId,
              ordinal: 1,
              status: "completed",
              now,
            }),
            payload: {
              ...parentRun,
              status: "completed",
              completedAt: now,
              delegatedCompletion: {
                disposition: disposed ? "disposed" : "open",
                nextGeneration: 1,
                delivery: null,
              },
            },
          },
          {
            id: EventId.make(`event:settlement-item-${transition}`),
            type: "turn-item.updated",
            threadId: parentThreadId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`item:settlement-${transition}`),
              type: "subagent",
              threadId: parentThreadId,
              runId: parentRunId,
              nodeId: child.taskId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "running",
              title: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              subagentId: child.taskId,
              origin: "app_owned",
              driver,
              providerInstanceId: modelSelection.instanceId,
              childThreadId: child.childThreadId,
              prompt: task.prompt,
              result: null,
            },
          },
          {
            id: EventId.make(`event:settlement-control-ack-${transition}`),
            type: "subagent.updated",
            threadId: parentThreadId,
            occurredAt: now,
            payload: {
              ...parent.subagents.find((row) => row.id === control.taskId)!,
              completionDelivery: { state: "acknowledged", observedByRunId: parentRunId },
            },
          },
          ...(disposed
            ? [
                {
                  id: EventId.make(`event:settlement-disposed-${transition}`),
                  type: "subagent.updated" as const,
                  threadId: parentThreadId,
                  occurredAt: now,
                  payload: {
                    ...task,
                    completionDelivery: { state: "disposed" as const, observedByRunId: null },
                  },
                },
              ]
            : []),
          runEvent({
            threadId: child.childThreadId,
            runId: child.childRunId,
            ordinal: 1,
            status: "running",
            now,
          }),
          transition === "roster-cleared"
            ? {
                id: EventId.make(`event:settlement-roster-${transition}`),
                type: "provider-thread.updated",
                threadId: child.childThreadId,
                occurredAt: now,
                payload: providerThread,
              }
            : {
                id: EventId.make(`event:settlement-nested-${transition}`),
                type: "subagent.updated",
                threadId: child.childThreadId,
                occurredAt: now,
                payload: nested,
              },
        ],
      });
      const afterRoot = yield* eventSink.latestSequence();
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`event:settlement-answer-${transition}`),
            type: "message.updated",
            threadId: child.childThreadId,
            runId: child.childRunId,
            occurredAt: now,
            payload: {
              id: MessageId.make(`message:settlement-answer-${transition}`),
              threadId: child.childThreadId,
              runId: child.childRunId,
              nodeId: null,
              role: "assistant",
              text: "Nested work is finished.",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: now,
              updatedAt: now,
            },
          },
          runEvent({
            threadId: child.childThreadId,
            runId: child.childRunId,
            ordinal: 1,
            status: "completed",
            now,
          }),
          runEvent({
            threadId: control.childThreadId,
            runId: control.childRunId,
            ordinal: 1,
            status: "completed",
            now,
          }),
        ],
      });
      yield* eventSink.stream({ afterSequence: afterRoot, eventType: "subagent.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.id === control.taskId,
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* orchestrator.recoverDelegatedTasks;
      const waiting = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(waiting.subagents.find((row) => row.id === child.taskId)?.status, "running");
      assert.lengthOf(pendingBackgroundTurnItems(waiting), 1);
      const afterSequence = yield* eventSink.latestSequence();
      const settlement: OrchestrationV2DomainEvent =
        transition === "roster-cleared"
          ? {
              id: EventId.make(`event:settlement-end-${transition}`),
              type: "provider-thread.updated",
              threadId: child.childThreadId,
              occurredAt: now,
              payload: { ...providerThread, pendingBackgroundTasks: [] },
            }
          : {
              id: EventId.make(`event:settlement-end-${transition}`),
              type: "subagent.updated",
              threadId: child.childThreadId,
              occurredAt: now,
              payload: {
                ...nested,
                status: disposed ? "interrupted" : "completed",
                completedAt: now,
                ...(transition === "app-owned-acknowledged"
                  ? {
                      completionDelivery: {
                        state: "acknowledged",
                        observedByRunId: child.childRunId,
                      },
                    }
                  : {}),
              },
            };
      yield* eventSink.write({
        ...(transition === "recovery"
          ? { commandId: reconcileCommandId("settlement-recovery") }
          : {}),
        events: [settlement],
      });
      if (transition === "recovery") {
        const archived = (yield* orchestrator.getThreadProjection(child.childThreadId)).thread;
        yield* eventSink.write({
          commandId: reconcileCommandId("settlement-archive"),
          events: [
            {
              id: EventId.make("event:settlement-archive"),
              type: "thread.archived",
              threadId: child.childThreadId,
              occurredAt: now,
              payload: { ...archived, archivedAt: now },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
      }
      yield* eventSink.stream({ afterSequence, eventType: "context-transfer.created" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "context-transfer.created" &&
            stored.event.payload.sourceThreadId === child.childThreadId,
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      const finished = yield* orchestrator.getThreadProjection(parentThreadId);
      const result = finished.subagents.find((row) => row.id === child.taskId)!;
      assert.equal(result.status, "completed");
      assert.equal(result.result, "Nested work is finished.");
      assert.equal(result.completionDelivery?.state, disposed ? "disposed" : "claimed");
      assert.equal(
        finished.turnItems.find((row) => row.type === "subagent" && row.subagentId === child.taskId)
          ?.status,
        "completed",
      );
      assert.deepEqual(pendingBackgroundTurnItems(finished), []);
      assert.deepEqual(
        derivePendingBackgroundWork({ ...finished, latestRun: finished.runs[0] }),
        [],
      );
      if (!disposed) {
        yield* Deferred.await(offered);
        yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make(`command:settlement-ack-${transition}`),
          parentThreadId,
          taskId: child.taskId,
          observedByRunId: parentRunId,
        });
      }
      yield* orchestrator.recoverDelegatedTasks;
      assert.equal(
        (yield* orchestrator.getThreadProjection(parentThreadId)).contextTransfers.filter(
          (row) => row.sourceThreadId === child.childThreadId,
        ).length,
        1,
      );
      const recordedOffers = yield* Ref.get(offers);
      assert.lengthOf(recordedOffers, disposed ? 0 : 1);
      if (!disposed) {
        assert.equal(recordedOffers[0]?.threadId, parentThreadId);
        assert.equal(recordedOffers[0]?.delegatedCompletion?.parentRunId, parentRunId);
      }
    }).pipe(Effect.provide(layerTest));
  });
});
