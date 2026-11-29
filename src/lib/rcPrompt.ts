import type { QuestionPlan, QuestionSlot, SubtypeCatalogItem } from './questionPlan.ts';
import {
  planQuestions,
  QUESTION_CATALOG,
  isSubtypeAllowedForMode,
  getSubtypeFocusFamily,
  SUBTYPE_OPERATIONS,
  weightedDraw,
  cryptoRng
} from './questionPlan.ts';

export const SYSTEM_INSTRUCTION = `You are a senior CAT VARC (IIM entrance) and GMAT Focus verbal question writer with ten years of experience writing reading comprehension sets. Your questions must be answerable solely by careful reading of the passage, with no outside knowledge. Every question must have exactly one defensible answer and realistic, tempting traps modeled on real CAT RC exams. Return only JSON that matches the schema.`;

const RIGOR_PRIORITY_LINE = 'The assigned slot types always take priority. Rigor controls only how demanding each question is.';

export function buildRigorPromptBlock(difficulty: 'Standard' | 'Challenging' | 'Brutal'): string {
  switch (difficulty) {
    case 'Standard':
      return `RIGOR LEVEL: Standard — ${RIGOR_PRIORITY_LINE} Stay close to the passage text. Evidence sits in one or two nearby sentences. Wrong options must be plausible, but at least one may be clearly weaker. Prefer a straightforward reading of each assigned question type. Never require specialised knowledge.`;
    case 'Brutal':
      return `RIGOR LEVEL: Brutal — ${RIGOR_PRIORITY_LINE} Top-percentile CAT level. Every wrong option must be tempting: half-true statements, changes of quantifier or modality (some, most, all; may, will), reversals of causality, true-but-not-asked claims, and locally supported details that contradict the passage as a whole. The correct option should usually need synthesis across paragraphs or the author's unstated assumption, and rarely restates a single sentence. Avoid giveaway words in wrong options. Keep all options similar in length, tone and specificity.`;
    case 'Challenging':
    default:
      return `RIGOR LEVEL: Challenging — ${RIGOR_PRIORITY_LINE} A mix of direct and inferential reasoning. At least two wrong options per question must be genuinely tempting to a careful reader. At least one question must need more than one paragraph.`;
  }
}

export interface BuildPromptParams {
  examType: 'CAT' | 'GMAT';
  difficulty: 'Standard' | 'Challenging' | 'Brutal';
  passage: string;
  plan?: QuestionPlan;
  rng?: () => number;
  focusMode?: string;
}

export function formatSlotsForPrompt(slots: QuestionSlot[]): string {
  return slots
    .map((slot, idx) => {
      const tags: string[] = [];
      if (slot.multiParagraph) tags.push('[MULTI-PARAGRAPH]');
      if (slot.deep) tags.push('[DEEP]');
      const tagHeader = tags.length > 0 ? ` ${tags.join(' ')}` : '';

      let requirementText = '';
      if (slot.multiParagraph && slot.deep) {
        requirementText = `\n- Requirement: [MULTI-PARAGRAPH] [DEEP] This question MUST require the reader to combine, compare or trace an idea across at least two different paragraphs. In the question JSON, return 'paragraphsNeeded' as an array of the first six words of each paragraph required. This question MUST ALSO test a subtle implication, unstated assumption, author position or tone, or the logical relationship between parts of the argument. It must not be answerable by locating a single fact.`;
      } else if (slot.multiParagraph) {
        requirementText = `\n- Requirement: [MULTI-PARAGRAPH] This question MUST require the reader to combine, compare or trace an idea across at least two different paragraphs. In the question JSON, return 'paragraphsNeeded' as an array of the first six words of each paragraph required.`;
      } else if (slot.deep) {
        requirementText = `\n- Requirement: [DEEP] This question MUST test a subtle implication, unstated assumption, author position or tone, or the logical relationship between parts of the argument. It must not be answerable by locating a single fact.`;
      }

      return `Slot ${idx + 1}${tagHeader}:
- Primary: "${slot.primary.id}" (${slot.primary.label}) — Hint: ${slot.primary.stemHint}
- Backup 1: "${slot.backups[0].id}" (${slot.backups[0].label}) — Hint: ${slot.backups[0].stemHint}
- Backup 2: "${slot.backups[1].id}" (${slot.backups[1].label}) — Hint: ${slot.backups[1].stemHint}${requirementText}`;
    })
    .join('\n\n');
}

