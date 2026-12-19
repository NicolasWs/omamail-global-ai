// The dock's own state: whether it is open, what it is about (one message,
// a selection, or a draft), which conversation it shows and the owner's
// unsent text. Port of the state half of AgentPrompt.qml and the dock
// wiring in App.qml. Rust owns the jobs; this owns what the dock looks at.
import { batch, computed, signal } from "nsh";
import {
  PendingQueue, canUseDraftChat, chatEntries, conversationWithProposals, draftAnswer, isActive, pluralizeMessages,
  type AgentJob, type ChatRow, type DraftFields, type Proposal,
} from "../../mail/agent";
import { host } from "./host";
import { app } from "../../app/store";
import {
  agentAvailable, answerAgent, askAgent, askAgentCalendar, askAgentDraft, askAgentMany, askAgentMailbox,
  cancelContext, contextBusy, contextError, diagnose, mailboxSearchBusy, runner,
} from "./service";
import { aiSettings } from "./settings";
import { ownedIds } from "../../mail/unified";
import { toast } from "../../ui";

export type DockTarget =
  | { kind: "mail"; accountId: string; ids: string[]; subject: string; syntheticScope?: "contacts" }
  | { kind: "mailbox"; accountId: string; mailbox: string; query: string; subject: string }
  | { kind: "calendar"; accountId: string; account: string; key: string; subject: string; threadContext: string }
  | { kind: "draft"; accountId: string; draftKey: string; subject: string };

function syntheticTarget(target: DockTarget | null): boolean {
  return target?.kind === "calendar" || (target?.kind === "mail" && target.syntheticScope === "contacts");
}

const openSignal = signal(false);
const targetSignal = signal<DockTarget | null>(null);
const historyMode = signal(false);
const viewedJobId = signal("");
const viewedConversationId = signal("");
const ignoredJobId = signal("");
const input = signal("");
const includeContactsSignal = signal(false);
const localError = signal("");
const submitted = signal({ prompt: "", input: "", jobId: "", scope: "" });
const sentProposals = signal<Record<string, true>>({});
/** Owner edits to a proposal's recipients and quoted history, by proposal id. */
const proposalEdits = signal<Record<string, { to?: string; cc?: string; includeHistory?: boolean }>>({});
/** Asks the dock's input to take the focus (the counter changes). */
const focusTick = signal(0);
let returnFocus: (() => void) | null = null;

function draftFields(): DraftFields | null {
  const target = targetSignal();
  if (!target || target.kind !== "draft") return null;
  const fields = host().composer.fields();
  return fields && String(fields.draftKey) === target.draftKey && String(fields.accountId) === target.accountId ? fields : null;
}

const scope = computed(() => {
  const target = targetSignal();
  if (!target) return "";
  if (target.kind === "draft") return JSON.stringify(["draft", target.accountId, target.draftKey]);
  if (target.kind === "mailbox") return JSON.stringify(["mailbox", target.accountId, target.mailbox, target.query]);
  if (target.kind === "calendar") return JSON.stringify(["calendar", target.accountId, target.key]);
  const mailScope: Array<string | string[]> = ["mail", target.accountId, target.ids.slice().sort()];
  if (target.syntheticScope) mailScope.push(target.syntheticScope);
  return JSON.stringify(mailScope);
});

const defaultJob = computed<AgentJob | null>(() => {
  const target = targetSignal();
  if (!target || !agentAvailable()) return null;
  if (target.kind === "draft") {
    const drafts = runner.draftJobs(target.accountId, target.draftKey);
    if (drafts.length > 0) return drafts[0];
    const fields = draftFields();
    const reply = fields && fields.replyMessageId ? runner.jobFor(String(fields.replyMessageId), target.accountId) : null;
    return fields && canUseDraftChat(reply, fields) ? reply : null;
  }
  if (target.kind === "mailbox") return null;
  if (target.kind === "calendar") return runner.jobFor(target.key, target.accountId);
  if (target.ids.length > 1) return runner.selectionJob(target.ids, target.accountId);
  return target.ids[0] ? runner.jobFor(target.ids[0], target.accountId) : null;
});

