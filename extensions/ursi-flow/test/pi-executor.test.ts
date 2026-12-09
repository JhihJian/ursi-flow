import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	PiExecutor,
	builtinExecutors,
	extractReplyFromPiJsonl,
	findExecutor,
} from "../executor/index.ts";
import type { Instruct } from "../executor/index.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeInstruct(overrides: Partial<Instruct> = {}): Instruct {
	return {
		runId: "run-1",
		stepId: "step-1",
		nodeRef: "draft",
		visit: 1,
		text: "请完成任务",
		outcomes: [
			{
				name: "完成",
				description: "已完成",
				variables: {
					report_path: { description: "报告路径" },
				},
			},
			{
				name: "失败",
				description: "失败",
				variables: {},
			},
		],
		variables: { 任务: "测试" },
		...overrides,
	};
}

describe("PiExecutor", () => {
	it("registers in builtinExecutors", () => {
		const adapter = findExecutor("pi", builtinExecutors);
		expect(adapter?.id).toBe("pi");
		expect(adapter?.create().id).toBe("pi");
	});

	it("extracts submit_flow_outcome tool call from jsonl stream", () => {
		const jsonl = [
			JSON.stringify({ type: "session", version: 3 }),
			JSON.stringify({
				type: "message_end",
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							name: "submit_flow_outcome",
							arguments: { outcome: "完成", variables: { report_path: "output/a/task-report.md" } },
						},
					],
				},
			}),
		].join("\n");

		expect(extractReplyFromPiJsonl(jsonl)).toEqual({
			outcome: "完成",
			variables: { report_path: "output/a/task-report.md" },
		});
	});

	it("falls back to <flow-outcome> tag in assistant text", () => {
		const jsonl = JSON.stringify({
			type: "message_end",
			message: {
				role: "assistant",
				content: [
					{
						type: "text",
						text: '已完成分析。\n<flow-outcome>{"outcome":"完成","variables":{"report_path":"output/x/task-report.md"}}</flow-outcome>',
					},
				],
			},
		});

		expect(extractReplyFromPiJsonl(jsonl)).toEqual({
			outcome: "完成",
			variables: { report_path: "output/x/task-report.md" },
		});
	});

	it("spawns pi command with arguments, stdin prompt, logs, and parses tool reply", async () => {
		const dir = await mkdtemp(join(tmpdir(), "ursi-pi-exec-"));
		tempDirs.push(dir);
		const fakePi = join(dir, "fake-pi.mjs");
		const capturedArgsPath = join(dir, "args.json");
		const capturedStdinPath = join(dir, "stdin.txt");
		await writeFile(
			fakePi,
			`#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(capturedArgsPath)}, JSON.stringify(process.argv.slice(2)));
writeFileSync(${JSON.stringify(capturedStdinPath)}, readFileSync(0, "utf8"));
process.stdout.write(JSON.stringify({
  type: "tool_execution_end",
  toolName: "submit_flow_outcome",
  result: { details: { outcome: "完成", variables: { report_path: "output/r/task-report.md" } } }
}) + "\\n");
`,
			{ mode: 0o755 },
		);

		const logDir = join(dir, "logs");
		const sessionDir = join(dir, "sessions");
		const executor = new PiExecutor({
			piCommand: fakePi,
			provider: "openai",
			model: "gpt-test",
			thinkingLevel: "low",
			sessionDir,
			logDir,
		});

		const reply = await executor.prompt(
			"撰写初稿",
			makeInstruct({ cwd: dir, rejection: "缺少 report_path" }),
		);

		expect(reply).toEqual({
			outcome: "完成",
			variables: { report_path: "output/r/task-report.md" },
		});
		const args = JSON.parse(await readFile(capturedArgsPath, "utf8")) as string[];
		expect(args).toContain("--mode");
		expect(args).toContain("json");
		expect(args).toContain("-p");
		expect(args).toContain("openai/gpt-test:low");
		expect(args).toContain("--session-dir");
		expect(args).toContain(sessionDir);
		const stdinText = await readFile(capturedStdinPath, "utf8");
		expect(stdinText).toContain("请完成任务");
		expect(stdinText).toContain("缺少 report_path");
		expect(stdinText).toContain("submit_flow_outcome");
		expect(await readFile(join(logDir, "run-1-step-1.stdout.jsonl"), "utf8")).toContain("submit_flow_outcome");
	});

	it("executes command steps without throwing on non-zero exit code", async () => {
		const dir = await mkdtemp(join(tmpdir(), "ursi-pi-cmd-"));
		tempDirs.push(dir);
		const executor = new PiExecutor({ cwd: dir });
		const out = await executor.command({
			runId: "run-1",
			stepId: "step-2",
			nodeRef: "check",
			nodeName: "检查",
			request: {
				command: process.execPath,
				args: ["-e", "process.stdout.write('ok'); process.stderr.write('err'); process.exit(2);"],
			},
		});
		expect(out.exitCode).toBe(2);
		expect(out.stdout).toBe("ok");
		expect(out.stderr).toBe("err");
	});
});
