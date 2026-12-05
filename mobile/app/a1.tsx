import { useCallback, useEffect, useState } from 'react';
import { Text } from 'react-native';
import { a1PracticeWords, completeA1Practice, sentencesPerWord, type A1PracticeWord } from '../src/learning/a1_practice';
import { completeA1, A1_SENTENCE_MAX_LENGTH, type A1Response } from '../src/learning/a1_word';
import { completionFor } from '../src/learning/task_completion_repository';
import { readAllSettings } from '../src/settings/settings_repository';
import { useAppState } from '../src/ui/app_state_context';
import { ActionButton, FormField } from '../src/ui/controls';
import { GeneratedBadge, ReportErrorAction } from '../src/ui/report_error_action';
import { Card, ScreenMessage, ScreenScrollView } from '../src/ui/screen_layout';
import { COLORS, ui } from '../src/ui/ui_styles';

/**
 * A1 Word of the day: today's word with an original sentence, then the rolling practice
 * window: earlier words that still need sentences, one each per day (spec Section 2).
 */
export default function WordOfTheDayScreen() {
  const { database, daily, refreshDaily, getScheduler } = useAppState();
  const item = daily?.assignment.A1 ?? null;
  const [sentence, setSentence] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [practice, setPractice] = useState<readonly A1PracticeWord[]>([]);

  const loadPractice = useCallback(() => {
    if (!database || !daily) return;
    setPractice(a1PracticeWords(database.executor, daily.today));
  }, [database, daily]);

  useEffect(() => {
    if (!database || !daily) return;
    loadPractice();
    if (!item) return;
    const done = completionFor(database.executor, daily.today, 'A1', item.row.id);
    if (done?.response_json) {
      setSentence((JSON.parse(done.response_json) as A1Response).sentence);
      setSaved(true);
    } else {
      setSaved(false);
    }
  }, [database, daily, item, loadPractice]);

  if (!database || !daily) return <ScreenMessage loading />;
  const perWord = sentencesPerWord(database.executor);
  if (!item && practice.length === 0) {
    const tier = String(readAllSettings(database.executor).get('a1.tier'));
    return <ScreenMessage message={`No word for today: tier ${tier} has no unserved words. Choose another tier in Settings, or add an API key so new words can be generated.`} />;
  }

  const save = async () => {
    if (!item) return;
    try {
      completeA1(database.executor, await getScheduler(), {
        date: daily.today,
        item,
        sentence,
        now: new Date(),
        dueAt: daily.review.dayEnd,
      });
      setError(null);
      setSaved(true);
      await refreshDaily();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
    }
  };

  const practiceLeft = practice.filter((p) => p.todaySentence === null).length;
  const allDone = (!item || saved) && practiceLeft === 0;

  return (
    <ScreenScrollView testID="screen-a1">
      {item ? (
        <>
          <Card testID="a1-word">
            <Text testID="a1-headword" style={ui.h1}>{item.payload.headword}</Text>
            <Text style={ui.muted}>
              {item.payload.part_of_speech} · {item.payload.ipa} · tier {item.payload.tier}
            </Text>
            <GeneratedBadge source={item.row.source} />
            <Text style={ui.text}>{item.payload.definition}</Text>
            <Text style={[ui.text, { fontStyle: 'italic' }]}>“{item.payload.example_sentence}”</Text>
            <Text style={ui.muted}>{item.payload.etymology}</Text>
            <Text style={ui.muted}>Accepted forms: {item.payload.inflections.join(', ')}</Text>
          </Card>
          <Card title="Your sentence" testID="a1-sentence-card">
            <Text style={ui.muted}>Write an original sentence that uses the word or one of its forms.</Text>
            <FormField
              testID="a1-sentence"
              value={sentence}
              onChangeText={(text) => {
                setSentence(text.replace(/\n/g, ' '));
                setSaved(false);
              }}
              maxLength={A1_SENTENCE_MAX_LENGTH}
              multiline
              blurOnSubmit
              returnKeyType="done"
              placeholder={`A sentence with “${item.payload.headword}”`}
              error={error}
            />
            <ActionButton testID="a1-save" label={saved ? 'Saved · update sentence' : 'Save sentence'} disabled={sentence.trim() === ''} onPress={() => void save()} />
            {saved && perWord > 1 ? (
              <Text testID="a1-saved-note" style={ui.muted}>
                This word returns for practice on your next {perWord - 1} A1 day{perWord - 1 === 1 ? '' : 's'}.
              </Text>
            ) : null}
          </Card>
        </>
      ) : null}
      {practice.length > 0 ? (
        <Text testID="a1-practice-heading" style={[ui.muted, { marginHorizontal: 4 }]}>
          Practice: {practice.length} earlier word{practice.length === 1 ? '' : 's'}, one new sentence each.
        </Text>
      ) : null}
      {practice.map((word, index) => (
        <PracticeCard key={word.item.row.id} word={word} index={index} perWord={perWord} onSaved={async () => { loadPractice(); await refreshDaily(); }} />
      ))}
      {allDone ? (
        <Text testID="a1-done" style={[ui.muted, { color: COLORS.pass, marginHorizontal: 4 }]}>
          A1 complete for today.{item && saved ? ' The new word joins your review cards tomorrow, with your sentence as its cue.' : ''}
        </Text>
      ) : null}
      {item ? <ReportErrorAction itemId={item.row.id} moduleLabel="A1 word" testID="a1-report" /> : null}
    </ScreenScrollView>
  );
}

