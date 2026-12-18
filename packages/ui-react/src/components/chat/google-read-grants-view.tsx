import { GoogleReadGrantList, type GoogleReadGrant } from "@schlessera/brain-ui-kit";

export function GoogleReadGrantsView({
  grants,
  onEnd,
}: {
  grants: GoogleReadGrant[];
  onEnd: (id: string) => Promise<void>;
}) {
  return <GoogleReadGrantList grants={grants} onEnd={onEnd} />;
}
