import { ChannelType, PermissionFlagsBits, type Client } from "discord.js";
import { errorCategory } from "../diagnostics.js";
import type { SettingsStore } from "../settings-store.js";

const DELETE_AFTER_MS = 90_000;
/** An unpicked "No card matched" reply deletes itself after this long. */
export const MISS_DELETE_AFTER_MS = 60_000;
const DRAIN_INTERVAL_MS = 30_000;
const MAX_TIMER_MS = 2_147_483_647;
const RETRY_BASE_MS = 60_000;
const MAX_ATTEMPTS = 5;

type Deletion = "deleted" | "absent" | "failed";

/** Discord codes that mean the message or its channel is already gone. */
const GONE_CODES = new Set([10003, 10008, 50003]);

function isGone(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "number" && GONE_CODES.has(code);
}

/**
 * Deletes temporary replies: mention-command exchanges after 90 seconds and
 * unpicked "No card matched" replies after 60. Jobs are
 * durable in the settings database, so an outage defers the deletion instead
 * of losing it. The member's own message needs Manage Messages and a guild
 * channel; the bot's reply in a direct message needs nothing but the channel.
 */
export class CleanupWorker {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private armedAt: number | undefined;
  private stopped = false;
  private readonly cancelled = new Map<string, Set<number>>();
  private readonly generations = new Map<string, number>();
  private readonly active = new Map<string, number>();

  constructor(
    private readonly client: Client,
    private readonly store: SettingsStore,
  ) {}

  /** Without an invokeMessageId only the bot's reply is deleted. */
  schedule(job: { botMessageId: string; channelId: string; invokeMessageId?: string }, deleteAfterMs = DELETE_AFTER_MS): void {
    const generation = (this.generations.get(job.botMessageId) ?? 0) + 1;
    this.generations.set(job.botMessageId, generation);
    const deleteAfter = Date.now() + deleteAfterMs;
    const evicted = this.store.scheduleCleanup({
      messageId: job.botMessageId,
      channelId: job.channelId,
      invokeMessageId: job.invokeMessageId ?? "",
      deleteAfter,
      attempts: 0,
    });
    for (const id of evicted ?? []) if (!this.active.has(id)) this.retire(id);
    this.wakeAt(deleteAfter);
  }

  /** Number of retained cancellation entries, for bounded-state checks. */
  cancellationSize(): number {
    let total = 0;
    for (const entries of this.cancelled.values()) total += entries.size;
    return total;
  }

  /** Drops a pending deletion for a reply that should now stay. */
  cancel(botMessageId: string): void {
    // Only mark when a drain may already hold this job. An early pick with no
    // captured job needs no bookkeeping: the job was removed from the store.
    // Only mark a reply that a captured drain can still delete. An early pick
    // removes the job from the store, so no bookkeeping is needed.
    if (this.active.has(botMessageId)) {
      const generation = this.generations.get(botMessageId) ?? 0;
      const entries = this.cancelled.get(botMessageId) ?? new Set<number>();
      entries.add(generation);
      this.cancelled.set(botMessageId, entries);
    }
    this.store.completeCleanup(botMessageId);
    this.retire(botMessageId);
  }

  /** Releases per-drain state once no operation can still use the cancellation. */
  private release(messageId: string, generation: number): void {
    const active = (this.active.get(messageId) ?? 1) - 1;
    if (active > 0) {
      this.active.set(messageId, active);
      return;
    }
    this.active.delete(messageId);
    this.cancelled.delete(messageId);
    this.retire(messageId);
  }

  /** Forgets a generation only when no queued job or captured drain can use it. */
  private retire(messageId: string): void {
    if (this.active.has(messageId) || this.cancelled.has(messageId)) return;
    if (typeof this.store.hasCleanup === "function" && this.store.hasCleanup(messageId)) return;
    this.generations.delete(messageId);
  }



  /** Drains at the job's own deadline, so polling never adds a whole interval of delay. */
  private wakeAt(deadline: number): void {
    if (this.timer && this.armedAt !== undefined && this.armedAt <= deadline) return;
    if (this.timer) clearTimeout(this.timer);
    this.armedAt = deadline;
    this.arm(deadline);
  }

