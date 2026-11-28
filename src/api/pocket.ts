import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Card, CardSummary } from "./types.js";
import { canonicalNameQuery, isPartialPrintingOf, isPrintingOf, normaliseName } from "../resolve.js";
// Resolve package data relative to this module, independent of the working directory.
const PACKAGE_ROOT = join(
  dirname(createRequire(import.meta.url).resolve("pokemon-tcg-pocket-cards/package.json")),
  "data",
  "v5",
);

interface AlternateVersion {
  set_code: string;
  set_name: string;
  id: number;
  rarity?: string;
}

interface CollectionRecord {
  id: string;
  name: string;
  set_code: string;
  set_name: string;
  release_date?: string;
  rarity?: string;
  artist?: string;
  image?: string;
  alternate_versions?: AlternateVersion[];
}

interface GameplayAttack {
  cost?: string | null;
  name?: string | null;
  damage?: number | string | null;
  effect?: string | null;
}

/** A printed promo code such as P-A or P-C, which the package stores as pa or pc. */
const PRINTED_PROMO = /^p-([abc])$/i;

interface GameplayRecord {
  id: string;
  name: string;
  /** Card category in the source data. */
  type?: string;
  /** Pokémon type or Trainer subtype. */
  subtype?: string;
  points?: number;
  /** Rules text for a Trainer card. */
  card_text?: string;
  stage?: string;
  evolves_from?: string;
  health?: number;
  retreat?: number;
  weakness?: string;
  ability?: { exists?: boolean; name?: string | null; effect?: string | null };
  attacks?: Record<string, GameplayAttack>;
  ex?: boolean;
  image?: string;
}

const ENERGY_BY_LETTER: Record<string, string> = {
  G: "Grass",
  R: "Fire",
  W: "Water",
  L: "Lightning",
  P: "Psychic",
  F: "Fighting",
  D: "Darkness",
  M: "Metal",
  N: "Dragon",
  C: "Colorless",
};

function decodeCost(cost?: string | null): string[] | undefined {
  if (!cost) return undefined;
  const letters = [...cost.toUpperCase()].map((letter) => ENERGY_BY_LETTER[letter] ?? letter);
  return letters.length > 0 ? letters : undefined;
}

function alternateIdOf(alternate: AlternateVersion): string {
  return `${alternate.set_code}-${String(alternate.id).padStart(3, "0")}`;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

interface PocketIndex {
  cards: Map<string, Card>;
  byName: Map<string, CardSummary[]>;
}

let cached: PocketIndex | undefined;

interface PocketExpansion {
  id: string;
  name: string;
}

let cachedExpansions: PocketExpansion[] | undefined;

function loadExpansions(): PocketExpansion[] {
  cachedExpansions ??= readJson<PocketExpansion[]>(join(PACKAGE_ROOT, "expansions.json")).map((entry) => ({
    id: entry.id,
    name: entry.name,
  }));
  return cachedExpansions;
}

function loadIndex(): PocketIndex {
  if (cached) return cached;

  const root = PACKAGE_ROOT;
  const sets = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);

  const cards = new Map<string, Card>();
  const byName = new Map<string, CardSummary[]>();

  // Index gameplay separately because a reprint may refer to data stored under
  // its original printing in another set.
  const collections: CollectionRecord[][] = [];
  const gameplayById = new Map<string, GameplayRecord>();
  for (const setCode of sets) {
    const dir = join(root, setCode);
    try {
      collections.push(readJson<CollectionRecord[]>(join(dir, `${setCode}.collection.json`)));
    } catch {
      continue;
    }
    try {
      for (const record of readJson<GameplayRecord[]>(join(dir, `${setCode}.gameplay.json`))) {
        gameplayById.set(record.id, record);
      }
    } catch {
      // Collection records can still provide printings when gameplay is absent.
    }
  }

  for (const collection of collections) {
    for (const record of collection) {
      const parent =
        gameplayById.get(record.id) ??
        (record.alternate_versions ?? [])
          .map((alternate) => gameplayById.get(alternateIdOf(alternate)))
          .find((play) => play !== undefined);
      const trainer = parent?.type === "Trainer";

      const attacks = Object.values(parent?.attacks ?? {})
        .filter((attack) => attack.name)
        .map((attack) => ({
          ...(decodeCost(attack.cost) ? { cost: decodeCost(attack.cost) } : {}),
          name: String(attack.name),
          ...(attack.damage !== null && attack.damage !== undefined ? { damage: attack.damage } : {}),
          ...(attack.effect ? { effect: attack.effect } : {}),
        }));

      const card: Card = {
        id: record.id,
        localId: record.id.split("-")[1],
        name: record.name,
        ...(record.image ? { image: record.image } : {}),
        ...(record.rarity ? { rarity: record.rarity } : {}),
        category: trainer ? "Trainer" : "Pokemon",
        ...(parent?.stage ? { stage: parent.stage } : {}),
        ...(parent?.evolves_from && parent.evolves_from.trim().toLowerCase() !== "none"
          ? { evolveFrom: parent.evolves_from }
          : {}),
        ...(parent?.subtype ? (trainer ? { trainerType: parent.subtype } : { types: [parent.subtype] }) : {}),
        ...(parent?.card_text ? { effect: parent.card_text } : {}),
        ...(parent?.health ? { hp: parent.health } : {}),
        ...(parent?.points !== undefined ? { points: parent.points } : {}),
        ...(parent?.retreat !== undefined ? { retreat: parent.retreat } : {}),
        ...(parent?.weakness && parent.weakness.trim().toLowerCase() !== "none"
          ? { weaknesses: [{ type: parent.weakness, value: "+20" }] }
          : {}),
        ...(parent?.ability?.exists && parent.ability.name
          ? {
              abilities: [
                {
                  type: "Ability",
                  name: parent.ability.name,
                  ...(parent.ability.effect ? { effect: parent.ability.effect } : {}),
                },
              ],
            }
          : {}),
        ...(attacks.length > 0 ? { attacks } : {}),
        ...(record.artist ? { illustrator: record.artist } : {}),
        set: {
          id: record.set_code,
          name: record.set_name,
          ...(record.release_date ? { releaseDate: record.release_date } : {}),
        },
      };

      cards.set(card.id, card);

      // Keep alternate printings addressable by their own ids.
      for (const alternate of record.alternate_versions ?? []) {
        const alternateId = alternateIdOf(alternate);
        if (cards.has(alternateId)) continue;
        const alternateCard: Card = {
          ...card,
          id: alternateId,
          localId: String(alternate.id).padStart(3, "0"),
          ...(alternate.rarity ? { rarity: alternate.rarity } : {}),
          set: {
            id: alternate.set_code,
            name: alternate.set_name,
            ...(record.release_date ? { releaseDate: record.release_date } : {}),
          },
        };
        cards.set(alternateId, alternateCard);
      }
    }
  }

  // Build name results from the final map to avoid duplicate ids.
  for (const card of cards.values()) {
    const key = normaliseName(card.name);
    const list = byName.get(key) ?? [];
    list.push({
      id: card.id,
      name: card.name,
      ...(card.localId ? { localId: card.localId } : {}),
      ...(card.image ? { image: card.image } : {}),
    });
    byName.set(key, list);
  }

  cached = { cards, byName };
  return cached;
}

