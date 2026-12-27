/**
 * `PendingFollowUps`'s markup and vocabulary (D52 §3, #1002), rendered on the
 * server with no document at all. Geometry, focus, the popover, the sheet and
 * real input are `tests/visual/pending-follow-ups.visual.tsx`'s, in Chromium.
 */
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { longFollowUp, pendingFollowUps } from "../fixtures/follow-ups.js";
import { ComposerRow } from "../src/chrome/ComposerRow.js";
import {
  PendingFollowUps,
  followUpLabel,
  type PendingFollowUp,
  type PendingFollowUpsProps,
} from "../src/chrome/PendingFollowUps.js";

const render = (node: React.ReactElement) => renderToStaticMarkup(<ComposerRow right={node} />);
const names = (html: string) =>
  [...html.matchAll(/aria-label="([^"]*)"/g)].map((m) => m[1]!.replace(/&#x27;/g, "'"));

describe("PendingFollowUps", () => {
  test("renders on a server, with no document, whatever it holds", () => {
    expect(typeof (globalThis as { document?: unknown }).document).toBe("undefined");
    expect(() =>
      render(
        <PendingFollowUps followUps={[]} announcement="Follow-up queued" announcementKey={1} />,
      ),
    ).not.toThrow();
    expect(() => render(<PendingFollowUps followUps={pendingFollowUps} />)).not.toThrow();
  });

  test("none draws nothing in the half", () => {
    expect(render(<PendingFollowUps followUps={[]} />)).toContain('data-row-half="right"></div>');
  });

  test("one or two draw a pill each, oldest first, named with their place and state", () => {
    const html = render(<PendingFollowUps followUps={pendingFollowUps.slice(0, 2)} />);
    expect(names(html)).toEqual([
      "Pending follow-ups",
      "Pending follow-up 1 of 2: Winds from Aeolus. Not yet received by the agent.",
      "Pending follow-up 2 of 2: Count the timber again once…. Not yet received by the agent.",
    ]);
    expect(html.match(/>pending</g)).toHaveLength(2);
    // The full text is in the markup, as each pill's description, hidden.
    expect(html).toContain(pendingFollowUps[1]!.text.replace(/'/g, "&#x27;"));
    expect(html.match(/aria-describedby="/g)).toHaveLength(2);
    expect(html.match(/data-follow-up-text="" hidden=""/g)).toHaveLength(2);
  });

  test("three or more draw the oldest pill and a summary of the rest", () => {
    const html = render(<PendingFollowUps followUps={[...pendingFollowUps, longFollowUp]} />);
    expect(names(html)).toEqual([
      "Pending follow-ups",
      "Pending follow-up 1 of 6: Winds from Aeolus. Not yet received by the agent.",
      "5 pending follow-ups. Open list.",
    ]);
    expect(html).toContain("+5 pending");
  });

  test("with the keyboard up, one summary counts them all", () => {
    expect(
      names(render(<PendingFollowUps followUps={pendingFollowUps.slice(0, 2)} keyboardOpen />)),
    ).toEqual(["Pending follow-ups", "2 pending follow-ups. Open list."]);
    const one = render(<PendingFollowUps followUps={pendingFollowUps.slice(0, 1)} keyboardOpen />);
    expect(names(one)[1]).toBe("1 pending follow-up. Open list.");
    expect(one).toContain(">1 pending<");
  });

  test("a wait no pill of its own shows is in the summary, with the time left (#6571)", () => {
    const waiting = { id: pendingFollowUps[0]!.id, seconds: 65 };
    const typing = render(
      <PendingFollowUps followUps={pendingFollowUps.slice(0, 2)} keyboardOpen waiting={waiting} />,
    );
    expect(typing).toContain(">2 pending · 1:05<");
    expect(names(typing)[1]).toBe("2 pending follow-ups. The queue waits for an edit. Open list.");
    // Here the first pill is an edit whose follow-up has gone.
    const left = render(
      <PendingFollowUps
        followUps={pendingFollowUps.slice(0, 2)}
        edit={{ id: "fu-gone", draft: "Ask Circe", dirty: true, left: "It was not saved." }}
        waiting={waiting}
      />,
    );
    expect(left).toContain(">+2 pending · 1:05<");
    expect(names(left)[2]).toBe("2 pending follow-ups. The queue waits for an edit. Open list.");
  });

  test("with deletion offered, every pill says that it opens the list (#6568)", () => {
    const html = render(
      <PendingFollowUps followUps={pendingFollowUps.slice(0, 2)} onDelete={() => {}} />,
    );
    expect(names(html).slice(1)).toEqual([
      "Pending follow-up 1 of 2: Winds from Aeolus. Not yet received by the agent. Open list.",
      "Pending follow-up 2 of 2: Count the timber again once…. Not yet received by the agent. Open list.",
    ]);
  });

  test("a pill says that its edit is not saved, or that the queue waits for one (#6571)", () => {
    const [winds, timber] = pendingFollowUps as [PendingFollowUp, PendingFollowUp];
    const said = (props: Partial<PendingFollowUpsProps>) =>
      names(
        render(
          <PendingFollowUps
            followUps={pendingFollowUps.slice(0, 2)}
            onEdit={() => {}}
            {...props}
          />,
        ),
      )[1];
    const edit = { id: winds.id, draft: "Ask Aeolus twice", dirty: true };
    const name = "Pending follow-up 1 of 2: Winds from Aeolus.";
    expect(said({ edit })).toBe(`${name} Your edit of it is not saved. Open list.`);
    expect(said({ waiting: { id: winds.id, seconds: 65 } })).toBe(
      `${name} The queue waits for an edit of it. Open list.`,
    );
    // An open edit with nothing typed, and somebody else's hold on the other one, change nothing here.
    expect(said({ edit: { ...edit, dirty: false }, waiting: { id: timber.id, seconds: 65 } })).toBe(
      `${name} Not yet received by the agent. Open list.`,
    );
    expect(said({ edit: { ...edit, left: "Your change was not saved." } })).toBe(
      "Unsaved edit. Your change was not saved. Open list.",
    );
  });

  test("a list that can be reordered is opened by every pill, once there are two (#6569)", () => {
    const pills = (n: number) =>
      names(
        render(<PendingFollowUps followUps={pendingFollowUps.slice(0, n)} onMove={() => {}} />),
      ).slice(1);
    for (const n of [2, 3]) for (const name of pills(n)) expect(name).toEndWith(" Open list.");
    // One has no other place, and the text it opens to is all there is.
    expect(pills(1)).toEqual([
      "Pending follow-up 1 of 1: Winds from Aeolus. Not yet received by the agent.",
    ]);
  });

  test("a follow-up whose text was left unsaved is listed once, also while the host lists it (#6569)", () => {
    const [winds] = pendingFollowUps as [PendingFollowUp, PendingFollowUp];
    const edit = {
      id: winds.id,
      draft: "Ask twice",
      dirty: true,
      left: "Your change was not saved.",
    };
    const html = render(
      <PendingFollowUps followUps={pendingFollowUps.slice(0, 2)} onEdit={() => {}} edit={edit} />,
    );
    expect(names(html).slice(1)).toEqual([
      "Unsaved edit. Your change was not saved. Open list.",
      "Pending follow-up 1 of 1: Count the timber again once…. Not yet received by the agent. Open list.",
    ]);
  });

  test("the time left never reads less than nothing, and never a second early", () => {
    const html = (seconds: number) =>
      render(
        <PendingFollowUps
          followUps={pendingFollowUps.slice(0, 1)}
          onEdit={() => {}}
          waiting={{ id: pendingFollowUps[0]!.id, seconds }}
        />,
      );
    for (const [seconds, clock] of [
      [120, "2:00"],
      [64.2, "1:05"],
      [0.4, "0:01"],
      [-3, "0:00"],
    ] as const)
      expect(html(seconds)).toContain(`editing · ${clock}`);
  });

  test("a label is the start of the prompt until a model supplies one", () => {
    expect(followUpLabel("Add two more jars of water to the raft list.")).toBe(
      "Add two more jars of…",
    );
    expect(followUpLabel("  Steer   home  ")).toBe("Steer home");
    expect(followUpLabel("")).toBe("Follow-up");
  });
});
