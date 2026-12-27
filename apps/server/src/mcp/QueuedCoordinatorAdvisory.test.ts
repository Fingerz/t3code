import { expect, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentId, EventId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as TestClock from "effect/testing/TestClock";

import { makeMessage, makeRun, makeThread } from "../../testkit/PersistenceFixtures.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as QueuedCoordinatorAdvisory from "./QueuedCoordinatorAdvisory.ts";

const firstToolkit = Toolkit.make(
  Tool.make("first", { success: Schema.Struct({ value: Schema.Number }) }),
);
const secondToolkit = Toolkit.make(
  Tool.make("second", { success: Schema.Struct({ value: Schema.Number }) }),
);
const registration = Layer.mergeAll(
  McpHttpServer.toolkitRegistration(
    firstToolkit,
    McpToolAccess.toLayer(firstToolkit, {
      first: McpToolAccess.reads(() => Effect.succeed({ value: 42 })),
    }),
  ),
  McpHttpServer.toolkitRegistration(
    secondToolkit,
    McpToolAccess.toLayer(secondToolkit, {
      second: McpToolAccess.reads(() => Effect.succeed({ value: 42 })),
    }),
  ),
);
const layerTest = registration.pipe(
  Layer.provideMerge(QueuedCoordinatorAdvisory.layer),
  Layer.provideMerge(McpServer.McpServer.layer),
  Layer.provideMerge(
    ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provideMerge(SqlitePersistence.layerMemory),
    ),
  ),
);

