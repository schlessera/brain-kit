import { locationErrorText } from "../frames.js";
import { answersRequest, type ClientMessageHandler } from "./context.js";

// Only a connection of the turn's account answers its location request (#4594).
export const handleLocationResponse: ClientMessageHandler<"location_response"> = (ctx, msg) => {
  ctx.host.coordinator
    .claimLocation(msg.requestId, answersRequest(ctx, msg.turnId))
    ?.resolve({ coords: msg.coords, timestamp: msg.timestamp });
};

export const handleLocationError: ClientMessageHandler<"location_error"> = (ctx, msg) => {
  ctx.host.coordinator
    .claimLocation(msg.requestId, answersRequest(ctx, msg.turnId))
    ?.reject(new Error(locationErrorText(msg.code, msg.message)));
};
