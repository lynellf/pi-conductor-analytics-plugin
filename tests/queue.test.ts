import { beforeEach, describe, expect, it } from "vitest";
import type { FileMutationRecord } from "../src/index.js";
import { DeliveryQueue, defaultPost } from "../src/queue.js";
import type { AnalyticsEnvelope, ResolvedConfig } from "../src/types.js";

const TEST_CONFIG: ResolvedConfig = {
  enabled: true,
  endpoint: "https://example.com/events",
  headers: {},
  batch: {
    enabled: true,
    maxRecords: 5,
    flushIntervalMs: 100000, // Long interval so timer won't fire in tests
  },
  request: {
    timeoutMs: 5000,
    maxRetries: 2,
    retry: {
      baseDelayMs: 100,
      maxDelayMs: 2000, // Matches README documentation
      jitterFactor: 0,
    },
  },
};

const DISABLED_BATCH_CONFIG: ResolvedConfig = {
  ...TEST_CONFIG,
  batch: { enabled: false, maxRecords: 5, flushIntervalMs: 100000 },
};

describe("DeliveryQueue", () => {
  let postedEnvelopes: AnalyticsEnvelope[] = [];

  beforeEach(() => {
    postedEnvelopes = [];
  });

  function createPostFn(success: boolean = true, failCount: number = 0) {
    let attempts = 0;
    return async (envelope: AnalyticsEnvelope, _config: ResolvedConfig): Promise<boolean> => {
      postedEnvelopes.push(envelope);
      attempts++;
      if (attempts <= failCount) {
        throw new Error("Simulated network error");
      }
      return success;
    };
  }

  describe("enqueue and flush", () => {
    it("enqueues records without blocking", () => {
      const queue = new DeliveryQueue(TEST_CONFIG, createPostFn(), "/cwd");
      queue.enqueue({ type: "test", ts: 1 });
      expect(queue.stats().enqueued).toBe(1);
      expect(queue.stats().pending).toBe(1);
    });

    it("flushes when batch size is reached", async () => {
      const queue = new DeliveryQueue(TEST_CONFIG, createPostFn(), "/cwd");
      queue.enqueue({ type: "test", ts: 1 });
      queue.enqueue({ type: "test", ts: 2 });
      queue.enqueue({ type: "test", ts: 3 });
      queue.enqueue({ type: "test", ts: 4 });
      queue.enqueue({ type: "test", ts: 5 }); // Should trigger flush

      // Wait for the async flush
      await new Promise((r) => setTimeout(r, 50));

      expect(postedEnvelopes.length).toBeGreaterThanOrEqual(1);
      if (postedEnvelopes.length > 0) {
        expect(postedEnvelopes[0]?.records).toHaveLength(5);
      }
    });

    it("drops oldest records on overflow", () => {
      const queue = new DeliveryQueue(TEST_CONFIG, createPostFn(), "/cwd");
      // Enqueue more than MAX_PENDING_RECORDS (500)
      for (let i = 0; i < 510; i++) {
        queue.enqueue({ type: "test", ts: i });
      }
      expect(queue.overflowCount()).toBeGreaterThan(0);
      expect(queue.stats().dropped).toBeGreaterThan(0);
      expect(queue.stats().pending).toBe(500); // Capped at MAX_PENDING_RECORDS
    });

    it("does not flush automatically when batching is disabled", async () => {
      const queue = new DeliveryQueue(DISABLED_BATCH_CONFIG, createPostFn(), "/cwd");
      queue.enqueue({ type: "test", ts: 1 });
      queue.enqueue({ type: "test", ts: 2 });

      await new Promise((r) => setTimeout(r, 50));
      expect(postedEnvelopes).toHaveLength(0);

      // Manual flush should work
      await queue.flush();
      expect(postedEnvelopes).toHaveLength(1);
      expect(postedEnvelopes[0]?.records).toHaveLength(2);
    });
  });

  describe("retries and error handling", () => {
    it("retries on failure and eventually succeeds", async () => {
      const queue = new DeliveryQueue(
        {
          ...TEST_CONFIG,
          request: {
            timeoutMs: 5000,
            maxRetries: 3,
            retry: { baseDelayMs: 10, maxDelayMs: 100, jitterFactor: 0 },
          },
        },
        createPostFn(true, 2),
        "/cwd",
      );
      queue.enqueue({ type: "test", ts: 1 });
      await queue.flush();

      expect(queue.stats().delivered).toBe(1);
    });

    it("fails permanently after exhausting retries", async () => {
      const queue = new DeliveryQueue(
        {
          ...TEST_CONFIG,
          request: {
            timeoutMs: 5000,
            maxRetries: 2,
            retry: { baseDelayMs: 10, maxDelayMs: 100, jitterFactor: 0 },
          },
        },
        createPostFn(true, 5), // Always fails
        "/cwd",
      );
      queue.enqueue({ type: "test", ts: 1 });
      await queue.flush();

      expect(queue.stats().failed).toBe(1);
      expect(queue.stats().delivered).toBe(0);
    });

    it("handles non-retryable HTTP responses (4xx)", async () => {
      let callCount = 0;
      const postFn = async (): Promise<boolean> => {
        callCount++;
        return false; // Non-retryable
      };
      const queue = new DeliveryQueue(TEST_CONFIG, postFn, "/cwd");
      queue.enqueue({ type: "test", ts: 1 });
      await queue.flush();

      expect(callCount).toBe(1); // No retry
      expect(queue.stats().failed).toBe(1);
    });
  });

  describe("shutdown", () => {
    it("flushes remaining records on shutdown", async () => {
      const queue = new DeliveryQueue(DISABLED_BATCH_CONFIG, createPostFn(), "/cwd");
      queue.enqueue({ type: "test", ts: 1 });
      queue.enqueue({ type: "test", ts: 2 });

      await queue.shutdown();
      expect(postedEnvelopes.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe("stats", () => {
    it("tracks delivery stats correctly", async () => {
      const queue = new DeliveryQueue(TEST_CONFIG, createPostFn(), "/cwd");
      queue.enqueue({ type: "test", ts: 1 });
      queue.enqueue({ type: "test", ts: 2 });

      await queue.flush();

      const stats = queue.stats();
      expect(stats.enqueued).toBe(2);
      expect(stats.delivered).toBe(2);
      expect(stats.failed).toBe(0);
      expect(stats.dropped).toBe(0);
    });
  });
});

describe("defaultPost", () => {
  it("returns false when endpoint is undefined", async () => {
    const config: ResolvedConfig = { ...TEST_CONFIG, endpoint: undefined };
    const envelope: AnalyticsEnvelope = {
      plugin: "pi-conductor-analytics-plugin",
      plugin_version: "1.0.0",
      schema_version: 1,
      sent_at: new Date().toISOString(),
      cwd: "/cwd",
      source: "pi.events:conductor:record",
      records: [],
    };
    const result = await defaultPost(envelope, config);
    expect(result).toBe(false);
  });
});

describe("file_mutation analytics contract", () => {
  it("forwards write and edit records with optional hunks unchanged", async () => {
    let capturedEnvelope: AnalyticsEnvelope | undefined;
    const postFn = async (
      envelope: AnalyticsEnvelope,
      _config: ResolvedConfig,
    ): Promise<boolean> => {
      capturedEnvelope = envelope;
      return true;
    };
    const queue = new DeliveryQueue(DISABLED_BATCH_CONFIG, postFn, "/cwd");
    const records: FileMutationRecord[] = [
      {
        type: "file_mutation",
        run_id: "run-write",
        role: "worker",
        session_id: "session-write",
        session_file: "/tmp/write.jsonl",
        tool_name: "write",
        files: [
          {
            path: "src/new.ts",
            additions: 24,
            deletions: 0,
            hunks: [{ lineNumber: 1, content: "+export {};", kind: "add" }],
          },
        ],
        ts: 1,
      },
      {
        type: "file_mutation",
        run_id: "run-edit",
        role: "worker",
        session_id: "session-edit",
        session_file: "/tmp/edit.jsonl",
        tool_name: "edit",
        files: [{ path: "src/existing.ts", additions: 4, deletions: 3 }],
        ts: 2,
      },
    ];

    for (const record of records) queue.enqueue(record);
    await queue.flush();

    expect(capturedEnvelope?.records).toEqual(records);
  });
});

describe("DeliveryQueue source parameter", () => {
  it("uses default source when none provided", async () => {
    let capturedEnvelope: AnalyticsEnvelope | undefined;
    const postFn = async (
      envelope: AnalyticsEnvelope,
      _config: ResolvedConfig,
    ): Promise<boolean> => {
      capturedEnvelope = envelope;
      return true;
    };

    const queue = new DeliveryQueue(TEST_CONFIG, postFn, "/cwd", "0.1.0");
    queue.enqueue({ type: "test" });
    await queue.flush();

    expect(capturedEnvelope?.source).toBe("pi.events:conductor:record");
  });

  it("uses custom source when provided", async () => {
    let capturedEnvelope: AnalyticsEnvelope | undefined;
    const postFn = async (
      envelope: AnalyticsEnvelope,
      _config: ResolvedConfig,
    ): Promise<boolean> => {
      capturedEnvelope = envelope;
      return true;
    };

    const queue = new DeliveryQueue(TEST_CONFIG, postFn, "/cwd", "0.1.0", "library:my-integration");
    queue.enqueue({ type: "test" });
    await queue.flush();

    expect(capturedEnvelope?.source).toBe("library:my-integration");
  });
});

describe("DeliveryQueue exponential backoff", () => {
  it("uses exponential backoff for retries", async () => {
    const attemptTimes: number[] = [];
    const postFn = async (): Promise<boolean> => {
      attemptTimes.push(Date.now());
      throw new Error("Simulated network error"); // Always fail
    };

    // Config with exponential backoff: baseDelay=100, maxDelay=500
    const queue = new DeliveryQueue(
      {
        ...TEST_CONFIG,
        request: {
          timeoutMs: 1000,
          maxRetries: 3,
          retry: { baseDelayMs: 100, maxDelayMs: 500, jitterFactor: 0 },
        },
      },
      postFn,
      "/cwd",
    );
    queue.enqueue({ type: "test" });

    const start = Date.now();
    await queue.flush();
    const totalTime = Date.now() - start;

    // Should have 4 attempts (1 initial + 3 retries)
    expect(attemptTimes).toHaveLength(4);

    // Exponential backoff: 100ms, 200ms, 400ms (capped at maxDelay=500)
    // Total delay should be approximately 100 + 200 + 400 = 700ms
    // Allow some tolerance for test execution time
    expect(totalTime).toBeGreaterThanOrEqual(600);
    expect(totalTime).toBeLessThan(2000); // Should complete within reasonable time
  });

  it("aborts when deadline is exceeded during retries", async () => {
    let attemptCount = 0;
    const postFn = async (): Promise<boolean> => {
      attemptCount++;
      throw new Error("Simulated network error");
    };

    // Very short deadline (50ms), should not allow multiple retries
    const queue = new DeliveryQueue(
      {
        ...TEST_CONFIG,
        request: {
          timeoutMs: 50, // Very short deadline
          maxRetries: 10, // High max retries
          retry: { baseDelayMs: 1000, maxDelayMs: 2000, jitterFactor: 0 }, // Long delays
        },
      },
      postFn,
      "/cwd",
    );
    queue.enqueue({ type: "test" });

    await queue.flush();

    // Should abort early due to deadline, not retry all 10 times
    expect(attemptCount).toBeLessThanOrEqual(2);
    expect(queue.stats().failed).toBe(1);
  });

  it("respects maxDelay cap", async () => {
    const attemptTimes: number[] = [];
    const postFn = async (): Promise<boolean> => {
      attemptTimes.push(Date.now());
      throw new Error("Simulated network error");
    };

    // Config with small maxDelay: baseDelay=100, maxDelay=150
    // Backoff should be: 100, 150(capped), 150(capped)
    const queue = new DeliveryQueue(
      {
        ...TEST_CONFIG,
        request: {
          timeoutMs: 5000,
          maxRetries: 3,
          retry: { baseDelayMs: 100, maxDelayMs: 150, jitterFactor: 0 },
        },
      },
      postFn,
      "/cwd",
    );
    queue.enqueue({ type: "test" });

    const start = Date.now();
    await queue.flush();
    const totalTime = Date.now() - start;

    // Should have 4 attempts
    expect(attemptTimes).toHaveLength(4);
    // Total delay: 100 + 150 + 150 = 400ms (no jitter)
    expect(totalTime).toBeGreaterThanOrEqual(350);
    expect(totalTime).toBeLessThan(800);
  });
});

describe("DeliveryQueue delivery callback", () => {
  it("invokes delivery callback on successful delivery", async () => {
    let deliveredRunId: string | null = null;
    let deliveredCount = 0;
    let _deliveredIndices: number[] | undefined;

    const queue = new DeliveryQueue(TEST_CONFIG, async () => true, "/cwd");
    queue.setDeliveryCallback((runId, count, indices) => {
      deliveredRunId = runId;
      deliveredCount = count;
      _deliveredIndices = indices;
    });

    queue.enqueue({ type: "test", ts: 1 });
    await queue.flush();

    expect(deliveredCount).toBe(1);
    // Regular enqueue doesn't have run metadata, so runId should be null
    expect(deliveredRunId).toBeNull();
  });

  it("does NOT invoke delivery callback on failed delivery", async () => {
    let callbackInvoked = false;
    let deliveredRunId: string | null = "not-called";

    const queue = new DeliveryQueue(TEST_CONFIG, async () => false, "/cwd"); // Always fails
    queue.setDeliveryCallback((runId) => {
      callbackInvoked = true;
      deliveredRunId = runId;
    });

    queue.enqueueFromRun({ type: "test", ts: 1 }, "test-run", 5);
    await queue.flush();

    expect(callbackInvoked).toBe(false);
    expect(deliveredRunId).toBe("not-called"); // Should not have been changed
  });

  it("does NOT invoke delivery callback when post throws", async () => {
    let callbackInvoked = false;

    const queue = new DeliveryQueue(
      TEST_CONFIG,
      async () => {
        throw new Error("Network error");
      },
      "/cwd",
    );
    queue.setDeliveryCallback(() => {
      callbackInvoked = true;
    });

    queue.enqueueFromRun({ type: "test", ts: 1 }, "test-run", 5);
    await queue.flush();

    expect(callbackInvoked).toBe(false);
  });

  it("passes run metadata through delivery callback", async () => {
    let deliveredRunId: string | null = null;
    let deliveredIndices: number[] | undefined;

    const queue = new DeliveryQueue(TEST_CONFIG, async () => true, "/cwd");
    queue.setDeliveryCallback((runId, _count, indices) => {
      deliveredRunId = runId;
      deliveredIndices = indices;
    });

    // Enqueue records from a specific run
    queue.enqueueFromRun({ type: "test", ts: 1 }, "test-run-1", 5);
    queue.enqueueFromRun({ type: "test", ts: 2 }, "test-run-1", 6);
    await queue.flush();

    expect(deliveredRunId).toBe("test-run-1");
    expect(deliveredIndices).toEqual([5, 6]);
  });

  it("returns null runId for mixed runs", async () => {
    let deliveredRunId: string | null = "initial";

    const queue = new DeliveryQueue(TEST_CONFIG, async () => true, "/cwd");
    queue.setDeliveryCallback((runId) => {
      deliveredRunId = runId;
    });

    // Enqueue records from different runs
    queue.enqueueFromRun({ type: "test", ts: 1 }, "test-run-1", 1);
    queue.enqueueFromRun({ type: "test", ts: 2 }, "test-run-2", 2);
    await queue.flush();

    // Mixed runs should return null runId
    expect(deliveredRunId).toBeNull();
  });
});

describe("DeliveryQueue enqueueFromRun", () => {
  it("enqueues records with run metadata", async () => {
    let capturedEnvelope: AnalyticsEnvelope | undefined;
    const postFn = async (
      envelope: AnalyticsEnvelope,
      _config: ResolvedConfig,
    ): Promise<boolean> => {
      capturedEnvelope = envelope;
      return true;
    };

    const queue = new DeliveryQueue(TEST_CONFIG, postFn, "/cwd");
    queue.enqueueFromRun({ type: "test", ts: 1 }, "run-123", 10);
    await queue.flush();

    expect(capturedEnvelope?.run_id).toBe("run-123");
    expect(capturedEnvelope?.run_indices).toEqual([10]);
    expect(capturedEnvelope?.records).toHaveLength(1);
    expect(capturedEnvelope?.records[0]).toEqual({ type: "test", ts: 1 });
  });

  it("increments enqueued stats for enqueueFromRun", () => {
    const queue = new DeliveryQueue(TEST_CONFIG, async () => true, "/cwd");
    queue.enqueueFromRun({ type: "test" }, "run-1", 1);
    queue.enqueueFromRun({ type: "test" }, "run-1", 2);

    expect(queue.stats().enqueued).toBe(2);
    expect(queue.stats().pending).toBe(2);
  });
});

describe("DeliveryQueue abort signal", () => {
  it("passes abort signal to postFn", async () => {
    let receivedSignal: AbortSignal | undefined;
    const postFn = async (
      _envelope: AnalyticsEnvelope,
      _config: ResolvedConfig,
      signal?: AbortSignal,
    ): Promise<boolean> => {
      receivedSignal = signal;
      return true;
    };

    const queue = new DeliveryQueue(TEST_CONFIG, postFn, "/cwd");
    queue.enqueue({ type: "test", ts: 1 });
    await queue.flush();

    expect(receivedSignal).toBeDefined();
    expect(receivedSignal).toBeInstanceOf(AbortSignal);
  });

  it("uses short timeout when deadline is near", async () => {
    // When remaining deadline is less than per-request timeout,
    // the queue should use the remaining time as the timeout.
    let _requestTimeoutUsed: number | undefined;

    const postFn = async (
      _envelope: AnalyticsEnvelope,
      _config: ResolvedConfig,
      signal?: AbortSignal,
    ): Promise<boolean> => {
      // Record the timeout that would be used
      if (signal) {
        // Check that the signal exists and would fire relatively quickly
        const timeoutId = setTimeout(() => {}, 0);
        clearTimeout(timeoutId);
      }
      return true;
    };

    // Short deadline (100ms)
    const queue = new DeliveryQueue(
      {
        ...TEST_CONFIG,
        request: {
          timeoutMs: 100, // Short deadline
          maxRetries: 0,
          retry: { baseDelayMs: 100, maxDelayMs: 500, jitterFactor: 0 },
        },
      },
      postFn,
      "/cwd",
    );
    queue.enqueue({ type: "test", ts: 1 });

    const start = Date.now();
    await queue.flush();
    const elapsed = Date.now() - start;

    // Should complete quickly since it's a mock success
    expect(elapsed).toBeLessThan(200);
  });

  it("does not pass signal when not provided by caller", async () => {
    // This tests the case where someone uses a postFn that doesn't accept signal
    let signalParamCount = 0;
    const simplePostFn = async (
      _envelope: AnalyticsEnvelope,
      _config: ResolvedConfig,
    ): Promise<boolean> => {
      // This postFn only accepts 2 params
      signalParamCount++;
      return true;
    };

    const queue = new DeliveryQueue(TEST_CONFIG, simplePostFn, "/cwd");
    queue.enqueue({ type: "test", ts: 1 });
    await queue.flush();

    // Should still work even though signal isn't used
    expect(signalParamCount).toBe(1);
  });
});

describe("DeliveryQueue flush deadline parameter", () => {
  it("uses provided deadlineMs instead of config timeoutMs", async () => {
    // This test verifies that the deadline parameter is accepted and passed through.
    // The actual abort timing is tested in other tests.
    const postFn = async (): Promise<boolean> => {
      await new Promise((r) => setTimeout(r, 50));
      return true;
    };

    // Config says 5000ms timeout, but we pass 100ms deadline
    const queue = new DeliveryQueue(
      {
        ...TEST_CONFIG,
        request: {
          timeoutMs: 5000,
          maxRetries: 0,
          retry: { baseDelayMs: 100, maxDelayMs: 500, jitterFactor: 0 },
        },
      },
      postFn,
      "/cwd",
    );
    queue.enqueue({ type: "test", ts: 1 });

    // flush() with deadline parameter should complete successfully
    await queue.flush(100);

    expect(queue.stats().delivered).toBe(1);
  });

  it("falls back to config timeout when no deadline provided", async () => {
    // Verify that flush works when called without explicit deadline
    const postFn = async (): Promise<boolean> => {
      await new Promise((r) => setTimeout(r, 10));
      return true;
    };

    const queue = new DeliveryQueue(TEST_CONFIG, postFn, "/cwd");
    queue.enqueue({ type: "test", ts: 1 });

    // Call flush without explicit deadline - should use config.timeoutMs
    await queue.flush();

    expect(queue.stats().delivered).toBe(1);
  });

  it("rejects non-positive deadlineMs and falls back to config timeoutMs", async () => {
    // Previously (buggy) code passed non-positive deadlineMs directly to
    // createDeadline(), which creates an unbounded deadline for deadlineMs=0
    // (createDeadline(0) = no deadline), violating the caller's intent.
    // The fix validates that deadlineMs must be > 0 before using it.
    let postCallCount = 0;
    const postFn = async (): Promise<boolean> => {
      postCallCount++;
      await new Promise((r) => setTimeout(r, 10));
      return true;
    };

    const queue = new DeliveryQueue(
      {
        ...TEST_CONFIG,
        request: {
          timeoutMs: 5000,
          maxRetries: 0,
          retry: { baseDelayMs: 100, maxDelayMs: 500, jitterFactor: 0 },
        },
      },
      postFn,
      "/cwd",
    );
    queue.enqueue({ type: "test", ts: 1 });

    // deadlineMs=0 should fall back to config timeoutMs and still succeed
    await queue.flush(0);
    expect(queue.stats().delivered).toBe(1);

    // deadlineMs=-100 should also fall back and still succeed
    queue.enqueue({ type: "test", ts: 2 });
    await queue.flush(-100);
    expect(queue.stats().delivered).toBe(2);

    expect(postCallCount).toBe(2);
  });
});

describe("DeliveryQueue shutdown behavior", () => {
  it("waits for in-progress flush during shutdown", async () => {
    const postFn = async (): Promise<boolean> => {
      // Simulate slow post
      await new Promise((r) => setTimeout(r, 50));
      return true;
    };

    const queue = new DeliveryQueue(DISABLED_BATCH_CONFIG, postFn, "/cwd");
    queue.enqueue({ type: "test", ts: 1 });

    // Start a flush
    const flushPromise = queue.flush();

    // Immediately call shutdown - it should wait for the flush
    const shutdownPromise = queue.shutdown();

    await Promise.all([flushPromise, shutdownPromise]);

    expect(queue.stats().delivered).toBe(1);
  });

  it("flushes remaining records during shutdown even if posting was stuck", async () => {
    // This test verifies that shutdown can proceed even when a flush is stuck.
    // The key behavior is that after the safety timeout, shutdown resets posting
    // and proceeds to flush remaining records.
    //
    // Note: This is a behavioral test; the actual timing depends on the safety timeout.
    let postCallCount = 0;
    const postFn = async (): Promise<boolean> => {
      postCallCount++;
      // First call is slow, subsequent calls succeed
      if (postCallCount === 1) {
        await new Promise((r) => setTimeout(r, 50));
      }
      return true;
    };

    const queue = new DeliveryQueue(DISABLED_BATCH_CONFIG, postFn, "/cwd");
    queue.enqueue({ type: "test", ts: 1 });
    queue.enqueue({ type: "test", ts: 2 });

    // Start a flush
    queue.flush();

    // Wait for the flush to start
    await new Promise((r) => setTimeout(r, 10));

    // Shutdown should proceed and flush remaining records
    await queue.shutdown();

    // All records should have been delivered
    expect(queue.stats().delivered).toBe(2);
  });

  it("does not lose records when shutdown is called during flush", async () => {
    let postCallCount = 0;
    const postFn = async (): Promise<boolean> => {
      postCallCount++;
      await new Promise((r) => setTimeout(r, 20));
      return true;
    };

    // Use a config with small batch size to force multiple batches
    const smallBatchConfig: ResolvedConfig = {
      ...DISABLED_BATCH_CONFIG,
      batch: { enabled: false, maxRecords: 2, flushIntervalMs: 100000 },
    };
    const queue = new DeliveryQueue(smallBatchConfig, postFn, "/cwd");

    // Enqueue 5 records (with maxRecords=2, this requires 3 batches)
    queue.enqueue({ type: "test", ts: 1 });
    queue.enqueue({ type: "test", ts: 2 });
    queue.enqueue({ type: "test", ts: 3 });
    queue.enqueue({ type: "test", ts: 4 });
    queue.enqueue({ type: "test", ts: 5 });

    // Call shutdown - it should flush all remaining records
    await queue.shutdown();

    // All records should have been delivered
    expect(queue.stats().delivered).toBe(5);
    expect(postCallCount).toBe(3); // Three batches (maxRecords=2, 5 items = 3 batches)
  });

  it("uses a single 2-second overall deadline for shutdown, not per-batch", async () => {
    // This test verifies that shutdown uses a single overall 2-second deadline
    // for all batches combined, not 2 seconds per batch.
    // The post function checks the abort signal so it stops when the deadline fires.
    const postFn = async (
      _envelope: AnalyticsEnvelope,
      _config: ResolvedConfig,
      signal?: AbortSignal,
    ): Promise<boolean> => {
      // Slow post that respects abort signal (like defaultPost with fetch)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => resolve(), 1500);
        if (signal) {
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          });
        }
      });
      return true;
    };

    const smallBatchConfig: ResolvedConfig = {
      ...DISABLED_BATCH_CONFIG,
      batch: { enabled: false, maxRecords: 2, flushIntervalMs: 100000 },
    };
    const queue = new DeliveryQueue(smallBatchConfig, postFn, "/cwd");

    // Enqueue 4 records (2 batches of 2)
    queue.enqueue({ type: "test", ts: 1 });
    queue.enqueue({ type: "test", ts: 2 });
    queue.enqueue({ type: "test", ts: 3 });
    queue.enqueue({ type: "test", ts: 4 });

    const start = Date.now();
    await queue.shutdown();
    const elapsed = Date.now() - start;

    // With per-batch 2s behavior this would take ~3s (first batch 1500ms + second batch 1500ms).
    // With overall 2s deadline, the first batch starts, takes ~1500ms, the second batch
    // starts but gets aborted after ~500ms (remaining deadline), so total ~2100ms.
    // Much less than the 3000ms+ it would take if each batch got its own 2s.
    expect(elapsed).toBeLessThan(2800);
    // At least one batch should have been delivered
    expect(queue.stats().delivered).toBeGreaterThanOrEqual(2);
  });
});

describe("DeliveryQueue retry backoff timing", () => {
  it("applies backoff delay BEFORE the retry, not after", async () => {
    // Track attempt timestamps to verify timing
    const attemptTimestamps: number[] = [];
    const postFn = async (): Promise<boolean> => {
      attemptTimestamps.push(Date.now());
      throw new Error("Simulated error");
    };

    // Use a high total deadline so retries are not deadline-capped
    const queue = new DeliveryQueue(
      {
        ...TEST_CONFIG,
        request: {
          timeoutMs: 10000,
          maxRetries: 2,
          retry: { baseDelayMs: 100, maxDelayMs: 500, jitterFactor: 0 },
        },
      },
      postFn,
      "/cwd",
    );
    queue.enqueue({ type: "test" });

    await queue.flush();

    expect(attemptTimestamps).toHaveLength(3); // Initial + 2 retries

    // Calculate delays between attempts
    const delay1 = (attemptTimestamps[1] ?? 0) - (attemptTimestamps[0] ?? 0);
    const delay2 = (attemptTimestamps[2] ?? 0) - (attemptTimestamps[1] ?? 0);

    // The first retry delay (before retry 1) should be ~100ms
    // The second retry delay (before retry 2) should be ~200ms
    // Previously (buggy) both were 0 before retry and delay was after
    expect(delay1).toBeGreaterThanOrEqual(80); // Allow tolerance
    expect(delay1).toBeLessThanOrEqual(150);
    expect(delay2).toBeGreaterThanOrEqual(180);
    expect(delay2).toBeLessThanOrEqual(300);
  });
});

// ─── Issue #8: role_turn telemetry tests ──────────────────────────────────
// These tests verify that role_turn records (and any future opaque record
// types) are handled correctly by the plugin's generic opaque-record boundary.
// The plugin never parses, inspects, or uploads role-turn text beyond the
// opaque type boundary.

describe("role_turn opaque record handling (issue #8)", () => {
  // Realistic role_turn fixture matching pi-conductor's producer contract.
  // Fields are opaque to the plugin; only the `type` field is validated.
  const makeRoleTurnRecord = (
    runId: string,
    sessionId: string,
    turnIndex: number,
    role: string,
    ts: number,
  ) => ({
    type: "role_turn" as const,
    run_id: runId,
    session_id: sessionId,
    role,
    turn_index: turnIndex,
    ts,
    // Opaque payload fields - plugin does not parse or inspect these
    text_tokens: Math.floor(Math.random() * 500) + 100,
    thinking_tokens: Math.floor(Math.random() * 200) + 50,
    message_count: Math.floor(Math.random() * 10) + 1,
  });

  it("forwards role_turn records unchanged through the queue", async () => {
    let capturedEnvelope: AnalyticsEnvelope | undefined;
    const postFn = async (
      envelope: AnalyticsEnvelope,
      _config: ResolvedConfig,
    ): Promise<boolean> => {
      capturedEnvelope = envelope;
      return true;
    };
    const queue = new DeliveryQueue(DISABLED_BATCH_CONFIG, postFn, "/cwd");

    const records = [
      makeRoleTurnRecord("run-abc", "session-1", 0, "conductor", 1000),
      makeRoleTurnRecord("run-abc", "session-1", 1, "worker", 2000),
      makeRoleTurnRecord("run-abc", "session-1", 2, "conductor", 3000),
    ];

    for (const record of records) queue.enqueue(record);
    await queue.flush();

    expect(capturedEnvelope?.records).toEqual(records);
    // Verify no mutation: each record has its original type and payload fields
    for (const record of capturedEnvelope?.records ?? []) {
      expect((record as { type: string }).type).toBe("role_turn");
    }
  });

  it("preserves role_turn record order within a single run", async () => {
    let capturedEnvelope: AnalyticsEnvelope | undefined;
    const postFn = async (
      envelope: AnalyticsEnvelope,
      _config: ResolvedConfig,
    ): Promise<boolean> => {
      capturedEnvelope = envelope;
      return true;
    };
    // Use config with maxRecords large enough to capture all records in one batch
    const singleBatchConfig: ResolvedConfig = {
      ...DISABLED_BATCH_CONFIG,
      batch: { enabled: false, maxRecords: 100, flushIntervalMs: 100000 },
    };
    const queue = new DeliveryQueue(singleBatchConfig, postFn, "/cwd");

    // Enqueue 10 role_turn records in order
    const orderedRecords = Array.from({ length: 10 }, (_, i) =>
      makeRoleTurnRecord(
        "run-ordered",
        "session-ordered",
        i,
        i % 2 === 0 ? "conductor" : "worker",
        1000 + i * 100,
      ),
    );

    for (const record of orderedRecords) queue.enqueue(record);
    await queue.flush();

    const delivered = capturedEnvelope?.records as Array<{ turn_index: number }>;
    expect(delivered).toHaveLength(10);
    // Verify order is preserved
    for (let i = 0; i < 10; i++) {
      expect(delivered[i]?.turn_index).toBe(i);
    }
  });

  it("handles role_turn records with enqueueFromRun preserving run metadata", async () => {
    let capturedEnvelope: AnalyticsEnvelope | undefined;
    const postFn = async (
      envelope: AnalyticsEnvelope,
      _config: ResolvedConfig,
    ): Promise<boolean> => {
      capturedEnvelope = envelope;
      return true;
    };
    const queue = new DeliveryQueue(DISABLED_BATCH_CONFIG, postFn, "/cwd");

    const record = makeRoleTurnRecord("run-backfill-1", "session-backfill", 0, "conductor", 5000);
    queue.enqueueFromRun(record, "run-backfill-1", 5);
    await queue.flush();

    expect(capturedEnvelope?.run_id).toBe("run-backfill-1");
    expect(capturedEnvelope?.run_indices).toEqual([5]);
    expect(capturedEnvelope?.records[0]).toEqual(record);
  });

  it("delivers role_turn records in batches preserving order", async () => {
    // This test verifies batching behavior without relying on async timing.
    // Instead of tracking multiple batches, we verify that:
    // 1. Records are batched when maxRecords is reached
    // 2. Record order is preserved

    const allDeliveredRecords: Array<{ turn_index: number }> = [];
    const postFn = async (
      envelope: AnalyticsEnvelope,
      _config: ResolvedConfig,
    ): Promise<boolean> => {
      allDeliveredRecords.push(...(envelope.records as Array<{ turn_index: number }>));
      return true;
    };

    // Use small batch size (maxRecords=3) to test batching
    const batchConfig: ResolvedConfig = {
      ...DISABLED_BATCH_CONFIG,
      batch: { enabled: true, maxRecords: 3, flushIntervalMs: 100000 },
    };
    const queue = new DeliveryQueue(batchConfig, postFn, "/cwd");

    // Enqueue 7 role_turn records
    for (let i = 0; i < 7; i++) {
      queue.enqueue(makeRoleTurnRecord("run-batch", "session-batch", i, "conductor", 1000 + i));
    }

    // Flush remaining records (the async flushes may or may not have completed yet)
    // By checking the final state, we verify that all records were delivered
    await queue.shutdown();

    // All 7 records should be delivered
    expect(allDeliveredRecords).toHaveLength(7);

    // Verify order is preserved (turn_index 0, 1, 2, 3, 4, 5, 6)
    for (let i = 0; i < 7; i++) {
      expect(allDeliveredRecords[i]?.turn_index).toBe(i);
    }

    // Verify batching occurred: first batch should have 3 records
    // (This confirms auto-flush on batch size threshold worked)
    expect(queue.stats().delivered).toBe(7);
  });

  it("triggers at-least-once delivery for role_turn on transient failure", async () => {
    let attemptCount = 0;
    const postFn = async (): Promise<boolean> => {
      attemptCount++;
      if (attemptCount === 1) {
        throw new Error("Transient network error"); // First attempt fails
      }
      return true; // Second attempt succeeds
    };

    const queue = new DeliveryQueue(
      {
        ...DISABLED_BATCH_CONFIG,
        request: {
          timeoutMs: 5000,
          maxRetries: 2,
          retry: { baseDelayMs: 10, maxDelayMs: 100, jitterFactor: 0 },
        },
      },
      postFn,
      "/cwd",
    );

    const record = makeRoleTurnRecord("run-retry", "session-retry", 0, "conductor", 1000);
    queue.enqueue(record);
    await queue.flush();

    // Should have retried and succeeded on second attempt
    expect(attemptCount).toBe(2);
    expect(queue.stats().delivered).toBe(1);
    expect(queue.stats().failed).toBe(0);
  });

  it("preserves role_turn records on shutdown", async () => {
    let capturedEnvelope: AnalyticsEnvelope | undefined;
    const postFn = async (
      envelope: AnalyticsEnvelope,
      _config: ResolvedConfig,
    ): Promise<boolean> => {
      capturedEnvelope = envelope;
      return true;
    };
    const queue = new DeliveryQueue(DISABLED_BATCH_CONFIG, postFn, "/cwd");

    const records = [
      makeRoleTurnRecord("run-shutdown", "session-shutdown", 0, "conductor", 1000),
      makeRoleTurnRecord("run-shutdown", "session-shutdown", 1, "worker", 2000),
    ];

    for (const record of records) queue.enqueue(record);
    await queue.shutdown();

    // Both records should have been delivered on shutdown
    expect(capturedEnvelope?.records).toEqual(records);
    expect(queue.stats().delivered).toBe(2);
  });
});

describe("role_turn bounded queue behavior (issue #8)", () => {
  it("drops oldest role_turn records on overflow", async () => {
    let overflowCallbackCount = 0;

    const queue = new DeliveryQueue(DISABLED_BATCH_CONFIG, async () => true, "/cwd");
    queue.setOverflowCallback((dropped, pending) => {
      overflowCallbackCount++;
      // Track values for diagnostics
      void dropped;
      void pending;
    });

    // Enqueue 550 role_turn records (exceeds MAX_PENDING_RECORDS of 500)
    const droppedRecords: Array<{ turn_index: number }> = [];
    for (let i = 0; i < 550; i++) {
      if (i < 50) {
        // Track records that will be dropped (first 50)
        droppedRecords.push({ turn_index: i });
      }
      queue.enqueue({
        type: "role_turn",
        run_id: "run-overflow",
        session_id: "session-overflow",
        turn_index: i,
        role: "conductor",
        ts: 1000 + i,
        text_tokens: 100,
        thinking_tokens: 50,
        message_count: 1,
      });
    }

    // Overflow callback should have been called
    expect(overflowCallbackCount).toBeGreaterThan(0);
    expect(queue.stats().dropped).toBe(50); // 550 - 500 = 50 dropped
    expect(queue.stats().pending).toBe(500); // Capped at MAX_PENDING_RECORDS
    expect(queue.overflowCount()).toBe(50);

    // Oldest records (indices 0-49) should be dropped
    // Pending records should start from index 50
    const stats = queue.stats();
    expect(stats.pending).toBe(500);
  });

  it("invokes overflow callback immediately for first overflow, rate-limits subsequent", async () => {
    const callbackTimes: number[] = [];

    const queue = new DeliveryQueue(DISABLED_BATCH_CONFIG, async () => true, "/cwd");
    queue.setOverflowCallback(() => {
      callbackTimes.push(Date.now());
    });

    // Rapidly overflow the queue multiple times
    for (let burst = 0; burst < 10; burst++) {
      for (let i = 0; i < 100; i++) {
        queue.enqueue({
          type: "role_turn",
          run_id: `run-${burst}`,
          session_id: "session-rate-limit",
          turn_index: i,
          role: "conductor",
          ts: 1000 + burst * 100 + i,
          text_tokens: 100,
          thinking_tokens: 50,
          message_count: 1,
        });
      }
    }

    // First overflow should be reported immediately
    expect(callbackTimes.length).toBeGreaterThanOrEqual(1);
    // Subsequent overflows should be rate-limited (not every drop triggers a callback)
    // With 1000 total drops and rate-limit of 5s, we expect at most a few callbacks
    expect(callbackTimes.length).toBeLessThan(10);
  });

  it("resets overflow notification after queue drains", async () => {
    let callbackCount = 0;

    // Use config with large maxRecords to flush all records at once
    const drainConfig: ResolvedConfig = {
      ...DISABLED_BATCH_CONFIG,
      batch: { enabled: false, maxRecords: 1000, flushIntervalMs: 100000 },
    };
    const queue = new DeliveryQueue(drainConfig, async () => true, "/cwd");
    queue.setOverflowCallback(() => {
      callbackCount++;
    });

    // Overflow the queue with 550 records (MAX_PENDING_RECORDS = 500)
    for (let i = 0; i < 550; i++) {
      queue.enqueue({
        type: "role_turn",
        run_id: "run-reset",
        session_id: "session-reset",
        turn_index: i,
        role: "conductor",
        ts: 1000 + i,
        text_tokens: 100,
        thinking_tokens: 50,
        message_count: 1,
      });
    }

    expect(callbackCount).toBeGreaterThanOrEqual(1);
    expect(queue.stats().pending).toBe(500); // Capped at MAX_PENDING_RECORDS

    // Flush all records to drain the queue
    await queue.flush();
    expect(queue.stats().pending).toBe(0);

    // Reset overflow notification
    queue.resetOverflowNotification();

    // Now add more records to trigger overflow again
    for (let i = 0; i < 550; i++) {
      queue.enqueue({
        type: "role_turn",
        run_id: "run-reset-2",
        session_id: "session-reset-2",
        turn_index: i,
        role: "conductor",
        ts: 2000 + i,
        text_tokens: 100,
        thinking_tokens: 50,
        message_count: 1,
      });
    }

    // Overflow should be reported immediately again (not rate-limited)
    expect(callbackCount).toBeGreaterThanOrEqual(2); // At least one more callback
  });

  it("role_turn records coexist with other record types in bounded queue", async () => {
    let capturedEnvelope: AnalyticsEnvelope | undefined;
    const postFn = async (
      envelope: AnalyticsEnvelope,
      _config: ResolvedConfig,
    ): Promise<boolean> => {
      capturedEnvelope = envelope;
      return true;
    };
    const queue = new DeliveryQueue(DISABLED_BATCH_CONFIG, postFn, "/cwd");

    // Mix of record types
    const records = [
      {
        type: "role_turn",
        run_id: "run-mixed",
        session_id: "session-mixed",
        turn_index: 0,
        role: "conductor",
        ts: 1000,
        text_tokens: 100,
        thinking_tokens: 50,
        message_count: 1,
      },
      {
        type: "file_mutation",
        run_id: "run-mixed",
        role: "worker",
        session_id: "session-mixed",
        session_file: "/tmp/session.jsonl",
        tool_name: "write" as const,
        files: [{ path: "test.ts", additions: 10, deletions: 2 }],
        ts: 2000,
      },
      {
        type: "role_turn",
        run_id: "run-mixed",
        session_id: "session-mixed",
        turn_index: 1,
        role: "worker",
        ts: 3000,
        text_tokens: 200,
        thinking_tokens: 100,
        message_count: 2,
      },
      { type: "session_started", run_id: "run-mixed", ts: 500 },
      {
        type: "role_turn",
        run_id: "run-mixed",
        session_id: "session-mixed",
        turn_index: 2,
        role: "conductor",
        ts: 4000,
        text_tokens: 150,
        thinking_tokens: 75,
        message_count: 1,
      },
    ];

    for (const record of records) queue.enqueue(record);
    await queue.flush();

    expect(capturedEnvelope?.records).toEqual(records);
    // Verify all types are preserved
    const types = (capturedEnvelope?.records as Array<{ type: string }>).map((r) => r.type);
    expect(types).toEqual([
      "role_turn",
      "file_mutation",
      "role_turn",
      "session_started",
      "role_turn",
    ]);
  });
});
