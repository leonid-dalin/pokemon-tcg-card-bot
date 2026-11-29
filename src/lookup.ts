import type { Card, CardSummary } from "./api/types.js";
import { OverloadedError } from "./api/limiter.js";
import { TcgdexError, type TcgdexClient } from "./api/tcgdex.js";
import { cardImage, priceField, renderCard, renderCardImage, type EmbedView } from "./render.js";
import { printedNumber, setIdForCode, setIdForSubsetCode } from "./printed.js";
import { isPrintingOf, normaliseName, rankPrintings, scoreCandidate, setIdMatches, setIdOf } from "./resolve.js";
import { indexedText } from "./text-search.js";
import { compatiblePrintingsOf, getPocketCard, pocketCandidates, searchPocketByName } from "./api/pocket.js";import { findExactCardName, findExactNames, isCardNameEnding } from "./text-search.js";
import { effectiveGame, type GamePreference } from "./game-preference.js";
import { isPocketCard, isPocketCardId, isPocketSet } from "./prizes.js";
import { isPocketHint, packageSetId, resolveSetHint, exactSetHint, setFamily, setRecency } from "./set-index.js";
import { SET_INDEX } from "./data/set-index.js";

export interface CardLookup {
  card: Card;
  /** Other same-name printings, capped by `alternateLimit`. */
  alternates: CardSummary[];
  /** Alternates eligible for printing buttons under the index wording check. */
  matchingPrintings?: CardSummary[];
  /** Source credit for this lookup's embeds. */
  attribution?: string;
  energyEmoji?: Record<string, string>;
  /** Requests a scan-only embed when the card has an image. */
  imageOnly?: true;
}

export interface LookupOptions {
  attribution?: string;
  energyEmoji?: Record<string, string>;
  alternateLimit?: number;
  /** Per-server game preference; forcing a game with a hint or exact ID always wins. */
  gamePreference?: { allowed: import("./settings-store.js").CardGameScope; default: import("./settings-store.js").CardGameDefault };
}

/**
 * Printings of what was asked for come first, newest first, because a newer
 * printing is the card the reader means. Everything else follows by name score.
 */
function orderForDisplay(ranked: CardSummary[], query: string): CardSummary[] {
  const byDisplay = (a: CardSummary, b: CardSummary): number => {
    const art = (b.image ? 1 : 0) - (a.image ? 1 : 0);
    if (art !== 0) return art;
    return setRecency(b.id) - setRecency(a.id);
  };
  const printings = ranked.filter((card) => isPrintingOf(query, card.name)).sort(byDisplay);
  const others = ranked
    .filter((card) => !isPrintingOf(query, card.name))
    .sort((a, b) => {
      const score = scoreCandidate(query, b.name) - scoreCandidate(query, a.name);
      return score !== 0 ? score : byDisplay(a, b);
    });
  return [...printings, ...others];
}

/**
 * Splits "kingdra swsh10" into a name and a trailing set hint when the last
 * word is an exact set code or id, and "chi-yu meg-31" into a name and the
 * printed code "meg 31". A word that ends real card names ("ex" is also
 * Expedition's code) never counts as a set.
 */
export function splitTrailingSet(query: string): { name: string; setHint: string } | undefined {
  const words = query.trim().split(/\s+/);
  if (words.length < 2) return undefined;
  const last = words[words.length - 1]!;
  const name = words.slice(0, -1).join(" ");
  const printed = /^(.+)-(\d{1,3}[a-z]?)$/i.exec(last);
  if (printed && exactSetHint(printed[1]!) && !isCardNameEnding(printed[1]!)) {
    return { name, setHint: `${printed[1]} ${printed[2]}` };
  }
  if (!exactSetHint(last) || isCardNameEnding(last)) return undefined;
  return { name, setHint: last };
}

/**
 * Looks up "name set" before the package's partial name match can answer for the
 * whole text. Returns undefined when the text has no trailing set. Otherwise the
 * set is binding, as in the pipe form, so the card may be absent: a printed code
 * addresses a card by id and skips name matching, so the card must still carry
 * the name that was typed.
 */
