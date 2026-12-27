import { backgroundWorkNotification } from "@t3tools/provider-core/server/notification";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { queuedRunsInDeliveryOrder } from "./QueuedRunOrder.ts";

const at = (time: string) => DateTime.makeUnsafe(`2026-01-01T${time}Z`);
const delegatedCompletion = {
  generation: 1,
  parentRunId: "run:parent",
  taskIds: ["task:child"],
};
const notification = {
  source: { kind: "background_task" },
  outcome: "updated",
  summary: "Background activity updated",
};

describe("queued run delivery order", () => {
  it.each([
    ["completions", { delegatedCompletion }],
    ["wake notifications", { notification }],
  ])("delivers %s and queued messages in request order, keeping manual queue order", (_, kind) => {
    const projection = {
      messages: [
        { id: "message:old" },
        { id: "message:moved" },
        { id: "message:earlier-automatic", ...kind },
        { id: "message:later-automatic", ...kind },
      ],
      runs: [
        {
          id: "run:old",
          ordinal: 3,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:old",
        },
        {
          id: "run:moved",
          ordinal: 4,
          queuePosition: 1,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:moved",
        },
        {
          id: "run:earlier-automatic",
          ordinal: 2,
          queuePosition: 3,
          requestedAt: at("09:59:00"),
          status: "queued",
          userMessageId: "message:earlier-automatic",
        },
        {
          id: "run:later-automatic",
          ordinal: 5,
          queuePosition: 4,
          requestedAt: at("10:03:00"),
          status: "queued",
          userMessageId: "message:later-automatic",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:earlier-automatic",
      "run:moved",
      "run:old",
      "run:later-automatic",
    ]);
  });

  it.each([
    ["delegated completions", { delegatedCompletion }],
    [
      "mixed finished jobs with an unknown command exit",
      {
        notification: backgroundWorkNotification([
          { kind: "command", outcome: "unknown" },
          { kind: "subagent", outcome: "completed" },
        ]),
      },
    ],
    [
      "native command completions",
      { notification: { ...notification, source: { kind: "command" }, outcome: "completed" } },
    ],
    [
      "unknown-exit native command completions",
      { notification: { ...notification, source: { kind: "command" }, outcome: "unknown" } },
    ],
    [
      "mixed native terminal reports",
      {
        notification: {
          ...notification,
          source: { kind: "background_task" },
          outcome: "completed",
        },
      },
    ],
    [
      "native subagent completions",
      { notification: { ...notification, source: { kind: "subagent" }, outcome: "failed" } },
    ],
    [
      "pull request watch results",
      {
        notification: {
          ...notification,
          source: {
            kind: "monitor",
            pullRequest: {
              host: "github.com",
              repository: "example/project",
              number: 1,
              watchStartedAt: at("09:00:00"),
              headSha: null,
            },
          },
        },
      },
    ],
  ])("gives %s a bounded boost without changing manual message order", (_, kind) => {
    const projection = {
      messages: [
        { id: "message:old" },
        { id: "message:moved" },
        { id: "message:automatic", ...kind },
      ],
      runs: [
        {
          id: "run:old",
          ordinal: 1,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:old",
        },
        {
          id: "run:moved",
          ordinal: 2,
          queuePosition: 1,
          requestedAt: at("10:00:05"),
          status: "queued",
          userMessageId: "message:moved",
        },
        {
          id: "run:automatic",
          ordinal: 3,
          queuePosition: 3,
          requestedAt: at("10:00:20"),
          status: "queued",
          userMessageId: "message:automatic",
        },
      ],
    };
    const order = () => queuedRunsInDeliveryOrder(projection as never).map((run) => run.id);

    expect(order()).toEqual(["run:automatic", "run:moved", "run:old"]);

    // New automatic arrivals eventually stop passing the oldest waiting message lane.
    projection.runs[2]!.requestedAt = at("10:00:36");
    expect(order()).toEqual(["run:moved", "run:old", "run:automatic"]);
  });

  it.each([
    { source: { kind: "system" }, outcome: "completed" },
    { source: { kind: "monitor" }, outcome: "updated" },
    { source: { kind: "delegated_task", taskIds: ["task:child"] }, outcome: "updated" },
    { source: { kind: "command" }, outcome: "updated" },
    { source: { kind: "background_task" }, outcome: "updated" },
    { source: { kind: "background_task" }, outcome: "unknown" },
  ])("does not boost unrelated notifications: $source.kind / $outcome", (notice) => {
    const projection = {
      messages: [
        { id: "message:user" },
        { id: "message:notice", notification: { ...notification, ...notice } },
      ],
      runs: [
        {
          id: "run:user",
          ordinal: 1,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:user",
        },
        {
          id: "run:notice",
          ordinal: 2,
          requestedAt: at("10:00:10"),
          status: "queued",
          userMessageId: "message:notice",
        },
      ],
    };
    expect(queuedRunsInDeliveryOrder(projection as never).map((run) => run.id)).toEqual([
      "run:user",
      "run:notice",
    ]);
  });

  it.each([
    { source: { kind: "system" }, outcome: "completed" },
    { source: { kind: "delegated_task", taskIds: ["task:child"] }, outcome: "updated" },
  ])(
    "lets completions pass an older ordinary $source.kind notice, retaining class order",
    (notice) => {
      const projection = {
        messages: [
          { id: "message:user" },
          { id: "message:ordinary", notification: { ...notification, ...notice } },
          {
            id: "message:completion",
            notification: { ...notification, source: { kind: "command" }, outcome: "completed" },
          },
          { id: "message:later-ordinary", notification: { ...notification, ...notice } },
          {
            id: "message:later-completion",
            notification: { ...notification, source: { kind: "subagent" }, outcome: "completed" },
          },
        ],
        runs: ["user", "ordinary", "completion", "later-ordinary", "later-completion"].map(
          (name, index) => ({
            id: `run:${name}`,
            ordinal: index + 1,
            queuePosition: index + 1,
            requestedAt: at(`10:00:${String(index * 5).padStart(2, "0")}`),
            status: "queued",
            userMessageId: `message:${name}`,
          }),
        ),
      };
      expect(queuedRunsInDeliveryOrder(projection as never).map((run) => run.id)).toEqual([
        "run:completion",
        "run:later-completion",
        "run:user",
        "run:ordinary",
        "run:later-ordinary",
      ]);
    },
  );

  it("keeps manual queue order for queued messages when history holds automatic ones", () => {
    const projection = {
      messages: [
        { id: "message:delivered-wake", notification },
        { id: "message:first" },
        { id: "message:moved" },
      ],
      runs: [
        {
          id: "run:delivered-wake",
          ordinal: 1,
          requestedAt: at("09:00:00"),
          status: "completed",
          userMessageId: "message:delivered-wake",
        },
        {
          id: "run:first",
          ordinal: 2,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:first",
        },
        {
          id: "run:moved",
          ordinal: 3,
          queuePosition: 1,
          requestedAt: at("10:01:00"),
          status: "queued",
          userMessageId: "message:moved",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:moved",
      "run:first",
    ]);
  });

  it("keeps request order for a wake saved behind a later completion", () => {
    // Positions an older server saved after moving the message to the end of the queue: it put
    // completions first and counted the wake as a message.
    const projection = {
      messages: [
        { id: "message:wake", notification },
        { id: "message:user" },
        { id: "message:completion", delegatedCompletion },
      ],
      runs: [
        {
          id: "run:wake",
          ordinal: 1,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:wake",
        },
        {
          id: "run:user",
          ordinal: 2,
          queuePosition: 3,
          requestedAt: at("10:01:00"),
          status: "queued",
          userMessageId: "message:user",
        },
        {
          id: "run:completion",
          ordinal: 3,
          queuePosition: 1,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:completion",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:wake",
      "run:user",
      "run:completion",
    ]);
  });

  it("keeps a requeued wake ahead of the later wakes it was placed before", () => {
    const projection = {
      messages: [
        { id: "message:requeued", notification },
        { id: "message:waiting", notification },
      ],
      runs: [
        {
          id: "run:waiting",
          ordinal: 1,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:waiting",
        },
        {
          id: "run:requeued",
          ordinal: 2,
          queuePosition: 1,
          requestedAt: at("10:05:00"),
          status: "queued",
          userMessageId: "message:requeued",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:requeued",
      "run:waiting",
    ]);
  });
});
