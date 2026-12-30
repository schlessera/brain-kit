/** Offline checks of the page relay's command list and disconnects (#3124). */
import { describe, expect, test } from "bun:test";
import { refuseRelayed, RelayedSession } from "./live-browser/relay.js";

describe("page relay", () => {
  test("only listed commands and web pages pass", () => {
    expect(refuseRelayed("Input.insertText")).toBeNull();
    expect(refuseRelayed("Page.navigate", { url: "https://ithaca.example/" })).toBeNull();
    for (const url of ["file:///data", "chrome://version", "javascript:1", undefined])
      expect(refuseRelayed("Page.navigate", { url })).toBe(
        "Only http and https pages can be opened",
      );
    for (const method of ["Network.getAllCookies", "Target.createTarget", "Browser.close"])
      expect(refuseRelayed(method)).toBe(`${method} is not relayed`);
  });

  test("losing the page host leaves unanswered commands unknown and refuses new ones", async () => {
    const session = new RelayedSession(() => {});
    const pending = session.send("Input.insertText", { text: "Argo" }).then(
      () => "done",
      (error: Error) => error.message,
    );
    expect(session.disconnected()).toBe(1);
    expect(await pending).toContain("effect is unknown");
    expect(
      await session.send("Page.enable").then(
        () => "done",
        (error: Error) => error.message,
      ),
    ).toBe("The page host is disconnected");
  });
});