function PracticeCard({
  word,
  index,
  perWord,
  onSaved,
}: {
  readonly word: A1PracticeWord;
  readonly index: number;
  readonly perWord: number;
  readonly onSaved: () => Promise<void>;
}) {
  const { database, daily } = useAppState();
  const [sentence, setSentence] = useState(word.todaySentence ?? '');
  const [saved, setSaved] = useState(word.todaySentence !== null);
  const [error, setError] = useState<string | null>(null);
  const [showEarlier, setShowEarlier] = useState(false);
  const payload = word.item.payload;
  const id = `a1-practice-${index}`;
  const number = word.sentencesBefore + 1;

  const save = async () => {
    if (!database || !daily) return;
    try {
      completeA1Practice(database.executor, { date: daily.today, item: word.item, sentence, now: new Date() });
      setError(null);
      setSaved(true);
      await onSaved();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
    }
  };

  return (
    <Card title={payload.headword} aside={<Text style={ui.muted}>sentence {number} of {perWord}</Text>} testID={id}>
      <Text style={ui.muted}>
        {payload.part_of_speech} · {payload.ipa}
      </Text>
      <Text style={ui.text}>{payload.definition}</Text>
      <Text testID={`${id}-example`} style={[ui.text, { fontStyle: 'italic' }]}>“{word.example}”</Text>
      <ActionButton
        testID={`${id}-earlier`}
        tone="muted"
        align="right"
        label={showEarlier ? 'Hide your earlier sentences' : `Show your earlier sentences (${word.earlierSentences.length})`}
        onPress={() => setShowEarlier(!showEarlier)}
      />
      {showEarlier
        ? word.earlierSentences.map((earlier, i) => (
            <Text key={i} style={ui.muted}>
              {i + 1}. {earlier}
            </Text>
          ))
        : null}
      <FormField
        testID={`${id}-sentence`}
        value={sentence}
        onChangeText={(text) => {
          setSentence(text.replace(/\n/g, ' '));
          setSaved(false);
        }}
        maxLength={A1_SENTENCE_MAX_LENGTH}
        multiline
        blurOnSubmit
        returnKeyType="done"
        placeholder={`A new sentence with “${payload.headword}”`}
        error={error}
      />
      <ActionButton testID={`${id}-save`} label={saved ? 'Saved · update sentence' : 'Save sentence'} disabled={sentence.trim() === ''} onPress={() => void save()} />
      {saved ? (
        <Text testID={`${id}-done`} style={[ui.muted, { color: COLORS.pass }]}>
          {number >= perWord ? 'Last sentence for this word: it leaves A1 tomorrow.' : 'Saved.'}
        </Text>
      ) : null}
    </Card>
  );
}
