import { answersRequest, type ClientMessageHandler } from "./context.js";

// Only a connection of the turn's account answers its mask request (#4594).
export const handleMaskResponse: ClientMessageHandler<"mask_response"> = (ctx, msg) => {
  // Decoded here rather than in the tool: the boundary already validated
  // the base64 and its size, so the backend gets bytes it can trust.
  ctx.host.coordinator
    .claimMask(msg.requestId, answersRequest(ctx, msg.turnId))
    ?.resolve(Uint8Array.from(Buffer.from(msg.maskPng, "base64")));
};

export const handleMaskError: ClientMessageHandler<"mask_error"> = (ctx, msg) => {
  ctx.host.coordinator
    .claimMask(msg.requestId, answersRequest(ctx, msg.turnId))
    ?.reject(
      new Error(
        msg.code === "cancelled"
          ? `The user did not mark an area${msg.message ? `: ${msg.message}` : ""}`
          : msg.message || "The mask editor failed",
      ),
    );
};
