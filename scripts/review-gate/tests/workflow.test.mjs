import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const workflow = await readFile(
  new URL("../../../.github/workflows/review-gate.yml", import.meta.url),
  "utf8",
);

test("PR edits, labels and reviews trigger a permissionless workflow signal", async () => {
  const signal = await readFile(
    new URL("../../../.github/workflows/pr-review-signal.yml", import.meta.url),
    "utf8",
  );
  assert.match(signal, /^name: PR review signal$/m);
  assert.match(signal, /^permissions: \{\}$/m);

  const eventTypes = {
    pull_request: [
      "opened", "edited", "synchronize", "reopened", "ready_for_review",
      "converted_to_draft", "review_requested", "closed", "labeled", "unlabeled",
    ],
    pull_request_review: ["submitted", "edited", "dismissed"],
    pull_request_review_comment: ["created", "edited", "deleted"],
  };
  for (const [event, types] of Object.entries(eventTypes)) {
    const [, configured] = signal.match(new RegExp(
      `^  ${event}:\\n    types: \\[(.+)\\]$`,
      "m",
    )) ?? [];
    assert.equal(configured, types.join(", "), event);
  }
  assert.doesNotMatch(signal, /uses:|secrets\.|github\.token|\$\{\{|environment:|: write/);
});

test("the trusted gate listens for completed signals and existing refresh sources", () => {
  for (const trigger of ["issue_comment:", "workflow_run:", "schedule:", "workflow_dispatch:"]) {
    assert.match(workflow, new RegExp(`\\n  ${trigger}`));
  }
  assert.match(workflow, /- PR review signal/);
  assert.match(workflow, /- PR checks/);
  assert.match(workflow, /- Deploy QA/);
  assert.match(workflow, /types:\s*\n      - completed/);
  assert.match(workflow, /cron: "17 \* \* \* \*"/);
  assert.doesNotMatch(workflow, /^  pull_request[^:]*:/m);
});

test("trusted runs serialize all current-state publishers without cancelling the active run", () => {
  assert.match(workflow, /concurrency:\n  group: review-gate-evaluation\n  queue: max/);
  assert.doesNotMatch(workflow, /cancel-in-progress: true/);
});

test("privileged evaluation uses pinned Actions and trusted default-branch code", () => {
  assert.match(
    workflow,
    /uses: actions\/checkout@[0-9a-f]{40} # v6/,
  );
  assert.match(
    workflow,
    /uses: actions\/setup-node@[0-9a-f]{40} # v6/,
  );
  assert.match(
    workflow,
    /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/,
  );
  assert.match(workflow, /persist-credentials: false/);
  assert.match(workflow, /node-version: 22/);
  assert.match(workflow, /run: node scripts\/review-gate\/run\.mjs/);
  assert.doesNotMatch(workflow, /github\.event\.pull_request\.head/);
  assert.doesNotMatch(workflow, /github\.head_ref/);
  assert.doesNotMatch(workflow, /npm ci/);
  assert.doesNotMatch(workflow, /actions\/download-artifact|actions\/cache/);
  assert.doesNotMatch(workflow, /OPENAI_API_KEY/);
});

test("workflow permissions and refresh authorisation are explicit", () => {
  assert.match(
    workflow,
    /permissions:\s*\n\s+contents: read\s*\n\s+pull-requests: write\s*\n\s+checks: write\s*\n\s+issues: write/,
  );
  assert.doesNotMatch(workflow, /contents: write/);
  assert.doesNotMatch(workflow, /actions: write/);
  assert.doesNotMatch(workflow, /id-token: write/);
  for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
    assert.match(
      workflow,
      new RegExp(`author_association == '${association}'`),
    );
  }
});
