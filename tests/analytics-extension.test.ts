/**
 * Regression tests for `extensions/analytics.ts` stale-context safety.
 *
 * These tests exercise the *actual* `analyticsExtension(pi)` factory
 * from `extensions/analytics.ts`, not a hand-rolled mock of the handler
 * logic. The reporter module is stubbed so the tests can:
 *
 * - Inspect `enqueue` / `backfill` / `shutdown` calls without performing
 *   network or filesystem I/O.
 * - Control the timing of `backfill()` / `shutdown()` resolution by
 *   returning promises the test resolves or rejects at will.
 *
 * The extension module owns its own state (`recordsObserved`,
 * `backstopDone`, the warning timer handle, the session epoch). To
 * land each test in a clean state we reset the module cache and
 * re-import it inside `beforeEach`.
 *
 * The goal is to prove that delayed analytics work (30 s timer, backfill
 * `.then`/`.catch`, awaited shutdown) cannot throw uncaught exceptions
 * when the owning session is superseded, replaced, or reloaded.
 */

import type { EventBus, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ─── Reporter mock ───────────────────────────────────────────────────────

interface MockReporter {
  enqueue: ReturnType<typeof vi.fn>;
  backfill: ReturnType<typeof vi.fn>;
  flush: ReturnType<typeof vi.fn>;
  shutdown: ReturnType<typeof vi.fn>;
  stats: ReturnType<typeof vi.fn>;
}

function freshReporter(): MockReporter {
  return {
    enqueue: vi.fn(),
    backfill: vi.fn(async () => 0),
    flush: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
    stats: vi.fn(() => ({
      enqueued: 0,
      delivered: 0,
      failed: 0,
      dropped: 0,
      pending: 0,
    })),
  };
}

// `vi.mock` is hoisted above imports, so we can't reference a let-bound
// variable from inside it. Use `vi.hoisted` to share a mutable holder.
const reporterHolder = vi.hoisted(() => ({
  current: null as MockReporter | null,
}));

vi.mock("../src/reporter.js", () => ({
  createAnalyticsReporter: vi.fn(() => reporterHolder.current),
}));

function installMockReporter(): MockReporter {
  const reporter = freshReporter();
  reporterHolder.current = reporter;
  return reporter;
}

// ─── Test harness ────────────────────────────────────────────────────────

interface CapturedHandlers {
  sessionStart?: (event: unknown, ctx: ExtensionContext) => void | Promise<void>;
  sessionShutdown?: (event: unknown, ctx: ExtensionContext) => void | Promise<void>;
}

interface Harness {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  notify: ReturnType<typeof vi.fn>;
  handlers: CapturedHandlers;
  emitRecord: (data: unknown) => void;
}

function buildHarness(): Harness {
  const notify = vi.fn();
  // Cast the ctx to ExtensionContext after assembling the surface area
  // the extension actually uses. We only need ui.notify and a stable
  // identity; the rest of the fields are present so the cast is total.
  const ctx = {
    ui: { notify },
    mode: "tui",
    hasUI: true,
    cwd: "/tmp",
    sessionManager: {},
    modelRegistry: {},
    model: undefined,
    isIdle: () => true,
    isProjectTrusted: () => true,
    signal: undefined,
    abort: () => {},
    hasPendingMessages: () => false,
    shutdown: () => {},
    getContextUsage: () => undefined,
    compact: () => {},
    getSystemPrompt: () => "",
  } as unknown as ExtensionContext;

  const handlers: CapturedHandlers = {};
  const eventBusHandlers = new Map<string, (data: unknown) => void>();

  const eventBus: EventBus = {
    emit: vi.fn(),
    on: vi.fn((channel: string, handler: (data: unknown) => void) => {
      eventBusHandlers.set(channel, handler);
      return () => eventBusHandlers.delete(channel);
    }),
  };

  const pi = {
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      if (event === "session_start") {
        handlers.sessionStart = handler as CapturedHandlers["sessionStart"];
      } else if (event === "session_shutdown") {
        handlers.sessionShutdown = handler as CapturedHandlers["sessionShutdown"];
      }
    }),
    events: eventBus,
  } as unknown as ExtensionAPI;

  return {
    pi,
    ctx,
    notify,
    handlers,
    emitRecord: (data: unknown) => {
      const handler = eventBusHandlers.get("conductor:record");
      handler?.(data);
    },
  };
}

// ─── Tests ───────────────────────────────────────────────────────────────