async function lookupTrailingSet(client: TcgdexClient, query: string, options: LookupOptions): Promise<{ lookup?: CardLookup } | undefined> {
  const split = splitTrailingSet(query);
  if (!split) return undefined;
  const found = await lookupCard(client, split.name, split.setHint, options);
  if (!found || !isPrintingOf(split.name, found.card.name)) return {};
  const hintToken = split.setHint.trim().split(/\s+/, 1)[0]!;
  const resolved = exactSetHint(hintToken) ?? resolveSetHint(split.setHint);
  if (!resolved || !setFamily(resolved).some((setId) => {
    const cardSetId = normaliseName(setIdOf(found.card.id));
    return cardSetId === normaliseName(setId) || cardSetId === normaliseName(packageSetId(setId));
  })) return {};
  return { lookup: found };
}

/** Within each match tier, the hinted set's own cards come before its subsets'. */
function hintedSetFirst(ordered: CardSummary[], query: string, setId: string): CardSummary[] {
  const tier = (card: CardSummary) => (isPrintingOf(query, card.name) ? 0 : 1);
  const own = (card: CardSummary) => (normaliseName(setIdOf(card.id)) === normaliseName(setId) ? 0 : 1);
  return ordered
    .map((card, index) => ({ card, index }))
    .sort((a, b) => tier(a.card) - tier(b.card) || own(a.card) - own(b.card) || a.index - b.index)
    .map((entry) => entry.card);
}

// Locale fallback order for card responses without displayable prices.
const PRICE_LOCALES = ["en", "fr", "de", "es", "it", "pt"] as const;

/** Returns the original card or the first locale response with displayable prices. */
async function withEnglishPricing(client: TcgdexClient, card: Card): Promise<Card> {
  if (priceField(card)) return card;
  for (const lang of PRICE_LOCALES.slice(1)) {
    try {
      const alternate = await client.getCard(card.id, lang);
      if (priceField(alternate)) return alternate;
    } catch {
      // Continue to the next locale after a lookup failure.
    }
  }
  return card;
}

/**
 * Other printings of the card asked for, in display order. Without a query the
 * same-name filter applies, which the Pocket and by-id paths rely on.
 */
function toLookup(
  card: Card,
  candidates: CardSummary[],
  attribution: string | undefined,
  energyEmoji?: Record<string, string>,
  limit = 10,
  query?: string,
): CardLookup {
  const name = normaliseName(card.name);
  const alternates = candidates
    .filter((entry) => entry.id !== card.id && (normaliseName(entry.name) === name || (query ? isPrintingOf(query, entry.name) : false)))
    .slice(0, limit);
  return { card, alternates, matchingPrintings: printingsForButtons(card, alternates), ...(attribution ? { attribution } : {}), ...(energyEmoji ? { energyEmoji } : {}) };
}

/**
 * Keeps alternates with the same normalised indexed wording.
 * If the primary card is absent from the index, keeps all supplied alternates.
 */
export function printingsForButtons(card: Card, candidates: CardSummary[]): CardSummary[] {
  const alternates = candidates.filter((entry) => entry.id !== card.id);
  const primary = indexedText(card.id);
  if (primary === undefined) return alternates;
  return alternates.filter((entry) => indexedText(entry.id) === primary);
}

// Set IDs may contain hyphens; local IDs include letters and punctuation.
const SET_IDS = new Set(SET_INDEX.map((entry) => normaliseName(entry.id)));
const LOCAL_ID = /^[a-z0-9.!%]{1,8}$/i;
export const CARD_ID = /^[a-z0-9.]+(?:-[a-z0-9.]+)*-[a-z0-9.!%]{1,8}$/i;
/** Candidate ids a printed form may address, in data-backed precedence. */
const printedCandidates = (value: string): string[] => {
  const trimmed = value.trim();
  const promo = /^p[-\s]?([a-c])\s+([0-9]{1,3})$/i.exec(trimmed);
  const pocket = /^([abc][0-9]{1,2}[a-z]?)\s+([0-9]{1,3}[a-z]?)$/i.exec(trimmed);
  const coded = /^([a-z0-9:.]{2,7})\s+([a-z]{0,3}[0-9]{1,3}[a-z]?)$/i.exec(trimmed);
  const candidates = [promo ? `p${promo[1]}-${promo[2]}` : "", pocket ? `${pocket[1]}-${pocket[2]}` : ""];
  if (coded) {
    // Gallery footers drop the subset suffix ("BRS TG23" for swsh9tg), so the
    // number's own prefix identifies the subset the card lives in.
    const gallery = /^([a-z]+)([0-9]{1,3})$/i.exec(coded[2]!);
    const subset = gallery ? setIdForSubsetCode(`${coded[1]}:${gallery[1]}`) : undefined;
    if (subset) candidates.push(`${subset}-${coded[2]}`);
    const setId = setIdForCode(coded[1]!) ?? (SET_IDS.has(normaliseName(coded[1]!)) ? coded[1]! : undefined);
    if (setId) candidates.push(`${setId}-${coded[2]}`);
  }
  return candidates.filter(Boolean);
};

