import type { H3Event } from "h3";
import type { CommitAuthor, CommitPackage } from "../../shared/types";
import type { useOctokitInstallation } from "./octokit";
import { useCursorsBucket } from "./bucket";
import { generatePublishUrl } from "./markdown";

export interface CommitMeta {
  message: string | null;
  fullMessage: string | null;
  branch: string | null;
  author: CommitAuthor | null;
  authoredDate: string | null;
}

export function encodePackageNameForUrl(packageName: string): string {
  if (packageName.startsWith("@")) {
    const slash = packageName.indexOf("/");
    if (slash > 0) {
      return `${packageName.slice(0, slash)}/${encodeURIComponent(packageName.slice(slash + 1))}`;
    }
  }
  return encodeURIComponent(packageName);
}

const NPM_CACHE_TTL_MS = 60 * 60 * 1000;
const npmStatusCache = new Map<string, { value: boolean; expiresAt: number }>();

// Cache resolved booleans only; sharing an in-flight fetch promise across
// requests triggers "hanging Promise" errors in Cloudflare Workers.
export async function isPackageOnNpm(packageName: string): Promise<boolean> {
  const now = Date.now();
  const cached = npmStatusCache.get(packageName);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  try {
    const url = `https://registry.npmjs.org/${encodePackageNameForUrl(packageName)}`;
    const res = await fetch(url, { method: "HEAD" });
    npmStatusCache.set(packageName, {
      value: res.ok,
      expiresAt: now + NPM_CACHE_TTL_MS,
    });
    return res.ok;
  } catch (err) {
    console.error(`[isPackageOnNpm] check failed for ${packageName}:`, err);
    return cached?.value ?? false;
  }
}

export async function checkPackagesOnNpm(
  packageNames: Iterable<string>,
): Promise<Set<string>> {
  const results = await Promise.all(
    [...packageNames].map(async (name) => {
      try {
        return [name, await isPackageOnNpm(name)] as const;
      } catch {
        return [name, false] as const;
      }
    }),
  );
  return new Set<string>(results.filter(([, ok]) => ok).map(([name]) => name));
}

export function buildPackageInfo(
  origin: string,
  owner: string,
  repo: string,
  sha: string,
  packageName: string,
  onNpm: boolean,
): CommitPackage {
  const installUrl = generatePublishUrl(
    "sha",
    origin,
    packageName,
    { owner, repo, sha, ref: sha, eventName: "" },
    false,
  );
  return {
    name: packageName,
    installUrl,
    installCommand: `npm i ${installUrl}`,
    isOnNpm: onNpm,
  };
}

export function getPublicOrigin(event: H3Event): string {
  return import.meta.dev ? getRequestURL(event).origin : "https://pkg.pr.new";
}

export async function fetchCommitMeta(
  installation: Awaited<ReturnType<typeof useOctokitInstallation>>,
  owner: string,
  repo: string,
  sha: string,
): Promise<CommitMeta> {
  let message: string | null = null;
  let fullMessage: string | null = null;
  let branch: string | null = null;
  let author: CommitAuthor | null = null;
  let authoredDate: string | null = null;

  try {
    const { data } = await installation.rest.repos.getCommit({
      owner,
      repo,
      ref: sha,
    });
    const rawMessage = data.commit?.message?.trim();
    if (rawMessage) {
      fullMessage = rawMessage;
      message = rawMessage.split("\n")[0]?.trim() || null;
    }
    const authorName = data.author?.login ?? data.commit?.author?.name ?? null;
    if (authorName) {
      author = {
        name: data.commit?.author?.name ?? authorName,
        login: data.author?.login ?? null,
        avatarUrl: data.author?.avatar_url ?? null,
        url: data.author?.html_url ?? null,
      };
    }
    if (data.commit?.author?.date) {
      authoredDate = data.commit.author.date;
    }
  } catch {}

  try {
    const { data } = await installation.request(
      "GET /repos/{owner}/{repo}/commits/{commit_sha}/branches-where-head",
      {
        owner,
        repo,
        commit_sha: sha,
      },
    );
    const branchName = (data as Array<{ name?: string }>)[0]?.name?.trim();
    if (branchName) {
      branch = branchName;
    }
  } catch {}

  if (!branch) {
    try {
      const { data } =
        await installation.rest.repos.listPullRequestsAssociatedWithCommit({
          owner,
          repo,
          commit_sha: sha,
        });
      const prBranch = data
        .slice()
        .sort(
          (a, b) =>
            new Date(b.updated_at ?? 0).getTime() -
            new Date(a.updated_at ?? 0).getTime(),
        )[0]?.head?.ref;
      if (prBranch?.trim()) {
        branch = prBranch.trim();
      }
    } catch {}
  }

  return {
    message,
    fullMessage,
    branch,
    author,
    authoredDate,
  };
}

export async function getCommitMetadata(
  installation: Awaited<ReturnType<typeof useOctokitInstallation>>,
  owner: string,
  repo: string,
  shas: string[],
) {
  const entries = await Promise.all(
    shas.map(async (sha) => {
      const meta = await fetchCommitMeta(installation, owner, repo, sha);
      return [sha, meta] as const;
    }),
  );

  return new Map(entries);
}

export async function getDefaultBranchInfo(
  event: H3Event,
  installation: Awaited<ReturnType<typeof useOctokitInstallation>>,
  owner: string,
  repo: string,
) {
  const {
    data: { default_branch: defaultBranch },
  } = await installation.rest.repos.get({
    owner,
    repo,
  });

  const cursorBucket = useCursorsBucket(
    event as Parameters<typeof useCursorsBucket>[0],
  );
  const cursor = await cursorBucket.getItem(
    `${owner}:${repo}:${defaultBranch}`,
  );
  return {
    defaultBranch,
    pinnedSha: cursor?.sha ?? null,
  };
}
