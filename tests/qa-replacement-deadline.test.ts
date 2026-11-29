import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { Card } from "../src/api/types.js";
import { CleanupWorker, MISS_DELETE_AFTER_MS } from "../src/discord/cleanup-worker.js";
import { handleOpenCardMenu } from "../src/discord/commands.js";
import { missMenu } from "../src/discord/printing-buttons.js";
import { PageStore } from "../src/discord/pages.js";
import { TcgdexClient, TcgdexError } from "../src/api/tcgdex.js";
import { SettingsStore } from "../src/settings-store.js";

const card = JSON.parse(
  readFileSync(new URL("./fixtures/selection-card-swsh11-062.json", import.meta.url), "utf8"),
) as Card;

async function scenario(releaseOldEarly: boolean) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2031-01-01T00:00:00Z"));
  const db = new SettingsStore(undefined, { messageReplies: true, decklistReplies: false, cooldownSeconds: 0 });
  let entered!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const events: string[] = [];
  const channel = {
    type: 0, isTextBased: () => true, permissionsFor: () => ({ has: () => true }),
    messages: {
      fetch: async (id: string) => {
        events.push(`fetch ${id}`);
        entered();
        await gate;
        return { delete: async () => { events.push(`DELETE ${id}`); } };
      },
    },
  };
  const worker = new CleanupWorker({ user: { id: "bot" }, channels: { fetch: async () => channel } } as never, db);
  let drainCalls = 0;
  let firstDrain: Promise<void> | undefined;
  const original = worker.drain.bind(worker);
  worker.drain = () => { drainCalls += 1; const pending = original(); firstDrain ??= pending; return pending; };
  const id = "overdue-replacement";
  db.scheduleCleanup({ messageId: id, channelId: "channel", invokeMessageId: "", deleteAfter: Date.now() - 1, attempts: 0 });
  const api = new TcgdexClient({ retries: 0 });
  api.getCard = async () => { throw new TcgdexError("controlled missing", 404); };
  const menu = missMenu([{ id: card.id, name: card.name }], 0, "owner")[0]!.toJSON().components[0]!;
  try {
    worker.start();
    await ready;
    await handleOpenCardMenu(
      { client: api, settings: db, cleanup: worker, pages: new PageStore(), attribution: "TCGdex", energyEmoji: {} } as never,
      {
        customId: menu.custom_id, values: [menu.options![0]!.value], user: { id: "owner" },
        guildId: "guild", channelId: "channel", message: { id },
        deferUpdate: async () => {}, editReply: async () => {},
        followUp: async () => {}, reply: async () => {},
      } as never,
    );
    if (releaseOldEarly) { release(); await firstDrain; }
    const deadline = db.nextCleanupAt();
    const before = { deadline, jobs: db.cleanupSize(), drainCalls };
    await vi.advanceTimersToNextTimerAsync();
    const atDeadline = { now: Date.now(), jobs: db.cleanupSize(), cancelled: worker.cancellationSize(), drainCalls, fetches: events.filter((e) => e.startsWith("fetch")).length };
    if (!releaseOldEarly) {
      for (let i = 0; i < 4; i += 1) await vi.advanceTimersToNextTimerAsync();
    }
    const afterSteps = { now: Date.now(), jobs: db.cleanupSize(), cancelled: worker.cancellationSize(), drainCalls, fetches: events.filter((e) => e.startsWith("fetch")).length };
    release();
    await Promise.all([firstDrain, original()]);
    await vi.advanceTimersToNextTimerAsync();
    const afterRelease = { jobs: db.cleanupSize(), cancelled: worker.cancellationSize(), events: [...events] };
    return { before, atDeadline, afterSteps, afterRelease };
  } finally {
    release();
    worker.stop();
    vi.useRealTimers();
    db.close();
  }
}

describe("overdue replacement cleanup", () => {
  it("does not suppress an overdue replacement while the old fetch is pending", async () => {
    const result = await scenario(false);
    expect(result.before.deadline).toBe(Date.parse("2031-01-01T00:01:00Z"));
    expect(result.before.jobs).toBe(1);
    expect(result.atDeadline.jobs).toBe(1);
    expect(result.afterSteps.jobs).toBe(1);
    expect(result.atDeadline.drainCalls).toBe(2);
    expect(result.afterSteps.drainCalls).toBe(2);
    expect(result.afterRelease.jobs).toBe(0);
    expect(result.afterRelease.cancelled).toBe(0);
    expect(result.afterRelease.events).toContain(`DELETE overdue-replacement`);
  });

  it("performs the replacement deletion when the old fetch finishes early", async () => {
    const result = await scenario(true);
    expect(result.atDeadline.jobs).toBe(0);
    expect(result.atDeadline.cancelled).toBe(0);
    expect(result.atDeadline.fetches).toBeGreaterThanOrEqual(2);
  });
});
