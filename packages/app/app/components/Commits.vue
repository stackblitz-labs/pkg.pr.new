<script lang="ts" setup>
import type { PackageManager } from "@pkg-pr-new/utils";
import type { HighlighterCore } from "shiki/core";
import type {
  CommitPackage,
  CommitRelease,
  CommitResponse,
} from "../../shared/types";
import bash from "@shikijs/langs/bash";
import githubDark from "@shikijs/themes/github-dark";
import githubLight from "@shikijs/themes/github-light";
import { installCommands } from "@pkg-pr-new/utils";
import { createHighlighterCoreSync } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";

interface CommitNode extends Omit<CommitRelease, "packages"> {
  statusCheckRollup?: {
    id: string;
    state: string;
    contexts: {
      nodes: Array<{
        id: string;
        status: string;
        name: string;
        title: string;
        summary: string;
        packages: CommitPackage[];
        detailsUrl: string;
        url: string;
      }>;
    };
  };
}

interface RepoCommitsResponse {
  id: string;
  name: string;
  target: {
    id: string;
    history: {
      nodes: CommitNode[];
      pageInfo: {
        hasNextPage: boolean;
        endCursor: string | null;
        currentPage: number;
        perPage: number;
        totalCount: number;
        totalPages: number;
      };
    };
  };
}

const packageManagers: PackageManager[] = [
  "npm",
  "yarn",
  "pnpm",
  "bun",
  "upm",
  "nub",
];
const selectedPackageManager = ref<PackageManager>("npm");

const props = defineProps<{
  owner: string;
  repo: string;
  withDev: boolean;
  initialSha?: string;
}>();

const requestFetch = useRequestFetch();
const route = useRoute();
const router = useRouter();

function createEmptyBranch(): RepoCommitsResponse {
  return {
    id: `releases-${props.owner}-${props.repo}`,
    name: "all refs",
    target: {
      id: `releases-target-${props.owner}-${props.repo}`,
      history: {
        nodes: [],
        pageInfo: {
          hasNextPage: false,
          endCursor: null,
          currentPage: 1,
          perPage: 10,
          totalCount: 0,
          totalPages: 1,
        },
      },
    },
  };
}

const { data, pending } = await useAsyncData<RepoCommitsResponse>(
  `repo-commits:${props.owner}:${props.repo}:page:1`,
  () =>
    requestFetch("/api/repo/commits", {
      query: {
        owner: props.owner,
        repo: props.repo,
      },
    }) as Promise<RepoCommitsResponse>,
  {
    server: false,
    lazy: true,
    default: createEmptyBranch,
  },
);

const branch = shallowReactive<RepoCommitsResponse>(createEmptyBranch());
watch(
  data,
  (next) => {
    if (!next) return;
    branch.id = next.id;
    branch.name = next.name;
    branch.target = next.target;
  },
  { immediate: true },
);

const showInitialLoading = computed(
  () => pending.value && branch.target.history.nodes.length === 0,
);

const commitsWithRelease = computed(() =>
  branch.target.history.nodes
    .filter((commit) =>
      commit.statusCheckRollup?.contexts.nodes.some(
        (context: { name: string }) => context.name === "Continuous Releases",
      ),
    )
    .map((commit) => {
      const release = commit.statusCheckRollup!.contexts.nodes.find(
        (context: { name: string }) => context.name === "Continuous Releases",
      )!;
      return {
        ...commit,
        release,
        packages: release.packages,
      };
    }),
);

const selectedCommit = shallowRef<CommitRelease | null>(null);
const selectedSha = ref<string | null>(props.initialSha ?? null);
const selectedCommitLoading = ref(!!props.initialSha);
const selectedCommitError = ref<"not_found" | "ambiguous" | null>(null);
let activeLookupId = 0;
let initialShaResolved = !props.initialSha;

const slideoverOpen = computed(
  () =>
    !!selectedCommit.value ||
    selectedCommitLoading.value ||
    !!selectedCommitError.value,
);