/** The printed code, such as "C1 168", addresses the same card as "c1-168". */
const printedAsId = (value: string): string => {
  const candidates = printedCandidates(value);
  if (candidates.length === 0) return value.trim();
  // Package records zero-pad three-digit numbers, so "A1 36" addresses "a1-036".
  const paddedCandidates = candidates.map((id) => {
    const at = id.lastIndexOf("-");
    const number = id.slice(at + 1);
    if (!/^\d{1,2}$/.test(number)) return [id];
    const padded = `${id.slice(0, at)}-${number.padStart(3, "0")}`;
    return getPocketCard(padded) !== undefined && getPocketCard(id) === undefined ? [padded, id] : [id];
  });
  const flattened = paddedCandidates.flat();
  // B2 is genuinely ambiguous: the physical code B2 (Base Set 2) and the Pocket
  // set b2 (Fantastical Parade) print identically, so either choice breaks one
  // footer round-trip. The package wins to keep the whole Pocket catalogue
  // addressable from its own printed codes.
  const inPackage = flattened.find((id) => getPocketCard(id) !== undefined);
  if (inPackage) return inPackage;
  const indexed = flattened.find((id) => {
    const at = id.lastIndexOf("-");
    return SET_IDS.has(normaliseName(id.slice(0, at)));
  });
  return indexed ?? flattened[0]!;
};

export const isCardId = (value: string): boolean => {
  value = printedAsId(value.trim());
  if (SET_IDS.has(normaliseName(value))) return false;
  const at = value.lastIndexOf("-");
  if (at <= 0 || at === value.length - 1) return false;
  const local = value.slice(at + 1);
  if (!LOCAL_ID.test(local)) return false;
  const setId = value.slice(0, at);
  // Newer physical sets can be absent from the checked-in index. Their card ids
  // still address an upstream record once the set part is numbered.
  const unindexedPhysical = /\d/.test(setId) && !isPocketSet(setId) && /^\d{1,3}[a-z]?$/i.test(local);
  return SET_IDS.has(normaliseName(setId)) || getPocketCard(value) !== undefined || unindexedPhysical;
};

/** Source credit for cards loaded from the Pocket package. */
export const POCKET_ATTRIBUTION = "Pocket card data from pokemon-tcg-pocket-cards · github.com/PocketDecks/pokemon-tcg-pocket-cards";

// Resolve against the package; use the hint's subset when it contains a match.
// requireSet keeps a concrete set hint from widening to unrelated package results.
function lookupPocket(
  query: string,
  setHint: string | undefined,
  options: LookupOptions,
  requireSet = false,
  requiredSetId?: string,
): CardLookup | undefined {
  const all = pocketCandidates(query);
  if (all.length === 0) return undefined;

  const hint = setHint && !isPocketHint(setHint) ? setHint.trim().toLowerCase() : undefined;
  // Exact-name discovery stops at the base name, so a concrete set filter needs
  // compatible printings as well. Exact cards stay first for unhinted requests.
  const poolSource = hint || requiredSetId
    ? [...all, ...compatiblePrintingsOf(query).filter((card) => !all.some((row) => row.id.toLowerCase() === card.id.toLowerCase()))]
    : all;
  // A resolved Pocket set arrives in set-index form (A1, P-A); the package uses a1, pa.
  const required = requiredSetId?.toLowerCase().replace(/-/g, "");
  const filtered = required
    ? poolSource.filter((summary) => {
        const card = getPocketCard(summary.id);
        return (card?.set?.id ?? "").toLowerCase() === required;
      })
    : hint
      ? poolSource.filter((summary) => {
          const card = getPocketCard(summary.id);
          const setId = (card?.set?.id ?? "").toLowerCase();
          const setName = (card?.set?.name ?? "").toLowerCase();
          return setId === hint || setName.includes(hint);
        })
      : all;
  const pool = filtered.length > 0 ? filtered : requireSet && (hint || required) ? [] : poolSource;

  const [primary] = pool;
  if (!primary) return undefined;
  const card = getPocketCard(primary.id);
  if (!card) return undefined;
  return toLookup(card, pool, POCKET_ATTRIBUTION, options.energyEmoji, options.alternateLimit);
}