export function pickExtraCandidateSubtypes(
  effectivePlan: QuestionPlan,
  extraCount: number,
  rng: () => number = cryptoRng,
  difficulty: string = effectivePlan.difficulty,
  focusMode: string = effectivePlan.focusMode || 'Balanced Exam Mix'
): SubtypeCatalogItem[] {
  const exam = effectivePlan.exam;
  const activeFocus = exam === 'CAT' ? focusMode : 'Balanced Exam Mix';
  const targetFam =
    activeFocus === 'Inference & Implicit Logic'
      ? 'INFERENCE'
      : activeFocus === 'Main Idea & Structure'
        ? 'STRUCTURE'
        : null;
  const usedIds = new Set(effectivePlan.slots.map((s) => s.primary.id));
  const preferredPool = QUESTION_CATALOG.filter(
    (c) =>
      isSubtypeAllowedForMode(c, exam, difficulty, activeFocus) &&
      !usedIds.has(c.id) &&
      (c.operation || SUBTYPE_OPERATIONS[c.id]) !== 'locate' &&
      !c.flags.negative &&
      !c.flags.vocab &&
      !c.flags.global
  );
  const focusPreferredPool = targetFam
    ? preferredPool.filter((c) => getSubtypeFocusFamily(c.id) === targetFam)
    : [];
  const secondaryPool = QUESTION_CATALOG.filter(
    (c) =>
      isSubtypeAllowedForMode(c, exam, difficulty, activeFocus) &&
      !usedIds.has(c.id) &&
      !c.flags.negative &&
      !c.flags.vocab
  );

  const chosen: SubtypeCatalogItem[] = [];
  let remainingFocus = [...focusPreferredPool];
  let remainingPref = [...preferredPool];
  let remainingSec = [...secondaryPool];

  const drawFocusArg = activeFocus !== 'Balanced Exam Mix' ? activeFocus : undefined;

  while (
    chosen.length < extraCount &&
    (remainingFocus.length > 0 || remainingPref.length > 0 || remainingSec.length > 0)
  ) {
    const activePool =
      remainingFocus.length > 0
        ? remainingFocus
        : remainingPref.length > 0
          ? remainingPref
          : remainingSec;
    const picked = weightedDraw(activePool, exam, rng, drawFocusArg);
    chosen.push(picked);
    remainingFocus = remainingFocus.filter((c) => c.id !== picked.id);
    remainingPref = remainingPref.filter((c) => c.id !== picked.id);
    remainingSec = remainingSec.filter((c) => c.id !== picked.id);
  }
  return chosen;
}

