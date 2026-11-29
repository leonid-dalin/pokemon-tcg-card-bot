import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { ChannelType } from "discord.js";
import type { Card } from "../src/api/types.js";
import { CleanupWorker } from "../src/discord/cleanup-worker.js";
import { handleOpenCardMenu } from "../src/discord/commands.js";
import { missMenu } from "../src/discord/printing-buttons.js";
import { PageStore } from "../src/discord/pages.js";
import { TcgdexClient, TcgdexError } from "../src/api/tcgdex.js";
import { SettingsStore } from "../src/settings-store.js";

const card = JSON.parse(
  readFileSync(new URL("./fixtures/selection-card-swsh11-062.json", import.meta.url), "utf8"),
) as Card;

function store() {
  const result = new SettingsStore(undefined, { messageReplies: true, decklistReplies: false, cooldownSeconds: 0 });
  return result;
}

function due(db: SettingsStore, id: string, attempts = 0) {
  db.scheduleCleanup({ messageId: id, channelId: "channel", invokeMessageId: "", deleteAfter: Date.now() - 1, attempts });
}

function channel(events: string[], gate?: Promise<void>, onFetch?: () => void, deny = false) {
  return {
    type: 0 as ChannelType.GuildText,
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => !deny }),
    messages: {
      fetch: async (id: string) => {
        events.push(`fetch ${id}`);
        onFetch?.();
        await gate;
        return { delete: async () => { events.push(`DELETE ${id}`); } };
      },
    },
  };
}

function worker(db: SettingsStore, ch: ReturnType<typeof channel>) {
  return new CleanupWorker({ user: { id: "bot" }, channels: { fetch: async () => ch } } as never, db);
}

async function failedPick(w: CleanupWorker, db: SettingsStore, id: string) {
  const client = new TcgdexClient({ retries: 0 });
  client.getCard = async () => { throw new TcgdexError("controlled missing", 404); };
  const menu = missMenu([{ id: card.id, name: card.name }], 0, "member")[0]!.toJSON().components[0]!;
  await handleOpenCardMenu(
    { client, settings: db, cleanup: w, pages: new PageStore(), attribution: "TCGdex", energyEmoji: {} } as never,
    {
      customId: menu.custom_id, values: [menu.options![0]!.value], user: { id: "member" },
      guildId: "guild", channelId: "channel", message: { id },
      deferUpdate: async () => {}, editReply: async () => {}, followUp: async () => {}, reply: async () => {},
    } as never,
  );
}

function state(w: CleanupWorker, db: SettingsStore, ids: string[]) {
  return {
    active: ids.filter((id) => (w as never as { active: Map<string, number> }).active.has(id)),
    cancelled: ids.filter((id) => (w as never as { cancelled: Set<string> }).cancelled.has(id)),
    jobs: db.dueCleanup(Date.now() + 120_000).map((job) => job.messageId),
  };
}

