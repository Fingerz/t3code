import type { RunId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as McpSchema from "effect/ai/McpSchema";

import { isDeliverablePullRequestWake } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

const CHECK_INTERVAL_MS = 1_000;
const ADVISORY_DELAY_MS = 30_000;
const MAX_NOTICES_PER_DELIVERY = 3;
const MAX_SESSIONS = 256;

// Effect's normal tool results allow additional properties. Explicitly closed schemas stay closed.
function allowsAdvisory(schema: unknown): boolean {
  if (schema === undefined || schema === true) return true;
  if (!Predicate.isObject(schema)) return false;
  if (
    schema.$ref !== undefined ||
    schema.not !== undefined ||
    schema.if !== undefined ||
    schema.patternProperties !== undefined ||
    schema.propertyNames !== undefined ||
    schema.dependentRequired !== undefined ||
    schema.dependentSchemas !== undefined ||
    schema.dependencies !== undefined ||
    schema.const !== undefined ||
    schema.enum !== undefined ||
    schema.minProperties !== undefined ||
    schema.maxProperties !== undefined ||
    (Array.isArray(schema.required) && schema.required.includes("coordinatorAdvisory")) ||
    schema.unevaluatedProperties !== undefined ||
    (Predicate.isObject(schema.properties) && "coordinatorAdvisory" in schema.properties) ||
    (schema.additionalProperties !== undefined && schema.additionalProperties !== true)
  )
    return false;
  return [schema.allOf, schema.anyOf, schema.oneOf].every(
    (branches) =>
      branches === undefined || (Array.isArray(branches) && branches.every(allowsAdvisory)),
  );
}

interface DeliveryNotice {
  readonly count: number;
  readonly lastAt: number;
}

export class QueuedCoordinatorAdvisory extends Context.Service<
  QueuedCoordinatorAdvisory,
  {
    readonly append: (
      result: McpSchema.CallToolResult,
      caller: McpInvocationContext.McpThreadCaller,
      outputSchema?: unknown,
    ) => Effect.Effect<McpSchema.CallToolResult>;
  }
>()("t3/mcp/QueuedCoordinatorAdvisory") {}

const make = Effect.gen(function* () {
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const observed = yield* Ref.make(new Map<string, ReadonlyMap<RunId, DeliveryNotice>>());
  const checkAfter = yield* Ref.make(new Map<string, number>());
  return QueuedCoordinatorAdvisory.of({
    append: Effect.fn("QueuedCoordinatorAdvisory.append")(function* (result, caller, outputSchema) {
      if (Option.isNone(projections) || result.isError) return result;
      const structured = result.structuredContent;
      if (
        structured !== undefined &&
        (!Predicate.isObject(structured) ||
          Array.isArray(structured) ||
          "coordinatorAdvisory" in structured ||
          !allowsAdvisory(outputSchema))
      )
        return result;
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const sessionKey = `${caller.threadId}:${caller.providerSessionId}`;
      const reservedUntil = now + CHECK_INTERVAL_MS;
      const check = yield* Ref.modify(checkAfter, (previous) => {
        if ((previous.get(sessionKey) ?? 0) > now) return [false, previous];
        const next = new Map(previous);
        next.delete(sessionKey);
        next.set(sessionKey, reservedUntil);
        if (next.size > MAX_SESSIONS) next.delete(next.keys().next().value!);
        return [true, next];
      });
      if (!check) return result;
      const store = projections.value;
      const pending = yield* Effect.gen(function* () {
        const { thread, runs } = yield* store.getThreadRecords(caller.threadId, ["runs"], {
          runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
        });
        yield* Ref.update(observed, (previous) => {
          const seen = previous.get(caller.threadId);
          if (seen === undefined) return previous;
          const queuedIds = new Set(
            runs.filter((run) => run.status === "queued").map((run) => run.id),
          );
          const next = new Map(previous);
          next.set(caller.threadId, new Map([...seen].filter(([id]) => queuedIds.has(id))));
          return next;
        });
        const busy = runs.find((run) => run.status !== "queued");
        if (busy === undefined) return undefined;
        const busySince = DateTime.toEpochMillis(busy.startedAt ?? busy.requestedAt);
        const waiting = runs.filter((run) => run.status === "queued" && run.queueHeld !== true);
        const dueAt = (run: (typeof waiting)[number]) =>
          Math.max(DateTime.toEpochMillis(run.requestedAt), busySince) + ADVISORY_DELAY_MS;
        const nextDueAt = Math.min(...waiting.map(dueAt).filter((due) => due > now));
        if (nextDueAt < reservedUntil) {
          yield* Ref.update(checkAfter, (previous) => {
            if (previous.get(sessionKey) !== reservedUntil) return previous;
            const next = new Map(previous);
            next.set(sessionKey, nextDueAt);
            return next;
          });
        }
        const queued = waiting.filter((run) => dueAt(run) <= now);
        if (queued.length === 0) return undefined;
        const messages = yield* store.getMessagesById(
          caller.threadId,
          queued.map((run) => run.userMessageId),
        );
        const stoppedWatches = [...messages.values()].flatMap((message) => {
          const source = message.notification?.source;
          if (source?.kind !== "monitor" || source.pullRequest === undefined) return [];
          return [source.pullRequest, ...(source.otherPullRequests ?? [])].filter(
            (stamp) =>
              stamp.watchEnded !== true &&
              threadPullRequestsOf(thread).some(
                (link) =>
                  link.source !== "stack-dismissed" &&
                  threadPullRequestKeysEqual(link, stamp) &&
                  link.watch === undefined &&
                  link.endedWatch?.startedAt === stamp.watchStartedAt,
              ),
          );
        });
        const endingMessages =
          stoppedWatches.length === 0
            ? []
            : (yield* store.getThreadRecords(caller.threadId, ["messages"], {
                monitorWatchEndsFor: stoppedWatches,
              })).messages;
        const projection = { thread, messages: [...messages.values(), ...endingMessages] };
        const deliveries = queued.filter((run) => {
          const message = messages.get(run.userMessageId);
          if (message?.delegatedCompletion !== undefined) return true;
          const notice = message?.notification;
          if (!notice) return false;
          const source = notice.source;
          if (source.kind === "monitor")
            return (
              (source.pullRequest !== undefined || (source.otherPullRequests?.length ?? 0) > 0) &&
              isDeliverablePullRequestWake(projection, run)
            );
          return (
            (source.kind === "subagent" || source.kind === "delegated_task") &&
            (notice.outcome === "completed" ||
              notice.outcome === "failed" ||
              notice.outcome === "cancelled")
          );
        });
        return { deliveries };
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (pending === undefined || pending.deliveries.length === 0) return result;
      const key = caller.threadId;
      const count = yield* Ref.modify(observed, (previous) => {
        const seen = previous.get(key) ?? new Map<RunId, DeliveryNotice>();
        const due = pending.deliveries.filter((run) => {
          const notice = seen.get(run.id);
          return (
            notice === undefined ||
            (notice.count < MAX_NOTICES_PER_DELIVERY && now - notice.lastAt >= ADVISORY_DELAY_MS)
          );
        });
        if (due.length === 0) return [0, previous];
        const notices = new Map(seen);
        for (const run of due) {
          notices.set(run.id, { count: (seen.get(run.id)?.count ?? 0) + 1, lastAt: now });
        }
        const next = new Map(previous);
        next.delete(key);
        next.set(key, notices);
        // Native subagents can share the coordinator's credential, so allow a bounded reminder.
        if (next.size > MAX_SESSIONS) next.delete(next.keys().next().value!);
        return [due.length, next];
      });
      if (count === 0) return result;
      const text = `For the main agent coordinating this thread: ${count} queued PR or delegation ${count === 1 ? "update has" : "updates have"} waited at least 30 seconds during this turn. Finish any independent work, then end this turn to process the queue. No polling is needed.`;
      return new McpSchema.CallToolResult({
        ...result,
        ...(structured === undefined
          ? {}
          : { structuredContent: { ...structured, coordinatorAdvisory: text } }),
        content: [...result.content, { type: "text", text }],
      });
    }),
  });
});

export const layer = Layer.effect(QueuedCoordinatorAdvisory, make);
