/** No-install reports use the TypeScript already supplied by the Ubuntu runner.
 * TypeScript 7's native compiler has an asynchronous parser under Bun. Keep
 * the main classifier synchronous and share its registration visitor. */
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { deadlinesInTree, registrationDeadlines } from "./proof-system";

const tsc = Bun.which("tsc");
if (!tsc) throw new Error("Runner TypeScript unavailable");
const compiler = createRequire(realpathSync(tsc));
const ts = compiler("typescript");
const { before, after, change } = await Bun.stdin.json();
if (ts.version.startsWith("7.")) {
  const { API } = compiler("typescript/async");
  const ast = compiler("typescript/ast");
  const api = new API();
  const read = async (file: string, source: string) => {
    // Match the installed reader's explicit TS/TSX selection for JS files too.
    const tree = await api.createSourceFile(
      file.endsWith("x") ? "source.tsx" : "source.ts",
      source,
    );
    return deadlinesInTree(tree.sourceFile, {
      ...ast,
      isStringLiteralLike: ast.isStringLiteralLikeNode,
    });
  };
  try {
    console.log(
      JSON.stringify({
        base: await read(change.base, before),
        head: await read(change.head, after),
      }),
    );
  } finally {
    await api.close();
  }
} else {
  console.log(
    JSON.stringify({
      base: registrationDeadlines(before, change.base, ts),
      head: registrationDeadlines(after, change.head, ts),
    }),
  );
}
