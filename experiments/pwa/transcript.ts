import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
export function fixture(length: number): SessionHistoryMessage[] {
  let seed = 20260712;
  const reading = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % 10000;
  };
  return Array.from({ length }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content:
      "Log " +
      i +
      ". " +
      (i % 2
        ? "The night watch counted the oars and inspected the sail before the next crossing. "
        : "Check the stores on the ship and plan the next leg to Ithaca. "
      ).repeat(3),
    toolCalls:
      i % 4 === 3
        ? [
            {
              id: "watch-" + i,
              name: "Read",
              input: { path: "notes/voyage-" + i + ".csv" },
              output: Array.from({ length: 250 }, (_, j) =>
                [j, "Ithaca", "wind", reading(), "depth", reading(), "bearing", reading()].join(
                  ",",
                ),
              ).join("\n"),
            },
          ]
        : [],
  }));
}