/**
 * Package candidates for a request. Attached mechanics are searched in their
 * spaced form, and explicit mechanics or owner prefixes constrain the result.
 */
export function pocketCandidates(name: string): CardSummary[] {
  const direct = searchPocketByName(name);
  const canonical = canonicalNameQuery(name);
  const pool = normaliseName(canonical) === normaliseName(name)
    ? direct
    : [...direct, ...searchPocketByName(canonical)];
  const unique = pool.filter((card, index) => pool.findIndex((row) => row.id.toLowerCase() === card.id.toLowerCase()) === index);
  const compatible = unique.filter((card) => isPrintingOf(name, card.name));
  if (compatible.length > 0) return compatible;
  const partial = unique.filter((card) => isPartialPrintingOf(name, card.name));
  return partial.length > 0 ? partial : [];
}

export function searchPocketByName(name: string): CardSummary[] {
  const { byName } = loadIndex();
  const query = normaliseName(name);
  if (!query) return [];

  const exact = byName.get(query) ?? [];
  if (exact.length > 0) {
    return [...exact].sort((a, b) => {
      const setA = loadIndex().cards.get(a.id)?.set?.releaseDate ?? "";
      const setB = loadIndex().cards.get(b.id)?.set?.releaseDate ?? "";
      return setB.localeCompare(setA);
    });
  }

  const partial: CardSummary[] = [];
  for (const [key, list] of byName) {
    if (key.includes(query) || query.includes(key)) partial.push(...list);
  }
  return partial;
}

/**
 * Compatible printings of an exact name. An exact-name discovery stops at the
 * base name, so a concrete set filter needs this to find a printing such as
 * Charizard ex inside A2b. Exact names keep their primacy at the call site.
 */
export function compatiblePrintingsOf(name: string): CardSummary[] {
  const { byName } = loadIndex();
  const canonical = canonicalNameQuery(name);
  const query = normaliseName(canonical);
  if (!query || !byName.has(query)) return [];
  return [...byName.entries()]
    .filter(([key]) => key !== query && isPrintingOf(canonical, key))
    .flatMap(([, list]) => list);
}

export function getPocketExpansion(idOrName: string): { id: string; name: string } | undefined {
  const wanted = idOrName.trim().toLowerCase();
  const promo = PRINTED_PROMO.exec(wanted)?.[1]?.toLowerCase();
  const match = loadExpansions().find(
    (entry) =>
      entry.id.toLowerCase() === wanted ||
      entry.name.toLowerCase() === wanted ||
      (promo !== undefined && entry.id.toLowerCase() === `p${promo}`),
  );
  return match ? { id: match.id, name: match.name } : undefined;
}

export function getPocketCard(id: string): Card | undefined {
  // Accept differently cased input without changing package keys.
  return loadIndex().cards.get(id) ?? loadIndex().cards.get(id.toLowerCase());
}