export function buildUserPrompt({
  examType,
  difficulty,
  passage,
  plan,
  rng = cryptoRng,
  focusMode = 'Balanced Exam Mix'
}: BuildPromptParams): string {
  const isGmat = examType === 'GMAT';
  const candidateCount = isGmat ? 7 : 6;
  const finalCount = isGmat ? 5 : 4;
  const optionsPerQ = isGmat ? '5 for GMAT, lettered from A to E' : '4 for CAT, lettered from A to D';
  const supportedDistractors = isGmat
    ? 'four options that the passage supports and one that it does not'
    : 'three options that the passage supports and one that it does not';

  const effectivePlan = plan || planQuestions(examType, difficulty, rng, focusMode);
  const slotsFormatted = formatSlotsForPrompt(effectivePlan.slots);
  const extraSubtypes = pickExtraCandidateSubtypes(
    effectivePlan,
    candidateCount - finalCount,
    rng,
    difficulty,
    effectivePlan.focusMode || focusMode
  );
  const extraSlotsFormatted = extraSubtypes
    .map(
      (sub, i) => `Candidate Slot ${effectivePlan.slots.length + i + 1} [SPARE CANDIDATE]:
- Primary: "${sub.id}" (${sub.label}) — Hint: ${sub.stemHint}
- Purpose: Extra backup candidate covering a distinct subtype in case any core slot fails review.`
    )
    .join('\n\n');

  return `EXAM: ${examType}
${buildRigorPromptBlock(difficulty)}
CANDIDATE QUESTIONS TO GENERATE: ${candidateCount} (q1 to q${candidateCount}; we will select the best ${finalCount} after verification)
OPTIONS PER QUESTION: ${optionsPerQ}

PASSAGE:
${passage}

STEP 1: ANALYSE THE PASSAGE (fill the 'analysis' field first, briefly)
- genre: argumentative, expository, narrative or descriptive
- thesis: one sentence
- paragraphs: for each paragraph, its first six words and its role in at most 12 words
- stance: the author's attitude in one phrase
- keyClaims: up to 4 claims
- contextWords: up to 3 words or phrases whose meaning in this passage differs from their everyday meaning (empty if none)
- implicitClaims: up to 3 claims the author relies on or implies without stating directly, each with the first six words of the paragraph or paragraphs it draws on
- relationships: up to 3 logical relationships between paragraphs or claims (e.g. "claim A in [first six words] is qualified by example B in [first six words]", "paragraph [first six words] gives a counter-argument to [first six words]")
- deepSupported: boolean, true if the passage has enough depth to support at least one subtle-implication, assumption, tone or logical-relationship question

CAT RC QUALITY STANDARDS & QUESTION MIX
- Answerable from the passage alone: zero outside knowledge, with strictly ONE defensible answer.
- Diverse cognitive mix across the ${candidateCount} candidates: main idea or primary purpose, inference, author's attitude or tone, function of a paragraph or example, assumption or weaken/strengthen, and at most ONE detail-based ('locate') question in the core slots.
- Respect the cognitive operations plan: at least 3 distinct operations, at least one [MULTI-PARAGRAPH] synthesis question, and at least one [DEEP] subtle-implication question (when supported).
- Avoid making questions trivial direct-sentence paraphrases; test reasoning, synthesis, or authorial intent.

STEP 2: WRITE ${candidateCount} CANDIDATE QUESTIONS (id "q1" to "q${candidateCount}")
Write slots 1 to ${finalCount} matching the assigned slots (or Backup 1 / Backup 2 if the primary does not fit the passage, setting 'substituted': true). Then write extra spare candidates q${finalCount + 1}..q${candidateCount} using the spare candidate subtypes below. Return 'subtypeId' for every question.

ASSIGNED SLOTS:
${slotsFormatted}

${extraSlotsFormatted}

Rules for questions:
- Negative stems (EXCEPT, NOT, cannot be inferred, least likely) must have exactly ${supportedDistractors}.
- Vocabulary questions must quote a word or phrase that appears verbatim in the passage and test its contextual meaning.
- When referring to a paragraph, quote its first six words verbatim. NEVER use paragraph numbers or the symbol ¶.
- Any phrase inside quotation marks in the stem MUST appear verbatim in the passage.
- For logical-relation or challenge-to-cited-view stems, either quote short verbatim passage terms or refer conceptually without enclosing paraphrases in quotation marks.

STEP 3: WRITE THE OPTIONS & CAT TRAPS
- Options must be grammatically parallel, complete clauses of similar length (~12 to 28 words each). The correct option MUST be a true paraphrase (not a copied passage sentence) and must NOT systematically be the longest option.
- Real CAT trap patterns for wrong options: use genuine pitfalls — extreme (absolutes like always/never/only), scope shift (too broad/narrow), distortion (half-true claim paired with a wrong twist), opposite/reversal, true-in-passage-but-does-not-answer-this-question ('irrelevant'), causal confusion, comparison, or plausible outside knowledge.
- Genuinely tempting: At least TWO wrong options per question must look genuinely attractive to a careful aspirant reading under time pressure (avoid silly, absurd, or obviously false filler).
- 'tempting' field (REQUIRED on EVERY option):
  - For EVERY WRONG option: write 5 to 15 words explaining why a careful reader under time pressure might pick it.
  - For the CORRECT option: set 'tempting' to empty string "".
- Spread correct letters across A..${isGmat ? 'E' : 'D'}. No letter should be correct in more than two selected questions.
- NEVER mention option letters, other options, 'all of the above', 'none of the above', or 'both A and B' in any option text or explanation.

EXPLANATIONS AND EXACT PASSAGE EVIDENCE
- 'evidence' (REQUIRED on EVERY question): Copy ONE contiguous phrase or sentence EXACTLY VERBATIM from the passage (at most 30 words, non-empty) that supports the correct answer. Never paraphrase or alter words inside 'evidence'.
- 'explanation' (REQUIRED and NON-EMPTY on EVERY option, including the correct option): 1 to 2 sentences explaining why the correct option answers the stem (NEVER leave it empty "") or which specific trap/flaw makes each distractor wrong (paired with 'flawTag'). Only 'tempting' is "" for the correct option.

Return JSON only.`;
}

export interface TargetedRegenParams {
  examType: 'CAT' | 'GMAT';
  difficulty: 'Standard' | 'Challenging' | 'Brutal';
  passage: string;
  missingCount: number;
  neededSubtypes: SubtypeCatalogItem[];
  avoidStems: string[];
  avoidSubtypeIds: string[];
}

