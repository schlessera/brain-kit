/** A loopback TCP relay with added delay and a fixed rate, both ways. */
import type { Socket } from "bun";

export interface LinkShape {
  name: string;
  roundTripMs: number;
  downKbps: number;
  upKbps: number;
}
/** Synthetic shapes. They are not measurements of any mobile network. */
export const LINKS: LinkShape[] = [
  { name: "loopback", roundTripMs: 0, downKbps: Infinity, upKbps: Infinity },
  { name: "60 ms, 12/5 Mbit/s", roundTripMs: 60, downKbps: 12_000, upKbps: 5_000 },
  { name: "200 ms, 1.5/0.5 Mbit/s", roundTripMs: 200, downKbps: 1_500, upKbps: 500 },
];

class Lane {
  #free = 0;
  #queue: { at: number; data: Buffer }[] = [];
  #timer: ReturnType<typeof setTimeout> | undefined;
  constructor(
    private readonly delay: number,
    private readonly kbps: number,
    private readonly out: () => Socket<unknown> | null,
  ) {}
  push(data: Buffer): void {
    // Split so a large frame arrives over time, as it would on a slow link.
    for (let i = 0; i < data.length; i += 1400) {
      const part = data.subarray(i, i + 1400);
      this.#free = Math.max(this.#free, performance.now()) + (part.length * 8) / this.kbps;
      this.#queue.push({ at: this.#free + this.delay, data: part });
    }
    this.#pump();
  }
  #pump(): void {
    clearTimeout(this.#timer);
    const socket = this.out();
    if (!socket) return void (this.#timer = setTimeout(() => this.#pump(), 2));
    while (this.#queue[0] && this.#queue[0].at <= performance.now()) {
      const head = this.#queue[0];
      const wrote = Math.max(0, socket.write(head.data));
      if (wrote < head.data.length) {
        head.data = head.data.subarray(wrote);
        break;
      }
      this.#queue.shift();
    }
    if (this.#queue[0])
      this.#timer = setTimeout(
        () => this.#pump(),
        Math.max(1, this.#queue[0].at - performance.now()),
      );
  }
}

export function shapeLink(target: number, shape: LinkShape) {
  interface Data {
    up: Lane;
    down: Lane;
    remote: Socket<unknown> | null;
  }
  const server = Bun.listen<Data>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(client) {
        const delay = shape.roundTripMs / 2;
        const data: Data = {
          remote: null,
          up: new Lane(delay, shape.upKbps, () => data.remote),
          down: new Lane(delay, shape.downKbps, () => client),
        };
        client.data = data;
        void Bun.connect({
          hostname: "127.0.0.1",
          port: target,
          socket: {
            open: (remote) => void (data.remote = remote),
            data: (_remote, bytes) => data.down.push(Buffer.from(bytes)),
            close: () => void client.end(),
          },
        });
      },
      data: (client, bytes) => client.data.up.push(Buffer.from(bytes)),
      close: (client) => void client.data.remote?.end(),
    },
  });
  return { port: server.port, stop: () => server.stop(true) };
}
