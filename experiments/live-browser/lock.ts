/**
 * Exclusive input ownership for one browser session (#3121, #3123).
 *
 * The server holds this state. A command names the generation it was issued
 * under; every ownership change starts a new generation, so a late or replayed
 * command from either side is refused instead of reaching the page.
 */
export type Owner = "agent" | "human";
export type Refusal =
  | "human-holds-input"
  | "agent-holds-input"
  | "stale-generation"
  | "not-the-controller"
  | "observe-first";
export type Outcome = "done" | "not-executed" | "unknown";

export class InputLock {
  #owner: Owner = "agent";
  #generation = 1;
  #controller: string | null = null;
  #needsObservation = true;
  #running = new Set<Operation>();

  get state() {
    return {
      owner: this.#owner,
      generation: this.#generation,
      controllerConnected: this.#controller !== null,
      needsObservation: this.#needsObservation,
    };
  }

  /** The agent may act only while it owns input and has seen the current page. */
  admitAgent(generation: number): Refusal | null {
    if (this.#owner !== "agent") return "human-holds-input";
    if (generation !== this.#generation) return "stale-generation";
    return this.#needsObservation ? "observe-first" : null;
  }

  admitHuman(controller: string, generation: number): Refusal | null {
    if (this.#owner !== "human") return "agent-holds-input";
    if (controller !== this.#controller) return "not-the-controller";
    return generation === this.#generation ? null : "stale-generation";
  }

  /** Starts a new generation at once, then waits for a dispatched agent step. */
  async takeOver(controller: string, settleMs: number) {
    this.#owner = "human";
    this.#controller = controller;
    this.#generation++;
    const running = [...this.#running];
    const outcomes = await Promise.all(running.map((operation) => operation.settle(settleMs)));
    return { generation: this.#generation, outcomes };
  }

  /** Losing the controller never returns input to the agent. */
  disconnect(controller: string): void {
    if (controller !== this.#controller) return;
    this.#controller = null;
    this.#generation++;
  }

  handBack(controller: string, generation: number): Refusal | null {
    const refusal = this.admitHuman(controller, generation);
    if (refusal) return refusal;
    this.#owner = "agent";
    this.#controller = null;
    this.#generation++;
    this.#needsObservation = true;
    return null;
  }

  /** Records that the agent received a fresh observation in this generation. */
  observed(generation: number): Refusal | null {
    if (this.#owner !== "agent") return "human-holds-input";
    if (generation !== this.#generation) return "stale-generation";
    this.#needsObservation = false;
    return null;
  }

  begin(generation: number): Operation | Refusal {
    const refusal = this.admitAgent(generation);
    if (refusal) return refusal;
    const operation = new Operation(
      () => this.admitAgent(generation) === null,
      () => this.#running.delete(operation),
    );
    this.#running.add(operation);
    return operation;
  }
}

/** One agent action made of one or more browser input commands. */
export class Operation {
  #dispatched = false;
  #uncertain = false;
  #outcome = Promise.withResolvers<Outcome>();

  constructor(
    private readonly current: () => boolean,
    private readonly finished: () => void,
  ) {}

  /** Runs one step, or returns false when ownership has moved on. */
  async step(command: () => Promise<unknown>): Promise<boolean> {
    if (this.#uncertain || !this.current()) return false;
    this.#dispatched = true;
    await command();
    return true;
  }

  end(completed: boolean): Outcome {
    const outcome: Outcome = this.#uncertain
      ? "unknown"
      : completed
        ? "done"
        : this.#dispatched
          ? "unknown"
          : "not-executed";
    this.finished();
    this.#outcome.resolve(outcome);
    return outcome;
  }

  /** A step the browser does not confirm in time has an unknown effect. */
  async settle(ms: number): Promise<Outcome> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), ms);
    });
    const first = await Promise.race([this.#outcome.promise, late]);
    clearTimeout(timer);
    if (first !== "late") return first;
    this.#uncertain = true;
    return "unknown";
  }
}
