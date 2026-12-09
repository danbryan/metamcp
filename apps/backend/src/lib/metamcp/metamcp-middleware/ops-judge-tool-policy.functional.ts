import { markRefused } from "./access-log.functional";
import type {
  CallToolMiddleware,
  ListToolsMiddleware,
} from "./functional-middleware";

export const OPS_JUDGE_QBO_QUERY = "qbo-bv__query";

export function isOpsJudgeNamespace(namespaceUuid: string): boolean {
  const configured = process.env.OPS_JUDGE_READ_ONLY_NAMESPACE?.trim()
    .toLowerCase();
  return !!configured && configured === namespaceUuid;
}

function allowed(name: string): boolean {
  return (
    (name.startsWith("linear__") && name.length > "linear__".length) ||
    name === OPS_JUDGE_QBO_QUERY
  );
}

// Innermost list middleware: filter raw names before status or alias lookups.
export function createOpsJudgeListToolsMiddleware(): ListToolsMiddleware {
  return (next) => async (request, context) => {
    const result = await next(request, context);
    if (!isOpsJudgeNamespace(context.namespaceUuid)) return result;
    return { ...result, tools: result.tools.filter((tool) => allowed(tool.name)) };
  };
}

// Outside permissive status / override middleware, but inside access logging.
export function createOpsJudgeCallToolMiddleware(): CallToolMiddleware {
  return (next) => async (request, context) => {
    if (
      isOpsJudgeNamespace(context.namespaceUuid) &&
      !allowed(request.params.name)
    ) {
      return markRefused({
        isError: true,
        content: [
          { type: "text", text: "Tool is not allowed in the Ops Judge namespace" },
        ],
      });
    }
    return next(request, context);
  };
}
