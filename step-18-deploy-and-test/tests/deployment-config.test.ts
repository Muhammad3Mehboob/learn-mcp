import { describe, expect, it, vi } from "vitest";
import { configForMode } from "../cloudflare.config.ts";
import worker from "../src/index";
import {
  DEPLOYMENT_MODES,
  eventsQueueKindForMode,
  orderImportsQueueKindForMode,
  publicOriginFor,
  resourceNamesFor,
  type DeploymentMode,
} from "../src/deployment";
import { reportWorkflowNameFor } from "../src/reports";

// Config tests evaluate every deployment mode and compare the Cloudflare
// config with the runtime's resource names. They are offline and need no
// Cloudflare login or secret values.

interface BindingLike {
  type: string;
  value?: string;
  id?: string;
  name?: string;
  worker?: string;
  exportName?: string;
}

interface TriggerLike {
  type: string;
  name?: string;
  deadLetterQueue?: string;
}

interface WorkerConfigLike {
  name: string;
  compatibilityDate: string;
  workersDev?: boolean;
  previewUrls?: boolean;
  domains?: unknown;
  triggers: TriggerLike[];
  exports: Record<string, { name?: string } | unknown>;
  env: Record<string, BindingLike | undefined>;
}

function workerConfig(mode: DeploymentMode): WorkerConfigLike {
  const config = configForMode(mode) as unknown as {
    worker: WorkerConfigLike;
  };
  return config.worker;
}

function bindingValue(env: Record<string, BindingLike | undefined>, key: string): string {
  const binding = env[key];
  expect(binding, `${key} binding`).toBeDefined();
  expect(binding?.type, `${key} binding type`).toBe("text");
  expect(typeof binding?.value).toBe("string");
  return binding!.value!;
}

