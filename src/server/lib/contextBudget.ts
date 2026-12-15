/**
 * Byte-budgeted prompt assembly for managed work context (5B).
 *
 * The budget is measured in UTF-8 bytes, never UTF-16 code units. All
 * slicing goes through `truncateUtf8`, which cuts on grapheme-cluster
 * boundaries (`Intl.Segmenter`, with a code-point walk as fallback), so
 * a cut can never split a surrogate pair, a multi-byte sequence, a
 * combining sequence, a ZWJ emoji, or a regional-indicator pair into
 * invalid or visibly broken UTF-8. Section assembly is deterministic: mandatory items are reserved
 * first and are never truncated — when mandatory content alone exceeds
 * the budget the assembler throws `ContextBudgetExceededError` so the
 * caller can return a typed hold for human consolidation instead of a
 * silently truncated instruction. Optional items are then admitted in
 * (section priority, item priority) order; builders supply history items
 * newest-first by allocation priority, which evicts the oldest first.
 * Kept items always render in array (chronological) order.
 */

export const WORK_PROMPT_BUDGET_BYTES = 24 * 1024;

function codePointBytes(codePoint: number): number {
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  // Lone surrogates (0xD800–0xDFFF) encode as U+FFFD under UTF-8, three
  // bytes — the same width this branch assigns, so counts stay exact.
  if (codePoint < 0x1_0000) return 3;
  return 4;
}

export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (const char of text) {
    bytes += codePointBytes(char.codePointAt(0) ?? 0xfffd);
  }
  return bytes;
}

let graphemeSegmenter: Intl.Segmenter | null | undefined;

function getGraphemeSegmenter(): Intl.Segmenter | null {
  if (graphemeSegmenter === undefined) {
    graphemeSegmenter =
      typeof Intl !== 'undefined' && 'Segmenter' in Intl
        ? new Intl.Segmenter('en', { granularity: 'grapheme' })
        : null;
  }
  return graphemeSegmenter;
}

/**
 * Longest prefix of `text` fitting in `maxBytes` UTF-8 bytes, cut only
 * on grapheme-cluster boundaries: combining marks stay with their base,
 * ZWJ emoji sequences and regional-indicator flag pairs stay whole.
 * Byte widths are summed per cluster (identical totals to the
 * code-point walk); without `Intl.Segmenter` the walk falls back to
 * code points, which still never splits a surrogate pair or a
 * multi-byte sequence. Lone surrogates pass through as single units
 * (3 bytes, matching UTF-8 replacement width).
 */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  let bytes = 0;
  let end = 0;
  const segmenter = getGraphemeSegmenter();
  if (segmenter !== null) {
    for (const part of segmenter.segment(text)) {
      const width = utf8ByteLength(part.segment);
      if (bytes + width > maxBytes) break;
      bytes += width;
      end = part.index + part.segment.length;
    }
    return text.slice(0, end);
  }
  for (const char of text) {
    const width = codePointBytes(char.codePointAt(0) ?? 0xfffd);
    if (bytes + width > maxBytes) break;
    bytes += width;
    end += char.length;
  }
  return text.slice(0, end);
}

/** Thrown when mandatory content alone exceeds the prompt budget. */
export class ContextBudgetExceededError extends Error {
  readonly budgetBytes: number;
  readonly mandatoryBytes: number;

  constructor(mandatoryBytes: number, budgetBytes: number) {
    super(
      `Mandatory context content is ${mandatoryBytes} bytes, exceeding the ${budgetBytes}-byte prompt budget`,
    );
    this.name = 'ContextBudgetExceededError';
    this.mandatoryBytes = mandatoryBytes;
    this.budgetBytes = budgetBytes;
  }
}

export interface PromptSectionItem {
  text: string;
  /** Mandatory items are reserved whole, before every optional item. */
  mandatory?: boolean;
  /**
   * A truncatable optional item is cut (grapheme safe) to the remaining
   * budget instead of being dropped whole — for one large quoted text
   * (issue description/acceptance), where a prefix beats absence.
   */
  truncatable?: boolean;
  /**
   * Allocation priority within descending importance: lower allocates
   * earlier. Builders pass newest-first ranks for history so the oldest
   * items are evicted first. Rendering always follows array order.
   */
  priority?: number;
}

export interface PromptSection {
  id: string;
  /** Render order in the final prompt (brief section order). */
  order: number;
  title?: string;
  /** Section-level mandatory: every item in it is reserved whole. */
  mandatory?: boolean;
  /** Allocation priority across sections: lower allocates earlier. */
  priority?: number;
  items: PromptSectionItem[];
}

