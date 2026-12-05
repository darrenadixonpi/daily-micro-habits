import { assignedItem, getContentItem } from '../content/content_repository';
import type { A1Word, ContentItem } from '../content/content_types';
import type { SqlExecutor } from '../platform/sql_executor';
import { readAllSettings, readInternalValue, writeInternalValue } from '../settings/settings_repository';
import { addDays, daysBetween } from '../time/logical_day';
import { sentenceUsesWord, A1_SENTENCE_MAX_LENGTH, type A1Response } from './a1_word';
import { recordCompletion } from './task_completion_repository';

/**
 * A1 rolling practice window (spec Section 2, decisions I1–I4).
 *
 * A word stays in A1 until it has `sentencesPerWord` sentences, at most one per logical day:
 * the first sentence on the day it is served, then one practice sentence on each later day
 * the user writes one. The window is derived from task_completion rows, so a skipped day
 * pauses it instead of losing a word. At most `sentencesPerWord − 1` practice words are
 * shown (oldest first); any others wait their turn. Excluded (reported) words leave at once.
 *
 * Upgrade rule (decision I6): on the first launch with the window, only the most recent
 * N − 1 words that already have a sentence join it, and practice starts the next day, so an
 * existing backlog neither delays new words indefinitely nor reopens a finished morning.
 */
export const A1_SENTENCES_PER_WORD_KEY = 'a1.sentences_per_word';
export const A1_SENTENCES_PER_WORD_DEFAULT = 4;

export function sentencesPerWord(executor: SqlExecutor): number {
  const raw = Number(readAllSettings(executor).get(A1_SENTENCES_PER_WORD_KEY) ?? A1_SENTENCES_PER_WORD_DEFAULT);
  return Number.isFinite(raw) ? Math.min(5, Math.max(1, Math.round(raw))) : A1_SENTENCES_PER_WORD_DEFAULT;
}

export interface A1PracticeWord {
  readonly item: ContentItem<'A1'>;
  /** Sentences written on earlier days (1 = only the first one). */
  readonly sentencesBefore: number;
  /** The sentences written on earlier days, oldest first. */
  readonly earlierSentences: readonly string[];
  /** Today's practice sentence, if written. */
  readonly todaySentence: string | null;
  /** The example shown today: a new one each practice day where the word has extra examples. */
  readonly example: string;
}

interface CountRow {
  readonly content_item_id: string;
  readonly n: number;
  readonly first: string;
}

export const A1_WINDOW_STATE_KEY = 'a1_practice_window';

/** Words whose first sentence is on or after `from` can enter the window; practice shows from `start`. */
export interface A1WindowState {
  readonly from: string;
  readonly start: string;
}

const NO_LIMIT: A1WindowState = { from: '0000-01-01', start: '0000-01-01' };

function windowState(executor: SqlExecutor): A1WindowState {
  const stored = readInternalValue(executor, A1_WINDOW_STATE_KEY) as Partial<A1WindowState> | undefined;
  return stored && typeof stored.from === 'string' && typeof stored.start === 'string' ? { from: stored.from, start: stored.start } : NO_LIMIT;
}

/** Records the window's starting point once (daily cycle, first launch with the window). */
export function initA1PracticeWindow(executor: SqlExecutor, today: string, perWord: number = sentencesPerWord(executor)): A1WindowState {
  const stored = readInternalValue(executor, A1_WINDOW_STATE_KEY) as Partial<A1WindowState> | undefined;
  if (stored && typeof stored.from === 'string' && typeof stored.start === 'string') return { from: stored.from, start: stored.start };
  const recent = executor.all<{ first: string }>(
    `SELECT min(date) AS first FROM task_completion WHERE module = 'A1' AND content_item_id IS NOT NULL
      GROUP BY content_item_id ORDER BY first DESC LIMIT ?`,
    [Math.max(1, perWord - 1)],
  );
  const oldest = recent[recent.length - 1];
  const state: A1WindowState = oldest ? { from: oldest.first, start: addDays(today, 1) } : { from: NO_LIMIT.from, start: today };
  writeInternalValue(executor, A1_WINDOW_STATE_KEY, state);
  return state;
}

function parseSentence(json: string | null): string {
  return json ? String((JSON.parse(json) as Partial<A1Response>).sentence ?? '') : '';
}

/** The example for a practice day: extra_examples in turn, falling back to the main example. */
export function practiceExample(word: A1Word, sentencesBefore: number): string {
  const extra = word.extra_examples ?? [];
  return extra.length > 0 ? (extra[(sentencesBefore - 1) % extra.length] ?? word.example_sentence) : word.example_sentence;
}