const historyJobs = computed<AgentJob[]>(() => {
  const target = targetSignal();
  if (!target) return [];
  if (target.kind === "draft") return runner.historyFor(target.accountId, [], target.draftKey);
  if (target.kind === "mailbox") return [];
  if (target.kind === "calendar") return runner.historyFor(target.accountId, [target.key], "");
  return runner.historyFor(target.accountId, target.ids, "");
});

const job = computed<AgentJob | null>(() => {
  const viewed = viewedJobId();
  if (viewed !== "") {
    const conversation = viewedConversationId();
    const found = historyJobs().find((j) => String(j.id) === viewed || (conversation !== "" && String(j.conversationId || j.id) === conversation));
    if (found) return found;
  }
  const fallback = defaultJob();
  return fallback && runner.canContinueSelection(fallback) && String(fallback.id) !== ignoredJobId() ? fallback : null;
});

const shown = computed(() => {
  const current = job();
  return !!current && runner.shownId() === String(current.id);
});

const proposals = computed<Proposal[]>(() => (shown() && runner.apiVersion() >= 6 ? runner.shownProposals() : []));

const conversation = computed<ChatRow[]>((): ChatRow[] => {
  if (!shown()) return [];
  const rows = chatEntries(runner.shownTranscript());
  const output = runner.shownOutput();
  return rows.length ? rows : output ? [{ role: "assistant", text: output }] : [];
});

const rows = computed<ChatRow[]>(() => conversationWithProposals(conversation(), proposals()));

const errorText = computed(() => localError() || contextError() || runner.lastError());

export const pending = new PendingQueue({
  jobs: () => runner.jobs(),
  starting: () => runner.starting() || contextBusy() || mailboxSearchBusy(),
  error: () => contextError() || runner.lastError(),
  answer: (jobId, text, fields) => answerAgent(jobId, text, fields, syntheticTarget(targetSignal())),
  draftFields: () => draftFields(),
});

const working = computed(() => {
  const s = submitted();
  pending.version();
  return isActive(job()) || runner.starting() || contextBusy() || mailboxSearchBusy()
    || (s.scope === scope() && s.prompt !== "" && errorText() === "")
    || (pending.visibleHere && pending.dispatching);
});

/** Cancels an in-flight ask and hand its text back instead of leaving the
 * dock permanently "working" with no job and no error. */
function cancelAsk() {
  if (!cancelContext()) return;
  const s = submitted();
  if (s.prompt !== "" && s.scope === scope() && input() === "") input.set(s.input);
  submitted.set({ prompt: "", input: "", jobId: "", scope: "" });
}

function watchJob() {
  const current = job();
  if (!openSignal() || !current) return;
  const s = submitted();
  if (s.prompt !== "" && s.scope === scope() && String(current.id) !== s.jobId) {
    if (input() === s.prompt) input.set("");
    submitted.set({ prompt: "", input: "", jobId: "", scope: "" });
  }
  if (runner.shownId() !== String(current.id)) runner.show(String(current.id));
  if (current.resultReady || !isActive(current)) runner.acknowledge(String(current.id));
}

function resetConversationView() {
  viewedJobId.set("");
  viewedConversationId.set("");
  ignoredJobId.set("");
  historyMode.set(false);
}

