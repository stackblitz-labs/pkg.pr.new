export interface User {
  username: string;
  name: string;
  avatar: string;
}

export interface PullRequest {
  repo: string;
  title: string;
  url: string;
  created_at: string;
  state: "merged" | "open" | "closed";
  number: number;
  type: "User" | "Organization";
  stars: number;
}

export interface Contributions {
  user: User;
  prs: PullRequest[];
}

export interface CommitPackage {
  name: string;
  installUrl: string;
  installCommand: string;
  isOnNpm: boolean;
}

export interface CommitAuthor {
  name: string;
  login: string | null;
  avatarUrl: string | null;
  url: string | null;
}

export interface CommitRelease {
  id: string;
  oid: string;
  abbreviatedOid: string;
  message: string;
  fullMessage?: string | null;
  unverified: boolean;
  pinned?: boolean;
  branch?: string | null;
  author?: CommitAuthor | null;
  authoredDate: string;
  url: string;
  packages: CommitPackage[];
}

export interface CommitResponse {
  owner: string;
  repo: string;
  repositoryUrl: string;
  commit: CommitRelease;
}
