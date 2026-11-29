import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { errorCategory } from "./diagnostics.js";

type SqliteDatabase = import("node:sqlite").DatabaseSync;

const requireSqlite = createRequire(import.meta.url);

export type AutoReplyChannelMode = "all" | "selected";

export interface GuildSettings {
  guildId: string;
  messageReplies: boolean;
  decklistReplies: boolean;
  autoReplyChannelMode: AutoReplyChannelMode;
  selectedChannelIds: string[];
  cooldownSeconds: number;
  cardGames: CardGameScope;
  defaultCardGame: CardGameDefault;
  currency: Currency | undefined;
  updatedAt: string;
}

export interface SettingsDefaults {
  messageReplies: boolean;
  decklistReplies: boolean;
  cooldownSeconds: number;
}

export type CardGameScope = "ptcg" | "pocket" | "both";
export type CardGameDefault = "ptcg" | "pocket";

export interface GuildSettingsPatch {
  messageReplies?: boolean;
  decklistReplies?: boolean;
  autoReplyChannelMode?: AutoReplyChannelMode;
  selectedChannelIds?: string[];
  cooldownSeconds?: number;
  cardGames?: CardGameScope;
  defaultCardGame?: CardGameDefault;
  currency?: Currency;
}

const SCHEMA_VERSION = 5;

export interface CleanupJob {
  messageId: string;
  channelId: string;
  invokeMessageId: string;
  deleteAfter: number;
  attempts: number;
}

const MAX_CLEANUP_JOBS = 5000;
const CARD_GAME_SCOPES: CardGameScope[] = ["ptcg", "pocket", "both"];
const CARD_GAME_DEFAULTS: CardGameDefault[] = ["ptcg", "pocket"];
export const DEFAULT_CARD_GAMES: CardGameScope = "both";
export const DEFAULT_CARD_GAME: CardGameDefault = "ptcg";

export type Currency = "EUR" | "USD" | "GBP" | "JPY" | "CNY";
export const CURRENCIES: Currency[] = ["EUR", "USD", "GBP", "JPY", "CNY"];
export const DEFAULT_CURRENCY: Currency = "EUR";

export interface UserSettings {
  userId: string;
  currency: Currency;
  updatedAt: string;
}

const CURRENCY_SYMBOLS: Record<Currency, string> = {
  EUR: "€",
  USD: "$",
  GBP: "£",
  JPY: "¥",
  CNY: "¥",
};

/** Formats an amount with the currency's symbol; JPY has no minor unit. */
export function formatMoney(amount: number, currency: Currency): string {
  const digits = currency === "JPY" ? 0 : 2;
  // CNY shares the yen sign with JPY, so it carries the RMB suffix to stay unambiguous.
  const suffix = currency === "CNY" ? " RMB" : "";
  return `${CURRENCY_SYMBOLS[currency]}${amount.toFixed(digits)}${suffix}`;
}

interface SettingsRow {
  message_replies: number;
  decklist_replies: number;
  auto_reply_channel_mode: string;
  selected_channel_ids: string;
  cooldown_seconds: number;
  card_games: string;
  default_card_game: string;
  currency: string | null;
  updated_at: string;
}

