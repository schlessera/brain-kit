// Independent of fixture assembly and of the installed-surface test. The
// in-process CLI capture still lists the worker-disallowed Apify and compute
// tools. The five common reads are inline unless routing overrides them.
export const inlineReads = [
  "brain_context",
  "brain_list",
  "brain_read",
  "brain_read_many",
  "brain_search",
].map((name) => `mcp__brain__${name}`);

export const deferredCore = [
  "brain_add",
  "brain_apify_abort",
  "brain_apify_approvals",
  "brain_apify_availability",
  "brain_apify_discover",
  "brain_apify_inspect",
  "brain_apify_prepare",
  "brain_apify_results",
  "brain_apify_revoke",
  "brain_apify_run",
  "brain_apify_status",
  "brain_archive",
  "brain_compute_cancel",
  "brain_compute_collect",
  "brain_compute_health",
  "brain_compute_plan",
  "brain_compute_run",
  "brain_compute_status",
  "brain_graph",
  "brain_update",
].map((name) => `mcp__brain__${name}`);
