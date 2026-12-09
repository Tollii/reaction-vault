import type { Plugin } from "@oxlint/plugins";

const LIFECYCLE_KEYS = new Set(["status", "state", "kind", "resolution"]);
const RESULT_FLAG_KEYS = new Set(["ok", "success", "isValid"]);
const RESULT_PAYLOAD_KEYS = new Set(["error", "data", "value", "result", "reason"]);

function getPropertyKeyName(node: { key?: { type?: string; name?: string; value?: unknown } }): string | null {
  if (!node.key) return null;
  if (node.key.type === "Identifier" && typeof node.key.name === "string") {
    return node.key.name;
  }
  if (node.key.type === "Literal" && typeof node.key.value === "string") {
    return node.key.value;
  }
  return null;
}

function isUnionOfLiterals(typeAnnotation: { type?: string; types?: Array<{ type?: string }> } | undefined): boolean {
  if (!typeAnnotation || typeAnnotation.type !== "TSUnionType" || !Array.isArray(typeAnnotation.types)) {
    return false;
  }
  return (
    typeAnnotation.types.length >= 2 &&
    typeAnnotation.types.every((t) => t.type === "TSLiteralType")
  );
}

const noAsNeverRule = {
  meta: {
    type: "problem" as const,
    docs: {
      description: "Disallow `as never` type assertions that silently bypass type checking.",
    },
    messages: {
      noAsNever:
        "Avoid `as never` type assertions. Narrow, parse, or type the value properly instead of bypassing the type checker.",
    },
    schema: [],
  },
  create(context: { report: (d: { node: unknown; messageId: string }) => void }) {
    return {
      TSAsExpression(node: { typeAnnotation?: { type?: string } }) {
        if (node.typeAnnotation?.type === "TSNeverKeyword") {
          context.report({ node, messageId: "noAsNever" });
        }
      },
    };
  },
};

const noBooleanResultBagRule = {
  meta: {
    type: "problem" as const,
    docs: {
      description:
        "Disallow flat result bags with boolean `ok`/`success` beside optional `data`/`error` fields; use a discriminated union instead.",
    },
    messages: {
      noBooleanResultBag:
        "Avoid flat boolean result bags (`{{flag}}: boolean` with optional `{{payload}}?`). Model outcomes as a discriminated union (`{ ok: true; ... } | { ok: false; ... }`).",
    },
    schema: [],
  },
  create(context: { report: (d: { node: unknown; messageId: string; data?: Record<string, string> }) => void }) {
    function inspectMembers(
      ownerNode: unknown,
      members: Array<{
        type?: string;
        optional?: boolean;
        key?: { type?: string; name?: string; value?: unknown };
        typeAnnotation?: { typeAnnotation?: { type?: string } };
      }>,
    ) {
      let boolFlagName: string | null = null;
      let optionalPayloadName: string | null = null;

      for (const member of members) {
        if (member.type !== "TSPropertySignature") continue;
        const keyName = getPropertyKeyName(member);
        if (!keyName) continue;
        const innerType = member.typeAnnotation?.typeAnnotation?.type;
        if (RESULT_FLAG_KEYS.has(keyName) && innerType === "TSBooleanKeyword") {
          boolFlagName = keyName;
        }
        if (RESULT_PAYLOAD_KEYS.has(keyName) && member.optional) {
          optionalPayloadName = keyName;
        }
      }

      if (boolFlagName && optionalPayloadName) {
        context.report({
          node: ownerNode,
          messageId: "noBooleanResultBag",
          data: { flag: boolFlagName, payload: optionalPayloadName },
        });
      }
    }

    return {
      TSInterfaceDeclaration(node: { body?: { body?: never[] } }) {
        if (Array.isArray(node.body?.body)) {
          inspectMembers(node, node.body.body);
        }
      },
      TSTypeLiteral(node: { members?: never[] }) {
        if (Array.isArray(node.members)) {
          inspectMembers(node, node.members);
        }
      },
    };
  },
};

const noLifecycleBagRule = {
  meta: {
    type: "problem" as const,
    docs: {
      description:
        "Disallow flat lifecycle bags that combine a literal union status/state/kind/resolution field with 3+ optional state-specific fields.",
    },
    messages: {
      noLifecycleBag:
        "Flat lifecycle bag detected (`{{discriminant}}` union beside {{count}} optional fields). Split into a discriminated union with one variant per state.",
    },
    schema: [],
  },
  create(context: { report: (d: { node: unknown; messageId: string; data?: Record<string, string> }) => void }) {
    function inspectMembers(
      ownerNode: unknown,
      typeName: string | null,
      members: Array<{
        type?: string;
        optional?: boolean;
        key?: { type?: string; name?: string; value?: unknown };
        typeAnnotation?: { typeAnnotation?: { type?: string; types?: Array<{ type?: string }> } };
      }>,
    ) {
      // Allow input/filter/patch/options DTOs where optional means "not provided"
      if (typeName && /(Input|Patch|Filter|Options|Params|Args|Config|Query|Props|Row|Doc)$/i.test(typeName)) {
        return;
      }

      let discriminant: string | null = null;
      let optionalCount = 0;

      for (const member of members) {
        if (member.type !== "TSPropertySignature") continue;
        const keyName = getPropertyKeyName(member);
        if (!keyName) continue;
        if (
          LIFECYCLE_KEYS.has(keyName) &&
          !member.optional &&
          isUnionOfLiterals(member.typeAnnotation?.typeAnnotation)
        ) {
          discriminant = keyName;
        }
        if (member.optional) {
          optionalCount += 1;
        }
      }

      if (discriminant && optionalCount >= 3) {
        context.report({
          node: ownerNode,
          messageId: "noLifecycleBag",
          data: { discriminant, count: String(optionalCount) },
        });
      }
    }

    return {
      TSInterfaceDeclaration(node: { id?: { name?: string }; body?: { body?: never[] } }) {
        if (Array.isArray(node.body?.body)) {
          inspectMembers(node, node.id?.name ?? null, node.body.body);
        }
      },
      TSTypeAliasDeclaration(node: {
        id?: { name?: string };
        typeAnnotation?: { type?: string; members?: never[] };
      }) {
        if (
          node.typeAnnotation?.type === "TSTypeLiteral" &&
          Array.isArray(node.typeAnnotation.members)
        ) {
          inspectMembers(node, node.id?.name ?? null, node.typeAnnotation.members);
        }
      },
    };
  },
};

const plugin = {
  meta: {
    name: "type-design",
  },
  rules: {
    "no-as-never": noAsNeverRule,
    "no-boolean-result-bag": noBooleanResultBagRule,
    "no-lifecycle-bag": noLifecycleBagRule,
  },
} as unknown as Plugin;

export default plugin;
