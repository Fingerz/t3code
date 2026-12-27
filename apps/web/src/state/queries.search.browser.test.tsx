import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { AuthFilesystemReadScope, type AuthSessionState } from "@t3tools/contracts/auth";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../test/render";
import { projectContentSearch, projectEnvironment } from "./projects";
import { useProjectContentSearch, useProjectPathSearch } from "./queries";
import { environmentSession } from "./session";

const environmentId = EnvironmentId.make("local");
const cwd = "/repo";
const options = { caseSensitive: false, wholeWord: false, useRegex: false };
const filesFor = (query: string) =>
  projectEnvironment.searchEntries({ environmentId, input: { cwd, query, limit: 20 } });
const contentFor = (query: string) =>
  projectContentSearch({ environmentId, input: { cwd, query, limit: 500, ...options } });

function Searches({ query }: { query: string }) {
  const target = { environmentId, cwd, query };
  const files = useProjectPathSearch(target, 20);
  const content = useProjectContentSearch({ ...target, ...options });
  return (
    <output>
      {files.error ?? files.entries[0]?.path ?? "-"} |{" "}
      {content.error ?? content.matches[0]?.path ?? "-"}
    </output>
  );
}

function setup() {
  const session: AuthSessionState = {
    authenticated: true,
    scopes: [AuthFilesystemReadScope],
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "test",
    },
  };
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(
        environmentSession.sessionStateAtom(environmentId),
        AsyncResult.success(session),
        { skipInitialRun: true },
      ),
    ],
  });
  return {
    [Symbol.dispose]: () => registry.dispose(),
    ui: (query: string) => (
      <RegistryContext.Provider value={registry}>
        <Searches query={query} />
      </RegistryContext.Provider>
    ),
    answer: (query: string) =>
      act(() => {
        registry.ensureNode(filesFor(query)).setInitialValue(
          AsyncResult.success({
            entries: [{ path: query + ".ts", kind: "file" }],
            truncated: false,
          }),
        );
        registry.ensureNode(contentFor(query)).setInitialValue(
          AsyncResult.success({
            matches: [{ path: query + ".md", lineNumber: 1, lineContent: query, matchRanges: [] }],
            truncated: false,
          }),
        );
      }),
    fail: (query: string) =>
      act(() => {
        const cause = Cause.fail(new Error("Search failed"));
        registry.ensureNode(filesFor(query)).setInitialValue(AsyncResult.failure(cause));
        registry.ensureNode(contentFor(query)).setInitialValue(AsyncResult.failure(cause));
      }),
  };
}

it("keeps the first answer when another letter was typed before it arrived", async () => {
  // Control the debounce timer from the first render.
  using _timers = fakeTimers();
  using search = setup();
  await using screen = await render(search.ui(""));
  const output = screen.getByRole("status");
  await screen.rerender(search.ui("a"));
  await act(() => vi.runOnlyPendingTimers());
  await screen.rerender(search.ui("ab"));
  await search.answer("a");
  await expect.element(output).toHaveTextContent("a.ts | a.md");
  await act(() => vi.runOnlyPendingTimers());
  await expect.element(output).toHaveTextContent("a.ts | a.md");
  await search.answer("ab");
  await expect.element(output).toHaveTextContent("ab.ts | ab.md");
});

it("drops results and errors on clear even if the next search starts immediately", async () => {
  // Control the debounce timer from the first render.
  using _timers = fakeTimers();
  using search = setup();
  await using screen = await render(search.ui(""));
  const output = screen.getByRole("status");
  await screen.rerender(search.ui("a"));
  await act(() => vi.runOnlyPendingTimers());
  await search.answer("a");
  await expect.element(output).toHaveTextContent("a.ts | a.md");
  await screen.rerender(search.ui(" "));
  await expect.element(output).toHaveTextContent("- | -");
  await screen.rerender(search.ui("b"));
  await expect.element(output).toHaveTextContent("- | -");
  await act(() => vi.runOnlyPendingTimers());
  await expect.element(output).toHaveTextContent("- | -");
  await search.fail("b");
  await expect.element(output).toHaveTextContent("Search failed | Search failed");
  await screen.rerender(search.ui(""));
  await expect.element(output).toHaveTextContent("- | -");
  await screen.rerender(search.ui("c"));
  await expect.element(output).toHaveTextContent("- | -");
});
