/**
 * Pi 扩展：为 ursi-flow 单步执行注册 `submit_flow_outcome` 工具。
 * 使用纯 JSON Schema，避免运行时引入外部依赖，可随 ursi-flow dist 独立打包分发。
 */

interface ToolResult {
	content: Array<{ type: "text"; text: string }>;
	details: unknown;
}

interface ExtensionLike {
	registerTool(definition: {
		name: string;
		label: string;
		description: string;
		parameters: Record<string, unknown>;
		execute(
			toolCallId: string,
			params: Record<string, unknown>,
		): Promise<ToolResult>;
	}): void;
}

export default function ursiFlowOutcomeExtension(pi: ExtensionLike): void {
	pi.registerTool({
		name: "submit_flow_outcome",
		label: "Submit Flow Outcome",
		description: "提交当前 Flow 节点的最终结果名称与可选结果变量。",
		parameters: {
			type: "object",
			properties: {
				outcome: {
					type: "string",
					description: "必须严格等于本节点允许的结果名称之一。",
				},
				variables: {
					type: "object",
					description: "可选：本结果声明的输出变量键值对。",
					additionalProperties: true,
				},
			},
			required: ["outcome"],
			additionalProperties: false,
		},
		async execute(_toolCallId, params) {
			const outcome = typeof params.outcome === "string" ? params.outcome.trim() : "";
			if (!outcome) {
				throw new Error("submit_flow_outcome 的 outcome 必须是非空字符串");
			}
			const variables =
				params.variables !== undefined &&
				typeof params.variables === "object" &&
				params.variables !== null &&
				!Array.isArray(params.variables)
					? params.variables
					: undefined;
			const payload = variables === undefined ? { outcome } : { outcome, variables };
			return {
				content: [{ type: "text", text: JSON.stringify(payload) }],
				details: payload,
			};
		},
	});
}
