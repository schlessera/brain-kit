/**
 * The module specifiers a source file really imports, read from its syntax
 * tree. A specifier quoted in a comment, a string or generated source text is
 * not an import (#4651).
 */
import ts from "typescript";
import { parseShallow } from "../../scripts/lib/source";

/**
 * Every static specifier in `text`: import and export declarations,
 * `import x = require()`, `import()`, `require()` and `import("x")` types. A
 * dynamic import whose argument is computed has no name to report.
 */
export function moduleSpecifiers(file: string, text: string): string[] {
  const found: string[] = [];
  const take = (node: ts.Node | undefined) => {
    if (node && ts.isStringLiteralLike(node)) found.push(node.text);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) take(node.moduleSpecifier);
    else if (ts.isExternalModuleReference(node)) take(node.expression);
    else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument)) take(node.argument.literal);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    )
      take(node.arguments[0]);
    ts.forEachChild(node, visit);
  };
  visit(parseShallow(file, text));
  return found;
}
