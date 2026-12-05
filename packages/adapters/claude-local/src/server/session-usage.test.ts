import { beforeEach, describe, expect, it, vi } from "vitest";

// On `--resume`, Claude Code's `modelUsage` and `total_cost_usd` continue from
// the totals the session transcript saved, so they can cover every earlier run
// of the session. `model_usage_since_last_result` covers only this process.
// These tests pin which ledger a run is charged from (CMP-280).

const { runAdapterExecutionTargetProcess } = vi.hoisted(() => ({
  runAdapterExecutionTargetProcess: vi.fn(),
}));

vi.mock("./acp.js", () => ({
  createClaudeAcpExecutor: () => vi.fn(),
  resolveClaudeExecutionEngineForRun: async () => ({ engine: "cli", explicit: true }),
}));

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    ensureAdapterExecutionTargetCommandResolvable: vi.fn(async () => undefined),
    ensureAdapterExecutionTargetRuntimeCommandInstalled: vi.fn(async () => undefined),
    resolveAdapterExecutionTargetCommandForLogs: vi.fn(async () => "claude"),
    runAdapterExecutionTargetProcess,
  };
});

import { execute } from "./execute.js";
import { parseClaudeStreamJson } from "./parse.js";

const SESSION = "c58b81b8-3832-4599-8928-7ced8b3b962e";
const MODEL = "claude-fable-5-2";
// Session totals restored from the transcript plus this process's calls.
const SESSION_TOTALS = { inputTokens: 90, outputTokens: 47169, cacheReadInputTokens: 5730520, cacheCreationInputTokens: 635740, costUSD: 13.205424 };
// The calls this process made (a real resumed run's figures).
const THIS_PROCESS = { inputTokens: 8, outputTokens: 3595, cacheReadInputTokens: 726749, cacheCreationInputTokens: 229396, costUSD: 3.9595498 };

function resultEvent(options: { sinceLastResult: boolean; sessionId?: string }) {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: options.sessionId ?? SESSION,
    result: "Done.",
    total_cost_usd: SESSION_TOTALS.costUSD,
    usage: { input_tokens: 8, cache_read_input_tokens: 726749, cache_creation_input_tokens: 229396, output_tokens: 3595 },
    modelUsage: { [MODEL]: SESSION_TOTALS },
    ...(options.sinceLastResult ? { model_usage_since_last_result: { [MODEL]: THIS_PROCESS } } : {}),
  };
}

function stdoutFor(result: Record<string, unknown>) {
  return [
    JSON.stringify({ type: "system", subtype: "init", session_id: result.session_id, model: MODEL }),
    JSON.stringify(result),
  ].join("\n");
}

function processResult(stdout: string, exitCode = 0) {
  return { exitCode, signal: null, timedOut: false, stdout, stderr: "", pid: 321, startedAt: new Date().toISOString() };
}

/** Each CLI invocation streams its stdout through the adapter's log hook, as the real runner does. */
function mockInvocations(...stdouts: Array<{ stdout: string; exitCode?: number }>) {
  const queue = [...stdouts];
  runAdapterExecutionTargetProcess.mockImplementation(
    async (_runId: string, _target: unknown, _command: string, args: string[], options: { onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void> }) => {
      if (args.includes("--version")) return processResult("2.1.330 (Claude Code)");
      const next = queue.shift();
      if (!next) throw new Error("unexpected Claude invocation");
      await options.onLog("stdout", `${next.stdout}\n`);
      return processResult(next.stdout, next.exitCode ?? 0);
    },
  );
}

