import ezSpawn from "@jsdevtools/ez-spawn";
import { simulation } from "@simulacrum/github-api-simulator";
import { hash } from "ohash";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { unstable_dev, type UnstableDevWorker } from "wrangler";
import prPullRequestSynchronizeFixture from "./fixtures/pr.pull_request.json";
import prWorkflowRunRequestedFixture from "./fixtures/pr.workflow_run.requested.json";
import pushWorkflowRunInProgressFixture from "./fixtures/workflow_run.in_progress.json";

const E2E_TEMP_DIR_PREFIX = "pkg-pr-new-e2e-";

let server: Awaited<ReturnType<ReturnType<typeof simulation>["listen"]>>;
let workerUrl: string;
let tempDir: string;
let githubOutputPath: string;

let worker: UnstableDevWorker;

const { stdout: gitRevParseOutput } = await ezSpawn.async(
  "git rev-parse HEAD",
  { stdio: "overlapped" },
);
const gitRevParse = gitRevParseOutput.trim();
const workspaceRoot = path.resolve(import.meta.dirname, "..", "..");
const playgroundADir = path.join(workspaceRoot, "playgrounds", "playground-a");

function getPublishEnv(payload: any, pr?: { payload: { number: number } }) {
  return Object.entries({
    TEST: true,
    GITHUB_OUTPUT: githubOutputPath,
    GITHUB_SERVER_URL: new URL(payload.workflow_run.html_url).origin,
    GITHUB_REPOSITORY: payload.repository.full_name,
    GITHUB_RUN_ID: payload.workflow_run.id,
    GITHUB_RUN_ATTEMPT: payload.workflow_run.run_attempt,
    GITHUB_ACTOR_ID: payload.sender.id,
    GITHUB_SHA: payload.workflow_run.head_sha,
    GITHUB_ACTION: payload.workflow_run.id,
    GITHUB_JOB: payload.workflow_run.name,
    GITHUB_EVENT_NAME: payload.workflow_run.event,
    GITHUB_REF_NAME: pr
      ? `${pr.payload.number}/merge`
      : payload.workflow_run.head_branch,
  })
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
    .join(" ");
}

function workflowKey(payload: any) {
  const [owner, repo] = payload.repository.full_name.split("/");
  return hash({
    owner,
    repo,
    run: payload.workflow_run.id,
    attempt: payload.workflow_run.run_attempt,
    actor: payload.workflow_run.actor.id,
  });
}

async function postWorkflowForPublish(
  event: string,
  payload: any,
  prPayload?: any,
) {
  if (prPayload) {
    const prResponse = await worker.fetch("/webhook", {
      method: "POST",
      headers: {
        "x-github-delivery": crypto.randomUUID(),
        "x-github-event": "pull_request",
      },
      body: JSON.stringify(prPayload),
    });
    expect(await prResponse.json()).toEqual({ ok: true });
  }
  const workflowResponse = await worker.fetch("/webhook", {
    method: "POST",
    headers: {
      "x-github-delivery": crypto.randomUUID(),
      "x-github-event": event,
    },
    body: JSON.stringify(payload),
  });
  expect(await workflowResponse.json()).toEqual({ ok: true });
}

async function publishFixturePackage(
  payload: any,
  opts?: { shaOverride?: string; packageName?: string },
) {
  const packageName = opts?.packageName ?? "fixture-pkg";
  const bytes = new TextEncoder().encode(`fixture-${Math.random()}`);
  const formData = new FormData();
  formData.append(
    `package:${packageName}`,
    new Blob([bytes]),
    `${packageName}.tgz`,
  );

  const response = await worker.fetch("/publish", {
    method: "POST",
    headers: {
      "sb-key": workflowKey(payload),
      "sb-run-id": String(payload.workflow_run.id),
      "sb-shasums": JSON.stringify({
        [packageName]: createHash("sha1").update(bytes).digest("hex"),
      }),
      ...(opts?.shaOverride ? { "sb-sha": opts.shaOverride } : {}),
    },
    body: formData,
  });

  return response;
}