it.effect(
  "delivers schema-compatible bounded coordinator reminders for current overdue completions",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const server = yield* McpServer.McpServer;
      const threadId = ThreadId.make("coordinator");
      const now = yield* DateTime.now;
      const advisory = yield* QueuedCoordinatorAdvisory.QueuedCoordinatorAdvisory;
      using reads = vi.spyOn(store, "getThreadRecords");
      const watchLink = (number: number): ThreadPullRequestLink => ({
        host: "github.com",
        repository: "example/project",
        number,
        url: `https://github.com/example/project/pull/${number}`,
        source: "agent",
        linkedAt: DateTime.formatIso(now),
        snapshot: null,
        stack: null,
        watch: {
          startedAt: DateTime.formatIso(now),
          headSha: number === 3 ? "aaaaaaa" : null,
          failedChecks: [],
          passedChecks: [],
          passed: false,
          remarksThrough: DateTime.formatIso(now),
          remarkIds: [],
          conflicting: false,
          wakes: 0,
          ...(number === 3 ? {} : { checksPending: false }),
        },
      });
      const thread = makeThread(threadId, now, { pullRequests: [watchLink(1), watchLink(3)] });
      yield* store.apply({
        id: EventId.make("thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      });
      const busy = makeRun(threadId, RunId.make("busy"), now, { status: "running" });
      const monitor = makeRun(threadId, RunId.make("monitor"), now, { status: "queued" });
      const delegated = makeRun(threadId, RunId.make("delegated"), now, { status: "queued" });
      const held = makeRun(threadId, RunId.make("held"), now, {
        status: "queued",
        queueHeld: true,
      });
      const manual = makeRun(threadId, RunId.make("manual"), now, { status: "queued" });
      const unrelated = makeRun(threadId, RunId.make("unrelated"), now, { status: "queued" });
      const progress = makeRun(threadId, RunId.make("progress"), now, { status: "queued" });
      const stale = makeRun(threadId, RunId.make("stale"), now, { status: "queued" });
      const awaitingRead = makeRun(threadId, RunId.make("awaiting-read"), now, {
        status: "queued",
      });
      for (const [index, run] of [
        busy,
        monitor,
        delegated,
        held,
        manual,
        unrelated,
        progress,
        stale,
        awaitingRead,
      ].entries()) {
        yield* store.apply({
          id: EventId.make(`run:${run.id}`),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: { ...run, ordinal: index + 1 },
        });
        yield* store.apply({
          id: EventId.make(`message:${run.id}`),
          type: "message.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: makeMessage(threadId, run.userMessageId, now, {
            role: "user",
            runId: run.id,
            ...(run === manual || run === busy
              ? {}
              : {
                  notification: {
                    source:
                      run === delegated || run === progress
                        ? { kind: "subagent" }
                        : run === unrelated
                          ? { kind: "monitor" }
                          : {
                              kind: "monitor",
                              pullRequest: {
                                host: "github.com",
                                repository: "example/project",
                                number: run === stale ? 2 : run === awaitingRead ? 3 : 1,
                                watchStartedAt: DateTime.formatIso(now),
                                headSha: run === awaitingRead ? "aaaaaaa" : null,
                              },
                            },
                    outcome: run === progress ? "updated" : "completed",
                    summary: "Completed",
                  },
                }),
          }),
        });
      }
      const caller = {
        threadId,
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("codex"),
      };
      const invocation: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("environment"),
        requestNamespace: "session",
        thread: caller,
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const client = McpSchema.McpServerClient.of({
        clientId: 1,
        clientCapabilities: {},
        clientInfo: { name: "test", version: "1" },
        protocolVersion: "2025-06-18",
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
        getClient: Effect.die("unused"),
      });
      const call = (name = "first", scope = invocation) =>
        server
          .callTool({ name, arguments: {} })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const result = yield* call();
      expect(result.structuredContent).toEqual({ value: 42 });
      expect(
        server.tools.find(({ tool }) => tool.name === "first")?.tool.outputSchema,
      ).toMatchObject({
        additionalProperties: true,
      });
      expect(yield* call("second")).toEqual(result);
      expect(reads).toHaveBeenCalledTimes(1);
      yield* TestClock.adjust(29_999);
      expect(yield* call()).toEqual(result);
      yield* TestClock.adjust(1);
      const incompatible = [
        { output: new McpSchema.CallToolResult({ ...result, isError: true }), schema: undefined },
        { output: result, schema: { type: "object", additionalProperties: false } },
        {
          output: new McpSchema.CallToolResult({
            ...result,
            structuredContent: { value: 42, coordinatorAdvisory: "tool-owned" },
          }),
          schema: undefined,
        },
      ];
      for (const { output, schema } of incompatible) {
        expect(yield* advisory.append(output, caller, schema)).toEqual(output);
      }
      const advised = yield* call();
      expect(advised.structuredContent).toEqual({
        value: 42,
        coordinatorAdvisory: expect.stringContaining(
          "For the main agent coordinating this thread:",
        ),
      });
      expect(reads).toHaveBeenCalledTimes(3);
      expect(advised.content).toEqual([
        ...result.content,
        {
          type: "text",
          text: expect.stringContaining("2 queued PR or delegation updates"),
        },
      ]);
      expect(yield* call("second")).toEqual(result);
      expect(yield* call("second", { ...invocation, thread: undefined })).toEqual(result);
      expect(reads).toHaveBeenCalledTimes(3);
      for (let notice = 0; notice < 2; notice++) {
        yield* TestClock.adjust(30_000);
        expect((yield* call("second")).structuredContent).toEqual(advised.structuredContent);
      }
      yield* TestClock.adjust(30_000);
      expect(yield* call()).toEqual(result);
      yield* store.apply({
        id: EventId.make("monitor-held"),
        type: "run.updated",
        threadId,
        runId: monitor.id,
        occurredAt: now,
        payload: { ...monitor, ordinal: 2, queueHeld: true },
      });
      yield* TestClock.adjust(1_000);
      expect(yield* call()).toEqual(result);
      yield* store.apply({
        id: EventId.make("monitor-released"),
        type: "run.updated",
        threadId,
        runId: monitor.id,
        occurredAt: now,
        payload: { ...monitor, ordinal: 2 },
      });
      yield* TestClock.adjust(30_000);
      expect(yield* call()).toEqual(result);
      yield* store.apply({
        id: EventId.make("busy-completed"),
        type: "run.updated",
        threadId,
        runId: busy.id,
        occurredAt: now,
        payload: { ...busy, status: "completed" },
      });
      yield* TestClock.adjust(1_000);
      expect(yield* call()).toEqual(result);
      const newNow = yield* DateTime.now;
      const newBusy = makeRun(threadId, RunId.make("new-busy"), newNow, {
        status: "running",
        ordinal: 10,
      });
      yield* store.apply({
        id: EventId.make("new-busy"),
        type: "run.updated",
        threadId,
        runId: newBusy.id,
        occurredAt: newNow,
        payload: newBusy,
      });
      yield* TestClock.adjust(29_999);
      expect(yield* call()).toEqual(result);
      yield* TestClock.adjust(1);
      expect(yield* call()).toEqual(result);
      yield* TestClock.adjust(30_000);
      expect(
        yield* call("first", {
          ...invocation,
          thread: { ...caller, providerSessionId: "replacement" },
        }),
      ).toEqual(result);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["queued", "completed"] as const)(
  "counts earlier updates when the final watch notice is fresh and %s",
  (endingStatus) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const advisory = yield* QueuedCoordinatorAdvisory.QueuedCoordinatorAdvisory;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("ended-watch");
      const stamp = {
        host: "github.com",
        repository: "example/project",
        number: 1,
        watchStartedAt: DateTime.formatIso(now),
        headSha: null,
      };
      const watch = {
        startedAt: stamp.watchStartedAt,
        headSha: null,
        failedChecks: [],
        passedChecks: [],
        passed: false,
        remarksThrough: stamp.watchStartedAt,
        remarkIds: [],
        conflicting: false,
        wakes: 0,
        checksPending: false,
      };
      yield* store.apply({
        id: EventId.make("thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: makeThread(threadId, now, {
          pullRequests: [
            {
              host: stamp.host,
              repository: "Example/Project",
              number: 1,
              url: "https://github.com/example/project/pull/1",
              source: "agent",
              linkedAt: stamp.watchStartedAt,
              snapshot: null,
              stack: null,
              endedWatch: watch,
            },
          ],
        }),
      });
      for (const [index, [id, status, at]] of (
        [
          ["busy", "running", now],
          ["earlier", "queued", now],
          ["ending", endingStatus, DateTime.add(now, { seconds: 29 })],
        ] as const
      ).entries()) {
        const run = makeRun(threadId, RunId.make(id), at, { status, ordinal: index + 1 });
        yield* store.apply({
          id: EventId.make(`run:${id}`),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: at,
          payload: run,
        });
        yield* store.apply({
          id: EventId.make(`message:${id}`),
          type: "message.updated",
          threadId,
          runId: run.id,
          occurredAt: at,
          payload: makeMessage(threadId, run.userMessageId, at, {
            role: "user",
            runId: run.id,
            ...(id === "busy"
              ? {}
              : {
                  notification: {
                    source: {
                      kind: "monitor",
                      pullRequest: {
                        ...stamp,
                        ...(id === "ending"
                          ? { watchEnded: true, repository: "Example/Project" }
                          : {}),
                      },
                    },
                    outcome: "completed",
                    summary: "Update",
                  },
                }),
          }),
        });
      }
      yield* TestClock.adjust(30_000);
      const result = yield* advisory.append(new McpSchema.CallToolResult({ content: [] }), {
        threadId,
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      expect(result.content).toEqual([
        { type: "text", text: expect.stringContaining("1 queued PR or delegation update") },
      ]);
    }).pipe(Effect.provide(layerTest)),
);
