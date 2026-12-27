import type { RunId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as McpSchema from "effect/ai/McpSchema";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

export class QueuedCoordinatorAdvisory extends Context.Service<
  QueuedCoordinatorAdvisory,
  {
    readonly append: (
      result: McpSchema.CallToolResult,
      caller: McpInvocationContext.McpThreadCaller,
    ) => Effect.Effect<McpSchema.CallToolResult>;
  }
>()("t3/mcp/QueuedCoordinatorAdvisory") {}

const make = Effect.gen(function* () {
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const observed = yield* Ref.make(new Map<string, ReadonlySet<RunId>>());
  return QueuedCoordinatorAdvisory.of({
    append: Effect.fn("QueuedCoordinatorAdvisory.append")(function* (result, caller) {
      if (Option.isNone(projections)) return result;
      const store = projections.value;
      const pending = yield* Effect.gen(function* () {
        const { runs } = yield* store.getThreadRecords(caller.threadId, ["runs"], {
          runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
        });
        const busy = runs.find((run) => run.status !== "queued");
        if (busy === undefined) return undefined;
        const now = yield* DateTime.now;
        const queued = runs.filter(
          (run) =>
            run.status === "queued" &&
            run.queueHeld !== true &&
            DateTime.toEpochMillis(now) - DateTime.toEpochMillis(run.requestedAt) >= 30_000,
        );
        if (queued.length === 0) return undefined;
        const messages = yield* store.getMessagesById(
          caller.threadId,
          queued.map((run) => run.userMessageId),
        );
        const deliveries = queued.filter((run) => {
          const message = messages.get(run.userMessageId);
          if (message?.delegatedCompletion !== undefined) return true;
          const notice = message?.notification;
          if (!notice) return false;
          const source = notice.source;
          if (source.kind === "monitor")
            return source.pullRequest !== undefined || (source.otherPullRequests?.length ?? 0) > 0;
          return (
            (source.kind === "subagent" || source.kind === "delegated_task") &&
            (notice.outcome === "completed" ||
              notice.outcome === "failed" ||
              notice.outcome === "cancelled")
          );
        });
        return { busy, deliveries };
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (pending === undefined || pending.deliveries.length === 0) return result;
      const key = `${caller.threadId}:${caller.providerSessionId}:${pending.busy.id}`;
      const count = yield* Ref.modify(observed, (previous) => {
        const seen = previous.get(key) ?? new Set<RunId>();
        const fresh = pending.deliveries.filter((run) => !seen.has(run.id));
        if (fresh.length === 0) return [0, previous];
        const next = new Map(previous);
        next.delete(key);
        next.set(key, new Set([...seen, ...fresh.map((run) => run.id)]));
        // Keep deduplication bounded even when many provider sessions come and go.
        if (next.size > 256) next.delete(next.keys().next().value!);
        return [fresh.length, next];
      });
      if (count === 0) return result;
      return new McpSchema.CallToolResult({
        ...result,
        content: [
          ...result.content,
          {
            type: "text",
            text: `${count} queued PR or delegation ${count === 1 ? "update has" : "updates have"} waited at least 30 seconds. Finish any independent work, then end this turn to process the queue. No polling is needed.`,
          },
        ],
      });
    }),
  });
});

export const layer = Layer.effect(QueuedCoordinatorAdvisory, make);
