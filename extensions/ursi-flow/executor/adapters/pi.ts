import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, open, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FlowVariables, OutcomeOption } from "../../core/index.ts";
import type {
	CommandInvocation,
	CommandOutput,
	ExecutorReply,
	FlowExecutor,
	Instruct,
} from "../contracts.ts";

export interface PiExecutorOptions {
	/** Pi 可执行文件名或路径，默认 "pi"。 */
	piCommand?: string;
	/** 模型名称或 pattern（会与 provider/thinkingLevel 组合成 --model 参数）。 */
	model?: string;
	provider?: string | null;
	thinkingLevel?: string | null;
	/** Pi 会话目录（--session-dir）。 */
	sessionDir?: string;
	/** 独立 Pi home（设置 PI_CODING_AGENT_DIR 与 HOME）。 */
	piHome?: string | null;
	/** 额外加载的 Pi 扩展路径列表。 */
	extensions?: string[];
	/** 是否禁用默认扩展发现（仍保留显式 -e）。 */
	noExtensions?: boolean;
	/** 是否自动附加内置 submit_flow_outcome 扩展，默认 true。 */
	includeOutcomeExtension?: boolean;
	/** 默认工作目录（instruct.cwd / invocation.request.cwd 优先）。 */
	cwd?: string;
	/** 传给子进程的基础环境变量，默认过滤自 process.env。 */
	env?: NodeJS.ProcessEnv;
	/** 每步输出日志目录（写入 <runId>-<stepId>.stdout.jsonl / .stderr.log）。 */
	logDir?: string;
	/** 单步超时毫秒数。 */
	timeoutMs?: number;
	/** 外部中止信号。 */
	signal?: AbortSignal;
}

const DEFAULT_ENV_ALLOWLIST = [
	"PATH",
	"HOME",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TMPDIR",
	"TMP",
	"TEMP",
	"TZ",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"NODE_EXTRA_CA_CERTS",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
] as const;

const MAX_STDOUT_BYTES = 512 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024 * 1024;

export class PiExecutor implements FlowExecutor {
	readonly id = "pi";
	private readonly options: PiExecutorOptions;

	constructor(options: PiExecutorOptions = {}) {
		this.options = options;
	}

	async prompt(_agentName: string, instruct: Instruct): Promise<ExecutorReply> {
		const cwd = instruct.cwd ?? this.options.cwd;
		const args = this.buildPiArgs();
		const promptText = renderPiPrompt(instruct);
		const logPrefix = this.options.logDir
			? join(this.options.logDir, `${sanitizeFilePart(instruct.runId)}-${sanitizeFilePart(instruct.stepId)}`)
			: undefined;

		if (this.options.sessionDir) {
			await mkdir(this.options.sessionDir, { recursive: true });
		}
		if (this.options.logDir) {
			await mkdir(this.options.logDir, { recursive: true });
		}

		const existingSessionFiles = this.options.sessionDir
			? new Set((await readdir(this.options.sessionDir).catch(() => [])).filter((name) => name.endsWith(".jsonl")))
			: null;

		const { exitCode, signalName, timedOut, stdout, stderr } = await this.spawnProcess(
			this.options.piCommand ?? "pi",
			args,
			promptText,
			cwd,
			logPrefix,
		);

		const reply = extractReplyFromPiJsonl(stdout);
		if (timedOut) {
			throw new Error(`Pi 执行超时（${this.options.timeoutMs}ms）`);
		}
		if (exitCode !== 0 && reply === null) {
			const tail = stderr.trim().split(/\r?\n/).slice(-5).join("\n");
			throw new Error(
				`Pi 进程退出异常（code=${exitCode ?? "null"}, signal=${signalName ?? "none"}）${tail ? `: ${tail}` : ""}`,
			);
		}
		if (reply === null) {
			throw new Error("Pi 未通过 submit_flow_outcome 或 <flow-outcome> 提交有效结果");
		}
		const sessionId =
			extractSessionIdFromPiJsonl(stdout) ??
			(this.options.sessionDir && existingSessionFiles
				? await detectNewSessionId(this.options.sessionDir, existingSessionFiles)
				: undefined);
		return sessionId ? { ...reply, sessionId } : reply;
	}

