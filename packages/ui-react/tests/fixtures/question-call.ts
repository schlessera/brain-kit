import { expect } from "bun:test";
import type { Page } from "playwright";
import type { questionProbe } from "./question-call-client";

/** Match the active session's declaration and its call separately from the card. */
export async function expectQuestionCall(
  page: Page,
  backendId: string,
  prefix: string,
  kind: string,
  requestId?: string,
) {
  const observed = await page.evaluate((id) => {
    const { __activeQuestion } = window as unknown as {
      __activeQuestion: ReturnType<typeof questionProbe>;
    };
    return __activeQuestion(id);
  }, requestId);
  expect(observed?.backendId, "QUESTION_SESSION_OWNER").toBe(backendId);
  expect(observed?.prefix, "QUESTION_OWNER_PREFIX").toBe(prefix);
  expect(observed?.calls, "QUESTION_CALL_CLASSIFICATION").toEqual([
    { name: prefix + kind, resolved: kind },
  ]);
}
