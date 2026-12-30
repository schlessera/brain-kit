/**
 * Keeps what a person typed during takeover out of the agent's next view.
 *
 * Typed text stays in this object only, and is dropped once a later view is
 * clean. It cannot recognise text a page redraws, encodes or says aloud.
 */
import type { CDPSession } from "puppeteer-core";

export type Withheld =
  | "typed-field-still-filled"
  | "typed-text-on-page"
  | "typed-into-unreadable-frame"
  | "page-unreadable";
const plain = (text: string) => text.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();

export class HumanEntry {
  #fields = new Map<number, { objectId: string; text: string }>();
  #frame = false;
  #failed = false;

  constructor(private readonly cdp: CDPSession) {}

  /** Call after each human text or key event has been dispatched. */
  async typed(text: string): Promise<void> {
    try {
      const { result } = await this.cdp.send("Runtime.evaluate", {
        expression:
          "(()=>{let e=document.activeElement;while(e?.shadowRoot?.activeElement)e=e.shadowRoot.activeElement;while(e?.contentDocument?.activeElement)e=e.contentDocument.activeElement;return e})()",
      });
      if (!result.objectId) return;
      if (result.className === "HTMLIFrameElement") {
        this.#frame = true;
        return;
      }
      const { node } = await this.cdp.send("DOM.describeNode", { objectId: result.objectId });
      const known = this.#fields.get(node.backendNodeId);
      this.#fields.set(node.backendNodeId, {
        objectId: result.objectId,
        text: (known?.text ?? "") + text,
      });
    } catch {
      this.#failed = true;
    }
  }

  /** Null when the agent may see the page; otherwise why it may not. */
  async withheld(): Promise<Withheld | null> {
    if (this.#fields.size === 0 && !this.#frame && !this.#failed) return null;
    try {
      for (const { objectId } of this.#fields.values()) {
        const { result } = await this.cdp
          .send("Runtime.callFunctionOn", {
            objectId,
            returnByValue: true,
            functionDeclaration:
              "function(){return this.isConnected&&!!(this.value??this.textContent)}",
          })
          // A field from a page that has gone cannot be on screen.
          .catch(() => ({ result: { value: false } }));
        if (result.value) return "typed-field-still-filled";
      }
      const { strings, documents } = await this.cdp.send("DOMSnapshot.captureSnapshot", {
        computedStyles: [],
      });
      const page = strings.map(plain);
      const typed = [...this.#fields.values()]
        .map((field) => plain(field.text))
        .filter((text) => text.length >= 4);
      if (typed.some((text) => page.some((shown) => shown.includes(text))))
        return "typed-text-on-page";
      if (this.#frame && documents[0]!.nodes.nodeName?.some((index) => strings[index] === "IFRAME"))
        return "typed-into-unreadable-frame";
      if (this.#failed) return "page-unreadable";
      this.#fields.clear();
      this.#frame = false;
      return null;
    } catch {
      return "page-unreadable";
    }
  }
}