function context(resume: boolean) {
  const onUsage = vi.fn(async (_receipt: Record<string, unknown>) => {});
  return {
    onUsage,
    ctx: {
      runId: "run-1",
      agent: { id: "agent-1", companyId: "company-1", name: "Claude Coder", adapterType: "claude_local", adapterConfig: {} },
      runtime: resume
        ? { sessionId: SESSION, sessionParams: { sessionId: SESSION }, sessionDisplayId: SESSION, taskKey: null }
        : { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { engine: "cli" },
      context: {},
      onLog: vi.fn(async () => {}),
      onUsage,
    },
  };
}

const invocationArgs = () =>
  runAdapterExecutionTargetProcess.mock.calls.map((call) => call[3] as string[]).filter((args) => !args.includes("--version"));

describe("claude_local per-run usage across resumed sessions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("charges a resumed run only for the calls its own process made", async () => {
    mockInvocations({ stdout: stdoutFor(resultEvent({ sinceLastResult: true })) });
    const { ctx, onUsage } = context(true);

    const result = await execute(ctx as never);

    expect(invocationArgs()[0]).toContain("--resume");
    expect(result).toMatchObject({
      usageBasis: "per_run",
      costUsd: THIS_PROCESS.costUSD,
      usage: { inputTokens: 8 + 229396, cachedInputTokens: 726749, outputTokens: 3595 },
      usageByModel: [{ model: MODEL, costUsd: THIS_PROCESS.costUSD, usage: { outputTokens: 3595 } }],
    });
    const finalReceipt = onUsage.mock.calls.at(-1)?.[0];
    expect(finalReceipt).toMatchObject({ complete: true, usageBasis: "per_run", costUsd: THIS_PROCESS.costUSD, usage: { outputTokens: 3595 } });
  });

  it("declares session totals cumulative when the CLI reports no per-process ledger", async () => {
    mockInvocations({ stdout: stdoutFor(resultEvent({ sinceLastResult: false })) });
    const { ctx, onUsage } = context(true);

    const result = await execute(ctx as never);

    expect(result).toMatchObject({
      usageBasis: "session_cumulative",
      costUsd: SESSION_TOTALS.costUSD,
      usage: { inputTokens: 90 + 635740, cachedInputTokens: 5730520, outputTokens: 47169 },
    });
    // Session-total per-model receipts cannot be recorded against one run.
    expect(result.usageByModel).toBeUndefined();
    const finalReceipt = onUsage.mock.calls.at(-1)?.[0];
    expect(finalReceipt).toMatchObject({ complete: true, usageBasis: "session_cumulative", costUsd: SESSION_TOTALS.costUSD });
    expect(finalReceipt?.usageByModel).toBeUndefined();
  });

  it("keeps a fresh session per-run even without the per-process ledger", async () => {
    mockInvocations({ stdout: stdoutFor(resultEvent({ sinceLastResult: false })) });
    const { ctx } = context(false);

    const result = await execute(ctx as never);

    expect(invocationArgs()[0]).not.toContain("--resume");
    expect(result).toMatchObject({ usageBasis: "per_run", costUsd: SESSION_TOTALS.costUSD, usage: { outputTokens: 47169 } });
  });

  it("follows the fresh retry, not the rejected resume", async () => {
    mockInvocations(
      {
        stdout: JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, session_id: SESSION,
          result: `No conversation found with session id ${SESSION}` }),
        exitCode: 1,
      },
      { stdout: stdoutFor(resultEvent({ sinceLastResult: false, sessionId: "0b99c578-04c4-4fc5-bb0d-78288c1fdec5" })) },
    );
    const { ctx } = context(true);

    const result = await execute(ctx as never);

    expect(invocationArgs()).toHaveLength(2);
    expect(invocationArgs()[1]).not.toContain("--resume");
    expect(result).toMatchObject({ usageBasis: "per_run", costUsd: SESSION_TOTALS.costUSD });
  });

  it("reads the same ledgers when parsing a stream directly", () => {
    const withLedger = parseClaudeStreamJson(stdoutFor(resultEvent({ sinceLastResult: true })), { resumedSession: true });
    expect(withLedger).toMatchObject({ usageBasis: "per_run", costUsd: THIS_PROCESS.costUSD, usage: { outputTokens: 3595 } });
    const withoutLedger = parseClaudeStreamJson(stdoutFor(resultEvent({ sinceLastResult: false })), { resumedSession: true });
    expect(withoutLedger).toMatchObject({ usageBasis: "session_cumulative", costUsd: SESSION_TOTALS.costUSD, usage: { outputTokens: 47169 } });
    // A stream cut before its result only saw this process's messages.
    const cut = parseClaudeStreamJson(JSON.stringify({ type: "assistant", session_id: SESSION,
      message: { id: "msg_1", usage: { input_tokens: 5, output_tokens: 7 }, content: [] } }), { resumedSession: true });
    expect(cut).toMatchObject({ usageBasis: "per_run", costUsd: null, usage: { outputTokens: 7 } });
  });
});
