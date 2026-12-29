import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { until as untilCondition } from "../../../tests/helpers/until.js";
import { runtimeHookPhases } from "./fixtures/runtime-hook-phases";
import { runtimePackageBuild } from "./fixtures/runtime-package-build";
import {
  answers,
  app,
  browser,
  clearHostDrafts,
  device,
  executablePath,
  newChat,
  openTracker,
  origin,
  port,
  press,
  probe,
  restartHost,
  runs,
  send,
  settleCase,
  startCase,
  setUp,
  tearDown,
  terminalRecovery,
  until,
  type ApprovalInput,
} from "./parallel-sessions-harness";

// The parallel-sessions proof (#953, harness in parallel-sessions-harness.ts),
// split by case (#5808): on every surface and for every decision, a
// disconnected approval send is refused and recovers for one explicit decision.
let server: ReturnType<typeof Bun.serve> | undefined;
const hook = runtimeHookPhases("parallel-sessions-approval-recovery-runtime.test.ts");
beforeAll(
  () =>
    setUp((repo) => runtimePackageBuild(repo, ["ui-react", "ui-server", "core"], hook), {
      hook,
      get: () => server,
      set: (next) => {
        server = next;
      },
    }),
  240_000,
);
beforeEach(startCase);
afterEach(settleCase);
afterAll(tearDown);

