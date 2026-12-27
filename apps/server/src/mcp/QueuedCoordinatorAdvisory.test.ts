import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentId, EventId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
  Layer.provideMerge(McpServer.McpServer.layer),
  Layer.provideMerge(
    ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provideMerge(SqlitePersistence.layerMemory),
    ),
  ),
);

it.effect(
  "advises once across tools only for overdue automatic completions behind a busy turn",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const server = yield* McpServer.McpServer;
      const threadId = ThreadId.make("coordinator");
      const now = yield* DateTime.now;
      yield* store.apply({
        id: EventId.make("thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: makeThread(threadId, now),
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
      for (const [index, run] of [
        busy,
        monitor,
        delegated,
        held,
        manual,
        unrelated,
        progress,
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
                                number: 1,
                                watchStartedAt: DateTime.formatIso(now),
                                headSha: null,
                              },
                            },
                    outcome: run === progress ? "updated" : "completed",
                    summary: "Completed",
                  },
                }),
          }),
        });
      }
      const invocation: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("environment"),
        requestNamespace: "session",
        thread: {
          threadId,
          providerSessionId: "session",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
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
      yield* TestClock.adjust(29_999);
      expect(yield* call()).toEqual(result);
      yield* TestClock.adjust(1);
      const advised = yield* call();
      expect(advised.structuredContent).toEqual(result.structuredContent);
      expect(advised.content).toEqual([
        ...result.content,
        {
          type: "text",
          text: expect.stringContaining("2 queued PR or delegation updates"),
        },
      ]);
      expect(yield* call("second")).toEqual(result);
      expect(yield* call("second", { ...invocation, thread: undefined })).toEqual(result);
      yield* store.apply({
        id: EventId.make("busy-completed"),
        type: "run.updated",
        threadId,
        runId: busy.id,
        occurredAt: now,
        payload: { ...busy, status: "completed" },
      });
      expect(yield* call()).toEqual(result);
    }).pipe(Effect.provide(layerTest)),
);
