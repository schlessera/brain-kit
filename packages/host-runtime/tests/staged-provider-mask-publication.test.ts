/**
 * Provider folder masks on a strict writer's staged alias (#4353): a real
 * bubblewrap worker writes the stage and the production native publisher
 * publishes it. Only the checkpoint and stage storage is copied.
 */
import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { launchAgentWorkerAsync, prepareWorkerSandbox } from "../src/server/worker-launcher.js";
import { WORKER_AREA_ROOT } from "../src/server/worker-sandbox.js";
import { nativeOutputFixture } from "./helpers/native-output-fixture.js";

const ALIAS = `${WORKER_AREA_ROOT}/workspaces`;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const tree = (directory: string, prefix = ""): string[] =>
  readdirSync(join(directory, prefix), { withFileTypes: true })
    .flatMap((entry) => {
      const rel = prefix + entry.name;
      return entry.isDirectory() ? [`${rel}/`, ...tree(directory, `${rel}/`)] : [rel];
    })
    .sort();

/** Runs one strict opted-in worker under `folder`'s mask, then publishes. */
async function run(folder: string, script: string, present = false) {
  const root = realpathSync(mkdtempSync("/var/tmp/brain-staged-mask-"));
  roots.push(root);
  const brain = join(root, "brain"),
    index = join(root, "index");
  mkdirSync(join(brain, "workspaces/ithaca"), { recursive: true });
  mkdirSync(join(brain, ".brain-index"));
  mkdirSync(index);
  writeFileSync(join(brain, "workspaces/ithaca/public.md"), "Odysseus inspects.\n");
  if (present) {
    mkdirSync(join(brain, folder), { recursive: true });
    writeFileSync(join(brain, folder, "secret.md"), "ATHENA_PROVIDER_MASK_CONTROL\n");
  }
  const before = tree(join(brain, "workspaces"));
  const fixture = await nativeOutputFixture(root, brain, [], {
    areas: ["workspaces"],
    keeper: true,
  });
  const stage = join(fixture.output.output.source, "workspaces");
  let staged: string[] = [];
  try {
    const sandbox = prepareWorkerSandbox(brain, {
      profile: "strict",
      areas: ["workspaces"],
      codeChanges: true,
    });
    expect(sandbox.areas[0]!.mount.writable, "CONTROL_HAS_A_REAL_WRITABLE_GRANT").toBe(true);
    const publish = fixture.output.publish.bind(fixture.output);
    fixture.output.publish = () => {
      staged = tree(stage);
      return publish();
    };
    const worker = await launchAgentWorkerAsync({
      brainPath: brain,
      env: {},
      command: ["/bin/sh", "-c", script],
      preparedOutput: fixture.output,
      sandbox: { ...sandbox, providerMasks: { folders: [folder], index } },
    });
    worker.stdin.end();
    const output = Promise.all([text(worker.stdout), text(worker.stderr)]);
    const outcome = await worker.exited.then(
      (code) => ({ code, refused: undefined }),
      (error: unknown) => ({ code: undefined, refused: String(error) }),
    );
    const [stdout, stderr] = await output;
    return {
      ...outcome,
      stdout,
      stderr,
      before,
      staged,
      after: tree(join(brain, "workspaces")),
      brain,
    };
  } finally {
    await fixture.close();
  }
}

for (const folder of ["workspaces/private", "workspaces/scheria/harbour/private"])
  test(`a no-op strict turn under an absent masked ${folder} publishes nothing`, async () => {
    const result = await run(folder, "exec /bin/true");
    expect(result.code, result.stderr + result.refused).toBe(0);
    expect(result.staged, "THE_MASK_CREATES_ITS_MOUNT_POINT_ON_THE_STAGE").toContain(
      `${folder.slice("workspaces/".length)}/`,
    );
    expect(result.after, "AN_ABSENT_MASKED_FOLDER_STAYS_ABSENT").toEqual(result.before);
  });

test("a write under an absent masked folder is refused through the staged alias", async () => {
  const result = await run(
    "workspaces/scheria/private",
    `echo leak > ${ALIAS}/scheria/private/note.md && exit 7; mkdir ${ALIAS}/scheria/private/deep && exit 8; echo kept > ${ALIAS}/scheria/public.md`,
  );
  expect(result.code, result.stderr + result.refused).toBe(0);
  expect(result.stderr, "THE_STAGED_MASK_IS_READ_ONLY").toContain("Read-only file system");
  expect(result.after, "ONLY_THE_SIBLING_IS_PUBLISHED").toEqual(
    [...result.before, "scheria/", "scheria/public.md"].sort(),
  );
  expect(readFileSync(join(result.brain, "workspaces/scheria/public.md"), "utf8")).toBe("kept\n");
});

test("a masked folder recreated beside its renamed parent publishes nothing", async () => {
  const result = await run(
    "workspaces/scheria/private",
    `mv ${ALIAS}/scheria ${ALIAS}/moved && mkdir -p ${ALIAS}/scheria/private && echo leak > ${ALIAS}/scheria/private/note.md`,
  );
  expect(result.staged, "CONTROL_THE_WORKER_WROTE_OUTSIDE_ITS_MASK").toContain(
    "scheria/private/note.md",
  );
  expect(result.refused, "A_WRITE_BESIDE_A_MOVED_MASK_IS_REFUSED").toContain(
    "masked provider folder content workspaces/scheria/private/note.md",
  );
  expect(result.after).toEqual(result.before);
});

test("an existing masked folder reads empty and read-only through the staged alias", async () => {
  const result = await run(
    "workspaces/ithaca/private",
    `test -d ${ALIAS}/ithaca/private || exit 5; test -z "$(ls -A ${ALIAS}/ithaca/private)" || exit 6; echo leak > ${ALIAS}/ithaca/private/note.md && exit 7; exit 0`,
    true,
  );
  expect(result.code, result.stderr + result.refused).toBe(0);
  expect(result.stderr).toContain("Read-only file system");
  expect(result.after, "THE_EXISTING_FOLDER_IS_UNCHANGED").toEqual(result.before);
  expect(readFileSync(join(result.brain, "workspaces/ithaca/private/secret.md"), "utf8")).toBe(
    "ATHENA_PROVIDER_MASK_CONTROL\n",
  );
});
