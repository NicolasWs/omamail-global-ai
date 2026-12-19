import { batch } from "nsh";
import { expect, test } from "nsh/test";
import { app } from "../../app/store";
import { usePreviewBackend } from "../../backend/client";
import { registerAssistantHost, type CalendarContext } from "./host";
import {
  agentCapable, answerAgent, askAgentCalendar, askAgentMailbox, cancelContext,
  contextBusy, contextError, mailboxSearchBusy, runner,
} from "./service";
import { assistant } from "./store";
import { calendarAssistantContext, calendarSourceOwnedBy, controller } from "../calendar/service";
import { calendarSettings } from "../calendar/settings";

const A = "imap:ada@example.com";
const JOB = "0123456789abcdef0123456789abcdef";
type Call = { method: string; params: any };

function ready(calls: Call[]) {
  runner.useCaller(async (method, params) => {
    calls.push({ method, params });
    if (method === "agent.jobStart") return { id: JOB };
    if (method === "agent.jobsList") return { jobs: [], hasMore: false };
    if (method === "agent.jobsProjection") return {};
    throw new Error("unexpected runner method: " + method);
  });
  batch(() => {
    runner.ready.set(true);
    runner.apiVersion.set(11);
    runner.providerAvailable.set(true);
    runner.resolvedProvider.set("opencode");
    runner.selectedAgent.set("OpenCode");
    runner.selectedModel.set("");
    runner.selectionResetAt.set(0);
    runner.accountId.set(A);
    runner.starting.set(false);
    runner.jobs.set([]);
    runner.byMessage.set({});
    runner.byAccount.set({});
    runner.scopesByAccount.set({});
    runner.activeIds.set([]);
    runner.lastError.set("");
    agentCapable.set(true);
    mailboxSearchBusy.set(false);
    contextBusy.set(false);
    contextError.set("");
  });
}

function payload(call: Call | undefined): any {
  const value = call?.params?.payload;
  return typeof value === "string" ? JSON.parse(value) : value;
}

async function waitUntil(condition: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(message);
}

async function waitForStart(calls: Call[], count = 1): Promise<void> {
  await waitUntil(
    () => !runner.starting() && calls.filter((call) => call.method === "agent.jobStart").length >= count,
    "AI jobStart was not confirmed",
  );
}

function continuableJob(messageId: string) {
  runner.jobs.set([{
    id: JOB,
    accountId: A,
    messageId,
    canContinue: true,
    provider: "opencode",
    model: "",
    state: "done",
    createdOrder: Number.MAX_SAFE_INTEGER,
  }]);
}

test("mailbox AI searches one account, states the result boundary, and converts the current dock target", async () => {
  const calls: Call[] = [];
  let rows: any[] = [{ id: "m1", subject: "Invoice one" }, { id: "m2", subject: "Invoice two" }];
  usePreviewBackend((method, params) => {
    calls.push({ method, params });
    if (method === "mail.list") {
      return { accountId: A, mailbox: params.mailbox, messages: rows, nextPageToken: rows.length ? "more" : "", estimate: 7 };
    }
    if (method === "agent.context") {
      return { payload: {
        accountId: A, account: "ada@example.com", messageId: "",
        messages: params.ids.map((id: string) => ({ messageId: id, message: "Body for " + id })),
        folder: params.folder, subject: "2 messages", prompt: params.prompt, message: "",
      } };
    }
    throw new Error("unexpected backend method: " + method);
  });
  ready(calls);
  const restore = registerAssistantHost({ hasAccount: (id) => id === A, accountEmail: () => "ada@example.com" });
  try {
    assistant.openForMailbox(A, "inbox", "invoice");
    assistant.setInput("Find the latest invoice");
    expect(await assistant.submit()).toBe(true);
    expect(assistant.target()).toMatchObject({ kind: "mail", accountId: A, ids: ["m1", "m2"] });
    expect(assistant.input()).toBe("");
    await waitForStart(calls);
    const list = calls.find((call) => call.method === "mail.list")!;
    expect(list.params).toEqual({ account: A, mailbox: "inbox", query: "invoice", limit: 20 });
    const context = calls.find((call) => call.method === "agent.context")!;
    expect(context.params.accountId).toBe(A);
    expect(context.params.ids).toEqual(["m1", "m2"]);
    expect(context.params.folder).toBe("inbox");
    const started = payload(calls.find((call) => call.method === "agent.jobStart"));
    expect(started.accountId).toBe(A);
    expect(started.threadContext).toContain("Supplied 2 of approximately 7 matching messages, with more results not supplied");
    expect(started.threadContext).toContain("do not claim to have searched the whole mailbox");
    expect(calls.some((call) => call.method === "contacts.suggest")).toBe(false);

    // Empty and overlong searches are honest refusals, not empty conversations.
    rows = [];
    const before = calls.length;
    expect(await askAgentMailbox(A, "inbox", "invoice", "Find it")).toBe(null);
    expect(calls.slice(before).map((call) => call.method)).toEqual(["mail.list"]);
    expect(contextError()).toBe("No messages matched that search.");
    const beforeLong = calls.length;
    expect(await askAgentMailbox(A, "inbox", "x".repeat(513), "Find it")).toBe(null);
    expect(calls.length).toBe(beforeLong);
    expect(contextError()).toContain("512");
  } finally {
    assistant.close();
    cancelContext();
    restore();
    runner.ready.set(false);
  }
});

