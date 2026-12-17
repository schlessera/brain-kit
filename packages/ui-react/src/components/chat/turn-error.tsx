import type { ChatMessage } from "../../stores/chat-store.js";
import { DiagnosticReview } from "../report/diagnostic-review.js";
import { TurnErrorView } from "./turn-error-view.js";

export function TurnError({ message, latest }: { message: ChatMessage; latest: boolean }) {
  return <TurnErrorView message={message} latest={latest} DiagnosticReview={DiagnosticReview} />;
}
