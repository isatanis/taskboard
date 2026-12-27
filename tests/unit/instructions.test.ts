import { describe, it, expect } from 'vitest';
import {
  buildInstructionBlock,
  buildRefineRunnerWorkInstructions,
  buildRunnerWorkInstructions,
  buildQaInteractiveWorkInstructions,
  buildQaRunnerWorkInstructions,
  buildReviewInteractiveWorkInstructions,
  buildReviewRunnerWorkInstructions,
} from '../../src/server/lib/instructions.js';

describe('buildInstructionBlock', () => {
  it('returns the exact instruction string with the key substituted', () => {
    expect(buildInstructionBlock('IS-15')).toBe(
      'Work only in the repositories listed above. In each repository, create a branch named IS-15-<slug>. Mention the issue key in the PR description. The branch key (and any key written after Closes/Fixes/Resolves in the PR title or body) is the issue that moves when the PR merges; merely mentioning another issue\'s key in the title or body links it for visibility without changing its status, so naming follow-ups there is safe. Run the tests. Report progress with add_comment; when finished call complete_issue with the PR links. If the issue is still backlog/todo, claim it first with claim_issue. If claim_issue reports a conflict, stop: another agent owns the issue, so do not work from a stale context or retry the claim. While you work, call heartbeat_issue every few minutes so the claim is not reclaimed as stale. If folder_hint is missing, find the folder in the workspace with the same name as the repository slug; if you cannot find it, treat it as blocked (below). If a detail is ambiguous but low-risk, proceed with a reasonable default and note the assumption in a comment. Only when truly blocked (missing information or credentials, an unfindable repository folder, or an irreversible/high-impact choice), call ask_question with question_md (explain why you cannot proceed), options, and recommended_default_md; this records the open question and sets the status to blocked. End your run. When you resume, read pendingQuestion/lastAnsweredQuestion from get_issue_context — the human\'s answer is in lastAnsweredQuestion — and continue from there. Never treat an open question (pendingQuestion) or its recommended default as answered; only lastAnsweredQuestion is an answered decision. If pendingQuestion is present when you resume, stop and end your run without proceeding on it.',
    );
  });

  it('substitutes whatever key is passed', () => {
    const block = buildInstructionBlock('ABC-3');
    expect(block).toContain('create a branch named ABC-3-<slug>.');
    expect(block).not.toContain('{KEY}');
    expect(block).not.toContain('IS-15');
  });
});

describe('independent review instructions', () => {
  it.each([buildReviewRunnerWorkInstructions, buildReviewInteractiveWorkInstructions])(
    'keep a check that could not be run apart from an inconclusive verdict',
    (build) => {
      const text = build('TB-1');
      expect(text).toContain('record its check as `unknown`');
      expect(text).toContain('never report a result you did not observe');
      expect(text).toContain('That alone is not a reason for `inconclusive`');
    },
  );
});

describe('post-deploy QA instructions', () => {
  it.each([buildQaRunnerWorkInstructions, buildQaInteractiveWorkInstructions])(
    'keep QA signed out of production and test the rest on a local copy',
    (build) => {
      const text = build('TB-1');
      expect(text).toContain('only what works without signing in, read-only');
      expect(text).toContain('run the exact merged commit from your checkout locally');
      expect(text).toContain('throwaway database and a test account you create there');
      expect(text).toContain('Never sign in to the deployed app');
      expect(text).toContain('not having them is never a reason for a question');
      expect(text).toContain('QA notes (`Notes:` in this issue\'s description) explicitly provide');
      expect(text).toContain('(`deployed` or `local copy`)');
      expect(text).toContain('record its check as `unknown`');
      expect(text).toContain('file no follow-up for it');
      expect(text).toContain('observed, reproducible defect');
      expect(text).toContain('ideas, improvements');
    },
  );
});

describe('runner obstacle rule', () => {
  const runnerBuilders = [
    buildRunnerWorkInstructions,
    buildRefineRunnerWorkInstructions,
    buildReviewRunnerWorkInstructions,
    buildQaRunnerWorkInstructions,
  ];

  it.each(runnerBuilders)('tells every runner child to work through obstacles within its limits', (build) => {
    const text = build('TB-1');
    expect(text).toContain('Work through obstacles yourself');
    expect(text).toContain('never for an environment problem, a missing permission, credentials or a test setup');
    expect(text).toContain('never allows signing in to production');
    expect(text).toContain('never look for another way to do a forbidden action');
    expect(text).toContain('record it as `unknown`');
  });

  it('lets only an implementing child ask when a required artifact cannot exist', () => {
    const clause = 'If a required artifact cannot be produced at all';
    expect(buildRunnerWorkInstructions('TB-1')).toContain(clause);
    for (const build of runnerBuilders.slice(1)) {
      expect(build('TB-1')).not.toContain(clause);
    }
  });

  it.each([
    buildReviewRunnerWorkInstructions,
    buildReviewInteractiveWorkInstructions,
    buildQaRunnerWorkInstructions,
    buildQaInteractiveWorkInstructions,
  ])('keeps reused checkouts clean', (build) => {
    expect(build('TB-1')).toContain('leave `git status` clean');
  });

  it.each([buildReviewRunnerWorkInstructions, buildReviewInteractiveWorkInstructions])(
    'has the reviewer run the tests and a local browser check',
    (build) => {
      const text = build('TB-1');
      expect(text).toContain('a browser on a local copy of the reviewed revision');
      expect(text).toContain('Check the changed behaviour, not the whole app');
      expect(text).toContain('may have no permission to run commands');
    },
  );
});
