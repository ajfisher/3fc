const TRUSTED_REFRESH_ASSOCIATIONS = new Set([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
]);

export async function resolvePullRequestNumbers(
  eventName,
  payload,
  manualInput,
  client,
) {
  if (eventName === "workflow_dispatch") {
    const value = manualInput ?? payload.inputs?.pr_number;
    const number = Number.parseInt(String(value ?? ""), 10);
    return Number.isInteger(number) && number > 0 ? [number] : [];
  }

  if (eventName === "workflow_run") {
    const run = payload.workflow_run;
    const direct = [...new Set(
      (run?.pull_requests ?? [])
        .map((pullRequest) => pullRequest.number)
        .filter((number) => Number.isInteger(number) && number > 0),
    )];
    if (direct.length > 0 || !run?.head_sha || !client) {
      return direct;
    }

    const headRepository = run.head_repository;
    if (
      run.name === "PR review signal"
      && run.head_branch
      && headRepository?.owner?.login
      && Number.isInteger(headRepository.id)
    ) {
      // A fork or a closed PR can be missing from the run's PR list.
      // The commit association endpoint covers open and merged PRs only.
      return client.getPullRequestNumbersForHead({
        sha: run.head_sha,
        ref: run.head_branch,
        repositoryId: headRepository.id,
        owner: headRepository.owner.login,
      });
    }
    return client.getAssociatedPullRequestNumbers(run.head_sha);
  }

  if (eventName === "issue_comment") {
    const isPullRequest = Boolean(payload.issue?.pull_request);
    const isRefresh = payload.comment?.body === "/review-gate refresh";
    const isTrusted = TRUSTED_REFRESH_ASSOCIATIONS.has(
      payload.comment?.author_association,
    );
    return isPullRequest
      && isRefresh
      && isTrusted
      && Number.isInteger(payload.issue?.number)
      ? [payload.issue.number]
      : [];
  }

  return [];
}