export interface AssembledPrompt {
  prompt: string;
  /** Optional items not included, keyed by section id (only counts > 0). */
  omitted: Record<string, number>;
  /** Items rendered per section id (truncated items count as included). */
  included: Record<string, number>;
  mandatoryBytes: number;
  totalBytes: number;
}

export interface AssembleOptions {
  /**
   * Note appended after all sections when anything was omitted. Its
   * worst-case size (counts rendered as 99999) is reserved up front so
   * the note itself can never push the prompt over budget.
   */
  omittedNote?: (omitted: Record<string, number>) => string;
}

interface IncludedItem {
  section: PromptSection;
  item: PromptSectionItem;
  /** Rendered text (the full item text, or its truncated form). */
  text: string;
}

function renderSections(
  sections: readonly PromptSection[],
  included: readonly IncludedItem[],
  trailingNote: string | null,
): string {
  const bySection = new Map<string, string[]>();
  for (const entry of included) {
    const lines = bySection.get(entry.section.id) ?? [];
    lines.push(entry.text);
    bySection.set(entry.section.id, lines);
  }
  const blocks: string[] = [];
  for (const section of sections) {
    const lines = bySection.get(section.id);
    if (lines === undefined || lines.length === 0) continue;
    blocks.push(section.title !== undefined ? [section.title, ...lines].join('\n') : lines.join('\n'));
  }
  if (trailingNote !== null && trailingNote !== '') blocks.push(trailingNote);
  return blocks.join('\n\n');
}