describe("cleanup failed-pick and batch-abort bookkeeping", () => {
  it("keeps a failed pick's replacement when the captured drain finishes", async () => {
    const events: string[] = [];
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const id = "failed-pick-replacement";
    const db = store();
    due(db, id);
    const w = worker(db, channel(events, gate, () => entered()));
    const draining = w.drain();
    await ready;
    await failedPick(w, db, id);
    expect(db.dueCleanup(Date.now() + 120_000).map((job) => job.messageId)).toContain(id);
    release();
    await draining;
    expect(db.dueCleanup(Date.now() + 120_000).map((job) => job.messageId)).toContain(id);
    expect(state(w, db, [id]).active).toEqual([]);
    expect(w.cancellationSize()).toBe(0);
    expect(events).not.toContain(`DELETE ${id}`);
    w.stop();
    db.close();
  });

  it("releases every captured reference when a completion fault aborts the batch", async () => {
    const ids = ["abort-first", "abort-second", "abort-third"];
    const db = store();
    for (const id of ids) due(db, id);
    const real = db.completeCleanup.bind(db);
    let fault = true;
    db.completeCleanup = (id: string) => {
      if (fault && id === ids[0]) throw new Error("injected completion fault");
      return real(id);
    };
    const w = worker(db, channel([]));
    await expect(w.drain()).rejects.toThrow("injected completion fault");
    expect(state(w, db, ids).active).toEqual([]);
    expect(w.cancellationSize()).toBe(0);
    fault = false;
    await w.drain();
    expect(state(w, db, ids).active).toEqual([]);
    expect(w.cancellationSize()).toBe(0);
    w.stop();
    db.close();
  });

  it("releases every captured reference when a defer fault aborts the batch", async () => {
    const ids = ["defer-first", "defer-second"];
    const db = store();
    for (const id of ids) due(db, id);
    const real = db.deferCleanup.bind(db);
    let fault = true;
    db.deferCleanup = (id: string, at: number) => {
      if (fault && id === ids[0]) throw new Error("injected defer fault");
      return real(id, at);
    };
    const w = worker(db, channel([], undefined, undefined, true));
    await expect(w.drain()).rejects.toThrow("injected defer fault");
    expect(state(w, db, ids).active).toEqual([]);
    expect(w.cancellationSize()).toBe(0);
    fault = false;
    await w.drain();
    expect(state(w, db, ids).active).toEqual([]);
    w.stop();
    db.close();
  });

  it("retires a generation when the queue evicts its job", () => {
    const db = store();
    const w = worker(db, channel([]));
    const cap = 5000;
    for (let index = 0; index < cap + 1; index += 1) {
      w.schedule({ botMessageId: `evict-${index}`, channelId: "channel" }, 60_000);
    }
    const generations = (w as never as { generations: Map<string, number> }).generations;
    expect(db.cleanupSize()).toBe(cap);
    expect(generations.has("evict-0")).toBe(false);
    expect(generations.has(`evict-${cap}`)).toBe(true);
    w.stop();
    db.close();
  });

  it("retires a generation once no job or captured drain can use it", async () => {
    const events: string[] = [];
    const db = store();
    const w = worker(db, channel(events));
    for (let index = 0; index < 50; index += 1) w.schedule({ botMessageId: `retire-${index}`, channelId: "channel" }, 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await w.drain();
    const generations = (w as never as { generations: Map<string, number> }).generations;
    expect(generations.size).toBe(0);
    expect(w.cancellationSize()).toBe(0);
    expect(db.cleanupSize()).toBe(0);
    w.stop();
    db.close();
  });

  it("keeps a generation while a deferred job stays queued", async () => {
    const db = store();
    const w = worker(db, channel([], undefined, undefined, true));
    w.schedule({ botMessageId: "deferred-generation", channelId: "channel" }, 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await w.drain();
    const generations = (w as never as { generations: Map<string, number> }).generations;
    expect(generations.has("deferred-generation")).toBe(true);
    expect(db.cleanupSize()).toBe(1);
    w.stop();
    db.close();
  });

  it("keeps the cancellation mark until the last overlapping drain releases", async () => {
    const events: string[] = [];
    const id = "overlap-cancel";
    const db = store();
    due(db, id);
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    let entered!: () => void;
    const bothEntered = new Promise<void>((resolve) => { entered = resolve; });
    let fetches = 0;
    const ch = {
      type: 0 as ChannelType.GuildText, isTextBased: () => true, permissionsFor: () => ({ has: () => true }),
      messages: { fetch: async () => {
        fetches += 1;
        if (fetches === 2) entered();
        await (fetches === 1 ? firstGate : secondGate);
        return { delete: async () => { events.push(`DELETE ${id}`); } };
      } },
    };
    const w = worker(db, ch);
    const first = w.drain();
    const second = w.drain();
    await bothEntered;
    w.cancel(id);
    expect(w.cancellationSize()).toBe(1);
    releaseFirst();
    await first;
    expect(w.cancellationSize()).toBe(1);
    releaseSecond();
    await second;
    expect(w.cancellationSize()).toBe(0);
    expect(events).not.toContain(`DELETE ${id}`);
    w.stop();
    db.close();
  });

  it("uses the captured generation when a later job is cancelled and rescheduled mid-batch", async () => {
    const events: string[] = [];
    const first = "batch-first";
    const later = "batch-later";
    const db = store();
    due(db, first);
    due(db, later);
    let entered!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let seenFirst = false;
    const ch = {
      type: 0 as ChannelType.GuildText, isTextBased: () => true, permissionsFor: () => ({ has: () => true }),
      messages: { fetch: async (id: string) => {
        events.push(`fetch ${id}`);
        if (id === first) { if (!seenFirst) { seenFirst = true; entered(); } await gate; }
        return { delete: async () => { events.push(`DELETE ${id}`); } };
      } },
    };
    const w = worker(db, ch);
    const draining = w.drain();
    await ready;
    await failedPick(w, db, later);
    release();
    await draining;
    expect(events).not.toContain(`DELETE ${later}`);
    expect(db.dueCleanup(Date.now() + 120_000).map((job) => job.messageId)).toContain(later);
    w.stop();
    db.close();
  });

  it("preserves a later cancellation while an earlier fetch is pending", async () => {
    const events: string[] = [];
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = "pending-first";
    const later = "cancelled-later";
    const db = store();
    due(db, first);
    due(db, later);
    const w = worker(db, channel(events, gate, () => entered()));
    const draining = w.drain();
    await ready;
    w.cancel(later);
    expect(state(w, db, [first, later]).cancelled).toEqual([later]);
    release();
    await draining;
    expect(events).not.toContain(`DELETE ${later}`);
    expect(w.cancellationSize()).toBe(0);
    w.stop();
    db.close();
  });
});
