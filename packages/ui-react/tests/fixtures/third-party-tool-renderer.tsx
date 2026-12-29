// A tool renderer as someone outside this repo writes it: only public entries,
// and every `ToolCallView` field, each optional one handled when it is missing.
import type { RendererPack, ToolCallView } from "@schlessera/brain-ui-sdk/client";

const seconds = ({ startedAt, endedAt }: ToolCallView) =>
  startedAt === undefined || endedAt === undefined
    ? "no timing"
    : `${(endedAt - startedAt) / 1000} seconds at the oars`;

export const oarsPack: RendererPack = {
  backend: "odyssey",
  renderers: [
    {
      match: "row_ship",
      label: ({ bridgeTool }) => (bridgeTool ? `Rowing (${bridgeTool})` : "Rowing"),
      summary: ({ input }) => (typeof input.harbour === "string" ? `to ${input.harbour}` : null),
      meta: seconds,
      Input: ({ tool }) => (
        <p data-oars-input="">
          {tool.status ?? "no status"}: {tool.inputJson ?? "no streamed input"}
        </p>
      ),
      Output: ({ tool }) =>
        tool.output === undefined ? null : (
          <p data-oars-output="">
            {tool.isError ? "Ran aground: " : "Landed: "}
            {tool.output}
          </p>
        ),
    },
  ],
};