beforeAll(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), E2E_TEMP_DIR_PREFIX));

  const app = simulation({
    initialState: {
      users: [],
      organizations: [
        { login: "stackblitz-labs" },
        { login: "tinylibs" },
        { login: "stackblitz" },
      ],
      repositories: [
        { owner: "stackblitz-labs", name: "temporary-test" },
        { owner: "stackblitz-labs", name: "pkg.pr.new" },
        { owner: "tinylibs", name: "tinybench" },
        { owner: "stackblitz", name: "sdk" },
      ],
      branches: [{ name: "main" }],
      blobs: [],
    },
  });
  server = await app.listen(3300);

  await ezSpawn.async(
    "pnpm cross-env TEST=true NITRO_GH_BASE_URL=http://localhost:3300 pnpm --filter=app run build",
    [],
    {
      stdio: "inherit",
      shell: true,
    },
  );
  worker = await unstable_dev(
    `${import.meta.dirname}/dist/_worker.js/index.js`,
    {
      config: `${import.meta.dirname}/wrangler.toml`,
      persistTo: path.join(tempDir, "worker"),
    },
  );
  const url = `${worker.proxyData.userWorkerUrl.protocol}//${worker.proxyData.userWorkerUrl.hostname}:${worker.proxyData.userWorkerUrl.port}`;
  workerUrl = url;
  githubOutputPath = path.join(tempDir, "output");
  await fs.writeFile(githubOutputPath, "");

  await ezSpawn.async(
    `pnpm cross-env TEST=true API_URL=${url} pnpm --filter=pkg-pr-new run build`,
    [],
    {
      stdio: "inherit",
      shell: true,
    },
  );
}, 180_000);

