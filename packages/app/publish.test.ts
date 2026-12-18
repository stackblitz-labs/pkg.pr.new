import { createError } from "h3";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as markdown from "./server/utils/markdown";

const state = vi.hoisted(() => ({
  packages: new Map<string, ArrayBuffer>(),
  workflows: new Map<string, any>(),
  debug: new Map<string, any>(),
  cursors: new Map<string, any>(),
  downloadedAt: new Map<string, any>(),
  formData: null as FormData | null,
  request: null as null | ((..._args: any[]) => Promise<any>),
  requests: [] as string[],
  waits: [] as Promise<unknown>[],
}));

const storage = (map: Map<string, any>) => ({
  getItem: async (key: string) => (map.has(key) ? map.get(key) : null),
  setItem: async (key: string, value: any) => {
    map.set(key, value);
  },
  removeItem: async (key: string) => {
    map.delete(key);
  },
  hasItem: async (key: string) => map.has(key),
  setItemRaw: async (key: string, value: any) => {
    map.set(key, value);
  },
});

const bucket = (map: Map<string, any>, base: string) =>
  Object.assign(() => storage(map), { base, key: base });

const packagesBucket = bucket(state.packages, "bucket:package");
const templatesBucket = bucket(new Map<string, any>(), "bucket:template");

vi.mock("./server/utils/bucket", () => ({
  setItemStream: async (
    _event: unknown,
    base: string,
    key: string,
    stream: ReadableStream,
  ) => {
    state.packages.set(
      `${base}:${key}`,
      await new Response(stream).arrayBuffer(),
    );
  },
  useTemplatesBucket: templatesBucket,
}));

vi.mock("./server/utils/octokit", () => ({
  useOctokitInstallation: vi.fn(async () => ({
    request: (...args: any[]) => state.request!(...args),
    paginate: vi.fn(async () => []),
  })),
}));

const globals = globalThis as any;
globals.eventHandler = (handler: unknown) => handler;
globals.createError = createError;
globals.generatePublishUrl = markdown.generatePublishUrl;
globals.generateCommitPublishMessage = markdown.generateCommitPublishMessage;
globals.generatePullRequestPublishMessage =
  markdown.generatePullRequestPublishMessage;
globals.getRequestURL = () => new URL("https://pkg.pr.new/publish");
globals.getHeaders = () => ({
  "sb-key": "workflow-key",
  "sb-run-id": "1234",
  "sb-shasums": JSON.stringify({ "demo-pkg": "b".repeat(40) }),
  "content-length": "100",
});
globals.getHeader = (_event: unknown, name: string) =>
  name === "content-length" ? "100" : undefined;
globals.readFormData = async () => state.formData;
globals.useRuntimeConfig = () => ({ appId: 123 });
globals.useWorkflowsBucket = () => storage(state.workflows);
globals.useDebugBucket = () => storage(state.debug);
globals.useCursorsBucket = () => storage(state.cursors);
globals.usePackagesBucket = packagesBucket;
globals.useDownloadedAtBucket = () => storage(state.downloadedAt);
globals.useBinding = () => ({
  head: async (key: string) => (state.packages.has(key) ? { key } : null),
  list: async () => ({ objects: [] }),
});
globals.fetch = vi.fn(async () => new Response("", { status: 200 }));

const { default: publishHandler } = await import(
  "./server/routes/publish.post"
);

describe("publish route notifications", () => {
  beforeEach(() => {
    state.packages.clear();
    state.workflows.clear();
    state.debug.clear();
    state.cursors.clear();
    state.downloadedAt.clear();
    state.requests = [];
    state.waits = [];

    state.workflows.set("workflow-key", {
      owner: "acme",
      repo: "demo",
      sha: "a".repeat(40),
      ref: "main",
      headBranch: "main",
      eventName: "workflow_run",
    });

    const bytes = new TextEncoder().encode("fixture package");
    state.formData = new FormData();
    state.formData.append(
      "package:demo-pkg",
      new File([bytes], "demo-pkg.tgz"),
    );

    state.request = async (route: string) => {
      state.requests.push(route);
      if (route === "GET /repos/{owner}/{repo}/commits/{ref}/check-runs") {
        throw new Error("simulated check-runs API outage");
      }
      throw new Error(`Unexpected GitHub request: ${route}`);
    };

    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("returns the publish result when check-run lookup fails after storing the package", async () => {
    const event = {
      waitUntil: (promise: Promise<unknown>) => {
        state.waits.push(promise);
      },
    };

    const result = await publishHandler(event as any);
    await Promise.all(state.waits);

    expect(result).toMatchObject({
      ok: true,
      urls: ["https://pkg.pr.new/acme/demo/demo-pkg@aaaaaaa"],
    });
    expect(state.requests).toEqual([
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs",
    ]);
    expect(
      state.packages.has(`bucket:package:acme:demo:${"a".repeat(40)}:demo-pkg`),
    ).toBe(true);
    expect(state.workflows.has("workflow-key")).toBe(false);
  });
});