function updateUrlSha(sha: string | null) {
  const currentSha =
    typeof route.params.sha === "string" && route.params.sha
      ? route.params.sha
      : null;
  if (currentSha === sha) return;
  router.replace({
    name: "repo:details",
    params: {
      owner: props.owner,
      repo: props.repo,
      sha: sha ?? "",
    },
    query: route.query,
    hash: route.hash,
  });
}

function selectCommit(commit: CommitRelease) {
  initialShaResolved = true;
  activeLookupId += 1;
  selectedCommitLoading.value = false;
  selectedCommitError.value = null;
  selectedSha.value = commit.oid;
  selectedCommit.value = commit;
  updateUrlSha(commit.oid);
}

function closeSelectedCommit() {
  initialShaResolved = true;
  activeLookupId += 1;
  selectedCommit.value = null;
  selectedSha.value = null;
  selectedCommitLoading.value = false;
  selectedCommitError.value = null;
  updateUrlSha(null);
}

function findLoadedCommitBySha(sha: string): CommitRelease | null {
  const exact = commitsWithRelease.value.find((commit) => commit.oid === sha);
  if (exact) return exact;
  const prefixMatches = commitsWithRelease.value.filter((commit) =>
    commit.oid.startsWith(sha),
  );
  return prefixMatches.length === 1 ? prefixMatches[0]! : null;
}

async function resolveInitialSha() {
  if (initialShaResolved || !props.initialSha) return;
  initialShaResolved = true;

  const existing = findLoadedCommitBySha(props.initialSha);
  if (existing) {
    activeLookupId += 1;
    selectedCommitLoading.value = false;
    selectedCommitError.value = null;
    selectedSha.value = existing.oid;
    selectedCommit.value = existing;
    return;
  }

  await loadCommitBySha(props.initialSha);
}

async function loadCommitBySha(sha: string) {
  const lookupId = ++activeLookupId;
  selectedSha.value = sha;
  selectedCommitError.value = null;
  selectedCommit.value = null;
  selectedCommitLoading.value = true;

  try {
    const result = await $fetch<CommitResponse>("/api/repo/commit", {
      query: {
        owner: props.owner,
        repo: props.repo,
        sha,
      },
    });
    if (lookupId !== activeLookupId) return;
    selectedCommit.value = result.commit;
  } catch (error) {
    if (lookupId !== activeLookupId) return;
    const err = error as { statusCode?: number; status?: number };
    const status = err.statusCode ?? err.status;
    selectedCommitError.value = status === 409 ? "ambiguous" : "not_found";
  } finally {
    if (lookupId === activeLookupId) {
      selectedCommitLoading.value = false;
    }
  }
}

let shiki: HighlighterCore | null = null;
const colorMode = useColorMode();

const highlightCache = new Map<string, string>();

function getInstallCommand(pkg: CommitPackage) {
  const descriptor =
    selectedPackageManager.value === "yarn"
      ? `${pkg.name}@${pkg.installUrl}.tgz`
      : pkg.installUrl;

  return `${installCommands[selectedPackageManager.value]} ${descriptor}${props.withDev ? " -D" : ""}`;
}

function getTarballUrl(pkg: CommitPackage) {
  return `${pkg.installUrl}.tgz`;
}

function highlightInstallCommand(pkg: CommitPackage) {
  const code = getInstallCommand(pkg);
  if (!shiki) return "";
  const theme = colorMode.value === "dark" ? "github-dark" : "github-light";
  const cacheKey = `${theme}::${code}`;
  const cached = highlightCache.get(cacheKey);
  if (cached) return cached;
  const html = shiki.codeToHtml(code, { theme, lang: "bash" });
  highlightCache.set(cacheKey, html);
  return html;
}

onBeforeMount(() => {
  shiki = createHighlighterCoreSync({
    themes: [githubDark, githubLight],
    langs: [bash],
    engine: createJavaScriptRegexEngine(),
  });
});