afterAll(async () => {
  await server.ensureClose();
  if (tempDir?.includes(E2E_TEMP_DIR_PREFIX)) {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

describe.sequential.each([
  [pushWorkflowRunInProgressFixture],
  [prWorkflowRunRequestedFixture, prPullRequestSynchronizeFixture],
] as const)("webhook endpoints", (...fixture) => {
  const [{ event, payload }, pr] = fixture;
  const mode = pr ? "pr" : "commit";
  it(`handles ${mode} events`, async () => {
    // Send PR event if exists
    if (pr) {
      const prResponse = await worker.fetch("/webhook", {
        method: "POST",
        headers: {
          "x-github-delivery": "d81876a0-e8c4-11ee-8fca-9d3a2baa9707",
          "x-github-event": "pull_request",
        },
        body: JSON.stringify(pr.payload),
      });
      expect(await prResponse.json()).toEqual({ ok: true });
    }

    // Send workflow run event
    const response = await worker.fetch("/webhook", {
      method: "POST",
      headers: {
        "x-github-delivery": "d81876a0-e8c4-11ee-8fca-9d3a2baa9707",
        "x-github-event": event,
      },
      body: JSON.stringify(payload),
    });
    expect(await response.json()).toEqual({ ok: true });
  });

  it(`publishes playgrounds for ${mode}`, async () => {
    const env = getPublishEnv(payload, pr);

    const process = await ezSpawn.async(
      `pnpm cross-env ${env} pnpm run -w publish:playgrounds`,
      [],
      {
        stdio: "overlapped",
        shell: true,
      },
    );

    expect.soft(process.status).toBe(0);
    expect.soft(process.stdout).toContain(`"owner": "stackblitz-labs"`);
    expect(process.stderr).toContain("preparing template: example-1");
    expect(process.stderr).toContain("preparing template: example-2");
    expect(process.stderr).toContain("Your npm packages are published.");
    expect(process.stderr).toContain("pkg-pr-new:");
    expect(process.stderr).toContain("playground-a:");
    expect(process.stderr).toContain("playground-b:");
    expect(process.stderr).toContain(
      "private-playground/ because the package is private",
    );
  }, 60_000);

  it(`publishes prebuilt tarballs and rejects mixed inputs for ${mode}`, async () => {
    // Each publish workflow key is single-use; re-post webhook events once for this test.
    if (pr) {
      const prResponse = await worker.fetch("/webhook", {
        method: "POST",
        headers: {
          "x-github-delivery": "d81876a0-e8c4-11ee-8fca-9d3a2baa9707",
          "x-github-event": "pull_request",
        },
        body: JSON.stringify(pr.payload),
      });
      expect(await prResponse.json()).toEqual({ ok: true });
    }
    const workflowResponse = await worker.fetch("/webhook", {
      method: "POST",
      headers: {
        "x-github-delivery": "d81876a0-e8c4-11ee-8fca-9d3a2baa9707",
        "x-github-event": event,
      },
      body: JSON.stringify(payload),
    });
    expect(await workflowResponse.json()).toEqual({ ok: true });

    const env = getPublishEnv(payload, pr);
    const tarballDir = await fs.mkdtemp(path.join(tempDir, "tarballs-"));

    const packResult = await ezSpawn.async(
      `pnpm --dir ${JSON.stringify(playgroundADir)} pack --pack-destination ${JSON.stringify(tarballDir)}`,
      [],
      {
        stdio: "overlapped",
        shell: true,
      },
    );
    expect(packResult.status).toBe(0);

    const tarballs = await fs.readdir(tarballDir);
    const tarballName = tarballs.find((entry) => entry.endsWith(".tgz"));
    expect(tarballName).toBeDefined();
    const tarballPath = path.join(tarballDir, tarballName!);

    const publishResult = await ezSpawn
      .async(
        `pnpm cross-env ${env} pnpm -w pkg-pr-new publish ${JSON.stringify(tarballPath)}`,
        [],
        {
          stdio: "overlapped",
          shell: true,
        },
      )
      .catch((error_) => error_);

    expect(publishResult).toBeInstanceOf(Error);
    expect(String(publishResult)).toContain("Commit previews are immutable.");

    const error = await ezSpawn
      .async(
        `pnpm cross-env ${env} pnpm -w pkg-pr-new publish ${JSON.stringify(tarballPath)} ${JSON.stringify(playgroundADir)}`,
        [],
        {
          stdio: "overlapped",
          shell: true,
        },
      )
      .catch((error_) => error_);

    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain(
      "cannot mix directory and prebuilt tarball inputs in the same publish",
    );
  }, 60_000);

  it(`rejects sb-sha override on pull_request workflows for ${mode}`, async () => {
    if (!pr) {
      return;
    }

    const workflowPayload = structuredClone(payload);
    workflowPayload.workflow_run.id += 10_000_000;

    await postWorkflowForPublish(event, workflowPayload, pr.payload);

    const response = await publishFixturePackage(workflowPayload, {
      shaOverride: gitRevParse,
    });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain(
      "sb-sha override is not allowed for pull_request workflows",
    );
  });

  it(`does not allow overwriting existing commit package for ${mode}`, async () => {
    const firstWorkflowPayload = structuredClone(payload);
    firstWorkflowPayload.workflow_run.id += 20_000_000;
    const secondWorkflowPayload = structuredClone(payload);
    secondWorkflowPayload.workflow_run.id += 20_000_001;

    await postWorkflowForPublish(event, firstWorkflowPayload, pr?.payload);
    const firstResponse = await publishFixturePackage(firstWorkflowPayload, {
      shaOverride: pr ? undefined : gitRevParse,
    });
    expect(firstResponse.status).toBe(200);

    await postWorkflowForPublish(event, secondWorkflowPayload, pr?.payload);
    const secondResponse = await publishFixturePackage(secondWorkflowPayload, {
      shaOverride: pr ? undefined : gitRevParse,
    });
    expect(secondResponse.status).toBe(409);
    expect(await secondResponse.text()).toContain(
      "Commit previews are immutable.",
    );
  });

  it(`serves and installs playground-a for ${mode}`, async () => {
    const [owner, repo] = payload.repository.full_name.split("/");
    const fullSha = pr ? payload.workflow_run.head_sha : gitRevParse;
    const sha = fullSha.substring(0, 7);
    const ref = pr?.payload.number ?? payload.workflow_run.head_branch;

    // Test download with SHA
    const shaResponse = await worker.fetch(
      `/${owner}/${repo}/playground-a@${sha}`,
    );
    expect(shaResponse.status).toBe(200);
    const shaBlob = await shaResponse.blob();
    expect(shaBlob.size).toBeGreaterThan(0);

    // Test download with ref matches SHA content
    const refResponse = await worker.fetch(
      `/${owner}/${repo}/playground-a@${ref}`,
    );
    expect(refResponse.status).toBe(200);
    expect(refResponse.headers.get("x-pkg-name-key")).toBe("playground-a");
    expect(refResponse.headers.get("x-commit-key")).toBe(
      `${owner}:${repo}:${fullSha}`,
    );

    const refBlob = await refResponse.blob();
    const shaBlobSize = await shaBlob.arrayBuffer();
    const refBlobSize = await refBlob.arrayBuffer();
    expect(shaBlobSize.byteLength).toEqual(refBlobSize.byteLength);
    expect(shaBlobSize).toEqual(refBlobSize);

    // Test installation
    const url = new URL(
      `/${owner}/${repo}/playground-a@${sha}?id=${Date.now()}`,
      workerUrl,
    );
    const installProcess = await ezSpawn.async(
      `pnpm cross-env CI=true npx -f playground-a@${url}`,
      {
        stdio: "overlapped",
        shell: true,
      },
    );
    expect(installProcess.stdout).toContain(
      "playground-a installed successfully!",
    );
  }, 20_000);

  it(`returns metadata for HEAD requests (${mode})`, async () => {
    const [owner, repo] = payload.repository.full_name.split("/");
    const fullSha = pr ? payload.workflow_run.head_sha : gitRevParse;
    const sha = fullSha.substring(0, 7);

    const headResponse = await worker.fetch(
      `/${owner}/${repo}/playground-a@${sha}`,
      { method: "HEAD" },
    );

    expect(headResponse.status).toBe(200);
    expect(headResponse.headers.get("x-pkg-name-key")).toBe("playground-a");
    expect(headResponse.headers.get("x-commit-key")).toBe(
      `${owner}:${repo}:${sha}`,
    );
    expect(headResponse.headers.get("content-type")).toBe(
      "application/tar+gzip",
    );
    expect(headResponse.headers.get("etag")).toBeDefined();
    const lastModified = headResponse.headers.get("last-modified");
    expect(new Date(lastModified!).toString()).not.toBe("Invalid Date");
  });

  it(`serves and installs playground-b for ${mode}`, async () => {
    const [owner, repo] = payload.repository.full_name.split("/");
    const fullSha = pr ? payload.workflow_run.head_sha : gitRevParse;
    const sha = fullSha.substring(0, 7);

    // Test download
    const response = await worker.fetch(
      `/${owner}/${repo}/playground-b@${sha}`,
    );
    expect(response.status).toBe(200);
    const blob = await response.blob();
    expect(blob.size).toBeGreaterThan(0);

    // Test installation
    const url = new URL(
      `/${owner}/${repo}/playground-b@${sha}?id=${Date.now()}`,
      workerUrl,
    );
    const installProcess = await ezSpawn.async(
      `pnpm cross-env CI=true npx -f playground-b@${url}`,
      {
        stdio: "overlapped",
        shell: true,
      },
    );
    expect(installProcess.stdout).toContain(
      "playground-a installed successfully!",
    ); // Should import playground-a
    expect(installProcess.stdout).toContain(
      "playground-b installed successfully!",
    );
  }, 20_000);
});

describe("compact hash disambiguation", () => {
  it("rejects ambiguous compact hash prefixes", async () => {
    const payloadA = structuredClone(pushWorkflowRunInProgressFixture.payload);
    const payloadB = structuredClone(pushWorkflowRunInProgressFixture.payload);
    payloadA.workflow_run.id += 30_000_000;
    payloadB.workflow_run.id += 30_000_001;

    const sharedPrefix = "cafebabe";
    const shaA = `${sharedPrefix}${"1".repeat(32)}`;
    const shaB = `${sharedPrefix}${"2".repeat(32)}`;
    const packageName = "fixture-pkg-ambiguous";

    await postWorkflowForPublish("workflow_run", payloadA);
    const firstPublish = await publishFixturePackage(payloadA, {
      shaOverride: shaA,
      packageName,
    });
    expect(firstPublish.status).toBe(200);

    await postWorkflowForPublish("workflow_run", payloadB);
    const secondPublish = await publishFixturePackage(payloadB, {
      shaOverride: shaB,
      packageName,
    });
    expect(secondPublish.status).toBe(200);

    const [owner, repo] = payloadA.repository.full_name.split("/");
    const response = await worker.fetch(
      `/${owner}/${repo}/${packageName}@${sharedPrefix}`,
    );
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("Ambiguous compact hash prefix");
  });
});

describe("commit page and API", () => {
  it("serves commit metadata and SSR page for full and abbreviated SHAs, and handles missing or ambiguous SHAs", async () => {
    const payload = structuredClone(pushWorkflowRunInProgressFixture.payload);
    payload.workflow_run.id += 40_000_000;
    const sha = `feedface${"a".repeat(32)}`;
    const packageName = "fixture-commit-page-pkg";

    await postWorkflowForPublish("workflow_run", payload);
    const publishResponse = await publishFixturePackage(payload, {
      shaOverride: sha,
      packageName,
    });
    expect(publishResponse.status).toBe(200);

    const [owner, repo] = payload.repository.full_name.split("/");

    const fullApiRes = await worker.fetch(
      `/api/repo/commit?owner=${owner}&repo=${repo}&sha=${sha}`,
    );
    expect(fullApiRes.status).toBe(200);
    const fullApiData = (await fullApiRes.json()) as {
      owner: string;
      repo: string;
      commit: { oid: string; packages: Array<{ name: string }> };
    };
    expect(fullApiData.owner).toBe(owner);
    expect(fullApiData.repo).toBe(repo);
    expect(fullApiData.commit.oid).toBe(sha);
    expect(fullApiData.commit.packages.map((p) => p.name)).toContain(
      packageName,
    );

    const shortApiRes = await worker.fetch(
      `/api/repo/commit?owner=${owner}&repo=${repo}&sha=${sha.slice(0, 8)}`,
    );
    expect(shortApiRes.status).toBe(200);
    const shortApiData = (await shortApiRes.json()) as {
      commit: { oid: string };
    };
    expect(shortApiData.commit.oid).toBe(sha);

    const ambiguousApiRes = await worker.fetch(
      `/api/repo/commit?owner=${owner}&repo=${repo}&sha=cafebabe`,
    );
    expect(ambiguousApiRes.status).toBe(409);

    const notFoundApiRes = await worker.fetch(
      `/api/repo/commit?owner=${owner}&repo=${repo}&sha=deadbeef`,
    );
    expect(notFoundApiRes.status).toBe(404);

    const pageRes = await worker.fetch(`/~/${owner}/${repo}/${sha}`);
    expect(pageRes.status).toBe(200);
    const pageHtml = await pageRes.text();
    expect(pageHtml).toContain(`${owner}`);
    expect(pageHtml).toContain(`${repo}`);

    const notFoundPageRes = await worker.fetch(`/~/${owner}/${repo}/deadbeef`);
    expect(notFoundPageRes.status).toBe(200);
    expect(await notFoundPageRes.text()).toContain(`${repo}`);
  });
});

describe("URL resolution", () => {
  describe("standard packages", () => {
    it.each([
      ["full", "/tinylibs/tinybench/tinybench@a832a55"],
      ["compact", "/tinybench@a832a55"],
      ["with .tgz extension", "/tinybench@a832a55.tgz"],
    ])("resolves %s URLs", async (_, url) => {
      const response = await worker.fetch(url);

      expect(response.headers.get("x-commit-key")).toBe(
        "tinylibs:tinybench:a832a55",
      );
      expect(response.headers.get("x-pkg-name-key")).toBe("tinybench");
    });

    it("resolves URL with full Git SHA", async () => {
      const response = await worker.fetch(
        "/tinylibs/tinybench/tinybench@a832a55e8f50c419ed8414024899e37e69b1f999",
      );

      expect(response.headers.get("x-pkg-name-key")).toBe("tinybench");
      expect(response.headers.get("x-commit-key")).toBe(
        "tinylibs:tinybench:a832a55e8f50c419ed8414024899e37e69b1f999",
      );
    });
  });

  describe("scoped packages", () => {
    it.each([
      ["full", "/stackblitz/sdk/@stackblitz/sdk@a832a55"],
      ["encoded", "/stackblitz/sdk/%40stackblitz%2Fsdk@a832a55"],
      ["compact", "/@stackblitz/sdk@a832a55"],
      ["compact encoded", "/%40stackblitz%2Fsdk@a832a55"],
    ])("resolves %s URLs", async (_, url) => {
      const response = await worker.fetch(url);

      expect(response.headers.get("x-pkg-name-key")).toBe("@stackblitz:sdk");
      expect(response.headers.get("x-commit-key")).toBe(
        "stackblitz:sdk:a832a55",
      );
    });

    it("resolves URL with full Git SHA", async () => {
      const response = await worker.fetch(
        "/stackblitz/sdk/@stackblitz/sdk@a832a55e8f50c419ed8414024899e37e69b1f999",
      );

      expect(response.headers.get("x-pkg-name-key")).toBe("@stackblitz:sdk");
      expect(response.headers.get("x-commit-key")).toBe(
        "stackblitz:sdk:a832a55e8f50c419ed8414024899e37e69b1f999",
      );
    });
  });
});
