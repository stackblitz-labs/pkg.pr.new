import { isValidGitHash, isWhitelisted } from "@pkg-pr-new/utils";
import { joinKeys } from "unstorage";

export default eventHandler(async (event) => {
  const {
    "sb-key": workflowKey,
    "sb-name": packageName,
    "sb-sha": shaOverride,
  } = getHeaders(event);

  if (!workflowKey) {
    throw createError({
      statusCode: 400,
      message: "sb-key is required",
    });
  }
  const workflowsBucket = useWorkflowsBucket(event);

  if (!(await workflowsBucket.hasItem(workflowKey))) {
    throw createError({
      statusCode: 401,
      message:
        "Try doing multipart uploads from a github workflow! Also make sure you install https://github.com/apps/pkg-pr-new GitHub app on the repo",
    });
  }
  const workflowData = (await workflowsBucket.getItem(workflowKey))!;

  const whitelisted = await isWhitelisted(
    workflowData.owner,
    workflowData.repo,
  );

  if (!whitelisted) {
    // Payload too large
    throw createError({
      statusCode: 413,
      message:
        "Multipart uploads are only accessible to those who are in the whitelist! Feel free to apply for the whitelist: https://github.com/stackblitz-labs/pkg.pr.new/blob/main/.whitelist",
    });
  }

  if (shaOverride) {
    if (!isValidGitHash(shaOverride)) {
      throw createError({
        statusCode: 400,
        message: "Invalid sb-sha: must be a valid hexadecimal SHA",
      });
    }
    if (
      workflowData.eventName === "pull_request" &&
      shaOverride !== workflowData.sha
    ) {
      throw createError({
        statusCode: 403,
        message: "sb-sha override is not allowed for pull_request workflows",
      });
    }
    workflowData.sha = shaOverride;
  }

  const binding = useBinding(event);

  const base = `${workflowData.owner}:${workflowData.repo}:${workflowData.sha}`;
  const packageKey = `${base}:${packageName}`;

  const key = joinKeys(usePackagesBucket.base, packageKey);
  const existingObject = await binding.head(key);
  if (existingObject) {
    throw createError({
      statusCode: 409,
      message: `Package already exists for ${packageName}@${workflowData.sha}. Commit previews are immutable.`,
    });
  }
  const upload = await binding.createMultipartUpload(key);

  return {
    ok: true,
    key: upload.key,
    id: upload.uploadId,
  };
});
