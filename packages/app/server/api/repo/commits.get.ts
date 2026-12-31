import { abbreviateCommitHash } from "@pkg-pr-new/utils";
import { z } from "zod";
import { useBinding, usePackagesBucket } from "../../utils/bucket";
import {
  buildPackageInfo,
  checkPackagesOnNpm,
  getCommitMetadata,
  getDefaultBranchInfo,
  getPublicOrigin,
} from "../../utils/commits";
import { useOctokitInstallation } from "../../utils/octokit";

interface ReleaseRow {
  sha: string;
  uploadedAt: number;
  packages: Set<string>;
}

const querySchema = z.object({
  owner: z.string(),
  repo: z.string(),
  cursor: z.string().optional(),
  page: z.string().optional(),
  per_page: z.string().optional().default("10"),
});

export default defineEventHandler(async (event) => {
  try {
    const query = await getValidatedQuery(event, (data) =>
      querySchema.parse(data),
    );

    const perPage = Number.parseInt(query.per_page, 10);
    const page = query.page
      ? Number.parseInt(query.page, 10)
      : query.cursor
        ? Number.parseInt(query.cursor, 10)
        : 1;

    const binding = useBinding(event as Parameters<typeof useBinding>[0]);
    const prefix = `${usePackagesBucket.base}:${query.owner}:${query.repo}:`;
    const rows = new Map<string, ReleaseRow>();
    let listCursor: string | undefined;

    do {
      const response = await binding.list({
        cursor: listCursor,
        limit: 1000,
        prefix,
      } as any);

      for (const object of response.objects) {
        const trimmed = object.key.slice(prefix.length);
        const [sha, ...packageNameParts] = trimmed.split(":");
        if (!sha || packageNameParts.length === 0) continue;

        const packageName = packageNameParts.join("/");
        const uploadedAt = new Date(object.uploaded).getTime();
        const row = rows.get(sha);
        if (row) {
          row.packages.add(packageName);
          row.uploadedAt = Math.max(row.uploadedAt, uploadedAt);
        } else {
          rows.set(sha, { sha, uploadedAt, packages: new Set([packageName]) });
        }
      }

      listCursor = response.truncated ? response.cursor : undefined;
    } while (listCursor);

    const installation = await useOctokitInstallation(
      event,
      query.owner,
      query.repo,
    );
    const { pinnedSha, defaultBranch } = await getDefaultBranchInfo(
      event,
      installation,
      query.owner,
      query.repo,
    );

    // Order newest-first, keeping the pinned default-branch release on top.
    const releases = [...rows.values()].sort((a, b) => {
      if (pinnedSha) {
        if (a.sha === pinnedSha && b.sha !== pinnedSha) return -1;
        if (b.sha === pinnedSha && a.sha !== pinnedSha) return 1;
      }
      if (b.uploadedAt !== a.uploadedAt) return b.uploadedAt - a.uploadedAt;
      return b.sha.localeCompare(a.sha);
    });

    const totalCount = releases.length;
    const start = Math.max(0, (page - 1) * perPage);
    const pageItems = releases.slice(start, start + perPage);
    const hasNextPage = start + perPage < totalCount;
    const nextCursor = hasNextPage ? String(page + 1) : null;
    const totalPages = Math.max(1, Math.ceil(totalCount / perPage));
    const origin = getPublicOrigin(event);
    const commitMetadata = await getCommitMetadata(
      installation,
      query.owner,
      query.repo,
      pageItems.map((row) => row.sha),
    );

    const uniquePackages = new Set<string>();
    for (const row of pageItems) {
      for (const name of row.packages) uniquePackages.add(name);
    }
    const packagesOnNpm = await checkPackagesOnNpm(uniquePackages);

    setHeader(
      event,
      "Cache-Control",
      "public, max-age=30, s-maxage=120, stale-while-revalidate=300",
    );

    return {
      id: `releases-${query.owner}-${query.repo}`,
      name: "all refs",
      target: {
        id: `releases-target-${query.owner}-${query.repo}`,
        history: {
          nodes: pageItems.map((row) => {
            const abbreviatedOid = abbreviateCommitHash(row.sha);
            const sortedPackages = [...row.packages].sort();
            const meta = commitMetadata.get(row.sha);
            const commitTitle = meta?.message ?? null;
            const pinned = pinnedSha === row.sha;
            const packages = sortedPackages.map((name) =>
              buildPackageInfo(
                origin,
                query.owner,
                query.repo,
                row.sha,
                name,
                packagesOnNpm.has(name),
              ),
            );
            return {
              id: row.sha,
              oid: row.sha,
              abbreviatedOid,
              message: commitTitle ?? row.sha,
              fullMessage: meta?.fullMessage ?? null,
              unverified: !commitTitle,
              pinned,
              branch: pinned ? defaultBranch : (meta?.branch ?? null),
              author: meta?.author ?? null,
              authoredDate:
                meta?.authoredDate ?? new Date(row.uploadedAt).toISOString(),
              url: `https://github.com/${query.owner}/${query.repo}/commit/${row.sha}`,
              statusCheckRollup: {
                id: `status-${row.sha}`,
                state: "SUCCESS",
                contexts: {
                  nodes: [
                    {
                      id: `release-${row.sha}`,
                      status: "completed",
                      name: "Continuous Releases",
                      title: "Continuous Releases",
                      summary: `Published ${sortedPackages.length} package(s)`,
                      packages,
                      detailsUrl: `https://github.com/${query.owner}/${query.repo}/commit/${row.sha}`,
                      url: `https://github.com/${query.owner}/${query.repo}/commit/${row.sha}`,
                    },
                  ],
                },
              },
            };
          }),
          pageInfo: {
            hasNextPage,
            endCursor: nextCursor,
            currentPage: page,
            perPage,
            totalCount,
            totalPages,
          },
        },
      },
    };
  } catch (error) {
    console.error("Error fetching repository releases:", error);

    return {
      id: "error",
      name: "error",
      error: true,
      message: (error as Error).message,
      target: {
        id: "error-target",
        history: {
          nodes: [],
          pageInfo: {
            hasNextPage: false,
            endCursor: null,
          },
        },
      },
    };
  }
});