	async command(invocation: CommandInvocation): Promise<CommandOutput> {
		const { request } = invocation;
		const cwd = request.cwd ?? invocation.cwd ?? this.options.cwd;
		const stdinText =
			request.stdin === undefined
				? undefined
				: typeof request.stdin === "string"
					? request.stdin
					: JSON.stringify(request.stdin);
		const { exitCode, stdout, stderr, timedOut } = await this.spawnProcess(
			request.command,
			request.args ?? [],
			stdinText,
			cwd,
			undefined,
		);
		if (timedOut) {
			return {
				exitCode: exitCode ?? 124,
				stdout,
				stderr: stderr ? `${stderr}\n命令执行超时` : "命令执行超时",
			};
		}
		return { exitCode: exitCode ?? 1, stdout, stderr };
	}

	private buildPiArgs(): string[] {
		const args = ["--mode", "json", "-p"];
		if (this.options.model) {
			const prefix = this.options.provider ? `${this.options.provider}/` : "";
			const suffix = this.options.thinkingLevel ? `:${this.options.thinkingLevel}` : "";
			args.push("--model", `${prefix}${this.options.model}${suffix}`);
		}
		if (this.options.sessionDir) {
			args.push("--session-dir", this.options.sessionDir);
		}
		if (this.options.noExtensions) {
			args.push("--no-extensions");
		}
		if (this.options.includeOutcomeExtension !== false) {
			args.push("-e", resolveOutcomeExtensionPath());
		}
		for (const ext of this.options.extensions ?? []) {
			args.push("-e", ext);
		}
		return args;
	}