export function buildTargetedRegenPrompt({
  examType,
  difficulty,
  passage,
  missingCount,
  neededSubtypes,
  avoidStems,
  avoidSubtypeIds
}: TargetedRegenParams): string {
  const isGmat = examType === 'GMAT';
  const optionsPerQ = isGmat ? '5 for GMAT, lettered from A to E' : '4 for CAT, lettered from A to D';

  const slotList = neededSubtypes
    .slice(0, missingCount)
    .map(
      (s, i) => `Replacement ${i + 1}:
- Primary subtypeId: "${s.id}" (${s.label}) — Hint: ${s.stemHint}`
    )
    .join('\n\n');

  return `EXAM: ${examType}
${buildRigorPromptBlock(difficulty)}
TASK: Generate ${missingCount} NEW replacement RC question(s) for missing slots.
OPTIONS PER QUESTION: ${optionsPerQ}

PASSAGE:
${passage}

NEEDED REPLACEMENT SLOTS:
${slotList}

AVOID DUPLICATING THESE EXISTING STEMS OR SUBTYPES:
- Avoid subtypeIds: ${avoidSubtypeIds.join(', ') || 'none'}
- Avoid stems: ${avoidStems.map((s) => `"${s.slice(0, 90)}"`).join(' | ') || 'none'}

REQUIREMENTS:
1. Answerable strictly from the passage with ONE defensible answer.
2. Parallel options of similar length (~12 to 28 words); correct option must be a paraphrase, not a copied sentence or systematically the longest.
3. No paragraph numbers or ¶ symbols; any quoted phrase in the stem must exist verbatim in the passage.
4. No cross-option references (no option letters, 'all of the above', 'both', etc.).
5. Provide 'evidence': an EXACT verbatim passage quote (max 30 words, non-empty) supporting the answer.
6. Provide 'tempting' on every option: non-empty (at most 15 words) for every wrong option, "" for the correct option.
7. Include non-empty 'text' and non-empty 'explanation' for EVERY option (including the correct option — never leave 'explanation' empty), 'flawTag' for distractors, and valid 'subtypeId'.

Return JSON matching the schema with key "questions".`;
}

export const GENERATION_JSON_SCHEMA = {
  type: 'OBJECT',
  properties: {
    analysis: {
      type: 'OBJECT',
      properties: {
        genre: { type: 'STRING', description: 'argumentative, expository, narrative or descriptive' },
        thesis: { type: 'STRING', description: 'One sentence thesis' },
        paragraphs: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              firstSixWords: { type: 'STRING' },
              role: { type: 'STRING', description: 'At most 12 words' }
            },
            required: ['firstSixWords', 'role']
          }
        },
        stance: { type: 'STRING', description: "Author's attitude in one phrase" },
        keyClaims: { type: 'ARRAY', items: { type: 'STRING' } },
        contextWords: { type: 'ARRAY', items: { type: 'STRING' } },
        implicitClaims: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              claim: { type: 'STRING' },
              paragraphs: { type: 'ARRAY', items: { type: 'STRING' } }
            },
            required: ['claim', 'paragraphs']
          }
        },
        relationships: { type: 'ARRAY', items: { type: 'STRING' } },
        deepSupported: { type: 'BOOLEAN' }
      },
      required: ['genre', 'thesis', 'paragraphs', 'stance', 'keyClaims', 'contextWords']
    },
    questions: {
      type: 'ARRAY',
      description: 'Exam questions list',
      items: {
        type: 'OBJECT',
        properties: {
          id: { type: 'STRING' },
          type: {
            type: 'STRING',
            enum: [
              'Main Idea',
              'Inference',
              'Paragraph Function',
              'Tone & Attitude',
              'Strengthen / Weaken',
              'Detail & Logic',
              'Vocabulary in Context'
            ]
          },
          subtype: { type: 'STRING' },
          subtypeId: { type: 'STRING', description: 'Catalog subtype id (primary or backup)' },
          substituted: { type: 'BOOLEAN', description: 'true if a backup was used instead of primary' },
          stem: { type: 'STRING' },
          correctLetter: { type: 'STRING', enum: ['A', 'B', 'C', 'D', 'E'] },
          evidence: {
            type: 'STRING',
            description: 'Exact verbatim quote copied from the passage (max 30 words) supporting the correct option'
          },
          paragraphsNeeded: {
            type: 'ARRAY',
            items: { type: 'STRING' },
            description: 'First six words of paragraphs required. Non-empty for [MULTI-PARAGRAPH] questions.'
          },
          options: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                letter: { type: 'STRING', enum: ['A', 'B', 'C', 'D', 'E'] },
                text: { type: 'STRING', description: 'Non-empty option wording required on EVERY option' },
                explanation: {
                  type: 'STRING',
                  description: 'REQUIRED non-empty 1 to 2 sentence explanation on EVERY option including the correct option (never empty "").'
                },
                flawTag: { type: 'STRING', description: 'extreme, opposite, scope, distortion, comparison, causal, irrelevant' },
                tempting: {
                  type: 'STRING',
                  description: 'For wrong options: up to 15 words why a careless reader might pick it. For correct option: empty string "".'
                }
              },
              required: ['letter', 'text', 'explanation', 'tempting']
            }
          }
        },
        required: ['id', 'subtypeId', 'stem', 'correctLetter', 'evidence', 'options']
      }
    }
  },
  required: ['analysis', 'questions']
};
