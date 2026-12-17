import type { ServerMessageHandlerMap } from "./types.js";

type MaskFrame = "mask_request" | "markup_request" | "secret_request" | "secret_request_closed";

export const maskFrameHandlers = {
  mask_request: (msg, context) => {
    // Opens the editor; the answer travels back from the component, because
    // only the user can say which part of the picture they meant.
    context.stores.mask.getState().open({
      requestId: msg.requestId,
      imagePath: msg.imagePath,
      ...(msg.instruction ? { instruction: msg.instruction } : {}),
      ...(msg.turnId ? { turnId: msg.turnId } : {}),
    });
  },
  markup_request: (msg, context) => {
    // The markup editor (#3975): drawn here, uploaded by the component.
    context.stores.markup.getState().open({
      requestId: msg.requestId,
      imagePath: msg.imagePath,
      ...(msg.instruction ? { instruction: msg.instruction } : {}),
      width: msg.width,
      height: msg.height,
      maxBytes: msg.maxBytes,
      uploadPath: msg.uploadPath,
      sourcePath: msg.sourcePath,
      ...(msg.turnId ? { turnId: msg.turnId } : {}),
    });
  },
  secret_request: (msg, context) => {
    // The secret capture card (#5703): the value is posted by the card, never sent here.
    context.stores.secrets.getState().open({
      requestId: msg.requestId,
      name: msg.name,
      purpose: msg.purpose,
      origins: [...msg.origins],
      placement: msg.placement,
      existing: msg.existing
        ? {
            origins: [...msg.existing.origins],
            placement: msg.existing.placement,
            updatedAt: msg.existing.updatedAt,
          }
        : null,
      submitPath: msg.submitPath,
      declinePath: msg.declinePath,
      ...(msg.turnId ? { turnId: msg.turnId } : {}),
    });
  },
  secret_request_closed: (msg, context) => {
    // Stored, declined (here or on another device) or withdrawn: the card closes.
    context.stores.secrets.getState().close(msg.requestId);
  },
} satisfies ServerMessageHandlerMap<MaskFrame>;