test("mailbox search is single-flight and a stale completion cannot retarget the dock", async () => {
  const calls: Call[] = [];
  let release!: (value: any) => void;
  const gate = new Promise((resolve) => { release = resolve; });
  let lists = 0;
  usePreviewBackend((method, params) => {
    calls.push({ method, params });
    if (method === "mail.list") {
      lists++;
      return gate;
    }
    throw new Error("unexpected backend method: " + method);
  });
  ready(calls);
  const restore = registerAssistantHost({ hasAccount: (id) => id === A, accountEmail: () => "ada@example.com" });
  try {
    assistant.openForMailbox(A, "inbox", "invoice");
    assistant.setInput("Find invoice");
    const first = assistant.submit();
    await waitUntil(() => lists === 1, "mail.list was not called");
    expect(mailboxSearchBusy()).toBe(true);
    expect(assistant.working()).toBe(true);
    expect(await assistant.submit()).toBe(false);
    expect(lists).toBe(1);

    // Opening another target cancels the old serial. Its later response must
    // neither start a job nor replace the new target or its input.
    assistant.openForMailbox(A, "sent", "other");
    expect(mailboxSearchBusy()).toBe(false);
    release({ accountId: A, mailbox: "inbox", messages: [{ id: "stale" }], nextPageToken: "", estimate: 1 });
    expect(await first).toBe(false);
    expect(assistant.target()).toMatchObject({ kind: "mailbox", mailbox: "sent", query: "other" });
    expect(assistant.input()).toBe("");
    expect(calls.some((call) => call.method === "agent.context" || call.method === "agent.jobStart")).toBe(false);
  } finally {
    release({ messages: [] });
    assistant.close();
    cancelContext();
    restore();
    runner.ready.set(false);
  }
});

test("same-message reopen preserves a context read and Stop restores the text without a late job", async () => {
  const calls: Call[] = [];
  let release!: (value: any) => void;
  let contextReturned = false;
  const gate = new Promise((resolve) => { release = resolve; });
  usePreviewBackend((method, params) => {
    calls.push({ method, params });
    if (method === "agent.context") {
      return gate.then((value) => {
        contextReturned = true;
        return value;
      });
    }
    if (method === "agent.contextCancel") return {};
    throw new Error("unexpected backend method: " + method);
  });
  ready(calls);
  const restore = registerAssistantHost({
    hasAccount: (id) => id === A,
    accountEmail: () => "ada@example.com",
    mailboxKey: () => "inbox",
    summary: (_accountId, id) => ({ id }),
    bodyText: () => "",
    replyEnvelope: async () => null,
  });
  try {
    assistant.openFor("m1", "Subject", A);
    assistant.setInput("Summarize");
    const asking = assistant.submit();
    await waitUntil(() => contextBusy() && calls.some((call) => call.method === "agent.context"), "agent.context was not called");
    expect(await asking).toBe(true);
    expect(assistant.input()).toBe("");
    expect(assistant.working()).toBe(true);

    // Same-target Alt+G/reader reopen is not a target change and must not
    // cancel the owner's pending ask.
    assistant.openFor("m1", "Subject", A);
    expect(contextBusy()).toBe(true);
    expect(assistant.working()).toBe(true);

    expect(assistant.interrupt()).toBe(true);
    expect(contextBusy()).toBe(false);
    expect(assistant.input()).toBe("Summarize");
    expect(assistant.working()).toBe(false);
    assistant.newChat();
    expect(assistant.working()).toBe(false);

    release({ payload: { accountId: A, messageId: "m1", message: "late", prompt: "Summarize" } });
    await waitUntil(() => contextReturned, "the cancelled context response did not arrive");
    expect(calls.some((call) => call.method === "agent.jobStart")).toBe(false);
  } finally {
    release({ payload: null });
    assistant.close();
    cancelContext();
    contextBusy.set(false);
    restore();
    runner.ready.set(false);
  }
});