watch(pending, (isPending) => {
  if (!isPending && !initialShaResolved) {
    resolveInitialSha();
  }
});

onMounted(() => {
  if (props.initialSha && !pending.value) {
    resolveInitialSha();
  }
});

onBeforeUnmount(() => {
  if (copyTimeoutId) clearTimeout(copyTimeoutId);
  shiki?.dispose();
  shiki = null;
});

const copiedPackage = ref<string | null>(null);
let copyTimeoutId: ReturnType<typeof setTimeout> | null = null;

function copyInstallCommand(pkg: CommitPackage) {
  navigator.clipboard?.writeText(getInstallCommand(pkg));
  copiedPackage.value = `${selectedPackageManager.value}:${pkg.name}`;
  if (copyTimeoutId) clearTimeout(copyTimeoutId);
  copyTimeoutId = setTimeout(() => {
    copiedPackage.value = null;
    copyTimeoutId = null;
  }, 2000);
}

// Pagination
const fetching = ref(false);
const currentPage = ref(branch.target.history.pageInfo.currentPage || 1);
const totalPages = computed(
  () => branch.target.history.pageInfo.totalPages || 1,
);
const hasNextPage = computed(() => currentPage.value < totalPages.value);
const hasPrevPage = computed(() => currentPage.value > 1);

const paginationItems = computed<(number | "...")[]>(() => {
  const total = totalPages.value;
  const page = currentPage.value;
  if (total <= 7) {
    return Array.from({ length: total }, (_, i) => i + 1);
  }

  const items: (number | "...")[] = [1];
  const start = Math.max(2, page - 1);
  const end = Math.min(total - 1, page + 1);

  if (start > 2) {
    items.push("...");
  }
  for (let i = start; i <= end; i++) {
    items.push(i);
  }
  if (end < total - 1) {
    items.push("...");
  }
  items.push(total);
  return items;
});

async function fetchPage(page: number) {
  if (fetching.value) {
    return;
  }

  try {
    fetching.value = true;
    const result = (await $fetch("/api/repo/commits", {
      query: {
        owner: props.owner,
        repo: props.repo,
        page: String(page),
      },
    })) as RepoCommitsResponse;

    currentPage.value = result.target.history.pageInfo.currentPage || page;
    branch.id = result.id;
    branch.name = result.name;
    branch.target = result.target;
  } finally {
    fetching.value = false;
  }
}

async function goNextPage() {
  if (!hasNextPage.value) {
    return;
  }
  await fetchPage(currentPage.value + 1);
}

async function goPrevPage() {
  if (!hasPrevPage.value) {
    return;
  }
  await fetchPage(currentPage.value - 1);
}
</script>

