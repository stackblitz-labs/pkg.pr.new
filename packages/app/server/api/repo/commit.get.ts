import type { CommitResponse } from "../../../shared/types";
import { abbreviateCommitHash } from "@pkg-pr-new/utils";
import { z } from "zod";
import { useBinding, usePackagesBucket } from "../../utils/bucket";
import { lookupCommitRelease } from "../../utils/commit-lookup";
import {
  buildPackageInfo,
  checkPackagesOnNpm,
  fetchCommitMeta,
  getDefaultBranchInfo,
  getPublicOrigin,
} from "../../utils/commits";
import { useOctokitInstallation } from "../../utils/octokit";

const querySchema = z.object({
  owner: z.string().trim().min(1),
  repo: z.string().trim().min(1),
  sha: z.string().trim().min(1),
});

export default defineEventHandler(async (event): Promise<CommitResponse> => {
  const parsed = querySchema.safeParse(getQuery(event));
  if (!parsed.success) {
    throw createError({
      statusCode: 400,
      statusMessage: "Owner, repo, and sha are required",
    });
  }

  const { owner, repo, sha } = parsed.data;
  const binding = useBinding(event as Parameters<typeof useBinding>[0]);
  const lookup = await lookupCommitRelease(
    binding,
    owner,
    repo,
    sha,
    usePackagesBucket.base,
  );

  if (lookup.status === "ambiguous") {
    throw createError({
      statusCode: 409,
      statusMessage: "Ambiguous commit SHA prefix",
      message:
        "Multiple published commits match this SHA prefix. Use a longer or full commit SHA.",
    });
  }

  if (lookup.status === "not_found") {
    throw createError({
      statusCode: 404,
      statusMessage: "Commit not found",
      message: "No published packages were found for this commit.",
    });
  }

  let meta: Awaited<ReturnType<typeof fetchCommitMeta>> = {
    message: null,
    fullMessage: null,
    branch: null,
    author: null,
    authoredDate: null,
  };
  let pinned = false;
  let defaultBranch: string | null = null;

  try {
    const installation = await useOctokitInstallation(event, owner, repo);
    const [commitMeta, branchInfo] = await Promise.all([
      fetchCommitMeta(installation, owner, repo, lookup.sha),
      getDefaultBranchInfo(event, installation, owner, repo).catch(() => null),
    ]);
    meta = commitMeta;
    if (branchInfo) {
      defaultBranch = branchInfo.defaultBranch;
      pinned = branchInfo.pinnedSha === lookup.sha;
    }
  } catch (error) {
    console.warn(
      `Failed to fetch GitHub metadata for ${owner}/${repo}@${lookup.sha}:`,
      error,
    );
  }

  const origin = getPublicOrigin(event);
  const packagesOnNpm = await checkPackagesOnNpm(lookup.packages);
  const commitTitle = meta.message ?? null;
  const commitUrl = `https://github.com/${owner}/${repo}/commit/${lookup.sha}`;

  setHeader(
    event,
    "Cache-Control",
    "public, max-age=30, s-maxage=120, stale-while-revalidate=300",
  );

  return {
    owner,
    repo,
    repositoryUrl: `https://github.com/${owner}/${repo}`,
    commit: {
      id: lookup.sha,
      oid: lookup.sha,
      abbreviatedOid: abbreviateCommitHash(lookup.sha),
      message: commitTitle ?? lookup.sha,
      fullMessage: meta.fullMessage,
      unverified: !commitTitle,
      pinned,
      branch: pinned ? defaultBranch : meta.branch,
      author: meta.author,
      authoredDate:
        meta.authoredDate ?? new Date(lookup.uploadedAt).toISOString(),
      url: commitUrl,
      packages: lookup.packages.map((name) =>
        buildPackageInfo(
          origin,
          owner,
          repo,
          lookup.sha,
          name,
          packagesOnNpm.has(name),
        ),
      ),
    },
  };
});