/**
 * Resolves an exact ID through TCGdex, then the Pocket package.
 * Returns undefined for an unknown ID; propagates unresolved upstream failures.
 */
export async function lookupById(
  client: TcgdexClient,
  id: string,
  options: LookupOptions = {},
): Promise<CardLookup | undefined> {
  // Callers pass autocomplete values and typed queries alike; printed forms such
  // as "P-C 1" address the same card as "pc-001".
  id = printedAsId(id);
  // Preserve upstream failures while checking whether the package has the card.
  let tcgdexCard: Card | undefined;
  let outage: unknown;
  try {
    tcgdexCard = await client.getCard(id);
  } catch (error) {
    if (!isMissing(error)) outage = error;
  }
  // Physical printed numbers drop leading zeros ("PRE 73"), but modern sets store
  // them padded ("sv08.5-073") while older sets do not ("bw3-101").
  const at = id.lastIndexOf("-");
  const number = id.slice(at + 1);
  if (!tcgdexCard && outage === undefined && /^\d{1,2}$/.test(number)) {
    const padded = `${id.slice(0, at)}-${number.padStart(3, "0")}`;
    try {
      tcgdexCard = await client.getCard(padded);
      if (tcgdexCard) id = padded;
    } catch (error) {
      if (!isMissing(error)) outage = error;
    }
  }
  const pocketCard = tcgdexCard ? undefined : getPocketCard(id);
  const pinned = tcgdexCard ?? pocketCard;
  if (!pinned) {
    if (outage !== undefined) throw outage;
    return undefined;
  }

  // Package cards use package alternates to keep the source catalogue consistent.
  const candidates = pocketCard
    ? pocketCandidates(pinned.name)
    : await client.searchByName(pinned.name).catch(() => []);
  return toLookup(pinned, candidates, pocketCard ? POCKET_ATTRIBUTION : options.attribution, options.energyEmoji, options.alternateLimit);
}

// Supported accent substitutions for an empty literal name search.
const ACCENTS: { from: RegExp; to: string }[] = [
  { from: /\bpokemon\b/gi, to: "Pokémon" },
  { from: /\bpoke(?=[A-Z0-9]|\s|$)/gi, to: "Poké" },
  { from: /\bflabebe\b/gi, to: "Flabébé" },
  { from: /\bcafe\b/gi, to: "Café" },
];

const HAS_ACCENT = /[éèêëáàâäíìîïóòôöúùûüñç]/i;

/** Generates supported accented spellings unless the query already has an accent. */
export function accentVariants(query: string): string[] {
  if (HAS_ACCENT.test(query)) return [];
  const variants = new Set<string>();
  for (const { from, to } of ACCENTS) {
    const variant = query.replace(from, to);
    if (variant !== query) variants.add(variant);
  }
  return [...variants];
}

/** Searches literally, then returns the first non-empty accented-variant result. */
export async function searchWithAccents(client: TcgdexClient, query: string): Promise<CardSummary[]> {
  const literal = await client.searchByName(query);
  if (literal.length > 0) return literal;
  for (const variant of accentVariants(query)) {
    const hits = await client.searchByName(variant).catch(() => []);
    if (hits.length > 0) return hits;
  }
  return literal;
}

/**
 * Exact-name cards in a concrete set from the provider, independent of the
 * local wording index. A short name can sit past the upstream search cap, but
 * the provider's set listing reaches it without loosening the set constraint.
 */
