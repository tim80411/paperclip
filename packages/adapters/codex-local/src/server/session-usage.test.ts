import { beforeEach, describe, expect, it, vi } from "vitest";

// `codex exec resume` reports the thread's running token total in
// `turn.completed`, so a resumed run's usage covers every earlier run of the
// thread. The adapter must declare it cumulative so the server records only
// this run's share (CMP-280).

const {
  runAdapterExecutionTargetProcess,
  tempCodexHome,
} = vi.hoisted(() => ({
  runAdapterExecutionTargetProcess: vi.fn(),
  tempCodexHome: "/tmp/paperclip-codex-session-usage-test-home",
}));

vi.mock("./acp.js", () => ({
  createCodexAcpExecutor: () => vi.fn(),
  formatCodexAcpFallbackMessage: (reason: string) => `[paperclip] ${reason}\n`,
  resolveCodexExecutionEngineForRun: async () => ({ engine: "cli", explicit: true }),
}));

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    ensureAdapterExecutionTargetCommandResolvable: vi.fn(async () => undefined),
    ensureAdapterExecutionTargetRuntimeCommandInstalled: vi.fn(async () => undefined),
    resolveAdapterExecutionTargetCommandForLogs: vi.fn(async () => "codex"),
    runAdapterExecutionTargetProcess,
  };
});

vi.mock("@paperclipai/adapter-utils/server-utils", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/server-utils")>(
    "@paperclipai/adapter-utils/server-utils",
  );
  return { ...actual, readPaperclipRuntimeSkillEntries: vi.fn(async () => []) };
});

vi.mock("./codex-home.js", async () => {
  const actual = await vi.importActual<typeof import("./codex-home.js")>("./codex-home.js");
  return {
    ...actual,
    evaluateCodexCredentialReadiness: vi.fn(async () => ({
      managed: true, authMode: "api", ready: true, effectiveHome: tempCodexHome, sharedSourceHome: tempCodexHome,
    })),
    isManagedCodexHomePath: vi.fn(() => true),
    prepareManagedCodexHome: vi.fn(async () => ({ status: "seeded", home: tempCodexHome })),
    resolveManagedCodexHomeDir: vi.fn(() => tempCodexHome),
    seedManagedCodexHome: vi.fn(async () => ({ status: "seeded", home: tempCodexHome })),
  };
});

vi.mock("./runtime-config.js", async () => {
  const actual = await vi.importActual<typeof import("./runtime-config.js")>("./runtime-config.js");
  return { ...actual, prepareCodexRuntimeConfig: vi.fn(async () => ({ cleanup: vi.fn(async () => undefined), notes: [] })) };
});

import { execute } from "./execute.js";
import { parseCodexJsonl } from "./parse.js";

const THREAD = "01a215b2-3ff9-78c0-bfc7-a9a85f910b6f";
// The thread's running total after its third run (a real resumed run's figures).
const TURN_COMPLETED = { type: "turn.completed", usage: { input_tokens: 183490, cached_input_tokens: 131200, output_tokens: 188 } };

function stdoutFor(threadId: string) {
  return [JSON.stringify({ type: "thread.started", thread_id: threadId }), JSON.stringify(TURN_COMPLETED)].join("\n");
}

function processResult(stdout: string, exitCode = 0, stderr = "") {
  return { exitCode, signal: null, timedOut: false, stdout, stderr, pid: 123, startedAt: new Date().toISOString() };
}

/** Each exec invocation streams its stdout through the adapter's log hook, as the real runner does. */
function mockInvocations(...results: Array<ReturnType<typeof processResult>>) {
  const queue = [...results];
  runAdapterExecutionTargetProcess.mockImplementation(
    async (_runId: string, _target: unknown, _command: string, args: string[], options: { onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void> }) => {
      if (!args.includes("exec")) return processResult("codex-cli 0.170.0");
      const next = queue.shift();
      if (!next) throw new Error("unexpected Codex invocation");
      if (next.stdout) await options.onLog("stdout", `${next.stdout}\n`);
      return next;
    },
  );
}

function context(resume: boolean) {
  const onUsage = vi.fn(async (_receipt: Record<string, unknown>) => {});
  return {
    onUsage,
    ctx: {
      runId: "run-1",
      agent: { id: "agent-1", companyId: "company-1", name: "Codex Coder", adapterType: "codex_local", adapterConfig: {} },
      runtime: resume
        ? { sessionId: THREAD, sessionParams: { sessionId: THREAD }, sessionDisplayId: THREAD, taskKey: null }
        : { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { outputInactivityTimeoutMs: null, env: { OPENAI_API_KEY: "test-key" } },
      context: {},
      onLog: vi.fn(async () => {}),
      onUsage,
    },
  };
}

const execArgs = () =>
  runAdapterExecutionTargetProcess.mock.calls.map((call) => call[3] as string[]).filter((args) => args.includes("exec"));

describe("codex_local usage basis across resumed threads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("declares a resumed thread's usage cumulative, in the result and in its receipts", async () => {
    mockInvocations(processResult(stdoutFor(THREAD)));
    const { ctx, onUsage } = context(true);

    const result = await execute(ctx as never);

    expect(execArgs()[0]).toEqual(expect.arrayContaining(["resume", THREAD]));
    expect(result).toMatchObject({
      usageBasis: "session_cumulative",
      costUsd: null,
      usage: { inputTokens: 183490 - 131200, cachedInputTokens: 131200, outputTokens: 188 },
    });
    expect(onUsage.mock.calls.at(-1)?.[0]).toMatchObject({ complete: true, usageBasis: "session_cumulative", costUsd: null });
  });

  it("keeps a fresh thread per-run", async () => {
    mockInvocations(processResult(stdoutFor(THREAD)));
    const { ctx, onUsage } = context(false);

    const result = await execute(ctx as never);

    expect(execArgs()[0]).not.toContain("resume");
    expect(result).toMatchObject({ usageBasis: "per_run", usage: { outputTokens: 188 } });
    expect(onUsage.mock.calls.at(-1)?.[0]).toMatchObject({ complete: true, usageBasis: "per_run" });
  });

  it("follows the fresh retry, not the rejected resume", async () => {
    mockInvocations(
      processResult("", 1, `Error: no rollout found for thread id ${THREAD}`),
      processResult(stdoutFor("01a23ea6-62e3-7000-8000-000000000000")),
    );
    const { ctx } = context(true);

    const result = await execute(ctx as never);

    expect(execArgs()).toHaveLength(2);
    expect(execArgs()[1]).not.toContain("resume");
    expect(result).toMatchObject({ usageBasis: "per_run", usage: { outputTokens: 188 } });
  });

  it("reads the basis from the invocation when parsing a stream directly", () => {
    expect(parseCodexJsonl(stdoutFor(THREAD), { resumedSession: true }).usageBasis).toBe("session_cumulative");
    expect(parseCodexJsonl(stdoutFor(THREAD)).usageBasis).toBe("per_run");
  });
});