function readRow(guildId: string, row: SettingsRow): GuildSettings {
  let channels: unknown;
  try {
    channels = JSON.parse(row.selected_channel_ids);
  } catch {
    throw new Error(`stored channel list for guild ${guildId} is not valid JSON`);
  }
  if (!Array.isArray(channels) || channels.some((id) => typeof id !== "string")) {
    throw new Error(`stored channel list for guild ${guildId} is not a list of ids`);
  }
  if (row.auto_reply_channel_mode !== "all" && row.auto_reply_channel_mode !== "selected") {
    throw new Error(`stored channel mode for guild ${guildId} is not all or selected`);
  }
  if (!Number.isInteger(row.cooldown_seconds) || row.cooldown_seconds < 0) {
    throw new Error(`stored cooldown for guild ${guildId} is not a number of seconds`);
  }
  if (!CARD_GAME_SCOPES.includes(row.card_games as CardGameScope)) {
    throw new Error(`stored card game scope for guild ${guildId} is not ptcg, pocket or both`);
  }
  if (!CARD_GAME_DEFAULTS.includes(row.default_card_game as CardGameDefault)) {
    throw new Error(`stored default card game for guild ${guildId} is not ptcg or pocket`);
  }
  if (row.currency !== null && !CURRENCIES.includes(row.currency as Currency)) {
    throw new Error(`stored currency for guild ${guildId} is not a supported currency`);
  }
  return {
    guildId,
    messageReplies: row.message_replies === 1,
    decklistReplies: row.decklist_replies === 1,
    autoReplyChannelMode: row.auto_reply_channel_mode,
    selectedChannelIds: channels as string[],
    cooldownSeconds: row.cooldown_seconds,
    cardGames: row.card_games as CardGameScope,
    defaultCardGame: row.default_card_game as CardGameDefault,
    currency: (row.currency as Currency | null) ?? undefined,
    updatedAt: row.updated_at,
  };
}

export class SettingsStore {
  private readonly db: SqliteDatabase;

  constructor(path: string | undefined, private readonly defaults: SettingsDefaults) {
    try {
      const { DatabaseSync } = requireSqlite("node:sqlite") as typeof import("node:sqlite");
      if (path) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      this.db = new DatabaseSync(path ?? ":memory:");
      this.db.exec("PRAGMA busy_timeout = 5000");
    } catch (error) {
      throw new Error(`could not open the settings database (${errorCategory(error)})`);
    }
    this.migrate();
  }