export async function exactNamesInSet(
  client: TcgdexClient,
  name: string,
  setId: string,
): Promise<{ id: string; name: string }[]> {
  const wanted = normaliseName(name);
  if (!wanted) return [];
  if (typeof client.getSet !== "function") return [];
  const detail = await client.getSet(setId).catch((error: unknown) => {
    // A temporary refusal must reach the caller, not become an empty result.
    if (error instanceof OverloadedError) throw error;
    return undefined;
  });
  const cards = (detail as { cards?: { id: string; name: string }[] } | undefined)?.cards ?? [];
  return cards
    .filter((card: { id: string; name: string }) => normaliseName(card.name) === wanted)
    .map((card: { id: string; name: string }) => ({ id: card.id, name: card.name }));
}

/**
 * Resolves a name with an optional set hint or exact card ID.
 * Returns undefined when the name or hint cannot be resolved.
 */
export async function lookupCard(
  client: TcgdexClient,
  query: string,
  setHint?: string,
  options: LookupOptions = {},
): Promise<CardLookup | undefined> {
  // Exact card IDs bypass name and set matching, including printed code forms.
  if (setHint && isCardId(setHint.trim())) {
    return lookupById(client, printedAsId(setHint.trim()), options);
  }
  if (isCardId(query.trim())) {
    return lookupById(client, printedAsId(query.trim()), options);
  }

  // An explicit hint resolves before the default game or the short-name shortcut.
  const pocketOnly = setHint ? isPocketHint(setHint) : false;
  const resolved = setHint && !pocketOnly ? resolveSetHint(setHint) : undefined;
  if (setHint && !pocketOnly && !resolved) return undefined;
  const hintPocketSet = resolved !== undefined && isPocketSet(resolved);
  const requireResolved = hintPocketSet;
  const requireArg = requireResolved ? packageSetId(resolved) : undefined;
  if (pocketOnly) {
    if (normaliseName(query).length < 2 && !pocketCandidates(query).some((card) => normaliseName(card.name) === normaliseName(query))) return undefined;
    return lookupPocket(query, setHint, options);
  }

  // A one-character name cannot be resolved by upstream search: TCGdex treats it
  // as a substring filter and returns unrelated cards first. A real card with
  // that exact name ("N") resolves through the local index by its id instead.
  if (normaliseName(query).length < 2) {
    if (resolved) {
      const family = new Set(setFamily(resolved).map(normaliseName));
      const local = findExactNames(query).filter((card) => family.has(normaliseName(setIdOf(card.id))));
      let provider: { id: string; name: string }[] = [];
      try {
        provider = (await Promise.all([...family].map((id) => exactNamesInSet(client, query, id)))).flat();
      } catch (error) {
        if (!(error instanceof OverloadedError) || local.length === 0) throw error;
      }
      const inSet = [...local, ...provider].filter((card) => family.has(normaliseName(setIdOf(card.id))));
      const chosen = inSet.sort((a, b) => {
        const number = (id: string) => Number(/(\d+)[a-z]?$/i.exec(id)?.[1] ?? 0);
        return number(b.id) - number(a.id) || b.id.localeCompare(a.id);
      })[0];
      if (!chosen) return undefined;
      const found = await lookupById(client, chosen.id, options);
      if (!found || !family.has(normaliseName(setIdOf(found.card.id)))) return undefined;
      return found;
    }
    const shortGame = effectiveGame(options.gamePreference);
    const pocket = shortGame === "ptcg" ? undefined : getPocketCard(query.trim());
    if (pocket) return toLookup(pocket, pocketCandidates(pocket.name), POCKET_ATTRIBUTION, options.energyEmoji, options.alternateLimit);
    if (shortGame === "pocket") return undefined;
    const exact = findExactCardName(query);
    if (!exact) return undefined;
    return lookupById(client, exact.id, options);
  }

  // An explicit Pocket set hint is a game choice: it overrides a physical-only
  // preference, while without a preference the TCGdex path and its package
  // fallback keep their existing behaviour.
  const preference = options.gamePreference;
  const viaSet = setHint ? undefined : await lookupTrailingSet(client, query, options);
  if (viaSet !== undefined) return viaSet.lookup;
  if (hintPocketSet && preference) return lookupPocket(query, setHint, options, true, requireArg);
  const forcedPhysical = Boolean(setHint) && !hintPocketSet;
  const game = forcedPhysical ? "ptcg" : effectiveGame(preference);
  if (!forcedPhysical && preference?.allowed === "pocket") return lookupPocket(query, setHint, options, requireResolved, requireArg);

  // The preference's default game applies only to unhinted names, and only when the
  // package has the exact requested name; partial package matches must not win.
  if (game === "pocket" && !setHint) {
    const pocket = lookupPocket(query, undefined, options);
    if (pocket && normaliseName(pocket.card.name) === normaliseName(query)) return pocket;
  }
  const summaries = await searchWithAccents(client, query);
  const scoped = game === "both"
    ? summaries
    : summaries.filter((card) => isPocketCard(card as Card) === (game === "pocket"));
  const matched = scoped.filter(Boolean) as CardSummary[];
  const family = resolved ? new Set(setFamily(resolved).map(normaliseName)) : undefined;
  const familyMatched = family ? matched.filter((card) => family.has(normaliseName(setIdOf(card.id)))) : matched;
  const ranked = rankPrintings(familyMatched, query);

  // Try the package when TCGdex has no matching candidates and the server allows it.
  if (ranked.length === 0) {
    if (game === "ptcg" || forcedPhysical) return undefined;
    // A concrete hint stays a requirement here: an empty filtered set must not
    // widen to every package printing.
    return lookupPocket(query, setHint, options, requireResolved, requireArg);
  }

  const preferred = game === "both"
    ? ranked
    : ranked.filter((card) => isPocketCard(card as Card) === (game === "pocket"));
  const pool = game === "both" && preferred.length === 0 ? ranked : preferred;
  const displayed = orderForDisplay(pool, query);
  const ordered = resolved ? hintedSetFirst(displayed, query, resolved) : displayed;
  const [primary] = ordered;
  if (!primary) return undefined;

  const card = await withEnglishPricing(client, await client.getCard(primary.id));
  return toLookup(card, ordered, options.attribution, options.energyEmoji, options.alternateLimit, query);
}