describe("per-mode Cloudflare config", () => {
  it.each(DEPLOYMENT_MODES)("builds a complete %s profile", (mode) => {
    const names = resourceNamesFor(mode);
    const config = workerConfig(mode);
    const env = config.env;

    expect(config.name).toBe(names.workerName);
    expect(bindingValue(env, "DEPLOYMENT_ENV")).toBe(mode);
    expect(bindingValue(env, "BETTER_AUTH_URL")).toBe(publicOriginFor(mode));
    expect(bindingValue(env, "BETTER_AUTH_URL").endsWith("/")).toBe(false);
    expect(config.compatibilityDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    expect(env.DB).toMatchObject({
      type: "d1",
      name: names.d1Name,
    });
    expect(typeof env.DB?.id).toBe("string");
    expect(env.SETTINGS_KV).toMatchObject({
      type: "kv",
      id: expect.any(String),
    });
    expect(env.HYPERDRIVE).toMatchObject({
      type: "hyperdrive",
      id: expect.any(String),
    });
    expect(env.HYPERDRIVE_ENTERPRISE).toMatchObject({
      type: "hyperdrive",
      id: expect.any(String),
    });
    expect(env.AI).toMatchObject({ type: "ai" });

    expect(env.ORDER_IMPORTS).toMatchObject({
      type: "queue",
      name: names.queues.orderImports,
    });
    expect(env.EVENTS).toMatchObject({
      type: "queue",
      name: names.queues.events,
    });
    expect(env.REPORT_WORKFLOW).toMatchObject({
      type: "workflow",
      name: names.workflowName,
      worker: names.workerName,
      exportName: "GenerateSalesReport",
    });

    const queueTriggers = config.triggers.filter((t) => t.type === "queue");
    expect(queueTriggers.map((t) => t.name)).toEqual([
      names.queues.orderImports,
      names.queues.orderImportsDlq,
      names.queues.events,
      names.queues.eventsDlq,
    ]);
    expect(queueTriggers.find((t) => t.name === names.queues.orderImports)?.deadLetterQueue).toBe(
      names.queues.orderImportsDlq
    );
    expect(queueTriggers.find((t) => t.name === names.queues.events)?.deadLetterQueue).toBe(
      names.queues.eventsDlq
    );
    expect(config.triggers.some((t) => t.type === "scheduled")).toBe(true);

    expect(config.exports.UserState).toBeDefined();
    expect(config.exports.CompanyState).toBeDefined();
    expect(config.exports.GenerateSalesReport).toBeDefined();

    // Secrets are declarations, never literal values in config.
    expect(env.BETTER_AUTH_SECRET).toEqual({ type: "secret" });
    expect(env.CONFIRMATION_HMAC_KEY).toEqual({ type: "secret" });
    expect("value" in (env.BETTER_AUTH_SECRET ?? {})).toBe(false);
    expect("value" in (env.CONFIRMATION_HMAC_KEY ?? {})).toBe(false);
  });

  it("keeps the approved addresses for staging, production and local modes", () => {
    expect(workerConfig("production").name).toBe("learn-mcp-step-18");
    expect(bindingValue(workerConfig("production").env, "BETTER_AUTH_URL")).toBe(
      "https://learn-mcp-step-18.mehboobmuhammad125.workers.dev"
    );
    expect(workerConfig("staging").name).toBe("learn-mcp-step-18-staging");
    expect(bindingValue(workerConfig("staging").env, "BETTER_AUTH_URL")).toBe(
      "https://learn-mcp-step-18-staging.mehboobmuhammad125.workers.dev"
    );
    expect(bindingValue(workerConfig("dev").env, "BETTER_AUTH_URL")).toBe(
      "http://localhost:5173"
    );
    expect(bindingValue(workerConfig("test").env, "BETTER_AUTH_URL")).toBe(
      "http://localhost:5173"
    );
  });

  it("gives staging and production distinct resources, queues and Workflows", () => {
    const staging = workerConfig("staging");
    const production = workerConfig("production");
    expect(staging.name).not.toBe(production.name);
    expect(bindingValue(staging.env, "BETTER_AUTH_URL")).not.toBe(
      bindingValue(production.env, "BETTER_AUTH_URL")
    );

    for (const key of [
      "DB",
      "SETTINGS_KV",
      "HYPERDRIVE",
      "HYPERDRIVE_ENTERPRISE",
    ] as const) {
      expect(staging.env[key]?.id).toBeTruthy();
      expect(production.env[key]?.id).toBeTruthy();
      expect(staging.env[key]?.id).not.toBe(production.env[key]?.id);
    }

    expect(staging.env.ORDER_IMPORTS?.name).not.toBe(
      production.env.ORDER_IMPORTS?.name
    );
    expect(staging.env.EVENTS?.name).not.toBe(
      production.env.EVENTS?.name
    );
    expect(staging.env.REPORT_WORKFLOW?.name).not.toBe(
      production.env.REPORT_WORKFLOW?.name
    );
    const stagingQueues = staging.triggers
      .filter((t) => t.type === "queue")
      .map((t) => t.name);
    const productionQueues = production.triggers
      .filter((t) => t.type === "queue")
      .map((t) => t.name);
    expect(stagingQueues).toHaveLength(4);
    expect(productionQueues).toHaveLength(4);
    expect(new Set([...stagingQueues, ...productionQueues]).size).toBe(8);
  });

  it("uses no deployed resource IDs in dev or test", () => {
    const deployedIds = [
      workerConfig("staging").env,
      workerConfig("production").env,
    ].flatMap((env) =>
      ["DB", "SETTINGS_KV", "HYPERDRIVE", "HYPERDRIVE_ENTERPRISE"].map(
        (key) => env[key]?.id
      )
    );

    for (const mode of ["dev", "test"] as const) {
      const env = workerConfig(mode).env;
      for (const key of [
        "DB",
        "SETTINGS_KV",
        "HYPERDRIVE",
        "HYPERDRIVE_ENTERPRISE",
      ] as const) {
        expect(String(env[key]?.id)).toContain("local-");
        expect(deployedIds).not.toContain(env[key]?.id);
      }
    }
  });

  it("enables workers.dev for deployed modes, disables preview URLs and leaves domains unset", () => {
    for (const mode of DEPLOYMENT_MODES) {
      const config = workerConfig(mode);
      expect(config.domains).toBeUndefined();
      expect("domains" in config).toBe(false);
      if (mode === "staging" || mode === "production") {
        expect(config.workersDev).toBe(true);
        expect(config.previewUrls).toBe(false);
      } else {
        expect(config.workersDev).toBeUndefined();
        expect(config.previewUrls).toBeUndefined();
      }
    }
  });

  it("throws for an unknown or missing mode", () => {
    expect(() => configForMode(undefined)).toThrow(/Unknown or missing/);
    expect(() => configForMode("")).toThrow(/Unknown or missing/);
    expect(() => configForMode("prod")).toThrow(/Unknown or missing/);
  });
});

describe("runtime dispatch agrees with config", () => {
  it.each(DEPLOYMENT_MODES)(
    "matches queue and Workflow names in %s",
    (mode) => {
      const names = resourceNamesFor(mode);
      const env = workerConfig(mode).env;
      expect(env.ORDER_IMPORTS?.name).toBe(names.queues.orderImports);
      expect(env.EVENTS?.name).toBe(names.queues.events);
      expect(env.REPORT_WORKFLOW?.name).toBe(reportWorkflowNameFor(mode));
      expect(env.REPORT_WORKFLOW?.name).toBe(names.workflowName);
      expect(
        orderImportsQueueKindForMode(names.queues.orderImports, mode)
      ).toBe("main");
      expect(
        orderImportsQueueKindForMode(names.queues.orderImportsDlq, mode)
      ).toBe("dlq");
      expect(eventsQueueKindForMode(names.queues.events, mode)).toBe("main");
      expect(eventsQueueKindForMode(names.queues.eventsDlq, mode)).toBe("dlq");
    }
  );

  function fakeBatch(queue: string): MessageBatch<unknown> {
    return {
      queue,
      messages: [],
    } as unknown as MessageBatch<unknown>;
  }

  function fakeEnv(mode: string): Env {
    return { DEPLOYMENT_ENV: mode } as unknown as Env;
  }

  it("processes matching queue batches and rejects another environment's batch", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const mode of DEPLOYMENT_MODES) {
        const names = resourceNamesFor(mode);
        const env = fakeEnv(mode);
        const ctx = {} as ExecutionContext;

        await expect(
          worker.queue?.(fakeBatch(names.queues.orderImports), env, ctx)
        ).resolves.toBeUndefined();
        await expect(
          worker.queue?.(fakeBatch(names.queues.orderImportsDlq), env, ctx)
        ).resolves.toBeUndefined();
        await expect(
          worker.queue?.(fakeBatch(names.queues.events), env, ctx)
        ).resolves.toBeUndefined();
        await expect(
          worker.queue?.(fakeBatch(names.queues.eventsDlq), env, ctx)
        ).resolves.toBeUndefined();

        const otherMode = mode === "production" ? "staging" : "production";
        const otherQueues = resourceNamesFor(otherMode).queues;
        await expect(
          worker.queue?.(fakeBatch(otherQueues.orderImports), env, ctx)
        ).rejects.toThrow(/does not match|does not belong/);
        await expect(
          worker.queue?.(fakeBatch(otherQueues.events), env, ctx)
        ).rejects.toThrow(/does not match|does not belong/);
      }

      await expect(
        worker.queue?.(fakeBatch(resourceNamesFor("production").queues.events), fakeEnv(""), {} as ExecutionContext)
      ).rejects.toThrow(/Unknown or missing/);
      await expect(
        worker.queue?.(fakeBatch(resourceNamesFor("production").queues.orderImports), fakeEnv("prod"), {} as ExecutionContext)
      ).rejects.toThrow(/Unknown or missing/);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("advertises the deployment environment on the root metadata endpoint", async () => {
    for (const mode of DEPLOYMENT_MODES) {
      const response = await worker.fetch(
        new Request("https://example.workers.dev/"),
        {
          BETTER_AUTH_URL: publicOriginFor(mode),
          DEPLOYMENT_ENV: mode,
        } as Env,
        {} as ExecutionContext
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as { environment?: string };
      expect(body.environment).toBe(mode);
    }
  });
});

describe("no secret values in source or examples", () => {
  it("declares runtime secrets as bindings and keeps literal values out of config", async () => {
    // @ts-expect-error Vite raw import is resolved by vitest, not plain tsc.
    const configSource = (await import("../cloudflare.config.ts?raw")).default as string;
    expect(configSource).toMatch(/BETTER_AUTH_SECRET:\s*bindings\.secret\(\)/);
    expect(configSource).toMatch(/CONFIRMATION_HMAC_KEY:\s*bindings\.secret\(\)/);
    expect(configSource).not.toMatch(
      /(BETTER_AUTH_SECRET|CONFIRMATION_HMAC_KEY)\s*:\s*bindings\.text\(/
    );
    expect(configSource).not.toMatch(/sk-ant-[A-Za-z0-9_-]{8,}/);
    expect(configSource).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}\./);
  });

  it("keeps example env files to placeholders only", async () => {
    // @ts-expect-error Vite raw import is resolved by vitest, not plain tsc.
    const envExample = (await import("../.env.example?raw")).default as string;
    // @ts-expect-error Vite raw import is resolved by vitest, not plain tsc.
    const devVarsExample = (await import("../.dev.vars.example?raw")).default as string;
    for (const source of [envExample, devVarsExample]) {
      expect(source).not.toMatch(/sk-ant-[A-Za-z0-9_-]{8,}/);
      expect(source).not.toMatch(/npg_[A-Za-z0-9]{8,}/);
      expect(source).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}\./);
      // Real Neon endpoints look like ep-<id>-<digits>; examples use ep-example.
      const hosts = [...source.matchAll(/@([^/\s:@]+)/g)].map((m) => m[1]);
      for (const host of hosts) {
        if (host === "neon-host.neon.tech") continue;
        expect(host).toMatch(/^ep-example\./);
      }
    }
  });
});
