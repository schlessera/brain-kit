export const GITHUB_TOOL_NAMES = {
  read: "brain_github_issue_read",
  search: "brain_github_issue_search",
  create: "brain_github_issue_create",
  comment: "brain_github_issue_comment",
} as const;
export type GithubToolName = (typeof GITHUB_TOOL_NAMES)[keyof typeof GITHUB_TOOL_NAMES];
export type GithubReadToolName = typeof GITHUB_TOOL_NAMES.read | typeof GITHUB_TOOL_NAMES.search;
export type GithubWriteToolName =
  | typeof GITHUB_TOOL_NAMES.create
  | typeof GITHUB_TOOL_NAMES.comment;
export const GITHUB_TOOL_NAME_LIST: readonly GithubToolName[] = /* @__PURE__ */ Object.freeze([
  GITHUB_TOOL_NAMES.read,
  GITHUB_TOOL_NAMES.search,
  GITHUB_TOOL_NAMES.create,
  GITHUB_TOOL_NAMES.comment,
]);
/** The read tools (#3797); the write tools (#3798) follow them in the roster, behind the policy allow-list and a per-write card. */
export const GITHUB_READ_TOOL_NAMES: readonly GithubReadToolName[] = /* @__PURE__ */ Object.freeze([
  GITHUB_TOOL_NAMES.read,
  GITHUB_TOOL_NAMES.search,
]);
export const isGithubToolName = (name: string): name is GithubToolName =>
  (GITHUB_TOOL_NAME_LIST as readonly string[]).includes(name);
