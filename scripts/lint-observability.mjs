import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const ROOT = process.cwd();

/**
 * Single source of truth for traced layers (kept in sync with docs/observability.md).
 * Every exported async function or entry point in these files must be wrapped by a
 * tracing helper unless opted out with `// otel-ignore-next-line: <reason>`.
 */
const TRACED_LAYER_PATTERNS = [
  /^convex\/ai\.ts$/,
  /^convex\/importer\.ts$/,
  /^convex\/r2\.ts$/,
  /^convex\/http\.ts$/,
  /^api\/[^/]+\.ts$/,
  /^src\/lib\/media\.ts$/,
];

const ALLOWED_TRACER_MODULES = new Set([
  "convex/telemetry/tracing.ts",
  "src/telemetry/tracing.ts",
]);

const ALLOWED_CONSOLE_MODULES = new Set(["convex/telemetry/edge.ts"]);

const BANNED_CONSOLE_METHODS = new Set([
  "log",
  "info",
  "warn",
  "error",
  "debug",
  "trace",
]);

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".git",
  ".agents",
  "_generated",
]);

const TRACED_WRAPPERS = new Set(["traced", "tracedClient"]);

const ROOT_SPAN_RUNNERS = new Set([
  "runActionSpan",
  "runHttpActionSpan",
  "runClientActionSpan",
]);

const CONVEX_ACTION_BUILDERS = new Set(["action", "internalAction"]);

const OPT_OUT_RE = /\/\/\s*otel-ignore-next-line:\s*(.+)$/;

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (/\.(ts|tsx|mts|js|mjs)$/.test(entry.name)) {
      const rel = path.relative(ROOT, full).replace(/\\/g, "/");

      if (rel.startsWith("tests/")) continue;

      if (rel === "src/routeTree.gen.ts") continue;
      out.push({ full, rel });
    }
  }

  return out;
}

function getLine(sourceFile, pos) {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

function hasValidOptOut(sourceText, sourceFile, node) {
  const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line;
  const lines = sourceText.split(/\r?\n/);

  for (let i = Math.max(0, line - 2); i < line; i++) {
    const match = lines[i]?.trim().match(OPT_OUT_RE);

    if (match && match[1].trim().length >= 5) {
      return true;
    }
  }

  return false;
}

function containsRootSpanRunner(node) {
  let found = false;

  function visit(n) {
    if (found) return;

    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
      if (ROOT_SPAN_RUNNERS.has(n.expression.text)) {
        found = true;

        return;
      }
    }

    ts.forEachChild(n, visit);
  }

  visit(node);

  return found;
}

function isExported(node) {
  return Boolean(
    ts.canHaveModifiers(node) &&
      ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
  );
}

function isAsyncFunctionNode(node) {
  if (!ts.isFunctionDeclaration(node) && !ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) {
    return false;
  }

  return Boolean(
    ts.canHaveModifiers(node) &&
      ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword),
  );
}

const violations = [];

for (const { full, rel } of walkFiles(ROOT)) {
  const sourceText = fs.readFileSync(full, "utf8");

  const scriptKind = rel.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : rel.endsWith(".ts") || rel.endsWith(".mts")
      ? ts.ScriptKind.TS
      : ts.ScriptKind.JS;

  const sourceFile = ts.createSourceFile(
    rel,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );

  // Rule 1: Disallow direct span creation / tracer access outside approved telemetry modules
  if (!ALLOWED_TRACER_MODULES.has(rel)) {
    const visitForbidden = (node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;

        if (
          method === "startSpan" ||
          method === "startActiveSpan" ||
          method === "getTracer"
        ) {
          violations.push(
            `${rel}:${getLine(sourceFile, node.getStart(sourceFile))} Direct OpenTelemetry call '.${method}()' is only allowed inside convex/telemetry/tracing.ts or src/telemetry/tracing.ts.`,
          );
        }
      }

      ts.forEachChild(node, visitForbidden);
    };

    visitForbidden(sourceFile);
  }

  // Rule 3: Ban stray console.* calls (use enrich(), enrichClient(), or scripts/logger.mjs)
  if (!ALLOWED_CONSOLE_MODULES.has(rel)) {
    const visitConsole = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "console" &&
        BANNED_CONSOLE_METHODS.has(node.expression.name.text)
      ) {
        if (!hasValidOptOut(sourceText, sourceFile, node)) {
          violations.push(
            `${rel}:${getLine(sourceFile, node.getStart(sourceFile))} Stray 'console.${node.expression.name.text}()' is forbidden; use enrich(), enrichClient(), or scripts/logger.mjs.`,
          );
        }
      }

      ts.forEachChild(node, visitConsole);
    };

    visitConsole(sourceFile);
  }

  // Rule 2: Every exported async function / action / route handler in a traced layer must be traced
  const isTracedLayer = TRACED_LAYER_PATTERNS.some((re) => re.test(rel));

  if (!isTracedLayer) continue;

  for (const stmt of sourceFile.statements) {
    if (!isExported(stmt)) continue;

    // Exported function declaration: `export async function foo(...)`
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      if (!isAsyncFunctionNode(stmt)) continue; // Pure sync helpers are not traced

      if (hasValidOptOut(sourceText, sourceFile, stmt)) continue;

      if (!containsRootSpanRunner(stmt)) {
        violations.push(
          `${rel}:${getLine(sourceFile, stmt.getStart(sourceFile))} Exported async function '${stmt.name.text}' in traced layer is not wrapped with traced()/tracedClient() or run*Span().`,
        );
      }

      continue;
    }

    // Exported variable statement: `export const foo = ...`
    if (ts.isVariableStatement(stmt)) {
      if (hasValidOptOut(sourceText, sourceFile, stmt)) continue;

      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const name = decl.name.text;
        const init = decl.initializer;

        // `export const foo = traced("...", ...)` or `tracedClient("...", ...)`
        if (
          ts.isCallExpression(init) &&
          ts.isIdentifier(init.expression) &&
          TRACED_WRAPPERS.has(init.expression.text)
        ) {
          continue;
        }

        // `export const foo = action({ ..., handler: ... })`
        if (
          ts.isCallExpression(init) &&
          ts.isIdentifier(init.expression) &&
          CONVEX_ACTION_BUILDERS.has(init.expression.text)
        ) {
          if (!containsRootSpanRunner(init)) {
            violations.push(
              `${rel}:${getLine(sourceFile, decl.getStart(sourceFile))} Convex action '${name}' must wrap its handler with runActionSpan().`,
            );
          }

          continue;
        }

        // `export const handler = async (...) => ...`
        if (isAsyncFunctionNode(init)) {
          if (!containsRootSpanRunner(init)) {
            violations.push(
              `${rel}:${getLine(sourceFile, decl.getStart(sourceFile))} Exported async function '${name}' in traced layer must be wrapped with traced()/tracedClient() or run*Span().`,
            );
          }
        }
      }
    }
  }
}

if (violations.length > 0) {
  process.stderr.write(
    `Observability lint failed with ${violations.length} violation(s):\n` +
      violations.map((v) => `  - ${v}`).join("\n") +
      "\n",
  );
  process.exit(1);
}

process.stdout.write("Observability lint passed (0 violations).\n");
