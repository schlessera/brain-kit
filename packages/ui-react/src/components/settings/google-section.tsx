import { visibleTimeout } from "../../lib/visible-timeout.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Callout,
  GoogleSettingsSection,
  ListRow,
  type GoogleDisconnectAnswer,
  type GoogleDisconnectChoice,
  type GoogleDisconnectFlowProps,
  type GoogleDisconnectPreview,
  type GooglePolicyEdit,
  type GooglePolicyField,
} from "@schlessera/brain-ui-kit";
import { explanation } from "../../lib/capability-copy.js";
import { eagerLazyChunk } from "../../lib/lazy-chunk.js";
import { LazyChunkBoundary } from "../layout/lazy-chunk-boundary.js";

const LazyGoogleDisconnectFlow = eagerLazyChunk(() =>
  import("./google-lazy-views.js").then((m) => ({ default: m.GoogleDisconnectFlow })),
);
const LazyGooglePolicyControls = eagerLazyChunk(() =>
  import("./google-lazy-views.js").then((m) => ({ default: m.GooglePolicyControls })),
);
const LazyGoogleTrainingConfirmations = eagerLazyChunk(() =>
  import("./google-lazy-views.js").then((m) => ({ default: m.GoogleTrainingConfirmations })),
);
const LazyPolicyProposalReview = eagerLazyChunk(() =>
  import("./policy-proposal-review.js").then((m) => ({ default: m.PolicyProposalReview })),
);
import type {
  GoogleEndpointRead,
  GooglePolicyProposalRead,
  GoogleSettingsAccountRead,
  GoogleSettingsRead,
} from "@schlessera/brain-ui-sdk/protocol";
import type {
  GoogleTrainingConfirmation,
  PolicyChangeReview,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { useBrainUiRoot } from "../../root-context.js";
import { ApiRequestError } from "../../lib/api-client.js";
import {
  accountView,
  answerView,
  checkHiddenLabel,
  checkingPollDelay,
  checkSendTo,
  confirmationViews,
  editField,
  endpointTools,
  endpointViews,
  googleRefusal,
  googleSettingsApi,
  policyView,
  previewView,
} from "../../lib/google-settings.js";
import { GoogleApprovalsSection } from "./google-approvals.js";

/** Not this owner's to see, or a server without Google settings: no section. */
const HIDE = [401, 403, 404];

/** One policy proposal in flight. The controls keep the host's value until the host reports the approved write. */
interface GoogleEdit {
  field: GooglePolicyField;
  phase: "review" | "deciding" | "unconfirmed";
  proposal: GooglePolicyProposalRead;
}

interface Training {
  state: "ready" | "loading" | "failed";
  rows: GoogleTrainingConfirmation[];
  busy: string | null;
  giving: string | null;
  error: string | null;
}
const TRAINING: Training = { state: "loading", rows: [], busy: null, giving: null, error: null };

interface Flow {
  state: GoogleDisconnectFlowProps["state"];
  preview: GoogleDisconnectPreview | null;
  answer: GoogleDisconnectAnswer | null;
  error: string | null;
}

const words = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

/** The hosting guide's Google page, which the not-set-up card links (#6014). */
const GOOGLE_SETUP_GUIDE_URL =
  "https://github.com/schlessera/brain-kit/blob/main/docs/hosting/google.md";

/** Why the policy controls are held while the policy turns Google off (#6014). */
const POLICY_OFF_REASON = "Google is off in your policy, so these can't be changed until it's on.";
const POLICY_INVALID_REASON =
  "The policy file doesn't validate, so Settings can't propose a change. Repair the policy file first.";

const POLICY_REFUSED_REASON =
  "Brain does nothing this policy says here, so these can't be changed now.";

/** No Google home on this host, so no token, no connect and no kept record: the kit's not-set-up card (#6014). */
const notSetUp = (account: GoogleSettingsAccountRead) =>
  !account.revocation &&
  !account.disconnect &&
  account.email === null &&
  account.state === "unavailable" &&
  account.reason === "home_unset";

/** The account's state as the phone row names it, in the section's own words. */
function rowValue(account: GoogleSettingsAccountRead): string {
  if (account.revocation) return "Restricted";
  if (account.state === "available") return "Connected";
  if (notSetUp(account)) return "Not set up";
  if (account.reason === "token_missing") return "Not connected";
  if (account.reason === "disconnected") return "Disconnected";
  return "Unavailable";
}

/** An endpoint's service as the kit's endpoint list names it. */
const SERVICE_WORDS: Record<GoogleEndpointRead["service"], string> = {
  gmail: "Gmail",
  calendar: "Calendar",
};
/** What an endpoint does now, after "Gmail", in the kit's endpoint words. */
const NOW_WORDS: Record<GoogleEndpointRead["state"], string> = {
  answered: "answers now",
  not_answered: "doesn't answer now",
  refused: "refuses Brain's request now",
  unchecked: "isn't checked now",
};

/** An answered endpoint whose catalog lacks a tool Brain uses, or changed one. An absent list (an older host) lacks none. */
const lacksTools = (endpoint: GoogleEndpointRead) =>
  endpoint.state === "answered" && (endpoint.missingTools?.length ?? 0) > 0;

/** "a tool", "2 tools". */
const toolCount = (count: number) => (count === 1 ? "a tool" : `${count} tools`);

/**
 * What one endpoint's lacking tools are, after its name (#5604 item 39): the
 * ones it no longer offers, the ones it changed, or both. An older host names
 * no changed tool, so each it lacks is no longer offered.
 */
function lackingWords(endpoint: GoogleEndpointRead): string {
  const { missing, changed } = endpointTools(endpoint);
  const absent = missing?.length ?? 0,
    altered = changed?.length ?? 0;
  if (altered === 0) return `doesn't offer ${toolCount(absent)} Brain uses`;
  if (absent === 0) return `changed ${toolCount(altered)} Brain uses`;
  return `doesn't offer ${toolCount(absent)} and changed ${toolCount(altered)} Brain uses`;
}

/**
 * Check again's announcement (#5599 item 45): what the check found against
 * the endpoints shown when it was pressed, in one sentence. Tools an answered
 * endpoint no longer offers, or changed so Brain's calls no longer fit (#5604
 * item 39), come first, counted rather than named (the endpoint's lines name
 * them): that endpoint and how many of each, or how many endpoints lack one.
 * Otherwise it counts every change the list shows, by
 * URL: an endpoint whose state changed, one shown now and not before or
 * before and not now, and an answered endpoint that lacked tools and offers
 * them all now. Nothing changed only when there is none; else the one change,
 * or how many endpoints changed.
 */
function checkWords(
  before: readonly GoogleEndpointRead[],
  after: readonly GoogleEndpointRead[],
): string {
  const lacking = after.filter(lacksTools);
  if (lacking.length === 1) {
    const endpoint = lacking[0]!;
    return `Checked Google's endpoints: ${SERVICE_WORDS[endpoint.service] ?? endpoint.service} ${lackingWords(endpoint)}.`;
  }
  if (lacking.length > 1)
    return lacking.some((endpoint) => (endpointTools(endpoint).changed?.length ?? 0) > 0)
      ? `Checked Google's endpoints: ${lacking.length} of them changed or don't offer tools Brain uses.`
      : `Checked Google's endpoints: ${lacking.length} of them don't offer every tool Brain uses.`;
  const was = new Map(before.map((endpoint) => [endpoint.url, endpoint]));
  const shown = new Set(after.map((endpoint) => endpoint.url));
  const name = (endpoint: GoogleEndpointRead) =>
    SERVICE_WORDS[endpoint.service] ?? endpoint.service;
  // What each changed endpoint does now, after its name. None lacks a tool now (above).
  const changes: string[] = [];
  for (const endpoint of after) {
    const old = was.get(endpoint.url);
    if (!old || old.state !== endpoint.state)
      changes.push(`${name(endpoint)} ${NOW_WORDS[endpoint.state]}`);
    else if (lacksTools(old)) changes.push(`${name(endpoint)} offers every tool Brain uses now`);
  }
  for (const endpoint of before)
    if (!shown.has(endpoint.url)) changes.push(`${name(endpoint)} ${NOW_WORDS.unchecked}`);
  if (changes.length === 0) return "Checked Google's endpoints: nothing changed.";
  if (changes.length === 1) return `Checked Google's endpoints: ${changes[0]}.`;
  return `Checked Google's endpoints: ${changes.length} of them changed.`;
}

/**
 * Settings › Accounts › Google (#4218): the container for the kit's
 * `GoogleSettingsSection`, which holds the policy controls, the remembered
 * approvals (#4212), the training confirmations (#5127) and the disconnect
 * flow (#5124).
 *
 * - **Reads.** `GET /api/google/status` draws the account, the endpoints and
 *   the policy; it never reaches Google. 401, 403 and 404 hide the section
 *   (not this owner's, or a server without it); anything else that fails is
 *   the section's failed state, with Try again.
 * - **Not set up, and off in the policy** (#6014). A host with no Google home
 *   draws the kit's not-set-up card, which links the hosting guide; the kit
 *   then draws none of the rest. While a valid policy turns Google off, the
 *   kit says so on the account card, and the policy controls stay in place,
 *   held, with that reason: Settings never writes the first `google` block.
 * - **Nothing the policy says is in force** (`refusal`, #3136): a local server
 *   whose repository is not trusted, or was replaced. The section says why and
 *   what helps, once above everything. It offers no check and no voice
 *   confirmation, and holds the policy controls. What takes consent back stays.
 * - **A check this screen did not start.** While the status says an endpoint
 *   check runs that this screen did not ask for, the section reads the
 *   status again on a bounded backoff (`checkingPollDelay`), only while it
 *   is mounted, until the check has settled; then Check again comes back
 *   (#5599 item 26). The host starts one by itself when the owner's read
 *   finds a service newly turned on, or the account newly available (#6014),
 *   so a just-enabled endpoint is checked without a press. Check again
 *   itself holds until its request settles,
 *   and its announcement says what it found against the endpoints shown when
 *   it was pressed (`checkWords`): first how many tools an answered endpoint
 *   no longer offers or changed, or how many endpoints lack one; else nothing changed,
 *   the one change, or how many endpoints changed. A change is an endpoint
 *   whose state changed, one shown now and not before or before and not now,
 *   or one that offers again every tool it lacked (#5599 item 45). The same
 *   words twice in a row still change the live region, so they are said
 *   again.
 * - **Training confirmations** of an account other than the policy's are
 *   marked as such and stay withdrawable (#5599 item 20).
 * - **Policy.** Nothing writes policy here. Each control's complete new value
 *   goes to `POST /api/google/policy`, which opens the existing policy-change
 *   review; the review is drawn under its key, and only Approve and write
 *   writes it. The controls keep the host's value until the host reports the
 *   write. A lost answer is unconfirmed: Check again reads the same request
 *   and never sends the answer twice.
 * - **Every callback's promise** (`onPropose`, `onWithdraw`, `onGiveVoice`,
 *   `onConfirm`, and the approvals' `onRevoke`) settles when its request
 *   finishes: fulfilled with the host's answer, rejected on a refusal, which
 *   is drawn through the props. Withdrawing and giving a confirmation read
 *   the list again before they settle.
 * - **Disconnect** sends exactly the chats the preview listed and those the
 *   owner keeps. A 409 because a chat was marked since the preview reads the
 *   preview again, so the owner reviews the new list.
 * - **Restricted.** The kit draws no `children` while Google is restricted,
 *   only the purge. What takes consent back stays, in the section's other
 *   slot while no disconnect flow is open, and sends Google nothing: the
 *   remembered approvals, each revocable (#4218 review F6; Settings ›
 *   Security no longer lists them), and the training confirmations, each
 *   withdrawable (#5599 item 34), because a chat that holds Google results
 *   still sends them to a confirmed model provider while Google is
 *   restricted. Nothing there extends consent: no voice provider is offered
 *   for confirmation.
 *
 * Every answer applies only to the root, owner and visit that asked for it.
 * `layout="row"` renders only the phone drill-in row; `inline` and `detail`
 * render the whole section.
 */
export function GoogleSection({
  active,
  layout = "inline",
  onOpen,
  onPresence,
}: {
  active: boolean;
  layout?: "inline" | "detail" | "row";
  onOpen?: () => void;
  onPresence?: (present: boolean | null) => void;
}) {
  const root = useBrainUiRoot();
  const api = useMemo(() => googleSettingsApi(root), [root]);
  const [read, setRead] = useState<GoogleSettingsRead | null>(null);
  const [failed, setFailed] = useState(false);
  /** Not this owner's, or a server without the routes: nothing is drawn. */
  const [hidden, setHidden] = useState(false);
  const [checking, setChecking] = useState(false);
  const [edit, setEdit] = useState<GoogleEdit | null>(null);
  const [training, setTraining] = useState<Training>(TRAINING);
  const [flow, setFlow] = useState<Flow | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [approvals, setApprovals] = useState(0);
  /** When the last read landed: the times it draws are formatted against it, never against a render's clock. */
  const [clock, setClock] = useState(0);
  const generation = useRef(0),
    owner = useRef(root.authLock.epoch());
  const editRef = useRef<GoogleEdit | null>(null);

  /** Every continuation checks it still belongs to this root, owner and visit. */
  const current = useCallback(
    (token: number) => token === generation.current && owner.current === root.authLock.epoch(),
    [root],
  );
  const announce = useCallback(
    (text: string) => setAnnouncement((value) => (value === text ? `${text}\u00a0` : text)),
    [],
  );
  const setEditBoth = (next: GoogleEdit | null) => {
    editRef.current = next;
    setEdit(next);
  };

  const load = useCallback(
    async (token = generation.current) => {
      try {
        const next = await api.status();
        if (!current(token)) return;
        setClock(Date.now());
        setRead(next);
        setFailed(false);
        setHidden(false);
        onPresence?.(true);
      } catch (err) {
        if (!current(token)) return;
        if (err instanceof ApiRequestError && HIDE.includes(err.status)) {
          setRead(null);
          setHidden(true);
          onPresence?.(false);
          return;
        }
        setFailed(true);
        onPresence?.(true);
      }
    },
    [api, current, onPresence],
  );

  const loadTraining = useCallback(
    async (token = generation.current) => {
      try {
        const rows = await api.confirmations();
        if (!current(token)) return;
        setClock(Date.now());
        setTraining((was) => ({ ...was, state: "ready", rows }));
      } catch {
        if (current(token)) setTraining((was) => ({ ...was, state: "failed" }));
      }
    },
    [api, current],
  );

  // A new visit, root or layout starts empty, before anything of the old one is drawn.
  const [scope, setScope] = useState({ active, root, layout });
  if (scope.active !== active || scope.root !== root || scope.layout !== layout) {
    setScope({ active, root, layout });
    setRead(null);
    setFailed(false);
    setHidden(false);
    setChecking(false);
    setEdit(null);
    setTraining(TRAINING);
    setFlow(null);
    setAnnouncement("");
  }

  useEffect(() => {
    const token = ++generation.current;
    owner.current = root.authLock.epoch();
    editRef.current = null;
    onPresence?.(null);
    if (!active) return;
    void load(token);
    if (layout !== "row") void loadTraining(token);
    // Sign-out or an owner change: drop the old owner's account and every late reply with it.
    const unwatch = root.authLock.state.subscribe((state) => {
      if (state.phase !== "active") {
        generation.current++;
        editRef.current = null;
        setRead(null);
        setEdit(null);
        setFlow(null);
        setTraining(TRAINING);
        return;
      }
      if (owner.current !== root.authLock.epoch()) {
        const next = ++generation.current;
        owner.current = root.authLock.epoch();
        void load(next);
        if (layout !== "row") void loadTraining(next);
      }
    });
    const invalidate = () => {
      generation.current++;
      unwatch();
    };
    return invalidate;
  }, [active, api, layout, load, loadTraining, onPresence, root]);

  /* ── Endpoints ────────────────────────────────────────────────────────── */

  // A check this screen did not start: read the status again, backing off, until it settles. A read that fails
  // ends it: the status can no longer say whether that check still runs, so Check again is offered (the server
  // joins a check already running) instead of a hold nothing will lift (#5599 part B review F1).
  const foreignCheck =
    active && layout !== "row" && !checking && !hidden && !failed && read?.checking === true;
  /** The backoff's step, kept across a restart of the effect while the same check runs. */
  const pollAttempt = useRef(0);
  useEffect(() => {
    if (!foreignCheck) {
      pollAttempt.current = 0;
      return;
    }
    let stopped = false;
    let stopTimer: (() => void) | undefined;
    const next = () => {
      stopTimer = visibleTimeout(
        async () => {
          if (stopped) return;
          // The visit as it is now: a read for an owner that changed meanwhile is dropped by `load`.
          await load(generation.current);
          // A read that still shows the check running keeps this effect, and the backoff, going.
          if (!stopped) next();
        },
        checkingPollDelay(pollAttempt.current++),
      );
    };
    next();
    return () => {
      stopped = true;
      stopTimer?.();
    };
  }, [foreignCheck, load]);

  /** Resolves once the check's answer is drawn, so Check again holds until then. */
  function checkEndpoints(): Promise<void> {
    if (checking) return Promise.resolve();
    const token = generation.current;
    // What the owner saw when pressing: the announcement says what changed since.
    const shown = read?.endpoints ?? [];
    setChecking(true);
    return api
      .checkEndpoints()
      .then((endpoints) => {
        if (!current(token)) return;
        setClock(Date.now());
        setRead((was) => was && { ...was, endpoints, checking: false });
        announce(checkWords(shown, endpoints));
      })
      .catch((err: unknown) => {
        if (!current(token)) return;
        announce(`Not checked: ${words(err, "the check couldn't run.")}`);
        void load(token);
      })
      .finally(() => {
        if (current(token)) setChecking(false);
      });
  }

  /* ── Policy ───────────────────────────────────────────────────────────── */

  async function propose(next: GooglePolicyEdit): Promise<void> {
    const shown = read;
    if (!shown || editRef.current) throw new Error("A change is already waiting for review.");
    const token = generation.current;
    try {
      const proposal = await api.propose(next, shown.policy.hash);
      if (!current(token)) return;
      setEditBoth({ field: editField(next), phase: "review", proposal });
    } catch (err) {
      if (current(token)) {
        announce(`Unchanged: ${words(err, "the change couldn't be proposed.")}`);
        void load(token);
      }
      throw err;
    }
  }

  function settle(review: PolicyChangeReview, token: number) {
    if (review.state === "updated") {
      setEditBoth(null);
      announce("Changed: the Google policy.");
      void load(token);
    } else if (
      review.state === "pending" ||
      review.state === "writing" ||
      review.state === "unknown"
    ) {
      setEditBoth(editRef.current && { ...editRef.current, phase: "unconfirmed" });
      announce("Not confirmed yet. The setting shows what the host last reported.");
    } else {
      setEditBoth(null);
      announce(`Unchanged: ${review.message}`);
      void load(token);
    }
  }

  async function answer(approve: boolean) {
    const pending = editRef.current;
    if (!pending || pending.phase !== "review") return;
    const token = generation.current;
    setEditBoth({ ...pending, phase: "deciding" });
    try {
      const review = await api.decide(
        pending.proposal.turn_id,
        pending.proposal.request_id,
        approve,
      );
      if (current(token)) settle(review, token);
    } catch (err) {
      if (!current(token)) return;
      // A definitive refusal of the answer is an outcome; a lost or failed reply is not.
      if (err instanceof ApiRequestError && err.status >= 400 && err.status < 500) {
        setEditBoth(null);
        announce(`Unchanged: ${err.message}`);
        void load(token);
        return;
      }
      setEditBoth({ ...pending, phase: "unconfirmed" });
      announce("Not confirmed yet. The setting shows what the host last reported.");
      void reconcile(pending, token);
    }
  }

  /** Read the same request's receipt. Never repeats the answer. */
  async function reconcile(pending: GoogleEdit, token = generation.current) {
    try {
      const review = await root.api.policyProposal(
        pending.proposal.turn_id,
        pending.proposal.request_id,
        null,
      );
      if (!current(token) || review.state === "pending") return;
      settle(review, token);
    } catch {
      /* Still unconfirmed; Check again reads it. */
    }
  }

  function reviewOf(pending: GoogleEdit | null) {
    if (!pending) return null;
    if (pending.phase === "unconfirmed")
      return (
        <div className="space-y-2" data-google-unconfirmed>
          <Callout
            tone="gold"
            text="The host hasn't confirmed this answer. The setting shows what the host last reported. Check again only reads this request; it never sends the answer twice."
          />
          <div className="flex flex-wrap gap-2">
            <Button
              label="Check again"
              tone="quiet"
              block={false}
              reach
              onClick={() => void reconcile(pending)}
            />
          </div>
        </div>
      );
    return (
      <LazyChunkBoundary
        label="google-policy-review"
        message="Couldn’t load policy change review. Nothing was changed — retry when back online."
      >
        <LazyPolicyProposalReview
          marker="google"
          review={pending.proposal.review}
          deciding={pending.phase === "deciding"}
          autoFocus={pending.phase === "review"}
          onApprove={() => void answer(true)}
          onDecline={() => void answer(false)}
        />
      </LazyChunkBoundary>
    );
  }

  /* ── Training confirmations ───────────────────────────────────────────── */

  async function withdraw(id: string): Promise<void> {
    const token = generation.current;
    setTraining((was) => ({ ...was, busy: id, error: null }));
    try {
      await api.withdraw(id);
    } catch (err) {
      if (current(token))
        setTraining((was) => ({
          ...was,
          error: `Couldn't withdraw: ${words(err, "the host didn't answer.")}`,
        }));
      throw err;
    } finally {
      // The list is read again before the request counts as finished: a withdrawal whose answer was lost may still have happened.
      if (current(token)) {
        await loadTraining(token);
        if (current(token)) setTraining((was) => ({ ...was, busy: null }));
      }
    }
  }

  async function giveVoice(choice: { provider: string; account: string }): Promise<void> {
    const token = generation.current;
    setTraining((was) => ({ ...was, giving: choice.provider, error: null }));
    try {
      await api.giveVoice(choice.provider, choice.account);
    } catch (err) {
      if (current(token)) {
        setTraining((was) => ({
          ...was,
          error: `Couldn't confirm: ${words(err, "the host didn't answer.")}`,
        }));
        if (googleRefusal(err) === "account_mismatch") void load(token);
      }
      throw err;
    } finally {
      if (current(token)) {
        await loadTraining(token);
        if (current(token)) setTraining((was) => ({ ...was, giving: null }));
      }
    }
  }

  /* ── Disconnect ───────────────────────────────────────────────────────── */

  async function readPreview(token = generation.current) {
    try {
      const preview = await api.disconnectPreview();
      if (!current(token)) return;
      setFlow(
        (was) =>
          was && {
            ...was,
            state: "preview",
            preview: previewView(preview, Date.now()),
            error: null,
          },
      );
    } catch (err) {
      if (!current(token)) return;
      setFlow(
        (was) =>
          was && {
            ...was,
            state: "failed",
            error: words(err, "The preview couldn't be read. Nothing was changed."),
          },
      );
    }
  }

  function openDisconnect() {
    setFlow({ state: "loading", preview: null, answer: null, error: null });
    void readPreview();
  }

  async function confirmDisconnect(choice: GoogleDisconnectChoice): Promise<void> {
    const token = generation.current;
    setFlow((was) => was && { ...was, state: "running" });
    try {
      const result = await api.disconnect(choice);
      if (!current(token)) return;
      setFlow((was) => was && { ...was, state: "done", answer: answerView(result) });
      void load(token);
      void loadTraining(token);
      setApprovals((n) => n + 1);
    } catch (err) {
      if (current(token)) {
        if (
          err instanceof ApiRequestError &&
          err.status === 409 &&
          googleRefusal(err) === "stale"
        ) {
          // A chat was marked since the preview: nothing changed, and the owner reviews the new list.
          announce("A chat received Google data since the preview. Review the list again.");
          setFlow((was) => was && { ...was, state: "loading" });
          await readPreview(token);
        } else
          setFlow(
            (was) =>
              was && {
                ...was,
                state: "failed",
                error: words(err, "The disconnect couldn't run. Preview again before retrying."),
              },
          );
      }
      throw err;
    }
  }

  function closeDisconnect() {
    setFlow(null);
    void load();
  }

  /* ── Render ───────────────────────────────────────────────────────────── */

  if (!active || hidden) return null;
  if (layout === "row")
    // The row exists while loading, so Back can return focus to it at once.
    return (
      <div data-google-drill className="[&_[role=button]]:min-h-11">
        <ListRow
          variant="card"
          icon="mail"
          title="Google"
          subtitle="Gmail and Calendar"
          value={read ? rowValue(read.account) : failed ? "Couldn't load" : "Checking…"}
          chevron
          onClick={onOpen}
        />
      </div>
    );

  const now = clock;
  const account = read?.account ?? null;
  // Off in the policy (#6014): a valid policy with no `google` block, or one whose `enabled` is not true. A policy
  // file that doesn't validate is its own state: the policy in force may still turn Google on.
  const off = read ? read.policy.valid && !read.policy.enabled : false;
  // The kit's restricted state, which draws no children (`GoogleSettingsSection`).
  const restricted = Boolean(account?.revocation);
  // A local server that does nothing the policy says (#3136): the policy is only what its file says.
  const refusal = read?.refusal;
  const known = refusal && explanation(refusal);
  const voice =
    read?.voice.account && !refusal
      ? { account: read.voice.account, providers: read.voice.providers }
      : null;
  /** The confirmations and their Withdraw; `giving` adds the voice confirmation, which restricted never offers. */
  const trainingList = (giving: boolean) => (
    <LazyChunkBoundary
      label="google-training-confirmations"
      message="Couldn’t load Google training confirmations. Retry when back online."
    >
      <LazyGoogleTrainingConfirmations
        state={training.state}
        confirmations={confirmationViews(training.rows, now)}
        busy={training.busy}
        error={training.error}
        onWithdraw={withdraw}
        onRetry={() => {
          setTraining((was) => ({ ...was, state: "loading" }));
          void loadTraining();
        }}
        {...(giving ? { voice, giving: training.giving, onGiveVoice: giveVoice } : {})}
        policyAccount={read?.voice.account ?? null}
      />
    </LazyChunkBoundary>
  );
  return (
    <div className="min-w-0" data-google-settings-container>
      <p className="sr-only" role="status">
        {announcement}
      </p>
      {refusal && (
        <div className="mb-3" data-google-refusal={refusal.reason}>
          <Callout
            tone="amber"
            variant="boxed"
            icon="attention"
            text={[
              "Brain doesn't use Google here.",
              known?.reason ?? refusal.message,
              known?.remedy,
            ]
              .filter(Boolean)
              .join(" ")}
          />
        </div>
      )}
      <GoogleSettingsSection
        state={read ? "ready" : failed ? "failed" : "loading"}
        account={account && accountView(account, now)}
        enabled={!off}
        setupGuide={GOOGLE_SETUP_GUIDE_URL}
        endpoints={read ? endpointViews(read.endpoints, now) : []}
        {...(account?.state === "available" && !refusal
          ? { onCheckEndpoints: checkEndpoints }
          : {})}
        checking={checking || (read?.checking === true && !failed)}
        {...(account && (account.reason !== "token_missing" || account.revocation)
          ? { onOpenDisconnect: openDisconnect }
          : {})}
        onRetry={() => void load()}
        disconnect={
          flow ? (
            <LazyChunkBoundary
              label="google-disconnect"
              message="Couldn’t load Google disconnect controls. Nothing was disconnected — retry when back online."
              onDismiss={flow.state === "running" ? undefined : () => setFlow(null)}
            >
              <LazyGoogleDisconnectFlow
                state={flow.state}
                preview={flow.preview}
                answer={flow.answer}
                error={flow.error}
                onConfirm={confirmDisconnect}
                {...(flow.state === "running" ? {} : { onCancel: () => setFlow(null) })}
                onRetry={() => {
                  setFlow((was) => was && { ...was, state: "loading", answer: null, error: null });
                  void readPreview();
                }}
                onClose={closeDisconnect}
              />
            </LazyChunkBoundary>
          ) : restricted ? (
            // Restricted draws no children: what takes consent back stays here, and sends Google nothing.
            <>
              <GoogleApprovalsSection key={approvals} active={active} always />
              {trainingList(false)}
            </>
          ) : null
        }
      >
        {read && (
          <>
            <LazyChunkBoundary
              label="google-policy-controls"
              message="Couldn’t load Google policy controls. Retry when back online."
            >
              <LazyGooglePolicyControls
                policy={policyView(read.policy)}
                // Held, in place, while Google is off: Settings never writes the first `google` block (#6014).
                editable={read.policy.valid && !off && !refusal}
                {...(refusal
                  ? { readOnlyReason: POLICY_REFUSED_REASON }
                  : !read.policy.valid
                    ? { readOnlyReason: POLICY_INVALID_REASON }
                    : off
                      ? { readOnlyReason: POLICY_OFF_REASON }
                      : {})}
                pending={edit?.field ?? null}
                review={reviewOf(edit)}
                checkSendTo={checkSendTo}
                checkHiddenLabel={checkHiddenLabel}
                onPropose={propose}
              />
            </LazyChunkBoundary>
            <GoogleApprovalsSection key={approvals} active={active} always />
            {trainingList(true)}
          </>
        )}
      </GoogleSettingsSection>
    </div>
  );
}