  private migrate(): void {
    const version = (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version > SCHEMA_VERSION) {
      this.db.close();
      throw new Error(`settings database schema version ${version} is newer than this build supports`);
    }
    if (version === SCHEMA_VERSION) {
      const tables = this.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('guild_settings', 'user_settings', 'cleanup_jobs')",
        )
        .all() as { name: string }[];
      const names = new Set(tables.map((row) => row.name));
      if (!names.has("guild_settings")) {
        this.db.close();
        throw new Error("settings database is marked current but the guild_settings table is missing");
      }
      if (!names.has("user_settings")) {
        this.db.close();
        throw new Error("settings database is marked current but the user_settings table is missing");
      }
      if (!names.has("cleanup_jobs")) {
        this.db.close();
        throw new Error("settings database is marked current but the cleanup_jobs table is missing");
      }
      return;
    }
    try {
      this.db.exec("BEGIN");
      if (version === 0) {
        this.db.exec(`
          CREATE TABLE guild_settings (
            guild_id TEXT PRIMARY KEY,
            message_replies INTEGER NOT NULL,
            decklist_replies INTEGER NOT NULL,
            auto_reply_channel_mode TEXT NOT NULL,
            selected_channel_ids TEXT NOT NULL,
            cooldown_seconds INTEGER NOT NULL,
            card_games TEXT NOT NULL DEFAULT 'both',
            default_card_game TEXT NOT NULL DEFAULT 'ptcg',
            currency TEXT,
            updated_at TEXT NOT NULL
          )
        `);
      } else if (version === 1) {
        this.db.exec("ALTER TABLE guild_settings ADD COLUMN card_games TEXT NOT NULL DEFAULT 'both'");
        this.db.exec("ALTER TABLE guild_settings ADD COLUMN default_card_game TEXT NOT NULL DEFAULT 'ptcg'");
      }
      if (version <= 2) {
        const columns = this.db.prepare("PRAGMA table_info(guild_settings)").all() as { name: string }[];
        if (!columns.some((column) => column.name === "currency")) {
          this.db.exec("ALTER TABLE guild_settings ADD COLUMN currency TEXT");
        }
      }
      if (version <= 2) {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS user_settings (
            user_id TEXT PRIMARY KEY,
            currency TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )
        `);
      }
      if (version <= 4) {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS cleanup_jobs (
            message_id TEXT PRIMARY KEY,
            channel_id TEXT NOT NULL,
            invoke_message_id TEXT NOT NULL,
            delete_after INTEGER NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0
          )
        `);
        this.db.exec("CREATE INDEX IF NOT EXISTS cleanup_jobs_due ON cleanup_jobs (delete_after)");
      }
      if (version <= 3) {
        this.db.exec(`
          CREATE TABLE user_settings_v4 (
            user_id TEXT PRIMARY KEY,
            currency TEXT,
            message_replies INTEGER,
            updated_at TEXT NOT NULL
          );
          INSERT INTO user_settings_v4 (user_id, currency, updated_at)
            SELECT user_id, currency, updated_at FROM user_settings;
          DROP TABLE user_settings;
          ALTER TABLE user_settings_v4 RENAME TO user_settings;
        `);
      }
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      this.db.close();
      throw new Error(`could not create the settings schema (${errorCategory(error)})`);
    }
  }

  get(guildId: string): GuildSettings {
    const row = this.db.prepare("SELECT * FROM guild_settings WHERE guild_id = ?").get(guildId) as
      | SettingsRow
      | undefined;
    if (!row) {
      return {
        guildId,
        messageReplies: this.defaults.messageReplies,
        decklistReplies: this.defaults.decklistReplies,
        autoReplyChannelMode: "all",
        selectedChannelIds: [],
        cooldownSeconds: this.defaults.cooldownSeconds,
        cardGames: DEFAULT_CARD_GAMES,
        defaultCardGame: DEFAULT_CARD_GAME,
        currency: undefined,
        updatedAt: "",
      };
    }
    return readRow(guildId, row);
  }

  update(guildId: string, patch: GuildSettingsPatch): GuildSettings {
    if (patch.cooldownSeconds !== undefined && (!Number.isInteger(patch.cooldownSeconds) || patch.cooldownSeconds < 0)) {
      throw new Error("cooldownSeconds must be a number of seconds, zero disables it");
    }
    if (patch.autoReplyChannelMode !== undefined && patch.autoReplyChannelMode !== "all" && patch.autoReplyChannelMode !== "selected") {
      throw new Error("autoReplyChannelMode must be all or selected");
    }
    if (patch.cardGames !== undefined && !CARD_GAME_SCOPES.includes(patch.cardGames)) {
      throw new Error("cardGames must be ptcg, pocket or both");
    }
    if (patch.defaultCardGame !== undefined && !CARD_GAME_DEFAULTS.includes(patch.defaultCardGame)) {
      throw new Error("defaultCardGame must be ptcg or pocket");
    }
    if (patch.currency !== undefined && !CURRENCIES.includes(patch.currency)) {
      throw new Error("currency must be EUR, USD, GBP, JPY or CNY");
    }
    let saved: GuildSettings | undefined;
    this.db.exec("BEGIN IMMEDIATE");
    let committed = false;
    try {
      const current = this.currentWithinTransaction(guildId);
      const next: GuildSettings = {
        guildId,
        messageReplies: patch.messageReplies ?? current.messageReplies,
        decklistReplies: patch.decklistReplies ?? current.decklistReplies,
        autoReplyChannelMode: patch.autoReplyChannelMode ?? current.autoReplyChannelMode,
        selectedChannelIds: patch.selectedChannelIds ?? current.selectedChannelIds,
        cooldownSeconds: patch.cooldownSeconds ?? current.cooldownSeconds,
        cardGames: patch.cardGames ?? current.cardGames,
        defaultCardGame: patch.defaultCardGame ?? current.defaultCardGame,
        currency: patch.currency ?? current.currency,
        updatedAt: new Date().toISOString(),
      };
      this.db
        .prepare(
          `INSERT INTO guild_settings
             (guild_id, message_replies, decklist_replies, auto_reply_channel_mode, selected_channel_ids, cooldown_seconds, card_games, default_card_game, currency, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(guild_id) DO UPDATE SET
             message_replies = excluded.message_replies,
             decklist_replies = excluded.decklist_replies,
             auto_reply_channel_mode = excluded.auto_reply_channel_mode,
             selected_channel_ids = excluded.selected_channel_ids,
             cooldown_seconds = excluded.cooldown_seconds,
             card_games = excluded.card_games,
             default_card_game = excluded.default_card_game,
             currency = excluded.currency,
             updated_at = excluded.updated_at`,
        )
        .run(
          guildId,
          next.messageReplies ? 1 : 0,
          next.decklistReplies ? 1 : 0,
          next.autoReplyChannelMode,
          JSON.stringify(next.selectedChannelIds),
          next.cooldownSeconds,
          next.cardGames,
          next.defaultCardGame,
          next.currency ?? null,
          next.updatedAt,
        );
      this.db.exec("COMMIT");
      committed = true;
      saved = next;
    } catch (error) {
      if (!committed) this.db.exec("ROLLBACK");
      throw new Error(`could not save settings for guild ${guildId} (${errorCategory(error)})`);
    }
    return saved!;
  }

  private currentWithinTransaction(guildId: string): GuildSettings {
    const row = this.db.prepare("SELECT * FROM guild_settings WHERE guild_id = ?").get(guildId) as
      | SettingsRow
      | undefined;
    if (!row) {
      return {
        guildId,
        messageReplies: this.defaults.messageReplies,
        decklistReplies: this.defaults.decklistReplies,
        autoReplyChannelMode: "all",
        selectedChannelIds: [],
        cooldownSeconds: this.defaults.cooldownSeconds,
        cardGames: DEFAULT_CARD_GAMES,
        defaultCardGame: DEFAULT_CARD_GAME,
        currency: undefined,
        updatedAt: "",
      };
    }
    return readRow(guildId, row);
  }

  delete(guildId: string): void {
    this.db.prepare("DELETE FROM guild_settings WHERE guild_id = ?").run(guildId);
  }

  /** Records a temporary exchange for deletion, returning the ids evicted beyond the cap. */
  scheduleCleanup(job: CleanupJob): string[] {
    const count = (this.db.prepare("SELECT COUNT(*) AS n FROM cleanup_jobs").get() as { n: number }).n;
    let evicted: string[] = [];
    if (count >= MAX_CLEANUP_JOBS) {
      const rows = this.db.prepare(
        "SELECT message_id AS messageId FROM cleanup_jobs ORDER BY delete_after, message_id LIMIT ?",
      ).all(count - MAX_CLEANUP_JOBS + 1) as { messageId: string }[];
      evicted = rows.map((row) => row.messageId);
      const remove = this.db.prepare("DELETE FROM cleanup_jobs WHERE message_id = ?");
      for (const id of evicted) remove.run(id);
    }
    this.db.prepare("INSERT OR REPLACE INTO cleanup_jobs (message_id, channel_id, invoke_message_id, delete_after, attempts) VALUES (?, ?, ?, ?, 0)")
      .run(job.messageId, job.channelId, job.invokeMessageId, job.deleteAfter);
    return evicted;
  }

  dueCleanup(now: number, limit = 50): CleanupJob[] {
    return this.db.prepare("SELECT message_id AS messageId, channel_id AS channelId, invoke_message_id AS invokeMessageId, delete_after AS deleteAfter, attempts FROM cleanup_jobs WHERE delete_after <= ? ORDER BY delete_after, message_id LIMIT ?")
      .all(now, limit) as unknown as CleanupJob[];
  }

  nextCleanupAt(): number | undefined {
    const row = this.db.prepare("SELECT MIN(delete_after) AS next FROM cleanup_jobs").get() as { next: number | null } | undefined;
    return row?.next ?? undefined;
  }

  completeCleanup(messageId: string): void {
    this.db.prepare("DELETE FROM cleanup_jobs WHERE message_id = ?").run(messageId);
  }

  /** Moves a job that could not finish to its next attempt. */
  deferCleanup(messageId: string, nextAttemptAt: number): void {
    this.db.prepare("UPDATE cleanup_jobs SET delete_after = ?, attempts = attempts + 1 WHERE message_id = ?").run(nextAttemptAt, messageId);
  }

  cleanupSize(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM cleanup_jobs").get() as { n: number }).n;
  }

  /** Whether a cleanup job is still queued for this message, including deferred retries. */
  hasCleanup(messageId: string): boolean {
    return this.db.prepare("SELECT 1 AS found FROM cleanup_jobs WHERE message_id = ?").get(messageId) !== undefined;
  }

  /** Returns the user's stored currency, or undefined when they have not chosen one. */
  currencyFor(userId: string): Currency | undefined {
    const row = this.db.prepare("SELECT currency FROM user_settings WHERE user_id = ?").get(userId) as
      | { currency: string | null }
      | undefined;
    if (!row || row.currency === null || row.currency === undefined) return undefined;
    if (!CURRENCIES.includes(row.currency as Currency)) {
      throw new Error(`stored currency for user ${userId} is not a supported currency`);
    }
    return row.currency as Currency;
  }

  setCurrency(userId: string, currency: Currency): UserSettings {
    if (!CURRENCIES.includes(currency)) {
      throw new Error("currency must be EUR, USD, GBP, JPY or CNY");
    }
    const updatedAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO user_settings (user_id, currency, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET currency = excluded.currency, updated_at = excluded.updated_at`,
      )
      .run(userId, currency, updatedAt);
    return { userId, currency, updatedAt };
  }

  /** Drops a user's currency so their prices follow the server again. */
  clearCurrency(userId: string): void {
    this.db
      .prepare(
        `UPDATE user_settings SET currency = NULL, updated_at = ?
         WHERE user_id = ?`,
      )
      .run(new Date().toISOString(), userId);
    this.dropEmptyUser(userId);
  }

  /** A user's own reply preference, or undefined when they follow the server. */
  messageRepliesFor(userId: string): boolean | undefined {
    const row = this.db.prepare("SELECT message_replies FROM user_settings WHERE user_id = ?").get(userId) as
      | { message_replies: number | null }
      | undefined;
    if (!row || row.message_replies === null || row.message_replies === undefined) return undefined;
    return row.message_replies === 1;
  }

  setMessageReplies(userId: string, enabled: boolean): void {
    this.db
      .prepare(
        `INSERT INTO user_settings (user_id, message_replies, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET message_replies = excluded.message_replies, updated_at = excluded.updated_at`,
      )
      .run(userId, enabled ? 1 : 0, new Date().toISOString());
  }

  clearMessageReplies(userId: string): void {
    this.db
      .prepare("UPDATE user_settings SET message_replies = NULL, updated_at = ? WHERE user_id = ?")
      .run(new Date().toISOString(), userId);
    this.dropEmptyUser(userId);
  }

  /** Removes a row once neither preference is set, so the table only holds real choices. */
  private dropEmptyUser(userId: string): void {
    this.db
      .prepare("DELETE FROM user_settings WHERE user_id = ? AND currency IS NULL AND message_replies IS NULL")
      .run(userId);
  }

  /** Resolves whether replies reach this user: their choice, then the server switch. */
  resolveMessageReplies(userId: string, serverEnabled: boolean): boolean {
    return this.messageRepliesFor(userId) ?? serverEnabled;
  }

  /** Resolves the currency for a lookup: the user's choice, then the server default, then EUR. */
  resolveCurrency(userId: string, guildId: string | null): Currency {
    const user = this.currencyFor(userId);
    if (user) return user;
    if (guildId) {
      const server = this.get(guildId).currency;
      if (server) return server;
    }
    return DEFAULT_CURRENCY;
  }

  close(): void {
    this.db.close();
  }
}