  private arm(deadline: number): void {
    const wait = Math.min(Math.max(deadline - Date.now(), 0), MAX_TIMER_MS);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.armedAt = undefined;
      void this.drain()
        .catch((error: unknown) => {
          console.error(`cleanup drain failed (${errorCategory(error)})`);
        })
        .finally(() => {
          if (this.stopped) return;
          try {
            this.wakeAtNext();
          } catch (error) {
            console.error(`cleanup reschedule failed (${errorCategory(error)})`);
            this.armRecovery();
          }
        });
    }, wait);
    this.timer.unref?.();
  }

  private wakeAtNext(): void {
    const next = this.store.nextCleanupAt() ?? Date.now() + DRAIN_INTERVAL_MS;
    if (this.timer && this.armedAt !== undefined && this.armedAt <= next) return;
    if (this.timer) clearTimeout(this.timer);
    this.armedAt = next;
    this.arm(next);
  }

  /** Arms a retry wake-up without cancelling an earlier timer that will fire first. */
  private armRecovery(): void {
    this.wakeAt(Date.now() + DRAIN_INTERVAL_MS);
  }

  start(): void {
    this.stopped = false;
    void this.drain()
      .catch((error: unknown) => {
        console.error(`cleanup drain failed (${errorCategory(error)})`);
      })
      .finally(() => {
        if (this.stopped) return;
        try {
          this.wakeAtNext();
        } catch (error) {
          // A store failure here must not stop the clock: retry on the next interval.
          console.error(`cleanup reschedule failed (${errorCategory(error)})`);
          this.armRecovery();
        }
      });
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.armedAt = undefined;
  }

  async drain(): Promise<void> {
    const captured = this.store.dueCleanup(Date.now()).map((job) => ({ job, generation: this.generations.get(job.messageId) ?? 0 }));
    for (const { job } of captured) this.active.set(job.messageId, (this.active.get(job.messageId) ?? 0) + 1);
    const released = new Set<string>();
    const finish = (messageId: string, generation: number) => {
      if (released.has(messageId)) return;
      released.add(messageId);
      this.release(messageId, generation);
    };
    try {
      for (const { job, generation } of captured) {
        const isCancelled = () => this.cancelled.get(job.messageId)?.has(generation) ?? false;
        try {
          if (isCancelled()) continue;
          const reply = await this.deleteMessage(job.channelId, job.messageId, false, generation);
          const invoked = job.invokeMessageId ? await this.deleteMessage(job.channelId, job.invokeMessageId, true, generation) : "absent";
          if (isCancelled()) continue;
          if (reply !== "failed" && invoked !== "failed") {
            this.store.completeCleanup(job.messageId);
            continue;
          }
          if (job.attempts + 1 >= MAX_ATTEMPTS) {
            this.store.completeCleanup(job.messageId);
            continue;
          }
          this.store.deferCleanup(job.messageId, Date.now() + RETRY_BASE_MS * 2 ** job.attempts);
        } finally {
          finish(job.messageId, generation);
        }
      }
    } finally {
      for (const { job, generation } of captured) finish(job.messageId, generation);
    }
  }

  private async deleteMessage(channelId: string, messageId: string, needsManage: boolean, generation?: number): Promise<Deletion> {
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (!channel || !channel.isTextBased()) return "absent";
      const direct = channel.type === ChannelType.DM;
      if (!direct) {
        if (!("permissionsFor" in channel)) return "absent";
        const permissions = channel.permissionsFor(this.client.user?.id ?? "");
        // A missing permission is not a deletion: keep the job retryable and surface it.
        if (permissions && !permissions.has(PermissionFlagsBits.ViewChannel)) return "failed";
        if (needsManage && permissions && !permissions.has(PermissionFlagsBits.ManageMessages)) return "failed";
      } else if (needsManage) {
        // A member's direct message is their own; only the bot reply is ours to remove.
        return "absent";
      }
      const message = await channel.messages.fetch(messageId).catch((error: unknown) => {
        if (isGone(error)) return undefined;
        throw error;
      });
      if (!message) return "absent";
      // A conversion may cancel while the fetch was pending; never delete a reply
      // that is now the delivered card.
      if (generation === undefined
        ? (this.cancelled.get(messageId)?.size ?? 0) > 0
        : (this.cancelled.get(messageId)?.has(generation) ?? false)) return "absent";
      await message.delete();
      return "deleted";
    } catch (error) {
      if (isGone(error)) return "absent";
      console.error(`cleanup delete failed (${errorCategory(error)})`);
      return "failed";
    }
  }
}
