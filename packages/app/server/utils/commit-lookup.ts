import { isValidGitHash } from "@pkg-pr-new/utils";

export const gitHashPrefixRegex = /^[\da-f]+$/i;

export interface R2ListObject {
  key: string;
  uploaded: Date | string | number;
}

export interface R2ListResult {
  objects: R2ListObject[];
  truncated?: boolean;
  cursor?: string;
}

export interface R2ListBinding {
  list: (_options: {
    prefix: string;
    limit?: number;
    cursor?: string;
  }) => Promise<R2ListResult>;
}

export type CommitLookupResult =
  | {
      status: "found";
      sha: string;
      uploadedAt: number;
      packages: string[];
    }
  | {
      status: "not_found";
    }
  | {
      status: "ambiguous";
    };

export async function lookupCommitRelease(
  binding: R2ListBinding,
  owner: string,
  repo: string,
  sha: string,
  basePrefix = "bucket:package",
): Promise<CommitLookupResult> {
  const isFullGitHash = isValidGitHash(sha);
  const isCompactHashPrefix = !isFullGitHash && gitHashPrefixRegex.test(sha);

  if (!isFullGitHash && (!isCompactHashPrefix || sha.length > 64)) {
    return { status: "not_found" };
  }

  const repoPrefix = `${basePrefix}:${owner}:${repo}:`;
  const searchPrefix = isFullGitHash
    ? `${repoPrefix}${sha}:`
    : `${repoPrefix}${sha}`;

  let matchedSha: string | null = null;
  let uploadedAt = 0;
  const packages = new Set<string>();
  let cursor: string | undefined;

  do {
    const response = await binding.list({
      cursor,
      limit: 1000,
      prefix: searchPrefix,
    });

    for (const object of response.objects) {
      if (!object.key.startsWith(repoPrefix)) continue;

      const remainder = object.key.slice(repoPrefix.length);
      const colonIdx = remainder.indexOf(":");
      if (colonIdx === -1) continue;

      const objectSha = remainder.slice(0, colonIdx);
      const packageKey = remainder.slice(colonIdx + 1);
      if (!objectSha || !packageKey) continue;

      if (isFullGitHash) {
        if (objectSha !== sha) continue;
      } else {
        if (!objectSha.startsWith(sha)) continue;
        if (matchedSha && matchedSha !== objectSha) {
          return { status: "ambiguous" };
        }
      }

      matchedSha = objectSha;
      packages.add(packageKey.split(":").join("/"));
      uploadedAt = Math.max(uploadedAt, new Date(object.uploaded).getTime());
    }

    cursor = response.truncated ? response.cursor : undefined;
  } while (cursor);

  if (!matchedSha || packages.size === 0) {
    return { status: "not_found" };
  }

  return {
    status: "found",
    sha: matchedSha,
    uploadedAt,
    packages: [...packages].sort(),
  };
}