<template>
  <div class="@container flex min-w-0 flex-col gap-6">
    <div
      v-if="showInitialLoading"
      class="flex flex-col items-center gap-3 py-12"
    >
      <UIcon name="i-ph-spinner-gap" class="animate-spin text-2xl opacity-70" />
    </div>

    <div v-else class="flex flex-col gap-2">
      <div
        v-for="commit of commitsWithRelease"
        :key="commit.id"
        class="px-3 py-3 @2xl:px-4 @2xl:py-2 hover:bg-gray-100 dark:hover:bg-gray-800 rounded-lg cursor-pointer"
        :class="{
          'bg-gray-100 dark:bg-gray-800': selectedCommit?.oid === commit.oid,
        }"
        aria-role="button"
        @click="selectCommit(commit)"
      >
        <div
          class="flex min-w-0 flex-col gap-2 @2xl:flex-row @2xl:items-center @2xl:gap-2"
        >
          <div class="flex min-w-0 items-center gap-2 @2xl:flex-1">
            <UIcon name="i-ph-git-commit" class="opacity-50 flex-none" />
            <span class="truncate min-w-0 flex-1">{{ commit.message }}</span>
          </div>
          <div
            class="flex min-w-0 flex-wrap items-center gap-2 @2xl:shrink-0 @2xl:flex-nowrap"
          >
            <span class="opacity-50 flex-none whitespace-nowrap">
              {{ useTimeAgo(commit.authoredDate) }}
            </span>
            <UIcon
              v-if="commit.pinned"
              name="i-ph-push-pin"
              class="opacity-70 flex-none"
              aria-label="Pinned release"
            />
            <UButton
              v-if="commit.unverified && !commit.branch && !commit.pinned"
              color="neutral"
              variant="subtle"
              size="xs"
              :ui="{
                base: 'font-mono pointer-events-none whitespace-nowrap',
              }"
            >
              External
            </UButton>
            <UButton
              v-if="commit.branch"
              color="neutral"
              variant="subtle"
              size="xs"
              :ui="{
                base: 'font-mono pointer-events-none whitespace-nowrap shrink-0 inline-flex items-center',
              }"
            >
              <span class="block max-w-48 truncate whitespace-nowrap">
                {{ commit.branch }}
              </span>
            </UButton>
            <UButton
              :to="commit.url"
              target="_blank"
              color="neutral"
              variant="subtle"
              size="xs"
              aria-label="View Commit"
              :ui="{
                base: 'font-mono whitespace-nowrap shrink-0 inline-flex items-center',
              }"
              @click.stop
            >
              {{ commit.abbreviatedOid }}
            </UButton>
          </div>
        </div>
      </div>
    </div>

    <div
      v-if="commitsWithRelease.length && totalPages > 1"
      class="flex max-w-full justify-center items-center gap-1 flex-wrap"
    >
      <UButton
        color="neutral"
        variant="subtle"
        icon="i-ph-caret-left"
        :disabled="!hasPrevPage"
        :loading="fetching"
        class="@max-md:min-h-11 @max-md:min-w-11"
        @click="goPrevPage()"
      >
        <span class="@max-md:sr-only">Prev</span>
      </UButton>

      <template v-for="(item, index) in paginationItems" :key="`page-${index}`">
        <span v-if="item === '...'" class="px-2 text-sm opacity-60">…</span>
        <UButton
          v-else
          :color="item === currentPage ? 'primary' : 'neutral'"
          :variant="item === currentPage ? 'solid' : 'subtle'"
          :disabled="fetching"
          class="@max-md:min-h-11 @max-md:min-w-11"
          @click="fetchPage(item)"
        >
          {{ item }}
        </UButton>
      </template>

      <UButton
        color="neutral"
        variant="subtle"
        icon="i-ph-caret-right"
        :disabled="!hasNextPage"
        :loading="fetching"
        class="@max-md:min-h-11 @max-md:min-w-11"
        @click="goNextPage()"
      >
        <span class="@max-md:sr-only">Next</span>
      </UButton>
    </div>

    <div
      v-if="!showInitialLoading && !commitsWithRelease.length"
      class="flex flex-col items-center gap-4 border border-gray-100 dark:border-gray-800 rounded-xl p-6 @lg:p-8"
    >
      <UIcon name="i-ph-crane-tower-light" class="text-6xl opacity-50" />
      <p class="text-center text-lg">No Continuous Releases found</p>
      <p class="text-center">
        Setup continuous releases with
        <a
          href="https://github.com/stackblitz-labs/pkg.pr.new"
          target="_blank"
          class="text-primary"
          >pkg.pr.new</a
        >
        first!
      </p>
    </div>

    <!-- Commit sidepane -->
    <USlideover
      :open="slideoverOpen"
      :ui="{
        content: 'w-full max-w-[800px]',
      }"
      @update:open="
        (open) => {
          if (!open) closeSelectedCommit();
        }
      "
    >
      <template #content>
        <div
          v-if="selectedCommitLoading"
          class="flex flex-col items-center justify-center gap-3 p-12"
        >
          <UIcon
            name="i-ph-spinner-gap"
            class="animate-spin text-2xl opacity-70"
          />
          <p class="text-sm opacity-60 font-mono">{{ selectedSha }}</p>
        </div>

        <div
          v-else-if="selectedCommitError"
          class="min-w-0 max-w-full p-4 flex flex-col gap-4"
        >
          <div class="flex items-center gap-2">
            <UButton
              icon="ph-x"
              color="neutral"
              variant="subtle"
              size="sm"
              aria-label="Close commit details"
              class="shrink-0 max-lg:min-h-11 max-lg:min-w-11"
              @click="closeSelectedCommit"
            />
            <span class="font-mono text-sm opacity-60 truncate">
              {{ selectedSha }}
            </span>
          </div>

          <div
            class="flex flex-col items-center gap-3 border border-gray-100 dark:border-gray-800 rounded-xl p-6 sm:p-8"
          >
            <UIcon
              :name="
                selectedCommitError === 'ambiguous'
                  ? 'i-ph-warning-circle'
                  : 'i-ph-git-commit'
              "
              class="text-5xl opacity-50"
            />
            <p class="text-center text-lg font-medium">
              {{
                selectedCommitError === "ambiguous"
                  ? "Ambiguous commit SHA"
                  : "Commit build not found"
              }}
            </p>
            <p class="text-center text-sm text-gray-600 dark:text-gray-400">
              <template v-if="selectedCommitError === 'ambiguous'">
                Multiple published commits match
                <code class="font-mono">{{ selectedSha }}</code
                >. Use a longer or full commit SHA.
              </template>
              <template v-else>
                No published packages were found for
                <code class="font-mono">{{ selectedSha }}</code> in
                <code class="font-mono">{{ owner }}/{{ repo }}</code
                >.
              </template>
            </p>
          </div>
        </div>

        <div
          v-else-if="selectedCommit"
          class="@container min-w-0 max-w-full p-4 flex flex-col items-stretch gap-4 overflow-auto"
        >
          <div class="flex flex-col gap-2 min-w-0">
            <div
              class="grid min-w-0 grid-cols-[auto_auto_minmax(0,1fr)] items-center gap-x-2 gap-y-2 @lg:flex @lg:flex-nowrap @lg:items-center"
            >
              <UButton
                icon="ph-x"
                color="neutral"
                variant="subtle"
                size="sm"
                aria-label="Close commit details"
                class="mr-2 shrink-0 max-lg:min-h-11 max-lg:min-w-11"
                @click="closeSelectedCommit"
              />

              <UIcon name="i-ph-git-commit" class="opacity-50 flex-none" />
              <span class="truncate min-w-0">{{ selectedCommit.message }}</span>
              <span
                class="col-span-2 @lg:col-auto opacity-50 flex-none whitespace-nowrap"
              >
                {{ useTimeAgo(selectedCommit.authoredDate) }}
              </span>
              <span class="hidden @lg:block @lg:flex-1" />
              <UButton
                :to="selectedCommit.url"
                target="_blank"
                color="neutral"
                variant="subtle"
                size="sm"
                aria-label="View Commit"
                class="shrink-0 justify-self-end font-mono max-lg:min-h-11"
                @click.stop
              >
                {{ selectedCommit.abbreviatedOid }}
              </UButton>
            </div>

            <div
              v-if="selectedCommit.author || selectedCommit.branch"
              class="flex flex-wrap items-center gap-2 text-sm text-gray-600 dark:text-gray-400"
            >
              <div
                v-if="selectedCommit.author"
                class="inline-flex items-center gap-1.5"
              >
                <UAvatar
                  v-if="selectedCommit.author.avatarUrl"
                  :src="selectedCommit.author.avatarUrl"
                  :alt="
                    selectedCommit.author.login ?? selectedCommit.author.name
                  "
                  size="2xs"
                />
                <a
                  v-if="selectedCommit.author.url"
                  :href="selectedCommit.author.url"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="hover:text-primary font-medium"
                >
                  {{
                    selectedCommit.author.login ?? selectedCommit.author.name
                  }}
                </a>
                <span v-else class="font-medium">
                  {{
                    selectedCommit.author.login ?? selectedCommit.author.name
                  }}
                </span>
              </div>
              <UButton
                v-if="selectedCommit.branch"
                color="neutral"
                variant="subtle"
                size="xs"
                :ui="{
                  base: 'font-mono pointer-events-none whitespace-nowrap shrink-0 inline-flex items-center',
                }"
              >
                <span class="block max-w-48 truncate whitespace-nowrap">
                  {{ selectedCommit.branch }}
                </span>
              </UButton>
            </div>
          </div>

          <div
            class="min-w-0 max-w-full p-3 @lg:p-4 border border-gray-100 dark:border-gray-800 rounded-lg flex flex-col gap-3"
          >
            <div class="flex justify-end max-w-full">
              <div
                class="flex max-w-full flex-wrap justify-end gap-1 @lg:inline-flex @lg:flex-nowrap @lg:gap-0 @lg:overflow-hidden @lg:rounded-md @lg:border @lg:border-gray-200 @lg:dark:border-gray-700"
                role="group"
                aria-label="Package manager"
              >
                <UButton
                  v-for="packageManager in packageManagers"
                  :key="packageManager"
                  color="neutral"
                  :variant="
                    selectedPackageManager === packageManager
                      ? 'subtle'
                      : 'ghost'
                  "
                  size="xs"
                  :ui="{ base: 'rounded-md font-mono @lg:rounded-none' }"
                  class="@max-lg:min-h-11"
                  :aria-pressed="selectedPackageManager === packageManager"
                  @click="selectedPackageManager = packageManager"
                >
                  {{ packageManager }}
                </UButton>
              </div>
            </div>
            <div
              v-for="pkg in selectedCommit.packages"
              :key="pkg.name"
              class="relative group min-w-0 max-w-full rounded-lg overflow-hidden border border-gray-200 dark:border-gray-700 shadow-sm"
            >
              <div
                class="flex items-center justify-between gap-2 px-4 py-1 bg-gray-50 dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700"
              >
                <span
                  class="font-mono text-sm text-gray-700 dark:text-gray-300 truncate"
                >
                  {{ pkg.name }}
                </span>
                <div class="flex items-center gap-1 shrink-0">
                  <a
                    v-if="pkg.isOnNpm"
                    :href="`https://npmx.dev/package/${pkg.name}`"
                    target="_blank"
                    rel="noopener noreferrer"
                    :aria-label="`${pkg.name} on npmx`"
                    class="inline-flex items-center justify-center px-1.5 py-1 rounded text-gray-600 dark:text-gray-400 hover:text-primary-500 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
                  >
                    <NpmxLogo class="h-3 w-auto shrink-0" />
                  </a>
                  <UButton
                    :to="getTarballUrl(pkg)"
                    external
                    download
                    color="neutral"
                    variant="ghost"
                    size="xs"
                    icon="i-ph-download-simple"
                    :aria-label="`Download ${pkg.name} tarball`"
                    class="@max-lg:min-h-11 @max-lg:min-w-11"
                  />
                  <UButton
                    color="neutral"
                    variant="ghost"
                    size="xs"
                    :icon="
                      copiedPackage === `${selectedPackageManager}:${pkg.name}`
                        ? 'i-ph-check-bold'
                        : 'i-ph-copy'
                    "
                    aria-label="Copy install command"
                    class="@max-lg:min-h-11 @max-lg:min-w-11"
                    @click="copyInstallCommand(pkg)"
                  />
                </div>
              </div>
              <div class="overflow-x-auto">
                <div
                  class="[&>pre]:!my-0 [&>pre]:!bg-transparent [&>pre]:!border-0 [&>pre]:!rounded-none [&>pre]:!p-4 text-sm"
                  v-html="highlightInstallCommand(pkg)"
                />
              </div>
            </div>
          </div>
        </div>
      </template>
    </USlideover>
  </div>
</template>