test("Calendar AI uses the existing payload, refuses oversize, and continues without a mail-context read", async () => {
  const calls: Call[] = [];
  usePreviewBackend((method) => { throw new Error("unexpected backend method: " + method); });
  ready(calls);
  const restore = registerAssistantHost({ hasAccount: (id) => id === A });
  const target: CalendarContext = {
    accountId: A,
    account: "ada@example.com",
    key: "calendar-ai:" + A + ":1:2",
    subject: "Calendar · visible range",
    threadContext: "Read-only calendar snapshot\n{\"events\":[]}",
  };
  try {
    expect(askAgentCalendar(target, "Summarize these meetings")).toBe(true);
    await waitForStart(calls);
    const started = payload(calls.find((call) => call.method === "agent.jobStart"));
    expect(started).toEqual({
      messageId: target.key,
      accountId: A,
      account: "ada@example.com",
      folder: "calendar",
      subject: target.subject,
      prompt: "Summarize these meetings",
      message: "",
      threadContext: target.threadContext,
    });
    expect(started.calendar).toBe(undefined);

    const before = calls.length;
    expect(askAgentCalendar({ ...target, threadContext: "x".repeat(200001) }, "Summarize")).toBe(false);
    expect(calls.length).toBe(before);
    expect(contextError()).toContain("snapshot is not valid");

    continuableJob(target.key);
    const beforeFollowUp = calls.length;
    expect(answerAgent(JOB, "What about tomorrow?", null, true)).toBe(true);
    await waitForStart(calls, 2);
    const followUpCalls = calls.slice(beforeFollowUp);
    expect(followUpCalls.some((call) => call.method === "agent.context")).toBe(false);
    expect(payload(followUpCalls.find((call) => call.method === "agent.jobStart"))).toEqual({
      parent: JOB,
      prompt: "What about tomorrow?",
    });
  } finally {
    cancelContext();
    restore();
    runner.ready.set(false);
  }
});

test("opt-in local contact search is bounded and its synthetic follow-up needs no mail context", async () => {
  const calls: Call[] = [];
  usePreviewBackend((method, params) => {
    calls.push({ method, params });
    if (method === "mail.list") return { accountId: A, mailbox: params.mailbox, messages: [], nextPageToken: "", estimate: 0 };
    if (method === "contacts.suggest") {
      return [
        ...Array.from({ length: 25 }, (_, index) => ({
          name: `Person ${String(index).padStart(2, "0")}`,
          email: `person${index}@example.com`,
        })),
        { name: "Grace Hopper", email: "grace@example.com" },
      ];
    }
    throw new Error("unexpected backend method: " + method);
  });
  ready(calls);
  const restore = registerAssistantHost({ hasAccount: (id) => id === A, accountEmail: () => "ada@example.com" });
  try {
    const found = await askAgentMailbox(A, "inbox", "person", "Find this contact", true);
    expect(found?.accountId).toBe(A);
    expect(found?.ids.length).toBe(1);
    expect(found?.ids[0].startsWith("contacts-ai:")).toBe(true);
    expect(found?.syntheticScope).toBe("contacts");
    await waitForStart(calls);
    expect(calls.some((call) => call.method === "agent.context")).toBe(false);
    expect(calls.slice(0, 2).map((call) => call.method)).toEqual(["mail.list", "contacts.suggest"]);
    const started = payload(calls.find((call) => call.method === "agent.jobStart"));
    expect(started.messageId).toBe(found?.ids[0]);
    expect(started.folder).toBe("contacts");
    expect(started.threadContext).toContain("Supplied 20 of 25 matching local contacts");
    expect(started.threadContext.includes("Person 24")).toBe(false);
    expect(started.threadContext.includes("Grace Hopper")).toBe(false);

    continuableJob(String(found!.ids[0]));
    const beforeFollowUp = calls.length;
    expect(answerAgent(JOB, "Which one is newest?", null, true)).toBe(true);
    await waitForStart(calls, 2);
    const followUpCalls = calls.slice(beforeFollowUp);
    expect(followUpCalls.some((call) => call.method === "agent.context")).toBe(false);
    expect(payload(followUpCalls.find((call) => call.method === "agent.jobStart"))).toEqual({
      parent: JOB,
      prompt: "Which one is newest?",
    });
  } finally {
    cancelContext();
    restore();
    runner.ready.set(false);
  }
});

