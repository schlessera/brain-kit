/** What a process behind the offline mask can do with the host's managed Claude Code settings (#5716). */
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settingsRefusal } from "../../packages/common/src/claude-subscription.ts";
import { retainNativeRouteInputs } from "../../packages/ui-backend-claude/src/native-route-inputs.ts";

const MANAGED = "/etc/claude-code";
const attempt = async (action: () => unknown): Promise<unknown> => {
  try {
    return await action();
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? (error as Error).message;
  }
};
console.log(
  JSON.stringify({
    entries: await attempt(() => readdirSync(MANAGED)),
    refusal: await attempt(() =>
      settingsRefusal({
        effective: JSON.parse(readFileSync(join(MANAGED, "managed-settings.json"), "utf8")),
      }),
    ),
    write: await attempt(() => writeFileSync(join(MANAGED, "managed-settings.json"), "{}")),
    startup: await attempt(async () => {
      const retained = await retainNativeRouteInputs(mkdtempSync(join(tmpdir(), "odysseus-")));
      try {
        retained.assertUnchanged();
        return "unchanged";
      } finally {
        await retained.close();
      }
    }),
  }),
);
