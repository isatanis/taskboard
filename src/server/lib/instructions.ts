export function buildInstructionBlock(key: string): string {
  return `Work only in the repositories listed above. In each repository, create a branch named ${key}-<slug>. Mention the issue key in the PR description. Run the tests. Report progress with add_comment; when finished call complete_issue with the PR links. If folder_hint is missing, find the folder in the workspace with the same name as the repository slug; if you cannot find it, ask the user.`;
}