export const assistant = {
  open: () => openSignal(),
  target: () => targetSignal(),
  historyMode: () => historyMode(),
  job: () => job(),
  historyJobs: () => historyJobs(),
  rows: () => rows(),
  proposals: () => proposals(),
  input: () => input(),
  setInput(value: string) {
    input.set(value);
  },
  includeContacts: () => includeContactsSignal(),
  setIncludeContacts(value: boolean) {
    includeContactsSignal.set(value === true);
  },
  errorText: () => errorText(),
  working: () => working(),
  focusTick: () => focusTick(),
  sentProposals: () => sentProposals(),
  proposalEdits: () => proposalEdits(),
  available: () => agentAvailable(),
  /** The chat can take a follow-up (it belongs to the current AI selection). */
  canContinue: computed(() => {
    const current = job();
    return !!current && !!current.canContinue && runner.canContinueSelection(current);
  }),
  /** A draft chat whose answer can go straight into the editor (old backends). */
  draftAnswer: computed(() => {
    const target = targetSignal();
    return target && target.kind === "draft" ? draftAnswer(job(), runner.shownOutput(), conversation()) : "";
  }),
  title: computed(() => {
    const target = targetSignal();
    if (historyMode()) return "AI · History";
    if (!target) return "AI";
    return "AI · " + (target.subject || (target.kind === "draft" ? "Draft" : "Message"));
  }),
  draftFields,

  /** Opens the dock about one message. `id` may be a unified id. */
  openFor(id: string, subject: string, accountId: string, restore?: () => void) {
    const owned = ownedIds([String(id || "")], accountId);
    if (!owned) return;
    const target: DockTarget = { kind: "mail", accountId: owned.accountId, ids: owned.ids, subject: String(subject || "") };
    const before = targetSignal();
    const changed = !before || before.kind !== "mail" || before.accountId !== target.accountId
      || before.ids.join("\n") !== target.ids.join("\n") || before.syntheticScope !== target.syntheticScope;
    // Re-pressing Alt+G on the same message must not cancel its own pending
    // context read; only a real target change invalidates the old ask.
    if (changed) cancelAsk();
    batch(() => {
      if (changed) {
        input.set("");
        resetConversationView();
        pending.clear();
      }
      targetSignal.set(target);
    });
    assistant.show(restore);
  },
  /** Opens the dock about several messages from one mailbox. Ids may be
   * unified ids; a selection spanning mailboxes is refused. */
  openForSelection(ids: string[], accountId: string, restore?: () => void) {
    const owned = ownedIds(ids, accountId);
    if (!owned) {
      toast({ title: "Select messages from one mailbox at a time", kind: "error" });
      return;
    }
    cancelAsk();
    batch(() => {
      resetConversationView();
      input.set("");
      pending.clear();
      targetSignal.set({ kind: "mail", accountId: owned.accountId, ids: owned.ids, subject: pluralizeMessages(owned.ids.length) });
    });
    assistant.show(restore);
  },
  /** Opens a chat that will search one standard mailbox on the first ask. */
  openForMailbox(accountId: string, mailbox: string, query: string, restore?: () => void) {
    if (!accountId) {
      toast({ title: "Choose one account before asking AI to search mail", kind: "error" });
      return;
    }
    const clean = String(query || "").trim();
    if (clean.length > 512) {
      toast({ title: "Search text is too long for AI. Use 512 characters or fewer.", kind: "error" });
      return;
    }
    cancelAsk();
    batch(() => {
      resetConversationView();
      input.set("");
      includeContactsSignal.set(false);
      pending.clear();
      targetSignal.set({
        kind: "mailbox", accountId, mailbox: String(mailbox || "inbox"), query: clean,
        subject: clean ? `Search · ${clean}` : `Mailbox · ${String(mailbox || "inbox")}`,
      });
    });
    assistant.show(restore);
  },
  /** Opens a read-only chat over the calendar's loaded visible range. */
  openForCalendar(restore?: () => void) {
    const context = host().calendarContext();
    if (!context || !host().hasAccount(context.accountId)) {
      toast({ title: "Calendar AI needs one account, a loaded range and account-owned events; unified view is not shared", kind: "error" });
      return;
    }
    cancelAsk();
    batch(() => {
      resetConversationView();
      input.set("");
      pending.clear();
      targetSignal.set({ kind: "calendar", ...context });
    });
    assistant.show(restore);
  },
  /** Opens the dock about the draft open in the editor. */
  openForDraft(restore?: () => void) {
    const fields = host().composer.fields();
    if (!fields || !fields.draftKey) return;
    const before = targetSignal();
    const accountId = String(fields.accountId);
    const changed = !before || before.kind !== "draft" || before.draftKey !== fields.draftKey || before.accountId !== accountId;
    if (changed) cancelAsk();
    batch(() => {
      if (changed) {
        resetConversationView();
        input.set("");
      }
      targetSignal.set({ kind: "draft", accountId, draftKey: String(fields.draftKey), subject: String(fields.subject || "") });
    });
    assistant.show(restore);
  },
  show(restore?: () => void) {
    if (!openSignal()) returnFocus = restore ?? null;
    batch(() => {
      localError.set("");
      openSignal.set(true);
      focusTick.update((n) => n + 1);
    });
    watchJob();
  },
  /** Closes the dock and gives the focus back to where it came from. */
  close() {
    if (!openSignal()) return;
    openSignal.set(false);
    cancelAsk();
    const restore = returnFocus;
    returnFocus = null;
    if (restore) setTimeout(restore, 0);
  },
  toggle(restore?: () => void) {
    if (openSignal()) assistant.close();
    else if (targetSignal()) assistant.show(restore);
  },
  watchJob,

  showHistory() {
    historyMode.set(true);
  },
  leaveHistory() {
    historyMode.set(false);
    focusTick.update((n) => n + 1);
  },
  selectHistory(id: string) {
    const found = historyJobs().find((j) => String(j.id) === String(id));
    batch(() => {
      viewedJobId.set(String(id));
      viewedConversationId.set(found ? String(found.conversationId || found.id) : "");
      ignoredJobId.set("");
      historyMode.set(false);
      focusTick.update((n) => n + 1);
    });
    watchJob();
  },
  newChat(preserveInput = false) {
    if (working() || pending.busy) return;
    const fallback = defaultJob();
    batch(() => {
      ignoredJobId.set(fallback ? String(fallback.id) : "");
      viewedJobId.set("");
      viewedConversationId.set("");
      historyMode.set(false);
      submitted.set({ prompt: "", input: "", jobId: "", scope: "" });
      if (!preserveInput) input.set("");
      localError.set("");
      contextError.set("");
      runner.lastError.set("");
      focusTick.update((n) => n + 1);
    });
  },
  /** Escape over a running request; false when nothing ran. */
  interrupt(): boolean {
    if (mailboxSearchBusy() || contextBusy()) {
      cancelAsk();
      return true;
    }
    const current = job();
    if (!isActive(current)) return false;
    pending.pause();
    runner.cancelById(String(current!.id));
    return true;
  },

  /** Runs a slash command; false when the input is not one. */
  command(text: string): boolean {
    const command = text.trim();
    if (command === "/history") {
      input.set("");
      assistant.showHistory();
      return true;
    }
    if (command === "/diagnose") {
      input.set("");
      void diagnose().then((text) => app.setNotice(text));
      return true;
    }
    if (command === "/clear") {
      if (working() || pending.busy) {
        localError.set(working() ? "Stop the current request before starting a new chat." : "Remove queued messages before starting a new chat.");
        return true;
      }
      assistant.newChat();
      return true;
    }
    return false;
  },

  /** Sends the input: a new ask, a follow-up, or a queued message. */
  async submit(): Promise<boolean> {
    const text = input();
    if (assistant.command(text)) return true;
    const prompt = text.trim();
    const target = targetSignal();
    if (prompt === "" || !target) return false;
    if (!agentAvailable()) {
      localError.set(runner.available() ? runner.availabilityError() : "AI is not available in this build.");
      return false;
    }
    pending.currentScope = scope();
    pending.currentJob = job();
    if (working() || pending.busy) {
      const s = submitted();
      if (!job() && s.scope !== scope() && !pending.busy) {
        localError.set("AI is starting another request. Try again shortly.");
        return false;
      }
      const queued = pending.add(prompt, s.scope === scope() && s.prompt !== "");
      if (queued) {
        const current = job();
        batch(() => {
          input.set("");
          localError.set("");
          if (current) {
            viewedJobId.set(String(current.id));
            viewedConversationId.set(String(current.conversationId || current.id));
          }
        });
      } else localError.set(pending.error);
      return queued;
    }
    localError.set("");
    const current = job();
    if (current && !assistant.canContinue()) {
      localError.set("Start a new chat to ask again.");
      return false;
    }
    const fields = target.kind === "draft" ? draftFields() : null;
    if (target.kind === "draft" && !fields) {
      localError.set("Open the draft to ask about it.");
      return false;
    }
    let accepted = false;
    if (current) {
      accepted = answerAgent(String(current.id), prompt, fields, syntheticTarget(target));
    } else if (fields) {
      accepted = askAgentDraft(fields, prompt);
    } else if (target.kind === "mailbox") {
      const searchScope = scope();
      const found = await askAgentMailbox(target.accountId, target.mailbox, target.query, prompt, includeContactsSignal());
      // Closing or changing the chat while mail.list/contacts.suggest was in
      // flight cancels the service serial; never let a stale answer retarget
      // the dock or clear a newer draft of the owner's input.
      if (!openSignal() || targetSignal() !== target || scope() !== searchScope) return false;
      if (found) {
        accepted = true;
        // The search now has stable scope ids, so follow-ups and History
        // use the same conversation as any other multi-message chat.
        targetSignal.set({ kind: "mail", accountId: found.accountId, ids: found.ids, subject: found.subject || target.subject, syntheticScope: found.syntheticScope });
        pending.currentScope = scope();
      }
    } else if (target.kind === "calendar") {
      accepted = askAgentCalendar(target, prompt);
    } else if (target.kind === "mail" && target.ids.length > 1) {
      accepted = askAgentMany(target.ids, prompt, target.accountId);
    } else if (target.kind === "mail") {
      accepted = await askAgent(target.ids[0], prompt, target.accountId);
    }
    if (!accepted) {
      if (!errorText()) localError.set("AI could not start. Check the message and try again.");
      return false;
    }
    batch(() => {
      submitted.set({ prompt, input: text, jobId: current ? String(current.id) : "", scope: scope() });
      input.set("");
    });
    return true;
  },

  /** Takes a pending message back into the input (only into an empty one). */
  editPending(index: number) {
    if (input() !== "") return;
    const text = pending.remove(index);
    if (text !== "") {
      input.set(text);
      focusTick.update((n) => n + 1);
    }
  },
  removePending(index: number) {
    pending.remove(index);
  },

  editProposal(id: string, field: "to" | "cc" | "includeHistory", value: string | boolean) {
    proposalEdits.update((all) => ({ ...all, [id]: { ...(all[id] || {}), [field]: value } }));
  },
  markSent(id: string) {
    sentProposals.update((all) => ({ ...all, [id]: true }));
  },
  setLocalError(text: string) {
    localError.set(text);
  },

  /** The dock's tick: advances the pending queue and watches the job. */
  tick() {
    pending.currentScope = scope();
    pending.currentJob = job();
    pending.advance();
    // A failed start hands the typed text back, as the Qt dock did.
    const s = submitted();
    if (errorText() !== "" && s.prompt !== "" && s.scope === scope() && !isActive(job()) && !runner.starting() && !contextBusy()) {
      if (input() === "") input.set(s.input);
      submitted.set({ prompt: "", input: "", jobId: "", scope: "" });
    }
  },

  /** A new AI selection starts fresh chats: forget the queued messages. */
  selectionChanged() {
    cancelAsk();
    pending.clear();
    batch(() => {
      submitted.set({ prompt: "", input: "", jobId: "", scope: "" });
      resetConversationView();
      localError.set("");
    });
  },
};

export { aiSettings };
