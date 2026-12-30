/** Browser access for one owner's chat session, per the 2026-11-02 rulings. */
export type AccessSetting = "always" | "never" | "ask";
export type AccessAnswer = "allow" | "decline" | null;

export class BrowserAccess {
  #grant: { owner: string; chat: string; policy: number } | null = null;

  /** `policy` returns the current setting and its revision on every check. */
  constructor(
    private readonly policy: () => { setting: AccessSetting; revision: number },
    private readonly ask: (request: { owner: string; chat: string }) => Promise<AccessAnswer>,
  ) {}

  /** Checked before launch and again before every browser operation. */
  async admit(owner: string, chat: string): Promise<boolean> {
    const { setting, revision } = this.policy();
    if (setting !== "ask") return setting === "always";
    if (this.#covers(owner, chat, revision)) return true;
    const answer = await this.ask({ owner, chat }).catch(() => null);
    // The answer counts only if the policy it was given under still stands.
    const now = this.policy();
    if (answer !== "allow" || now.setting !== "ask" || now.revision !== revision) return false;
    this.#grant = { owner, chat, policy: revision };
    return true;
  }

  revoke(): void {
    this.#grant = null;
  }

  #covers(owner: string, chat: string, revision: number): boolean {
    return (
      this.#grant?.owner === owner && this.#grant.chat === chat && this.#grant.policy === revision
    );
  }
}