test("Calendar AI excludes standalone and foreign events before jobStart and refuses unified view", async () => {
  const calls: Call[] = [];
  usePreviewBackend((method) => { throw new Error("unexpected backend method: " + method); });
  ready(calls);
  const restoreHost = registerAssistantHost({ hasAccount: (id) => id === A });
  const original = {
    events: controller.events,
    findSource: controller.findSource,
    rangeStart: controller.rangeStart,
    rangeEnd: controller.rangeEnd,
    accounts: app.accounts(),
    accountId: app.accountId(),
  };
  const moment = { ms: 1700000000000, allDay: false, tzid: "UTC", resolved: true };
  const own = { uid: "own", sourceId: "own", summary: "Owned meeting", start: moment, end: moment };
  const foreign = { uid: "foreign", sourceId: "foreign", summary: "Foreign secret", start: moment, end: moment };
  const local = { uid: "local", sourceId: "local", summary: "Local secret", start: moment, end: moment };
  (controller as any).events = () => [own, foreign, local];
  (controller as any).rangeStart = () => 1700000000000;
  (controller as any).rangeEnd = () => 1700003600000;
  (controller as any).findSource = (id: string) => (
    id === "own" ? { kind: "google", accountId: A }
      : id === "foreign" ? { kind: "google", accountId: "someone-else" }
        : { kind: "caldav", accountId: "" }
  );
  app.setAccounts([{ id: A, email: "ada@example.com" } as any]);
  app.openAccount(A);
  calendarSettings.set("unifiedCalendarView", false);
  try {
    expect(calendarSourceOwnedBy({ kind: "google", accountId: A } as any, A)).toBe(true);
    expect(calendarSourceOwnedBy({ kind: "google", accountId: "someone-else" } as any, A)).toBe(false);
    expect(calendarSourceOwnedBy({ kind: "caldav", accountId: "" } as any, A)).toBe(false);
    expect(calendarSourceOwnedBy(null, A)).toBe(false);

    const context = calendarAssistantContext();
    expect(context).not.toBe(null);
    const snapshot = JSON.parse(context!.threadContext.slice(context!.threadContext.indexOf("\n") + 1));
    expect(snapshot.totalEvents).toBe(1);
    expect(snapshot.excludedEvents).toBe(2);
    expect(snapshot.events.map((event: any) => event.summary)).toEqual(["Owned meeting"]);
    expect(context!.threadContext).toContain("2 visible events from standalone/local or other-account calendars were excluded");
    expect(context!.threadContext.includes("Foreign secret")).toBe(false);
    expect(context!.threadContext.includes("Local secret")).toBe(false);

    expect(askAgentCalendar(context!, "Summarize")).toBe(true);
    await waitForStart(calls);
    const started = payload(calls.find((call) => call.method === "agent.jobStart"));
    expect(started.threadContext.includes("Foreign secret")).toBe(false);
    expect(started.threadContext.includes("Local secret")).toBe(false);

    calendarSettings.set("unifiedCalendarView", true);
    expect(calendarAssistantContext()).toBe(null);
  } finally {
    calendarSettings.set("unifiedCalendarView", false);
    (controller as any).events = original.events;
    (controller as any).findSource = original.findSource;
    (controller as any).rangeStart = original.rangeStart;
    (controller as any).rangeEnd = original.rangeEnd;
    app.setAccounts(original.accounts);
    app.openAccount(original.accountId);
    cancelContext();
    restoreHost();
    runner.ready.set(false);
  }
});
