import type {
  AskUserAnnotation,
  AskUserFormSpec,
  AskUserListSpec,
  AskUserQuestion,
  AskUserRankSpec,
} from "../../protocol.js";
import { askUserFormPayload } from "../../tool-contracts/form.js";
import { askUserAnswerKey, type AskAnswerBody } from "../../tool-contracts/ask-deferral.js";
import type {
  AskUserFormResult,
  AskUserListResult,
  AskUserRankResult,
  AskUserResult,
} from "../backend.js";
import { askUserListPayload } from "./ask-user-list.js";
import { askUserRankPayload } from "./ask-user-rank.js";

/** One deferred ask and the client's late answer to it, by kind. */
export type DeferredAnswer =
  | { kind: "ask_user"; questions: AskUserQuestion[]; result: AskUserResult }
  | { kind: "ask_user_list"; request: AskUserListSpec; result: AskUserListResult }
  | { kind: "ask_user_rank"; request: AskUserRankSpec; result: AskUserRankResult }
  | { kind: "ask_user_form"; request: AskUserFormSpec; result: AskUserFormResult };

/**
 * The body of the message that carries a late answer (#5691), held to its
 * request exactly as the in-window payload is: an answer for an id the
 * request never had is dropped, a rank must be a complete permutation and a
 * form keeps only visible, valid answers. An `ask_user` answer is keyed by
 * question position, never by the question's text; only the user's own notes
 * travel with it, never an option's preview.
 *
 * Throws when the answer cannot be held to the request, as the in-window
 * shaping does.
 *
 * @experimental Backend toolkit (#1399); may change before 1.0.
 */
export function askAnswerBody(answer: DeferredAnswer): AskAnswerBody {
  switch (answer.kind) {
    case "ask_user": {
      const answers: Record<string, string> = {};
      const notes: Record<string, string> = {};
      answer.questions.forEach((question, index) => {
        const key = askUserAnswerKey(index);
        const value = Object.hasOwn(answer.result.answers, question.question)
          ? answer.result.answers[question.question]
          : undefined;
        if (typeof value === "string") answers[key] = value;
        const note: AskUserAnnotation | undefined = answer.result.annotations
          ? Object.hasOwn(answer.result.annotations, question.question)
            ? answer.result.annotations[question.question]
            : undefined
          : undefined;
        if (typeof note?.notes === "string" && note.notes.trim()) notes[key] = note.notes;
      });
      return { kind: "ask_user", answers, ...(Object.keys(notes).length ? { notes } : {}) };
    }
    case "ask_user_list":
      return { kind: "ask_user_list", ...askUserListPayload(answer.request, answer.result) };
    case "ask_user_rank":
      return { kind: "ask_user_rank", ...askUserRankPayload(answer.request, answer.result) };
    case "ask_user_form":
      return { kind: "ask_user_form", ...askUserFormPayload(answer.request, answer.result) };
  }
}