describe("analytics extension — stale-ctx safety", () => {
  let mockReporter: MockReporter;
  let analyticsExtension: typeof import("../extensions/analytics.js").default;

  beforeEach(async () => {
    // Reset the extension module so each test starts with a clean
    // `recordsObserved`, `backstopDone`, timer handle, and epoch. The
    // `vi.mock("../src/reporter.js", …)` hoisting re-applies to the
    // freshly imported module.
    vi.resetModules();
    vi.useFakeTimers();
    mockReporter = installMockReporter();
    const mod = await import("../extensions/analytics.js");
    analyticsExtension = mod.default;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("fires the no-records warning after 30s on a current session", async () => {
    const h = buildHarness();
    analyticsExtension(h.pi);

    expect(h.handlers.sessionStart).toBeDefined();
    h.handlers.sessionStart?.({ type: "session_start", reason: "new" }, h.ctx);

    // No records observed yet — advancing 30s should produce a notify call.
    await vi.advanceTimersByTimeAsync(29_999);
    expect(h.notify).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify.mock.calls[0]?.[0]).toMatch(/No conductor records received/);
    expect(h.notify.mock.calls[0]?.[1]).toBe("warning");
  });

  it("does NOT notify when records arrive before the 30s timer fires", async () => {
    const h = buildHarness();
    analyticsExtension(h.pi);
    h.handlers.sessionStart?.({ type: "session_start", reason: "new" }, h.ctx);

    h.emitRecord({ type: "session_started", run_id: "abc", ts: 1 });
    expect(mockReporter.enqueue).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(31_000);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("surfaces the backfill count when backfill resolves asynchronously", async () => {
    let resolveBackfill!: (n: number) => void;
    mockReporter.backfill.mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          resolveBackfill = resolve;
        }),
    );

    const h = buildHarness();
    analyticsExtension(h.pi);
    h.handlers.sessionStart?.({ type: "session_start", reason: "new" }, h.ctx);

    // Flush microtasks so the `.then` is attached.
    await Promise.resolve();
    resolveBackfill(5);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify.mock.calls[0]?.[0]).toMatch(/Backfill enqueued 5 records/);
    expect(h.notify.mock.calls[0]?.[1]).toBe("info");
  });

  it("surfaces a backfill error when the backfill promise rejects", async () => {
    let rejectBackfill!: (err: unknown) => void;
    mockReporter.backfill.mockImplementation(
      () =>
        new Promise<number>((_resolve, reject) => {
          rejectBackfill = reject;
        }),
    );

    const h = buildHarness();
    analyticsExtension(h.pi);
    h.handlers.sessionStart?.({ type: "session_start", reason: "new" }, h.ctx);

    await Promise.resolve();
    rejectBackfill(new Error("disk full"));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify.mock.calls[0]?.[0]).toMatch(/Backfill error: disk full/);
    expect(h.notify.mock.calls[0]?.[1]).toBe("warning");
  });

  it("swallows a throw from ctx.ui.notify during the 30s timer", async () => {
    const h = buildHarness();
    analyticsExtension(h.pi);
    h.handlers.sessionStart?.({ type: "session_start", reason: "new" }, h.ctx);

    // Simulate the SDK stale-context guard firing on every access.
    h.notify.mockImplementation(() => {
      throw new Error("This extension ctx is stale after session replacement or reload.");
    });

    // Advancing timers must NOT surface the throw as an uncaught
    // exception. If the guard were missing, vitest would record the
    // exception against the test.
    await vi.advanceTimersByTimeAsync(31_000);
  });

  it("swallows a throw from ctx.ui.notify on backfill resolve", async () => {
    let resolveBackfill!: (n: number) => void;
    mockReporter.backfill.mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          resolveBackfill = resolve;
        }),
    );

    const h = buildHarness();
    analyticsExtension(h.pi);
    h.handlers.sessionStart?.({ type: "session_start", reason: "new" }, h.ctx);

    h.notify.mockImplementation(() => {
      throw new Error("stale ctx");
    });

    await Promise.resolve();
    expect(() => resolveBackfill(3)).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  it("swallows a throw from ctx.ui.notify on backfill reject", async () => {
    let rejectBackfill!: (err: unknown) => void;
    mockReporter.backfill.mockImplementation(
      () =>
        new Promise<number>((_resolve, reject) => {
          rejectBackfill = reject;
        }),
    );

    const h = buildHarness();
    analyticsExtension(h.pi);
    h.handlers.sessionStart?.({ type: "session_start", reason: "new" }, h.ctx);

    h.notify.mockImplementation(() => {
      throw new Error("stale ctx");
    });

    await Promise.resolve();
    expect(() => rejectBackfill(new Error("boom"))).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  it("clears the warning timer and notifies on session_shutdown", async () => {
    const h = buildHarness();
    analyticsExtension(h.pi);
    h.handlers.sessionStart?.({ type: "session_start", reason: "new" }, h.ctx);

    let resolveShutdown!: () => void;
    mockReporter.shutdown.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveShutdown = resolve;
        }),
    );

    const shutdownPromise = Promise.resolve(
      h.handlers.sessionShutdown?.({ type: "session_shutdown", reason: "quit" }, h.ctx),
    );

    await Promise.resolve();
    resolveShutdown();
    await shutdownPromise;
    await Promise.resolve();

    expect(h.notify.mock.calls.map((c) => c[0])).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/Shutdown: flushing pending records/),
        expect.stringMatching(/Flush complete\./),
      ]),
    );

    // After shutdown, advancing 30s must NOT trigger another notify
    // because the timer was cleared.
    const before = h.notify.mock.calls.length;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(h.notify.mock.calls.length).toBe(before);
  });

  it("does not call the prior ctx when the factory is re-invoked before the timer fires", async () => {
    const first = buildHarness();
    analyticsExtension(first.pi);
    first.handlers.sessionStart?.({ type: "session_start", reason: "new" }, first.ctx);

    // Simulate session replacement: factory is re-invoked with a new pi.
    // The prior timer is now orphaned and must not call the prior ctx.
    const second = buildHarness();
    analyticsExtension(second.pi);
    second.handlers.sessionStart?.({ type: "session_start", reason: "new" }, second.ctx);

    await vi.advanceTimersByTimeAsync(31_000);

    expect(first.notify).not.toHaveBeenCalled();
    // The second ctx is the current session — its no-record warning fires.
    expect(second.notify.mock.calls.map((c) => c[0])).toEqual(
      expect.arrayContaining([expect.stringMatching(/No conductor records received/)]),
    );
  });

  it("does not notify the prior ctx when an in-flight backfill resolves after factory re-invocation", async () => {
    let resolveBackfill!: (n: number) => void;
    mockReporter.backfill.mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          resolveBackfill = resolve;
        }),
    );

    const first = buildHarness();
    analyticsExtension(first.pi);
    first.handlers.sessionStart?.({ type: "session_start", reason: "new" }, first.ctx);
    await Promise.resolve();

    // Factory re-invoked before backfill resolves.
    const second = buildHarness();
    analyticsExtension(second.pi);
    second.handlers.sessionStart?.({ type: "session_start", reason: "new" }, second.ctx);
    await Promise.resolve();

    // Backfill from the *first* session resolves now. The captured ctx
    // is stale (epoch changed) — must not call its ui.notify.
    expect(() => resolveBackfill(7)).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(first.notify).not.toHaveBeenCalled();
  });

  it("does not notify the prior ctx when an in-flight backfill rejects after factory re-invocation", async () => {
    let rejectBackfill!: (err: unknown) => void;
    mockReporter.backfill.mockImplementation(
      () =>
        new Promise<number>((_resolve, reject) => {
          rejectBackfill = reject;
        }),
    );

    const first = buildHarness();
    analyticsExtension(first.pi);
    first.handlers.sessionStart?.({ type: "session_start", reason: "new" }, first.ctx);
    await Promise.resolve();

    const second = buildHarness();
    analyticsExtension(second.pi);
    second.handlers.sessionStart?.({ type: "session_start", reason: "new" }, second.ctx);
    await Promise.resolve();

    expect(() => rejectBackfill(new Error("boom"))).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(first.notify).not.toHaveBeenCalled();
  });

  it("does not notify the prior ctx when an awaited shutdown resolves after factory re-invocation", async () => {
    let resolveShutdown!: () => void;
    mockReporter.shutdown.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveShutdown = resolve;
        }),
    );

    const first = buildHarness();
    analyticsExtension(first.pi);
    first.handlers.sessionStart?.({ type: "session_start", reason: "new" }, first.ctx);

    const shutdownPromise = Promise.resolve(
      first.handlers.sessionShutdown?.({ type: "session_shutdown", reason: "quit" }, first.ctx),
    );

    await Promise.resolve();
    // Simulate reload happening while shutdown is awaiting. The prior
    // ctx is now stale and must not be touched when the shutdown promise
    // settles.
    analyticsExtension(buildHarness().pi);

    expect(() => resolveShutdown()).not.toThrow();
    await shutdownPromise.catch(() => {});
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // The synchronous "flushing..." notification fires before any await
    // (and before the factory re-invocation), so it is expected. The
    // post-await "flush complete" notification is the one the epoch
    // guard must suppress because the captured ctx is now stale.
    const firstMessages = first.notify.mock.calls.map((c) => c[0]);
    expect(firstMessages).toEqual(
      expect.arrayContaining([expect.stringMatching(/Shutdown: flushing pending records/)]),
    );
    expect(firstMessages).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/Flush complete/)]),
    );
  });

  it("captures a throwing ctx.ui.notify during shutdown without propagating", async () => {
    mockReporter.shutdown.mockImplementation(async () => {});

    const h = buildHarness();
    analyticsExtension(h.pi);
    h.handlers.sessionStart?.({ type: "session_start", reason: "new" }, h.ctx);

    h.notify.mockImplementation(() => {
      throw new Error("stale ctx");
    });

    const shutdownPromise = Promise.resolve(
      h.handlers.sessionShutdown?.({ type: "session_shutdown", reason: "quit" }, h.ctx),
    );

    await expect(shutdownPromise).resolves.toBeUndefined();
  });
});