describe.skipIf(!executablePath)("mounted parallel sessions", () => {
  for (const run of runs) {
    for (const surface of ["Chat", "Actions", "Subagent"] as const) {
      for (const decision of surface === "Actions"
        ? (["Allow", "Deny", "Always allow"] as const)
        : (["Allow", "Deny"] as const)) {
        test(`${run.name}: ${surface} ${decision} refuses a disconnected approval send and recovers for one explicit decision`, async () => {
          const a = await device(run);
          const approve = `${surface === "Subagent" ? "Subapprove" : decision === "Always allow" ? "Remember" : "Approve"}: Seal the crew's ears (${run.name}, ${surface}, ${decision})`;
          const question = `Ask user: Choose the harbour (${run.name}, ${surface}, ${decision})`;
          let sessionId = "";
          try {
            // Another pending session is never settled by this decision.
            await send(run, a.page, question);
            await a.page.locator("[data-ask-waiting]").first().waitFor();
            const otherId = (await probe(a.page, (p) => p.activeSessionId()))!;
            await newChat(run, a.page);
            await send(run, a.page, approve);
            await a.page.locator("[data-approval-card]").waitFor();
            sessionId = (await probe(a.page, (p) => p.activeSessionId()))!;
            const original = a.approvals
              .map(({ frame }) => frame)
              .find(
                (frame) => frame.type === "tool_approval_request" && frame.sessionId === sessionId,
              );
            if (original?.type !== "tool_approval_request")
              throw new Error("Missing original permission request");
            expect(original.turnId, "the original request is turn-bound").toBeTruthy();
            if (surface === "Subagent") {
              // Leave/open through the real tracker so recovery is observed
              // for this run too; a never-left active turn has no tracker.
              await newChat(run, a.page);
              await openTracker(run, a.page, sessionId);
              await press(run, a.page.getByRole("button", { name: /^Prepare the wax/ }));
              await a.page
                .getByRole("button", { name: "Back", exact: true })
                .locator("../..")
                .locator(`[data-approval-card][data-tool-use-id="${original.toolUseId}"]`)
                .waitFor();
            } else {
              await a.page.reload();
              await until(a.page, "p?.connected()");
              await a.page.locator("[data-restored-approval]").waitFor();
              if (surface === "Actions") {
                await press(
                  run,
                  a.page
                    .getByRole("tab", { name: /^Actions/ })
                    .locator("visible=true")
                    .first(),
                );
                await until(a.page, "p.view() === 'activity'");
              }
            }
            const controls =
              surface === "Subagent"
                ? a.page
                    .getByRole("button", { name: "Back", exact: true })
                    .locator("../..")
                    .locator(`[data-approval-card][data-tool-use-id="${original.toolUseId}"]`)
                : a.page;
            const target = controls.getByRole("button", {
              name: decision === "Always allow" ? /^Always allow\b/ : decision,
              exact: true,
            });
            await target.waitFor();
            const replies = () =>
              a.approvals.filter(
                ({ event, frame }) =>
                  event === "framesent" && ["tool_approval", "tool_denial"].includes(frame.type),
              );
            const tools = () =>
              a.page.evaluate(
                (id) =>
                  (
                    window as unknown as {
                      __parallel: {
                        approvalTools: (
                          id: string,
                        ) => Array<{ id: string; status: string; readOnly?: string }>;
                      };
                    }
                  ).__parallel.approvalTools(id),
                sessionId,
              );
            expect(
              (await tools()).filter(
                (tool) => tool.id === original.toolUseId && tool.status === "pending_approval",
              ),
              "the original pending tool is populated before the fault",
            ).toHaveLength(1);
            await until(a.page, "p.connected()");
            const readPolicy = async () => {
              const response = await fetch(`${origin}/api/tool-permissions`);
              expect(response.status, "the host supplies the remembered policy").toBe(200);
              const policy = (await response.json()) as { tools: string[] };
              expect(
                Array.isArray(policy.tools),
                "the policy response is populated with its tools field",
              ).toBe(true);
              return policy;
            };
            const policy = await readPolicy();
            server!.stop(true);
            server = undefined;
            await until(a.page, "!p.connected()");
            await press(run, target);
            expect(replies(), "a disconnected decision sends no permission frame").toHaveLength(0);
            expect(answers.has(approve), "the host did not accept an offline decision").toBe(false);
            if (surface === "Actions") {
              expect(
                await a.page
                  .locator('[aria-live="polite"]')
                  .filter({ hasText: /^(Allowed|Denied|Always allowed)/ })
                  .count(),
                "a refused send prints no accepted or policy-write receipt",
              ).toBe(0);
            }
            expect(
              (await tools()).filter(
                (tool) => tool.id === original.toolUseId && tool.status === "pending_approval",
              ),
              "a refused send leaves the original tool pending",
            ).toHaveLength(1);
            expect(
              await target.count(),
              "a refused send retains the explicit decision control",
            ).toBe(1);
            const clicks = await a.page.evaluate(
              () => (window as unknown as { __approvalTouches: ApprovalInput[] }).__approvalTouches,
            );
            expect(
              clicks.filter(
                (event) => event.type === "click" && event.target?.trim().startsWith(decision),
              ),
              "the real offline activation reached its handler",
            ).toHaveLength(1);
            server = Bun.serve({
              hostname: "127.0.0.1",
              port,
              fetch: app!.fetch,
              websocket: app!.websocket,
            });
            await until(a.page, "p.connected()", 30_000);
            await target.waitFor();
            // Wait for the actual host resume/recovery, not only socket-open.
            await until(
              a.page,
              `p.views().some((v) => v.sessionId === ${JSON.stringify(sessionId)} && v.settled && v.state === "needs_you")`,
            );
            const response = await fetch(`${origin}/api/sessions/${sessionId}/recovery`);
            expect(await response.json()).toMatchObject({
              sessionId,
              latest: { turnId: original.turnId, state: "running" },
              pending: [
                { kind: "approval", requestId: original.toolUseId, turnId: original.turnId },
              ],
            });
            expect(replies(), "reconnect never replays the refused decision").toHaveLength(0);
            expect(await readPolicy(), "a refused send wrote no remembered policy").toEqual(policy);
            expect(
              (await tools()).filter(
                (tool) =>
                  tool.id === original.toolUseId &&
                  tool.status === "pending_approval" &&
                  !tool.readOnly,
              ),
              "the recovered original request remains answerable",
            ).toHaveLength(1);
            await press(run, target);
            await untilCondition(
              () => answers.has(approve),
              "the backend settled the original decision",
              5_000,
            );
            expect(
              replies(),
              "one explicit online decision sends only one permission frame",
            ).toHaveLength(1);
            expect(replies()[0]!.frame).toMatchObject({
              type: decision === "Deny" ? "tool_denial" : "tool_approval",
              toolUseId: original.toolUseId,
              turnId: original.turnId,
              channel: "card",
              ...(decision === "Always allow" ? { always: true } : {}),
            });
            expect(answers.get(approve), "the backend settled the original decision").toBe(
              decision === "Deny" ? "deny" : "allow",
            );
            await until(
              a.page,
              `p.views().some((v) => v.sessionId === ${JSON.stringify(sessionId)} && v.state === "done")`,
            );
            const terminal = await terminalRecovery(a.approvals, sessionId, original.turnId!);
            expect(terminal).toMatchObject({
              sessionId,
              latest: { turnId: original.turnId, state: "terminal", outcome: "success" },
              pending: [],
            });
            expect(answers.has(question), "the other question remains unanswered").toBe(false);
            expect(
              (await probe(a.page, (p) => p.views())).find((v) => v.sessionId === otherId),
            ).toMatchObject({ state: "needs_you", pendingKind: "question", cleared: false });
            expect(replies(), "completion sends no duplicate decision").toHaveLength(1);
            if (decision === "Always allow")
              expect(
                await readPolicy(),
                "only the explicit online decision wrote policy",
              ).toMatchObject({ tools: expect.arrayContaining(["Read"]) });
          } catch (error) {
            console.error(
              "Refused approval diagnostic",
              JSON.stringify({
                run: run.name,
                surface,
                decision,
                runtime: Bun.version,
                browser: browser!.version(),
                frames: a.approvals,
                profileReads: a.profileReads,
                composer: await a.page
                  .evaluate(() => ({
                    value: (
                      document.querySelector(
                        "textarea[data-composer]",
                      ) as HTMLTextAreaElement | null
                    )?.value,
                    placeholder: document
                      .querySelector("textarea[data-composer]")
                      ?.getAttribute("placeholder"),
                    visibleText: document.body.innerText.slice(-4000),
                    send: [...document.querySelectorAll('[role="button"][aria-label="Send"]')].map(
                      (node) => ({ disabled: node.getAttribute("aria-disabled") }),
                    ),
                  }))
                  .catch(() => null),
                tools: await a.page.evaluate(
                  (id) =>
                    (
                      window as unknown as {
                        __parallel: { approvalTools: (id: string) => unknown };
                      }
                    ).__parallel.approvalTools(id),
                  sessionId,
                ),
              }),
            );
            throw error;
          } finally {
            await a.context.close();
            await restartHost();
            if (decision === "Always allow")
              await fetch(`${origin}/api/tool-permissions/Read`, {
                method: "DELETE",
                headers: { origin },
              });
            await clearHostDrafts();
          }
        }, 120_000);
      }
    }
  }
});
