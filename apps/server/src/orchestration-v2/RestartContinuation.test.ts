import { assert, it } from "@effect/vitest";
import {
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerSettings from "../serverSettings.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const threadId = ThreadId.make("thread:restart");
const runId = RunId.make("run:restart");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const providerThreadId = ProviderThreadId.make("provider-thread:restart");
const sessionId = ProviderSessionId.make("session:restart");
const attemptId = RunAttemptId.make("attempt:restart");
const now = DateTime.makeUnsafe("2026-10-03T12:00:00.000Z");

function makeProjection() {
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("restart-project"),
      providerInstanceId: instanceId,
      archivedAt: null,
      deletedAt: null,
      lineage: { parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
    },
    runs: [
      {
        id: runId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-6" },
        providerThreadId,
        activeAttemptId: attemptId,
        status: "running",
        requestedAt: now,
        completedAt: null,
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        appThreadId: threadId,
        ownerNodeId: null,
        driver,
        providerInstanceId: instanceId,
        providerSessionId: sessionId,
        nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
        status: "active",
      },
    ],
    providerSessions: [
      { id: sessionId, driver, providerInstanceId: instanceId, status: "running" },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("turn:restart"),
        providerThreadId,
        runAttemptId: attemptId,
        status: "running",
      },
    ],
    runtimeRequests: [],
    attempts: [],
    nodes: [],
    subagents: [],
    messages: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
}

const cutMidTurn = () => {
  const base = makeProjection();
  return {
    ...base,
    runs: [
      {
        ...base.runs[0]!,
        status: "cancelled",
        completedAt: now,
        userMessageId: MessageId.make("message:user"),
      },
    ],
    providerTurns: [{ ...base.providerTurns[0]!, status: "cancelled" }],
  } as unknown as OrchestrationV2ThreadProjection;
};

const userQuestion = {
  id: MessageId.make("message:user"),
  text: "Why did the deploy fail?",
  attachments: [],
  createdBy: "user",
  creationSource: "web",
};

const automaticRunAfterRestart = (createdBy: "agent" | "user") => ({
  run: {
    id: RunId.make("run:automatic"),
    ordinal: 2,
    providerInstanceId: instanceId,
    providerThreadId,
    userMessageId: MessageId.make("message:automatic"),
    status: "running",
  },
  message: {
    id: MessageId.make("message:automatic"),
    text: "Delegated task finished.",
    attachments: [],
    createdBy,
    creationSource: "server",
  },
});

type DispatchCommand = Parameters<
  ThreadManagementService.ThreadManagementService["Service"]["dispatch"]
>[0];

const recordingThreads = (
  read: () => OrchestrationV2ThreadProjection,
  onDispatch: (command: DispatchCommand, dispatchCount: number) => void,
) => {
  const commands: Array<DispatchCommand> = [];
  const layer = Layer.merge(
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadRecords: () => Effect.sync(read),
      recoverDelegatedTask: () => Effect.void,
      dispatch: (command) => {
        commands.push(command);
        onDispatch(command, commands.length);
        return Effect.succeed({} as never);
      },
    }),
    ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
  );
  return { commands, layer };
};

const sentMessages = (commands: ReadonlyArray<DispatchCommand>) =>
  commands.map((command) =>
    command.type === "message.dispatch"
      ? [command.messageId, command.text, command.restartContinuationOfRunId]
      : [command.type],
  );

it.effect("re-sends the user's cut message when an automatic run took the thread first", () =>
  Effect.gen(function* () {
    const cut = cutMidTurn();
    for (const createdBy of ["agent", "user"] as const) {
      const later = automaticRunAfterRestart(createdBy);
      let projection = {
        ...cut,
        runs: [...cut.runs, later.run],
        messages: [userQuestion, later.message],
      } as unknown as OrchestrationV2ThreadProjection;
      const { commands, layer } = recordingThreads(
        () => projection,
        (command) => {
          if (command.type === "message.dispatch")
            projection = {
              ...projection,
              messages: [...projection.messages, { id: command.messageId } as never],
            };
        },
      );
      yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(Effect.provide(layer));
      yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(Effect.provide(layer));
      assert.deepEqual(
        sentMessages(commands),
        createdBy === "agent"
          ? [[MessageId.make(`message:restart-resend:${runId}`), userQuestion.text, undefined]]
          : [],
        createdBy,
      );
    }
  }),
);

it.effect("re-sends the user's message when an automatic run wins the race to resume", () =>
  Effect.gen(function* () {
    const cut = cutMidTurn();
    const later = automaticRunAfterRestart("agent");
    let projection = {
      ...cut,
      messages: [userQuestion],
    } as unknown as OrchestrationV2ThreadProjection;
    const { commands, layer } = recordingThreads(
      () => projection,
      (_command, dispatchCount) => {
        if (dispatchCount === 1)
          projection = {
            ...projection,
            runs: [...projection.runs, later.run],
            messages: [...projection.messages, later.message],
          } as unknown as OrchestrationV2ThreadProjection;
      },
    );
    yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(Effect.provide(layer));
    assert.deepEqual(sentMessages(commands), [
      [
        MessageId.make(`message:restart-continuation:${runId}`),
        "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.",
        runId,
      ],
      [MessageId.make(`message:restart-resend:${runId}`), userQuestion.text, undefined],
    ]);
  }),
);