	private async spawnProcess(
		command: string,
		args: string[],
		stdinText: string | undefined,
		cwd: string | undefined,
		logPrefix: string | undefined,
	): Promise<{
		exitCode: number | null;
		signalName: string | null;
		timedOut: boolean;
		stdout: string;
		stderr: string;
	}> {
		const stdoutStream = logPrefix ? createWriteStream(`${logPrefix}.stdout.jsonl`, { flags: "w" }) : null;
		const stderrStream = logPrefix ? createWriteStream(`${logPrefix}.stderr.log`, { flags: "w" }) : null;
		const child = spawn(command, args, {
			cwd,
			detached: true,
			stdio: ["pipe", "pipe", "pipe"],
			env: buildPiEnv(this.options.piHome, this.options.env),
		});

		child.stdin?.on("error", () => {});
		if (stdinText !== undefined) {
			child.stdin?.end(stdinText);
		} else {
			child.stdin?.end();
		}

		let timedOut = false;
		const abort = () => killProcessGroup(child);
		if (this.options.signal?.aborted) {
			abort();
		} else {
			this.options.signal?.addEventListener("abort", abort, { once: true });
		}
		const timer = this.options.timeoutMs
			? setTimeout(() => {
					timedOut = true;
					killProcessGroup(child);
				}, this.options.timeoutMs)
			: null;
		timer?.unref();

		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let stdoutBytes = 0;
		let stderrBytes = 0;

		child.stdout?.on("data", (chunk: Buffer) => {
			stdoutBytes += chunk.length;
			if (stdoutBytes > MAX_STDOUT_BYTES) {
				killProcessGroup(child);
				return;
			}
			stdoutChunks.push(chunk);
			stdoutStream?.write(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			const remaining = Math.max(0, MAX_STDERR_BYTES - stderrBytes);
			stderrBytes += chunk.length;
			if (remaining > 0) {
				const slice = chunk.subarray(0, remaining);
				stderrChunks.push(slice);
				stderrStream?.write(slice);
			}
			if (stderrBytes > MAX_STDERR_BYTES) {
				killProcessGroup(child);
			}
		});

		const result = await new Promise<{ exitCode: number | null; signalName: string | null }>((resolve) => {
			child.once("exit", (code, signalName) => {
				void killProcessGroupAndWait(child).finally(() => {
					resolve({ exitCode: code, signalName });
				});
			});
			child.once("error", (error) => {
				stderrChunks.push(Buffer.from(`${error.message}\n`));
				stderrStream?.write(`${error.message}\n`);
				resolve({ exitCode: null, signalName: null });
			});
		});

		if (timer) clearTimeout(timer);
		this.options.signal?.removeEventListener("abort", abort);
		await Promise.all([
			stdoutStream ? new Promise<void>((resolve) => stdoutStream.end(resolve)) : Promise.resolve(),
			stderrStream ? new Promise<void>((resolve) => stderrStream.end(resolve)) : Promise.resolve(),
		]);

		return {
			exitCode: result.exitCode,
			signalName: result.signalName,
			timedOut,
			stdout: Buffer.concat(stdoutChunks).toString("utf8"),
			stderr: Buffer.concat(stderrChunks).toString("utf8"),
		};
	}
}

export function renderPiPrompt(instruct: Instruct): string {
	const sections: string[] = [instruct.text.trimEnd()];
	if (instruct.rejection) {
		sections.push(`## 上一次提交被拒绝\n\n原因：${instruct.rejection}\n请修正后重新提交有效结果。`);
	}
	sections.push(formatAllowedOutcomes(instruct.outcomes));
	sections.push(
		[
			"## 提交结果要求",
			"完成本步工作后，请调用 `submit_flow_outcome` 工具提交结果：`outcome` 必须是上方允许的结果名之一；若该结果声明了变量，请在 `variables` 对象中一并提交。",
			"如果当前环境未提供工具调用能力，请在最终回复末尾附上严格 JSON：`<flow-outcome>{\"outcome\":\"结果名\",\"variables\":{}}</flow-outcome>`。",
		].join("\n\n"),
	);
	return sections.join("\n\n");
}

function formatAllowedOutcomes(outcomes: OutcomeOption[]): string {
	const lines = ["## 本步允许的结果"];
	for (const option of outcomes) {
		lines.push(`- **${option.name}**：${option.description}`);
		const varEntries = Object.entries(option.variables);
		if (varEntries.length > 0) {
			lines.push(
				`  - 需提交变量：${varEntries.map(([k, v]) => `\`${k}\`（${v.description}）`).join("、")}`,
			);
		}
	}
	return lines.join("\n");
}

export function extractReplyFromPiJsonl(stdout: string): ExecutorReply | null {
	let toolReply: ExecutorReply | null = null;
	let lastAssistantText = "";

	for (const rawLine of stdout.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line.startsWith("{")) continue;
		let event: Record<string, unknown>;
		try {
			event = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}

		if (
			(event.type === "tool_execution_start" || event.type === "tool_execution_end") &&
			event.toolName === "submit_flow_outcome"
		) {
			const candidate = event.type === "tool_execution_start"
				? event.args
				: (event.result as Record<string, unknown> | undefined)?.details;
			const parsed = normalizeReply(candidate);
			if (parsed) toolReply = parsed;
		}

		if (event.type === "message_end" && isRecord(event.message) && event.message.role === "assistant") {
			const content = event.message.content;
			if (Array.isArray(content)) {
				const texts: string[] = [];
				for (const item of content) {
					if (!isRecord(item)) continue;
					if (item.type === "toolCall" && item.name === "submit_flow_outcome") {
						const parsed = normalizeReply(item.arguments);
						if (parsed) toolReply = parsed;
					} else if (item.type === "text" && typeof item.text === "string") {
						texts.push(item.text);
					}
				}
				if (texts.length > 0) lastAssistantText = texts.join("\n");
			}
		}
	}

	if (toolReply) return toolReply;
	if (!lastAssistantText) return null;

	const tagMatch = [...lastAssistantText.matchAll(/<flow-outcome>([\s\S]*?)<\/flow-outcome>/g)].at(-1);
	if (tagMatch?.[1]) {
		try {
			const parsed = normalizeReply(JSON.parse(tagMatch[1].trim()));
			if (parsed) return parsed;
		} catch {
			// 忽略非法 JSON 标签，继续尝试尾部代码块
		}
	}

	const jsonMatch = [...lastAssistantText.matchAll(/```json\s*([\s\S]*?)```/g)].at(-1);
	if (jsonMatch?.[1]) {
		try {
			const parsed = normalizeReply(JSON.parse(jsonMatch[1].trim()));
			if (parsed) return parsed;
		} catch {
			// 忽略非结果 JSON 代码块
		}
	}

	return null;
}

export function extractSessionIdFromPiJsonl(stdout: string): string | undefined {
	for (const rawLine of stdout.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line.startsWith("{")) continue;
		try {
			const event = JSON.parse(line) as Record<string, unknown>;
			if (event.type === "session" && typeof event.id === "string" && event.id.trim()) {
				return event.id.trim();
			}
		} catch {
			// ignore malformed line
		}
	}
	return undefined;
}

async function detectNewSessionId(sessionDir: string, existingFiles: Set<string>): Promise<string | undefined> {
	const files = (await readdir(sessionDir).catch(() => [])).filter((name) => name.endsWith(".jsonl") && !existingFiles.has(name));
	if (files.length === 0) return undefined;
	for (const file of files) {
		const fh = await open(join(sessionDir, file), "r").catch(() => null);
		if (!fh) continue;
		try {
			const buf = Buffer.alloc(4096);
			const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
			const firstLine = buf.subarray(0, bytesRead).toString("utf8").split(/\r?\n/, 1)[0]?.trim();
			if (!firstLine?.startsWith("{")) continue;
			const parsed = JSON.parse(firstLine) as Record<string, unknown>;
			if (parsed.type === "session" && typeof parsed.id === "string" && parsed.id.trim()) {
				return parsed.id.trim();
			}
		} catch {
			// ignore
		} finally {
			await fh.close().catch(() => {});
		}
	}
	return undefined;
}

function normalizeReply(candidate: unknown): ExecutorReply | null {
	if (!isRecord(candidate)) return null;
	if (typeof candidate.outcome !== "string" || !candidate.outcome.trim()) return null;
	const outcome = candidate.outcome.trim();
	if (candidate.variables === undefined) return { outcome };
	if (!isRecord(candidate.variables)) return null;
	return { outcome, variables: candidate.variables as FlowVariables };
}

function resolveOutcomeExtensionPath(): string {
	const here = dirname(fileURLToPath(import.meta.url));
	const jsPath = join(here, "pi-outcome-extension.js");
	if (existsSync(jsPath)) return jsPath;
	return join(here, "pi-outcome-extension.ts");
}

function buildPiEnv(piHome: string | null | undefined, baseEnv: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	if (baseEnv) {
		Object.assign(env, baseEnv);
	} else {
		for (const key of DEFAULT_ENV_ALLOWLIST) {
			if (process.env[key] !== undefined) env[key] = process.env[key];
		}
	}
	if (piHome) {
		env.PI_CODING_AGENT_DIR = piHome;
		env.HOME = piHome;
	}
	return env;
}

function killProcessGroup(child: ChildProcess): void {
	try {
		if (child.pid) process.kill(-child.pid, "SIGKILL");
	} catch {
		child.kill("SIGKILL");
	}
}

async function killProcessGroupAndWait(child: ChildProcess): Promise<void> {
	if (!child.pid) return;
	killProcessGroup(child);
	const deadline = Date.now() + 1_000;
	while (Date.now() < deadline) {
		try {
			process.kill(-child.pid, 0);
		} catch {
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

function sanitizeFilePart(value: string): string {
	return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
