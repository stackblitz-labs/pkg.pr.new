import { describe, expect, it, vi } from "vitest";
import type { R2ListBinding, R2ListObject } from "./commit-lookup";
import { lookupCommitRelease } from "./commit-lookup";

const FULL_SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const OTHER_SHA = "a1b2c3d499999999999999999999999999999999";
const SHA256_FULL =
  "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

function createMockBinding(
  objects: R2ListObject[],
  pageSize = 1000,
): R2ListBinding {
  return {
    list: vi.fn(async ({ prefix, cursor }) => {
      const matching = objects.filter((obj) => obj.key.startsWith(prefix));
      const start = cursor ? Number(cursor) : 0;
      const slice = matching.slice(start, start + pageSize);
      const next = start + pageSize;
      const truncated = next < matching.length;
      return {
        objects: slice,
        truncated,
        cursor: truncated ? String(next) : undefined,
      };
    }),
  };
}

describe("lookupCommitRelease", () => {
  it("finds packages for a full SHA and normalizes scoped package names", async () => {
    const t1 = Date.UTC(2026, 0, 1, 10, 0, 0);
    const t2 = Date.UTC(2026, 0, 1, 12, 0, 0);
    const binding = createMockBinding([
      {
        key: `bucket:package:acme:widget:${FULL_SHA}:@acme:core`,
        uploaded: new Date(t1),
      },
      {
        key: `bucket:package:acme:widget:${FULL_SHA}:widget`,
        uploaded: new Date(t2),
      },
      {
        key: `bucket:package:acme:other:${FULL_SHA}:ignored`,
        uploaded: new Date(t2),
      },
    ]);

    const result = await lookupCommitRelease(
      binding,
      "acme",
      "widget",
      FULL_SHA,
    );
    expect(result).toEqual({
      status: "found",
      sha: FULL_SHA,
      uploadedAt: t2,
      packages: ["@acme/core", "widget"],
    });
  });

  it("finds packages for a unique abbreviated SHA prefix", async () => {
    const t1 = Date.UTC(2026, 0, 2, 8, 30, 0);
    const binding = createMockBinding([
      {
        key: `bucket:package:acme:widget:${FULL_SHA}:widget`,
        uploaded: new Date(t1),
      },
    ]);

    const result = await lookupCommitRelease(
      binding,
      "acme",
      "widget",
      FULL_SHA.slice(0, 7),
    );
    expect(result).toEqual({
      status: "found",
      sha: FULL_SHA,
      uploadedAt: t1,
      packages: ["widget"],
    });
  });

  it("supports full 64-character SHA-256 hashes", async () => {
    const t1 = Date.UTC(2026, 0, 3, 9, 0, 0);
    const binding = createMockBinding([
      {
        key: `bucket:package:acme:widget:${SHA256_FULL}:pkg-a`,
        uploaded: new Date(t1),
      },
    ]);

    const result = await lookupCommitRelease(
      binding,
      "acme",
      "widget",
      SHA256_FULL,
    );
    expect(result).toEqual({
      status: "found",
      sha: SHA256_FULL,
      uploadedAt: t1,
      packages: ["pkg-a"],
    });
  });

  it("returns ambiguous when an abbreviated SHA matches multiple commits", async () => {
    const binding = createMockBinding([
      {
        key: `bucket:package:acme:widget:${FULL_SHA}:pkg-a`,
        uploaded: new Date(Date.UTC(2026, 0, 1)),
      },
      {
        key: `bucket:package:acme:widget:${OTHER_SHA}:pkg-a`,
        uploaded: new Date(Date.UTC(2026, 0, 2)),
      },
    ]);

    const result = await lookupCommitRelease(
      binding,
      "acme",
      "widget",
      "a1b2c3d4",
    );
    expect(result).toEqual({ status: "ambiguous" });
  });

  it("returns not_found for unknown SHA or non-hex input without crashing", async () => {
    const binding = createMockBinding([
      {
        key: `bucket:package:acme:widget:${FULL_SHA}:pkg-a`,
        uploaded: new Date(Date.UTC(2026, 0, 1)),
      },
    ]);

    expect(
      await lookupCommitRelease(
        binding,
        "acme",
        "widget",
        "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
      ),
    ).toEqual({ status: "not_found" });

    expect(
      await lookupCommitRelease(binding, "acme", "widget", "not-a-sha"),
    ).toEqual({ status: "not_found" });
    expect(binding.list).toHaveBeenCalledTimes(1);
  });

  it("paginates through multiple list pages for a single commit", async () => {
    const binding = createMockBinding(
      [
        {
          key: `bucket:package:acme:widget:${FULL_SHA}:pkg-b`,
          uploaded: new Date(Date.UTC(2026, 0, 1, 1, 0, 0)),
        },
        {
          key: `bucket:package:acme:widget:${FULL_SHA}:pkg-a`,
          uploaded: new Date(Date.UTC(2026, 0, 1, 2, 0, 0)),
        },
      ],
      1,
    );

    const result = await lookupCommitRelease(
      binding,
      "acme",
      "widget",
      FULL_SHA,
    );
    expect(result).toEqual({
      status: "found",
      sha: FULL_SHA,
      uploadedAt: Date.UTC(2026, 0, 1, 2, 0, 0),
      packages: ["pkg-a", "pkg-b"],
    });
    expect(binding.list).toHaveBeenCalledTimes(2);
  });

  it("ignores malformed keys without a package name", async () => {
    const binding = createMockBinding([
      {
        key: `bucket:package:acme:widget:${FULL_SHA}`,
        uploaded: new Date(Date.UTC(2026, 0, 1)),
      },
      {
        key: `bucket:package:acme:widget:${FULL_SHA}:`,
        uploaded: new Date(Date.UTC(2026, 0, 1)),
      },
    ]);

    const result = await lookupCommitRelease(
      binding,
      "acme",
      "widget",
      FULL_SHA.slice(0, 7),
    );
    expect(result).toEqual({ status: "not_found" });
  });
});
