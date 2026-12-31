import type { ScheduleToolErrorCode } from "@schlessera/brain-ui-sdk/tool-contracts";

/**
 * Every consumer refuses with the same codes: the tools' contract lists them
 * (#916). Only a turn has masked folders, so the store never refuses for them.
 */
export type ScheduleErrorCode = Exclude<ScheduleToolErrorCode, "provider_masked">;
const STATUS: Record<ScheduleErrorCode, number> = {
  invalid_request: 400,
  invalid_cursor: 400,
  unauthorized: 403,
  not_found: 404,
  key_conflict: 409,
  approval_required: 409,
  approval_expired: 409,
  definition_conflict: 409,
  server_unavailable: 503,
  unsupported_capability: 503,
};

export class ScheduleError extends Error {
  readonly status: number;
  constructor(
    readonly code: ScheduleErrorCode,
    message: string,
    status?: number,
  ) {
    super(message);
    this.status = status ?? STATUS[code];
  }
}
