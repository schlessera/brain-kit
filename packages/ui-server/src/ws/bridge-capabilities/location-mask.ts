import { loadMaskFilename, type MaskBackend, type MaskFilename } from "../../agent/mask-names.js";
import type { BrainApplicationPolicy, LocationFix } from "@schlessera/brain-ui-sdk/server";
import {
  createMaskApplication,
  readMaskBase,
  type MaskBase,
} from "../../brain/mask-application.js";
import { ProviderMaskRefusedError } from "../../brain/provider-mask-refusal.js";
import { withTurnScope } from "../frames.js";
import type { BridgeContext, BridgeSlice, MakeBridgeOptions } from "./context.js";

/** Requests the browser answers itself: a location fix and a painted mask. */
export function createLocationAndMask(
  ctx: BridgeContext,
): BridgeSlice<"getLocation" | "requestMask"> {
  const { host, turn, turnId, principalId } = ctx;
  const { coordinator } = host;
  // Only a connection of the turn's account can answer (#4594).
  const answerable = () => host.clients.hasClients(host.turnAudience(principalId));
  return {
    getLocation: (options) => {
      if (!answerable()) {
        return Promise.reject(
          new Error(`No ${host.appName} client is connected to read the location from.`),
        );
      }
      const requestId = coordinator.nextLocationRequestId();
      return new Promise<LocationFix>((resolve, reject) => {
        const drained = coordinator.drainedReason(turn, turnId);
        if (drained !== undefined) return reject(new Error(drained));
        if (!coordinator.openLocation(requestId, { turn, turnId, resolve, reject })) {
          reject(new Error("Duplicate location request id"));
          return;
        }
        host.sendToTurnAudience(
          principalId,
          withTurnScope({ type: "location_request", requestId, options }, turn, turnId),
        );
        host.sendToTurnAudience(
          principalId,
          withTurnScope(
            { type: "status", status: "tool_executing", detail: "Requesting your location" },
            turn,
            turnId,
          ),
        );
      });
    },
    requestMask: (imagePath, instruction) => {
      if (!answerable()) {
        return Promise.reject(
          new Error(`No ${host.appName} client is connected to paint a mask in.`),
        );
      }
      const requestId = coordinator.nextMaskRequestId();
      return new Promise<Uint8Array>((resolve, reject) => {
        const drained = coordinator.drainedReason(turn, turnId);
        if (drained !== undefined) return reject(new Error(drained));
        if (!coordinator.openMask(requestId, { turn, turnId, resolve, reject })) {
          reject(new Error("Duplicate mask request id"));
          return;
        }
        host.sendToTurnAudience(
          principalId,
          withTurnScope({ type: "mask_request", requestId, imagePath, instruction }, turn, turnId),
        );
        host.sendToTurnAudience(
          principalId,
          withTurnScope(
            {
              type: "status",
              status: "tool_executing",
              detail: "Waiting for you to mark the area",
            },
            turn,
            turnId,
          ),
        );
      });
    },
  };
}

/**
 * Mask application for a Claude or pi turn that may apply to the brain: the
 * browser's mask request is kept as this turn's pending submission, and only
 * that exact submission may be applied. Wraps `requestMask`, the slice
 * `createLocationAndMask` returned.
 */
export function createMaskApplicationSlice(
  ctx: BridgeContext,
  root: string,
  applicationPolicy: BrainApplicationPolicy,
  requestMask: NonNullable<BridgeSlice<"requestMask">["requestMask"]>,
  options: Pick<MakeBridgeOptions, "protectedPaths" | "workspaceReadOnly" | "turnData">,
): BridgeSlice<"requestMask" | "applyImageMask"> {
  const {
    host,
    turnId,
    principalId,
    signal,
    work,
    backendId,
    recorder,
    maskGuard,
    toolName,
    isAuthorized,
    hold,
    afterHolds,
    assertAuthority,
    principalIsAuthorized,
  } = ctx;
  const { protectedPaths, turnData } = options;
  // Composed only for a Claude or pi turn. Its package names the mask (#2772), read when the
  // editor is first asked for; no mask is pending before that, so none is applied without it.
  let maskFilename: MaskFilename | undefined;
  const pendingMasks = new Map<string, { base: MaskBase; png: Uint8Array }>();
  // The scratch prune that follows a mask never removes a masked folder's files.
  const applyMask = createMaskApplication({
    maintenance: host.maintenance,
    keepScratch: host.keepScratch,
    root,
    maskFilename: (submitted, canonical) => maskFilename!(submitted, canonical),
    principalId,
    turnId,
    signal,
    workspaceReadOnly: options.workspaceReadOnly,
    protectedPaths: maskGuard ? [...(protectedPaths ?? []), ...maskGuard.folders] : protectedPaths,
    lock: applicationPolicy.lock,
    isAuthorized,
    hold,
    isAvailable: () => work?.posture !== "voice",
    ...(turnData ? { turnTree: turnData.tree } : {}),
    record: (result) => recorder?.recordApplication?.(result),
  });
  return {
    requestMask: async (imagePath, instruction) => {
      maskFilename ??= await loadMaskFilename(backendId as MaskBackend);
      assertAuthority();
      maskGuard?.assert(toolName("request_image_mask"), [imagePath]);
      const base = readMaskBase(root, imagePath, maskFilename);
      const png = await requestMask(imagePath, instruction);
      await afterHolds(() => {
        assertAuthority();
        pendingMasks.set(imagePath, { base, png: Uint8Array.from(png) });
      });
      return png;
    },
    // The mask application waits for holds itself, so its refusals are recorded.
    applyImageMask: (input) =>
      afterHolds(() => {
        if (signal.aborted || !principalIsAuthorized())
          throw new Error("This turn no longer has current principal authority.");
        try {
          maskGuard?.assert(toolName("request_image_mask"), [input.imagePath, input.maskPath]);
        } catch (error) {
          if (!(error instanceof ProviderMaskRefusedError)) throw error;
          const result = { ok: false, code: error.code, message: error.message, changes: [] };
          recorder?.recordApplication?.(result);
          return result;
        }
        const pending = pendingMasks.get(input.imagePath);
        pendingMasks.delete(input.imagePath);
        if (!pending || !Buffer.from(pending.png).equals(Buffer.from(input.png))) {
          const result = {
            ok: false,
            code: "permission_denied",
            message: "No matching browser mask submission exists for this turn.",
            changes: [],
          };
          recorder?.recordApplication?.(result);
          return result;
        }
        return applyMask({ principalId, turnId, input, base: pending.base });
      }, false),
  };
}