export function assemblePromptSections(
  inputSections: readonly PromptSection[],
  budgetBytes: number = WORK_PROMPT_BUDGET_BYTES,
  options: AssembleOptions = {},
): AssembledPrompt {
  const sections = [...inputSections].sort((a, b) => a.order - b.order);

  const isMandatory = (section: PromptSection, item: PromptSectionItem): boolean =>
    section.mandatory === true || item.mandatory === true;

  // Reserve mandatory content first, whole. Sections render in array
  // order, so included entries are re-sorted by render position at the end.
  const included: IncludedItem[] = [];
  for (const section of sections) {
    for (const item of section.items) {
      if (isMandatory(section, item)) included.push({ section, item, text: item.text });
    }
  }
  const mandatoryPrompt = renderSections(sections, included, null);
  const mandatoryBytes = utf8ByteLength(mandatoryPrompt);
  if (mandatoryBytes > budgetBytes) {
    throw new ContextBudgetExceededError(mandatoryBytes, budgetBytes);
  }

  const optional: Array<{ section: PromptSection; item: PromptSectionItem; index: number }> = [];
  sections.forEach((section) => {
    section.items.forEach((item, index) => {
      if (!isMandatory(section, item)) optional.push({ section, item, index });
    });
  });
  optional.sort((a, b) => {
    const sectionPriority =
      (a.section.priority ?? a.section.order) - (b.section.priority ?? b.section.order);
    if (sectionPriority !== 0) return sectionPriority;
    const itemPriority = (a.item.priority ?? a.index) - (b.item.priority ?? b.index);
    if (itemPriority !== 0) return itemPriority;
    if (a.section.order !== b.section.order) return a.section.order - b.section.order;
    return a.index - b.index;
  });

  // Reserve the omitted-history note (worst-case digit width) only when
  // optional content exists to omit; otherwise no bytes are held back.
  let noteReserve = 0;
  if (options.omittedNote !== undefined && optional.length > 0) {
    const sample: Record<string, number> = {};
    for (const section of sections) sample[section.id] = 99999;
    // Two separator bytes for the extra block, matching renderSections.
    noteReserve = utf8ByteLength(options.omittedNote(sample)) + 2;
  }
  const optionalLimit = budgetBytes - noteReserve;

  for (const candidate of optional) {
    const trial: IncludedItem[] = [...included, { ...candidate, text: candidate.item.text }];
    if (currentBytesWith(trial) <= optionalLimit) {
      included.push({ ...candidate, text: candidate.item.text });
      continue;
    }
    if (candidate.item.truncatable === true) {
      const truncated = fitTruncatable(sections, included, candidate, optionalLimit);
      if (truncated !== null) included.push(truncated);
    }
  }

  function currentBytesWith(entries: readonly IncludedItem[]): number {
    return utf8ByteLength(renderSections(sections, entries, null));
  }

  // Render in section/array order regardless of allocation order.
  const renderRank = new Map<string, number>();
  sections.forEach((section, sectionIndex) => {
    section.items.forEach((item, itemIndex) => {
      renderRank.set(`${sectionIndex}:${itemIndex}`, sectionIndex * 100_000 + itemIndex);
    });
  });
  const ordered = [...included].sort((a, b) => {
    const rankOf = (entry: IncludedItem): number =>
      renderRank.get(
        `${sections.indexOf(entry.section)}:${entry.section.items.indexOf(entry.item)}`,
      ) ?? 0;
    return rankOf(a) - rankOf(b);
  });

  const includedCounts: Record<string, number> = {};
  for (const entry of ordered) {
    includedCounts[entry.section.id] = (includedCounts[entry.section.id] ?? 0) + 1;
  }
  const omitted: Record<string, number> = {};
  for (const section of sections) {
    const optionalCount = section.items.filter((item) => !isMandatory(section, item)).length;
    const includedOptional = ordered.filter(
      (entry) => entry.section === section && !isMandatory(entry.section, entry.item),
    ).length;
    const missing = optionalCount - includedOptional;
    if (missing > 0) omitted[section.id] = missing;
  }

  const note =
    options.omittedNote !== undefined && Object.keys(omitted).length > 0
      ? options.omittedNote(omitted)
      : null;
  const prompt = renderSections(sections, ordered, note);
  const totalBytes = utf8ByteLength(prompt);
  // Defensive: the reserve bounds the note in every realistic count
  // range; if a pathological count ever outgrew it, drop the note rather
  // than breach the budget — the counts stay available structured-side.
  const finalPrompt = totalBytes <= budgetBytes ? prompt : renderSections(sections, ordered, null);
  return {
    prompt: finalPrompt,
    omitted,
    included: includedCounts,
    mandatoryBytes,
    totalBytes: utf8ByteLength(finalPrompt),
  };

  function fitTruncatable(
    secs: readonly PromptSection[],
    current: readonly IncludedItem[],
    candidate: { section: PromptSection; item: PromptSectionItem },
    limit: number,
  ): IncludedItem | null {
    const marker = '\n[truncated to fit the context budget]';
    const fits = (text: string): boolean =>
      utf8ByteLength(renderSections(secs, [...current, { ...candidate, text }], null)) <= limit;
    if (!fits(marker)) return null;
    // Binary search the largest byte prefix whose render (with the
    // marker) fits; truncateUtf8 keeps every prefix grapheme safe.
    let low = 0;
    let high = utf8ByteLength(candidate.item.text);
    while (low < high) {
      const mid = Math.floor((low + high + 1) / 2);
      if (fits(truncateUtf8(candidate.item.text, mid) + marker)) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    if (low === 0) return null;
    return { ...candidate, text: truncateUtf8(candidate.item.text, low) + marker };
  }
}

/**
 * UTF-8 byte size of each required snapshot field at approval time, for
 * field-specific oversized-snapshot guidance. Criteria and artifact
 * roles are summed over their rendered lines by the caller-facing shape
 * here (id + text / role + kind) so the numbers track the prompt lines.
 */
export function snapshotRequiredFieldBytes(snapshot: {
  objective: string;
  description?: string;
  exclusions?: readonly string[];
  criteria: readonly { id: string; text: string }[];
  requiredArtifactRoles: readonly { role: string; kind: string }[];
  projectGuidanceBodyMd?: string;
}): { field: string; bytes: number }[] {
  const fields: { field: string; bytes: number }[] = [
    { field: 'objective', bytes: utf8ByteLength(snapshot.objective) },
    {
      field: 'description',
      bytes: utf8ByteLength(snapshot.description ?? ''),
    },
    {
      field: 'exclusions',
      bytes: (snapshot.exclusions ?? []).reduce(
        (sum, line) => sum + utf8ByteLength(line) + 1,
        0,
      ),
    },
    {
      field: 'criteria',
      bytes: snapshot.criteria.reduce(
        (sum, criterion) => sum + utf8ByteLength(`- [${criterion.id}] ${criterion.text}`) + 1,
        0,
      ),
    },
    {
      field: 'requiredArtifactRoles',
      bytes: snapshot.requiredArtifactRoles.reduce(
        (sum, role) => sum + utf8ByteLength(`- ${role.role}: ${role.kind}`) + 1,
        0,
      ),
    },
  ];
  if ((snapshot.projectGuidanceBodyMd ?? '') !== '') {
    fields.push({
      field: 'projectGuidanceBodyMd',
      bytes: utf8ByteLength(snapshot.projectGuidanceBodyMd ?? ''),
    });
  }
  return fields.sort((a, b) => b.bytes - a.bytes);
}
