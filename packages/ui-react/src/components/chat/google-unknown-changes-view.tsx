import { GoogleUnknownChanges, type GoogleUnknownChange } from "@schlessera/brain-ui-kit";

export function GoogleUnknownChangesView({ changes }: { changes: GoogleUnknownChange[] }) {
  return <GoogleUnknownChanges changes={changes} />;
}