/** Enables scan-only output only when the requested card has an image. */
export function isImageOnly(lookup: CardLookup): boolean {
  return lookup.imageOnly === true && cardImage(lookup.card) !== undefined;
}

/** Builds one embed, adding alternate printing labels to a normal card reply. */
export function lookupEmbeds(lookup: CardLookup): EmbedView[] {
  const options = {
    ...(lookup.attribution ? { attribution: lookup.attribution } : {}),
    ...(lookup.energyEmoji ? { energyEmoji: lookup.energyEmoji } : {}),
  };
  if (isImageOnly(lookup)) {
    return [renderCardImage(lookup.card, options)];
  }
  const view = renderCard(lookup.card, options);
  if (lookup.alternates.length === 0) return [view];

  const seen = new Set<string>();
  const ids = lookup.alternates
    .filter((card) => (seen.has(card.id) ? false : (seen.add(card.id), true)))
    .map((card) => `\`${printedNumber(card.id)}\``)
    .join(", ");
  return [{ ...view, fields: [...view.fields, { name: "Other printings", value: ids }] }];
}

/** Identifies a TCGdex 404 response. */
export function isMissing(error: unknown): boolean {
  return error instanceof TcgdexError && error.status === 404;
}

/**
 * Searches for candidates after removing the query's final word.
 * Single-word queries and failed searches return an empty list.
 */
export async function suggestNames(
  client: TcgdexClient,
  query: string,
  limit = 3,
  options: { gamePreference?: GamePreference; setHint?: string } = {},
): Promise<CardSummary[]> {
  const words = query.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return [];
  const shortened = words.slice(0, -1).join(" ");
  try {
    const cards = await client.searchByName(shortened);
    const hint = options.setHint;
    const resolvedHint = hint ? resolveSetHint(hint) : undefined;
    const hintedGame = hint
      ? isPocketHint(hint) || (resolvedHint !== undefined && isPocketSet(resolvedHint)) ? "pocket" : "ptcg"
      : undefined;
    const game = hintedGame ?? effectiveGame(options.gamePreference);
    let scoped = game === "both" ? cards : cards.filter((card) => isPocketCardId(card.id) === (game === "pocket"));
    if (resolvedHint) {
      const family = new Set(setFamily(resolvedHint).map(normaliseName));
      scoped = scoped.filter((card) => family.has(normaliseName(setIdOf(card.id))));
    }
    return orderForDisplay(rankPrintings(scoped, shortened), shortened).slice(0, limit);
  } catch {
    return [];
  }
}