/** Words that need a practice sentence on `date`, oldest first. Stable through the day. */
export function a1PracticeWords(executor: SqlExecutor, date: string, perWord: number = sentencesPerWord(executor)): A1PracticeWord[] {
  const limits = windowState(executor);
  if (perWord <= 1 || date < limits.start) return [];
  const rows = executor.all<CountRow>(
    `SELECT tc.content_item_id AS content_item_id, count(*) AS n, min(tc.date) AS first
       FROM task_completion tc JOIN content_item ci ON ci.id = tc.content_item_id
      WHERE tc.module = 'A1' AND tc.date < ? AND ci.status != 'excluded'
      GROUP BY tc.content_item_id
     HAVING count(*) < ? AND min(tc.date) >= ?
      ORDER BY first, tc.content_item_id
      LIMIT ?`,
    [date, perWord, limits.from, perWord - 1],
  );
  const words: A1PracticeWord[] = [];
  for (const row of rows) {
    const item = getContentItem<'A1'>(executor, row.content_item_id);
    if (!item) continue;
    const earlier = executor
      .all<{ response_json: string | null }>(
        "SELECT response_json FROM task_completion WHERE module = 'A1' AND content_item_id = ? AND date < ? ORDER BY date, id",
        [row.content_item_id, date],
      )
      .map((r) => parseSentence(r.response_json));
    const today = executor.get<{ response_json: string | null }>(
      "SELECT response_json FROM task_completion WHERE module = 'A1' AND content_item_id = ? AND date = ? ORDER BY id LIMIT 1",
      [row.content_item_id, date],
    );
    words.push({
      item,
      sentencesBefore: row.n,
      earlierSentences: earlier,
      todaySentence: today ? parseSentence(today.response_json) : null,
      example: practiceExample(item.payload, row.n),
    });
  }
  return words;
}

function normalizedSentence(sentence: string): string {
  return sentence
    .toLocaleLowerCase('en-US')
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
}

/** Records a practice sentence: it must use the word and differ from the word's earlier sentences. */
export function completeA1Practice(
  executor: SqlExecutor,
  input: { readonly date: string; readonly item: ContentItem<'A1'>; readonly sentence: string; readonly now: Date },
): void {
  const sentence = input.sentence.trim().slice(0, A1_SENTENCE_MAX_LENGTH);
  const word = input.item.payload;
  if (!sentenceUsesWord(sentence, [word.headword, ...word.inflections])) {
    throw new Error(`Use "${word.headword}" or one of its forms (${word.inflections.join(', ')}).`);
  }
  const earlier = executor
    .all<{ response_json: string | null }>(
      "SELECT response_json FROM task_completion WHERE module = 'A1' AND content_item_id = ? AND date < ?",
      [input.item.row.id, input.date],
    )
    .map((r) => normalizedSentence(parseSentence(r.response_json)));
  if (earlier.includes(normalizedSentence(sentence))) {
    throw new Error(`You wrote this sentence for "${word.headword}" before. Write a new one.`);
  }
  recordCompletion(executor, {
    date: input.date,
    module: 'A1',
    contentItemId: input.item.row.id,
    response: { sentence, practice: true } satisfies A1Response,
    now: input.now,
  });
}

/**
 * A1 state for a day: the new word's sentence (when a word is served) and every practice
 * word's sentence. With nothing served and nothing to practise, A1 has no content.
 */
export function a1State(executor: SqlExecutor, date: string): 'complete' | 'incomplete' | 'no_content' {
  const practice = a1PracticeWords(executor, date);
  const practiceIds = new Set(practice.map((p) => p.item.row.id));
  const firstSentenceToday = executor
    .all<{ content_item_id: string | null }>("SELECT content_item_id FROM task_completion WHERE module = 'A1' AND date = ?", [date])
    .some((row) => row.content_item_id !== null && !practiceIds.has(row.content_item_id));
  const served = assignedItem(executor, 'A1', date) !== undefined;
  const practiceDone = practice.every((p) => p.todaySentence !== null);
  if (practice.length === 0) return firstSentenceToday ? 'complete' : served ? 'incomplete' : 'no_content';
  if (served && !firstSentenceToday) return 'incomplete';
  return practiceDone ? 'complete' : 'incomplete';
}

/**
 * Predicted number of practice words on a future `date`, assuming A1 is done every day from
 * `today` on (used for notification text scheduled days ahead; today's count is exact).
 */
export function predictedPracticeCount(executor: SqlExecutor, today: string, date: string, perWord: number = sentencesPerWord(executor)): number {
  const limits = windowState(executor);
  if (perWord <= 1 || date < limits.start) return 0;
  if (date <= today) return a1PracticeWords(executor, date, perWord).length;
  const ahead = daysBetween(today, date);
  const existing = executor.all<{ n: number }>(
    `SELECT count(*) AS n FROM task_completion tc JOIN content_item ci ON ci.id = tc.content_item_id
      WHERE tc.module = 'A1' AND tc.date < ? AND ci.status != 'excluded'
      GROUP BY tc.content_item_id
     HAVING min(tc.date) >= ?`,
    [today, limits.from],
  );
  let total = existing.filter((row) => row.n + ahead < perWord).length;
  for (let day = today; day < date; day = addDays(day, 1)) {
    const served = assignedItem(executor, 'A1', day);
    if (!served) continue;
    const before = executor.get<{ n: number }>(
      "SELECT count(*) AS n FROM task_completion WHERE module = 'A1' AND content_item_id = ? AND date < ?",
      [served.row.id, today],
    )?.n ?? 0;
    if (before === 0 && daysBetween(day, date) < perWord) total += 1;
  }
  return Math.min(total, perWord - 1);
}
