import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  generateRcQuestions,
  performPhase3Checks,
  fixLetterSpreadAndLongestOption,
  isCorrectOptionLongest,
  testGeminiKey,
  scrubSecret,
  getQuestionOperation,
  isCopyLikeQuestion,
  formatQualityNote,
  formatDiagnosticsCopyText,
  sanitizeDiagnosticsText,
  formatAssemblyBadgeLabel,
  computeVerificationSentence,
  formatStructuredFailureReason,
  resetThinkingModelSupport
} from '../src/lib/geminiClient.ts';
import { REVIEWER_MAX_PROMPT_CHARS } from '../src/config.ts';
import {
  testGroqKey,
  reviewQuestionsWithGroq,
  isGroqSessionFailed,
  resetGroqSessionFailed,
  setGroqSessionFailed
} from '../src/lib/groqClient.ts';
import {
  judgeQuestion,
  parseReviewerOutput,
  buildReviewerInput,
  buildReviewerPrompt,
  buildCheckedReviewerPrompt,
  countWords,
  type ReviewerQuestionResult
} from '../src/lib/verifier.ts';
import {
  STORAGE_KEYS,
  saveGeminiKey,
  clearGeminiKey,
  getGeminiKey,
  saveGroqKey,
  clearGroqKey,
  getGroqKey,
  saveGroqModel,
  getGroqModel,
  eraseAllData
} from '../src/lib/storage.ts';
import {
  isUsableGroqChatModel,
  resolveAutoGroqModel,
  resolveEffectiveGroqModel,
  formatGroqErrorMessage,
  extractJsonFromText,
  setSessionLiveModels,
  getSessionLiveModels,
  setRememberedPassingModel,
  getRememberedPassingModel,
  resetGroqModelSession,
  clearRateLimitedModels,
  GROQ_AUTO_PREFERENCE_ORDER,
  GROQ_STARTING_MODELS
} from '../src/lib/groqModels.ts';
import {
  planQuestions,
  validateSubtypeList,
  shuffleQuestionsAndOptions,
  QUESTION_CATALOG,
  SUBTYPE_BY_ID,
  cryptoRng,
  SUBTYPE_OPERATIONS,
  DEEP_SUBTYPES,
  MAX_LOCATE_SLOTS,
  MIN_DISTINCT_OPERATIONS,
  MIN_DEEP_SLOTS,
  REQUIRED_MULTI_PARAGRAPH_SLOTS,
  getSubtypeWeight
} from '../src/lib/questionPlan.ts';
import { buildExamQuestions, normalizeParagraphs, detectTopic } from '../src/lib/ruleGenerator.ts';
import { splitPassageIntoSentences } from '../src/lib/textNorm.ts';
import {
  fetchGroqChat,
  fetchGeminiChat,
  auditSingleTest,
  scrubSecret as scrubAuditSecret
} from './audit-questions.mjs';
import type { RCQuestion, ExamType } from '../src/types.ts';

const SAMPLE_PASSAGE = [
  'Discussions of modern digital technology routinely begin from a reassuringly linear premise: that expanding access to networked information democratizes knowledge and levels epistemic playing fields. Across much of contemporary platform design, that expectation has functioned less as an empirical finding than as an organizing faith.',
  'What the linear view obscures, however, is that expanding the sheer volume of stimuli frequently degrades the cognitive conditions required to evaluate it. This divergence is not an accidental byproduct of user indiscipline; it follows from the commercial architecture of attention extraction itself.',
  'Defenders of engagement-driven ranking reply that algorithmic feeds merely reflect authentic public demand. That defence carries superficial weight, but it conflates instinctive impulse with reflective preference.'
];

const SECRET_GEMINI_KEY = 'AIzaSyFakeSecretGeminiKeyForTestingLeakage999';
const SECRET_GROQ_KEY = 'gsk_FakeSecretGroqKeyForTestingLeakage888';

let lastGeminiPrompt: string = '';

function createSeededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function extractPlannedSubtypeIdsFromPrompt(promptText: string): string[] {
  const coreSection = promptText.split('Candidate Slot')[0] || promptText;
  const ids: string[] = [];
  const regex = /Primary:\s*\\?["']?([a-z_]+)["']?/gi;
  let match;
  while ((match = regex.exec(coreSection)) !== null) {
    ids.push(match[1]);
  }
  return ids;
}

const GROUNDED_SENTENCE = 'Discussions of modern digital technology routinely begin from a reassuringly linear premise.';

function makeMockAiQuestions(
  overrideEvidence: string = 'expanding access to networked information',
  forcedSubtypes?: string[],
  includeSpares: boolean = false
): any[] {
  const extracted = forcedSubtypes || (lastGeminiPrompt ? extractPlannedSubtypeIdsFromPrompt(lastGeminiPrompt) : []);
  const defaultSubtypes = ['primary_purpose', 'can_be_inferred', 'para_function', 'attitude'];
  const finalSubtypeIds = extracted.length >= 4 ? extracted : defaultSubtypes;

  const baseQuestions = [
    {
      id: 'q1',
      subtypeId: finalSubtypeIds[0],
      type: SUBTYPE_BY_ID.get(finalSubtypeIds[0])?.archetype || 'Main Idea',
      subtype: SUBTYPE_BY_ID.get(finalSubtypeIds[0])?.label || 'Primary purpose',
      stem: 'Which of the following best expresses the primary concern of the passage?',
      correctLetter: 'B',
      evidence: overrideEvidence,
      paragraphsNeeded: ['Discussions of modern digital technology', 'What the linear view obscures'],
      options: [
        { letter: 'A', text: 'To catalogue breakthroughs in platform software design.', explanation: 'Too extreme', flawTag: 'extreme', tempting: 'uses words from paragraph 1' },
        { letter: 'B', text: 'To challenge the linear view of technology and cognitive evaluation.', explanation: 'Directly supported by the text', tempting: '' },
        { letter: 'C', text: 'To prove individual user indiscipline causes digital overload.', explanation: 'Reverses author thesis', flawTag: 'opposite', tempting: 'appeals to intuition' },
        { letter: 'D', text: 'To argue print institutions must be revived immediately.', explanation: 'Out of scope', flawTag: 'scope', tempting: 'sounds plausible' }
      ]
    },
    {
      id: 'q2',
      subtypeId: finalSubtypeIds[1],
      type: SUBTYPE_BY_ID.get(finalSubtypeIds[1])?.archetype || 'Inference',
      subtype: SUBTYPE_BY_ID.get(finalSubtypeIds[1])?.label || 'Can be inferred',
      stem: 'What can be inferred regarding engagement-driven ranking models?',
      correctLetter: 'A',
      evidence: 'conflates instinctive impulse with reflective preference',
      paragraphsNeeded: ['What the linear view obscures', 'Defenders of engagement-driven ranking reply'],
      options: [
        { letter: 'A', text: 'They mistake reflexive impulse for deliberate choice.', explanation: 'Directly supported', tempting: '' },
        { letter: 'B', text: 'They eliminate cognitive evaluation across platform feeds.', explanation: 'Too extreme', flawTag: 'extreme', tempting: 'exaggerates impact' },
        { letter: 'C', text: 'They are designed solely to level epistemic playing fields.', explanation: 'Distortion', flawTag: 'distortion', tempting: 'mentions fields' },
        { letter: 'D', text: 'They operate with no commercial architecture or profit motive.', explanation: 'Reversal', flawTag: 'opposite', tempting: 'simple negation' }
      ]
    },
    {
      id: 'q3',
      subtypeId: finalSubtypeIds[2],
      type: SUBTYPE_BY_ID.get(finalSubtypeIds[2])?.archetype || 'Paragraph Function',
      subtype: SUBTYPE_BY_ID.get(finalSubtypeIds[2])?.label || 'Role of a paragraph',
      stem: 'The paragraph that begins "What the linear view obscures" primarily serves to:',
      correctLetter: 'C',
      evidence: 'commercial architecture of attention extraction',
      paragraphsNeeded: ['What the linear view obscures', 'Discussions of modern digital technology'],
      options: [
        { letter: 'A', text: 'Retract the entire opening argument regarding linear technology.', explanation: 'Wrong', flawTag: 'opposite', tempting: 'confuses transition' },
        { letter: 'B', text: 'Praise platform engagement metrics and attention extraction.', explanation: 'Wrong', flawTag: 'opposite', tempting: 'sounds positive' },
        { letter: 'C', text: 'Identify the structural commercial cause of cognitive degradation.', explanation: 'Correct', tempting: '' },
        { letter: 'D', text: 'Introduce individual user indiscipline as the sole cause of stimuli volume.', explanation: 'Wrong', flawTag: 'scope', tempting: 'plausible detail' }
      ]
    },
    {
      id: 'q4',
      subtypeId: finalSubtypeIds[3],
      type: SUBTYPE_BY_ID.get(finalSubtypeIds[3])?.archetype || 'Tone & Attitude',
      subtype: SUBTYPE_BY_ID.get(finalSubtypeIds[3])?.label || 'Attitude',
      stem: 'The author perspective toward the linear premise is best described as:',
      correctLetter: 'D',
      evidence: 'less as an empirical finding than as an organizing faith',
      paragraphsNeeded: ['Discussions of modern digital technology', 'What the linear view obscures'],
      options: [
        { letter: 'A', text: 'Unconditional praise of modern connectivity and information access.', explanation: 'Wrong', flawTag: 'opposite', tempting: 'opposite stance' },
        { letter: 'B', text: 'Hostile dismissal of all electronic devices and platform feeds.', explanation: 'Wrong', flawTag: 'extreme', tempting: 'too negative' },
        { letter: 'C', text: 'Indifferent neutrality presenting no evaluation whatsoever of digital platforms.', explanation: 'Wrong', flawTag: 'scope', tempting: 'sounds objective' },
        { letter: 'D', text: 'Critical skepticism targeting underlying structural flaws.', explanation: 'Correct', tempting: '' }
      ]
    }
  ];

  if (finalSubtypeIds.length >= 5) {
    baseQuestions.push({
      id: 'q5',
      subtypeId: finalSubtypeIds[4],
      type: SUBTYPE_BY_ID.get(finalSubtypeIds[4])?.archetype || 'Strengthen / Weaken',
      subtype: SUBTYPE_BY_ID.get(finalSubtypeIds[4])?.label || 'Strengthen the argument',
      stem: 'Which finding would most strongly support the author concluding argument?',
      correctLetter: 'E',
      evidence: 'commercial architecture of attention extraction',
      paragraphsNeeded: ['What the linear view obscures', 'Defenders of engagement-driven ranking reply'],
      options: [
        { letter: 'A', text: 'Platform revenues decline when user attention extraction increases.', explanation: 'Wrong', flawTag: 'opposite', tempting: 'economic logic' },
        { letter: 'B', text: 'Reflective users report identical satisfaction across linear feeds.', explanation: 'Wrong', flawTag: 'irrelevant', tempting: 'mentions satisfaction' },
        { letter: 'C', text: 'Stimuli volume has zero impact on cognitive evaluation.', explanation: 'Wrong', flawTag: 'distortion', tempting: 'mentions speed' },
        { letter: 'D', text: 'Print readers show the exact same cognitive degradation as digital readers.', explanation: 'Wrong', flawTag: 'comparison', tempting: 'comparison trap' },
        { letter: 'E', text: 'Cognitive retention drops in direct proportion to ad load and feed velocity.', explanation: 'Correct', tempting: '' }
      ]
    });
  }

  if (includeSpares && finalSubtypeIds.length === 4) {
    baseQuestions.push(
      {
        id: 'q5',
        subtypeId: 'example_role',
        type: 'Paragraph Function',
        subtype: 'Role of an example or quoted view',
        stem: 'Why does the author cite defenders of engagement-driven ranking in the final paragraph?',
        correctLetter: 'B',
        evidence: 'algorithmic feeds merely reflect authentic public demand',
        paragraphsNeeded: ['Defenders of engagement-driven ranking reply'],
        options: [
          { letter: 'A', text: 'To endorse market-driven ranking as reflection of genuine deliberation.', explanation: 'Wrong', flawTag: 'opposite', tempting: 'echoes defenders' },
          { letter: 'B', text: 'To introduce a counter-argument that mistakes impulse for preference.', explanation: 'Correct', tempting: '' },
          { letter: 'C', text: 'To abandon structural criticism of digital platforms altogether.', explanation: 'Wrong', flawTag: 'extreme', tempting: 'too broad' },
          { letter: 'D', text: 'To compare nineteenth-century journalism with networked tools.', explanation: 'Wrong', flawTag: 'scope', tempting: 'outside contrast' }
        ]
      },
      {
        id: 'q6',
        subtypeId: 'author_agrees',
        type: 'Inference',
        subtype: 'Author would most likely agree with',
        stem: 'With which statement about platform design would the author most likely agree?',
        correctLetter: 'C',
        evidence: 'functioned less as an empirical finding than as an organizing faith',
        paragraphsNeeded: ['Discussions of modern digital technology', 'What the linear view obscures'],
        options: [
          { letter: 'A', text: 'Expanding stimuli automatically improves critical judgment.', explanation: 'Wrong', flawTag: 'opposite', tempting: 'linear premise' },
          { letter: 'B', text: 'Platform incentives play no role in attention allocation.', explanation: 'Wrong', flawTag: 'opposite', tempting: 'reversal trap' },
          { letter: 'C', text: 'Commercial ranking incentives can undermine evaluative judgment.', explanation: 'Correct', tempting: '' },
          { letter: 'D', text: 'Networked systems are inherently incapable of conveying information.', explanation: 'Wrong', flawTag: 'extreme', tempting: 'overstatement' }
        ]
      }
    );
  }

  return baseQuestions;
}

function makeMockGeminiApiResponse(questions: any[], analysis?: any) {
  return JSON.stringify({
    candidates: [
      {
        content: {
          parts: [
            {
              text: JSON.stringify({
                analysis: analysis || {
                  genre: 'argumentative',
                  thesis: 'Technology degrades cognitive evaluation.',
                  paragraphs: [
                    { firstSixWords: 'Discussions of modern digital technology routinely', role: 'introduce linear premise' },
                    { firstSixWords: 'What the linear view obscures however', role: 'identify structural flaw' },
                    { firstSixWords: 'Defenders of engagement-driven ranking reply that', role: 'critique counter-argument' }
                  ],
                  stance: 'critically skeptical',
                  keyClaims: ['Linear view obscures degradation', 'Commercial incentives drive engagement'],
                  contextWords: ['organizing faith']
                },
                questions
              })
            }
          ]
        }
      }
    ]
  });
}

function makeMockReviewerResponse(reviews: ReviewerQuestionResult[]) {
  return JSON.stringify({
    candidates: [
      {
        content: {
          parts: [
            {
              text: JSON.stringify({ reviews })
            }
          ]
        }
      }
    ]
  });
}

function makeMockGroqResponse(reviews: ReviewerQuestionResult[]) {
  return JSON.stringify({
    choices: [
      {
        message: {
          content: JSON.stringify({ reviews })
        }
      }
    ]
  });
}

async function runAllTests(runSeed: number = 0x52434745) {
  console.log(`🧪 Starting RCgen Comprehensive Mock Test Suite (seed=0x${(runSeed >>> 0).toString(16)})...\n`);

  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;
  const originalConsoleWarn = console.warn;
  const originalConsoleLog = console.log;
  const originalMathRandom = Math.random;
  const cryptoProto = globalThis.crypto ? Object.getPrototypeOf(globalThis.crypto) : null;
  const originalGetRandomValues = cryptoProto?.getRandomValues;

  let activePrng = createSeededRng(runSeed);
  Math.random = () => activePrng();
  if (cryptoProto && originalGetRandomValues) {
    cryptoProto.getRandomValues = function <T extends ArrayBufferView | null>(array: T): T {
      if (array && ArrayBuffer.isView(array)) {
        const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
        for (let i = 0; i < bytes.length; i++) {
          bytes[i] = Math.floor(activePrng() * 256);
        }
      }
      return array;
    };
  }

  let totalTests = 0;
  let passedTests = 0;

  let loggedStrings: string[] = [];
  const capture = (...args: any[]) => {
    const str = args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
    loggedStrings.push(str);
  };

  console.error = capture;
  console.warn = capture;

  let activeFetchHandler: any = originalFetch;
  Object.defineProperty(globalThis, 'fetch', {
    get() {
      return async function (url: any, ...rest: any[]) {
        if (rest[0]?.body) {
          try {
            const bodyStr = typeof rest[0].body === 'string' ? rest[0].body : JSON.stringify(rest[0].body);
            if (bodyStr.includes('ASSIGNED SLOTS:') || bodyStr.includes('Primary:')) {
              lastGeminiPrompt = bodyStr;
            }
          } catch { }
        }
        return activeFetchHandler(url, ...rest);
      };
    },
    set(fn) {
      activeFetchHandler = fn;
    },
    configurable: true
  });

  const testPass = (name: string) => {
    totalTests++;
    passedTests++;
    console.log(`       ✓ Passed: ${name}\n`);
  };

  try {
    // =========================================================================
    // SECTION 1: GENERATION & PHASE 3 CHECKS
    // =========================================================================
    console.log('--- 1. GENERATION & PHASE 3 CHECKS ---');

    // 1.1: Legacy/non-AI question with empty evidence returns null in perQuestionEvidence; new AI question sends empty evidence to repair
    console.log('  1.1: Evidence grounding checks on empty evidence...');
    const qEmptyEv = makeMockAiQuestions('')[0];
    const p3EmptyLegacy = performPhase3Checks([qEmptyEv], {}, SAMPLE_PASSAGE, 'CAT');
    assert.strictEqual(p3EmptyLegacy.validQuestions.length, 1);
    assert.strictEqual(p3EmptyLegacy.perQuestionEvidence[0].evidenceFound, null);
    const p3EmptyNew = performPhase3Checks([qEmptyEv], {}, SAMPLE_PASSAGE, 'CAT', undefined, true);
    assert.strictEqual(p3EmptyNew.needsRepair.length, 1, 'New AI question missing evidence must go to repair');
    assert.strictEqual(p3EmptyNew.needsRepair[0].issueCode, 'ungrounded');
    testPass('Empty evidence checks: exempt on legacy check, sent to repair on new AI generation');

    // 1.2: Paraphrased / ungrounded evidence on new AI generation goes to repair
    console.log('  1.2: Paraphrased evidence goes to repair on new AI generation...');
    const qParaphrase = makeMockAiQuestions('rapid expansion of accessible network data')[0];
    const p3Para = performPhase3Checks([qParaphrase], {}, SAMPLE_PASSAGE, 'CAT', undefined, true);
    assert.strictEqual(p3Para.validQuestions.length, 0);
    assert.strictEqual(p3Para.needsRepair.length, 1);
    assert.strictEqual(p3Para.needsRepair[0].issueCode, 'ungrounded');
    testPass('Paraphrased ungrounded evidence goes to repair on new AI generation');

    // 1.3: Grounded verbatim evidence passes Phase 3 checks
    console.log('  1.3: Grounded verbatim evidence passes Phase 3 checks...');
    const qGrounded = makeMockAiQuestions('expanding access to networked information')[0];
    const p3Grounded = performPhase3Checks([qGrounded], {}, SAMPLE_PASSAGE, 'CAT', undefined, true);
    assert.strictEqual(p3Grounded.validQuestions.length, 1);
    assert.strictEqual(p3Grounded.needsRepair.length, 0);
    assert.strictEqual(p3Grounded.perQuestionEvidence[0].evidenceFound, true);
    testPass('Grounded verbatim evidence passes cleanly');

    // 1.4: Stem asking about vocabulary word not in passage fails
    console.log('  1.4: Stem asking about vocabulary word not in passage fails...');
    const badVocabQ = [
      {
        id: 'q1',
        type: 'Vocabulary in Context',
        subtype: 'Phrase meaning',
        stem: 'In the context of the passage, the word "serendipitous" refers to:',
        correctLetter: 'A',
        options: [
          { letter: 'A', text: 'Accidental good fortune', explanation: 'Correct' },
          { letter: 'B', text: 'Deliberate planning', explanation: 'Wrong', flawTag: 'opposite' },
          { letter: 'C', text: 'Technological efficiency', explanation: 'Wrong', flawTag: 'distortion' },
          { letter: 'D', text: 'Cognitive decline', explanation: 'Wrong', flawTag: 'scope' }
        ]
      }
    ];
    const p3Vocab = performPhase3Checks(badVocabQ, { contextWords: ['serendipitous'] }, SAMPLE_PASSAGE, 'CAT');
    assert.strictEqual(p3Vocab.validQuestions.length, 0);
    assert.strictEqual(p3Vocab.needsRepair.length, 1);
    testPass('Non-existent vocabulary word properly fails exact-text check');

    // 1.5: Stem quoting paragraph start that does not exist fails
    console.log('  1.5: Stem quoting paragraph start that does not exist fails...');
    const badParaQ = [
      {
        id: 'q1',
        type: 'Paragraph Function',
        subtype: 'Role of a paragraph',
        stem: 'The paragraph that begins "In contrast to earlier historical periods" primarily serves to:',
        correctLetter: 'A',
        options: [
          { letter: 'A', text: 'Introduce contrast', explanation: 'Correct' },
          { letter: 'B', text: 'Reversal', explanation: 'Wrong', flawTag: 'opposite' },
          { letter: 'C', text: 'Distortion', explanation: 'Wrong', flawTag: 'distortion' },
          { letter: 'D', text: 'Scope', explanation: 'Wrong', flawTag: 'scope' }
        ]
      }
    ];
    const p3ParaCheck = performPhase3Checks(badParaQ, {}, SAMPLE_PASSAGE, 'CAT');
    assert.strictEqual(p3ParaCheck.validQuestions.length, 0);
    assert.strictEqual(p3ParaCheck.needsRepair.length, 1);
    testPass('Non-existent paragraph beginning properly fails exact-text check');

    // 1.6: Stem with paragraph number or ¶ symbol fails
    console.log('  1.6: Stem with paragraph number or ¶ symbol fails...');
    const badNumberQ = [
      {
        id: 'q1',
        type: 'Inference',
        subtype: 'Can be inferred',
        stem: 'According to paragraph 2, what causes cognitive fragmentation?',
        correctLetter: 'A',
        options: [
          { letter: 'A', text: 'Commercial attention extraction', explanation: 'Correct' },
          { letter: 'B', text: 'Individual indiscipline', explanation: 'Wrong', flawTag: 'opposite' },
          { letter: 'C', text: 'Print institutions', explanation: 'Wrong', flawTag: 'distortion' },
          { letter: 'D', text: 'Digital literacy', explanation: 'Wrong', flawTag: 'scope' }
        ]
      }
    ];
    const p3Number = performPhase3Checks(badNumberQ, {}, SAMPLE_PASSAGE, 'CAT');
    assert.strictEqual(p3Number.validQuestions.length, 0);
    assert.strictEqual(p3Number.needsRepair.length, 1);
    testPass('Prohibited paragraph number/¶ fails check and is sent to repair');

    // 1.7: Longest-option rule is a soft flag (never rejects) and letter spread balances answers
    console.log('  1.7: Longest-option rule records soft flag without rejecting; letter spread uses shuffling...');
    const twoLongestCorrect = [
      {
        id: 'q1',
        type: 'Main Idea',
        stem: 'Stem 1',
        correctLetter: 'A',
        options: [
          { letter: 'A', text: 'Correct A very long text indeed with lots of detailed explanation and context', explanation: 'Exp' },
          { letter: 'B', text: 'Short B', explanation: 'Exp' },
          { letter: 'C', text: 'Short C', explanation: 'Exp' },
          { letter: 'D', text: 'Short D', explanation: 'Exp' }
        ]
      },
      {
        id: 'q2',
        type: 'Inference',
        stem: 'Stem 2',
        correctLetter: 'B',
        options: [
          { letter: 'A', text: 'Short A', explanation: 'Exp' },
          { letter: 'B', text: 'Correct B very long text indeed with lots of detailed explanation and context', explanation: 'Exp' },
          { letter: 'C', text: 'Short C', explanation: 'Exp' },
          { letter: 'D', text: 'Short D', explanation: 'Exp' }
        ]
      }
    ];
    const p3Length = performPhase3Checks(twoLongestCorrect, {}, SAMPLE_PASSAGE, 'CAT');
    assert.strictEqual(p3Length.validQuestions.length, 2, 'Length bias is soft and keeps both questions');
    assert.strictEqual(p3Length.needsRepair.length, 0, 'Length bias must not reject questions to repair');
    assert.ok(p3Length.flags?.includes('length_bias'), 'Must record length_bias soft flag');

    // Letter spread test: 4 questions with letter A
    const allLetterA: RCQuestion[] = [
      { id: 'q1', type: 'Main Idea', stem: 'S1', correctLetter: 'A', options: [{ letter: 'A', text: 'Opt A', explanation: 'E' }, { letter: 'B', text: 'Opt B', explanation: 'E' }, { letter: 'C', text: 'Opt C', explanation: 'E' }, { letter: 'D', text: 'Opt D', explanation: 'E' }] },
      { id: 'q2', type: 'Inference', stem: 'S2', correctLetter: 'A', options: [{ letter: 'A', text: 'Opt A', explanation: 'E' }, { letter: 'B', text: 'Opt B', explanation: 'E' }, { letter: 'C', text: 'Opt C', explanation: 'E' }, { letter: 'D', text: 'Opt D', explanation: 'E' }] },
      { id: 'q3', type: 'Detail & Logic', stem: 'S3', correctLetter: 'A', options: [{ letter: 'A', text: 'Opt A', explanation: 'E' }, { letter: 'B', text: 'Opt B', explanation: 'E' }, { letter: 'C', text: 'Opt C', explanation: 'E' }, { letter: 'D', text: 'Opt D', explanation: 'E' }] },
      { id: 'q4', type: 'Tone & Attitude', stem: 'S4', correctLetter: 'A', options: [{ letter: 'A', text: 'Opt A', explanation: 'E' }, { letter: 'B', text: 'Opt B', explanation: 'E' }, { letter: 'C', text: 'Opt C', explanation: 'E' }, { letter: 'D', text: 'Opt D', explanation: 'E' }] }
    ];
    fixLetterSpreadAndLongestOption(allLetterA, false);
    const countLetters: Record<string, number> = {};
    for (const q of allLetterA) countLetters[q.correctLetter] = (countLetters[q.correctLetter] || 0) + 1;
    for (const l of ['A', 'B', 'C', 'D']) {
      assert.ok((countLetters[l] || 0) <= 2, `Letter ${l} must not appear more than 2 times`);
    }
    testPass('Longest-option rule is soft (never rejects); letter spread uses shuffling');

    // =========================================================================
    // SECTION 2: REVIEW & REPAIR PIPELINE
    // =========================================================================
    console.log('--- 2. REVIEW AND REPAIR PIPELINE ---');

    const allPassReviews: ReviewerQuestionResult[] = [
      { id: 'q1', chosenLetter: 'B', defensibleLetters: ['B'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'Supported by para 1' },
      { id: 'q2', chosenLetter: 'A', defensibleLetters: ['A'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'Supported by para 3' },
      { id: 'q3', chosenLetter: 'C', defensibleLetters: ['C'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'Role matches' },
      { id: 'q4', chosenLetter: 'D', defensibleLetters: ['D'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'Stance matches' }
    ];

    // 2.1: All questions pass review
    console.log('  2.1: All questions pass review cleanly...');
    let callCount21 = 0;
    globalThis.fetch = async (url: any) => {
      callCount21++;
      if (callCount21 === 1) {
        return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
      }
      return new Response(makeMockReviewerResponse(allPassReviews), { status: 200 });
    };

    const res21 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      doubleCheck: true
    });
    assert.strictEqual(res21.source, 'ai');
    assert.strictEqual(res21.questions.length, 4);
    assert.strictEqual(res21.verification_info?.reviewer, 'gemini');
    testPass('All questions verified and kept');

    // 2.2: One fails review and is successfully repaired
    console.log('  2.2: One fails review and is successfully repaired...');
    let callCount22 = 0;
    globalThis.fetch = async (url: any) => {
      callCount22++;
      if (callCount22 === 1) {
        // 1: initial generation
        return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
      }
      if (callCount22 === 2) {
        // 2: initial review (q1 fails)
        const reviews = [
          { id: 'q1', chosenLetter: 'A', defensibleLetters: ['A'], supportingSentence: GROUNDED_SENTENCE, problem: 'wrong_key', note: 'Option A is stronger' },
          allPassReviews[1],
          allPassReviews[2],
          allPassReviews[3]
        ];
        return new Response(makeMockReviewerResponse(reviews), { status: 200 });
      }
      if (callCount22 === 3) {
        // 3: repair call
        const repairedQ = [
          {
            id: 'q1',
            type: 'Main Idea',
            subtypeId: makeMockAiQuestions()[0].subtypeId,
            stem: 'Repaired stem for q1',
            correctLetter: 'B',
            evidence: 'expanding access to networked information',
            options: [
              { letter: 'A', text: 'Flawed A', explanation: 'Wrong', flawTag: 'extreme', tempting: 'extreme word' },
              { letter: 'B', text: 'Repaired B', explanation: 'Correct', tempting: '' },
              { letter: 'C', text: 'Flawed C', explanation: 'Wrong', flawTag: 'opposite', tempting: 'reversal trap' },
              { letter: 'D', text: 'Flawed D', explanation: 'Wrong', flawTag: 'scope', tempting: 'scope shift' }
            ]
          }
        ];
        return new Response(makeMockGeminiApiResponse(repairedQ), { status: 200 });
      }
      // 4: re-review
      return new Response(makeMockReviewerResponse([{ id: 'q1', chosenLetter: 'B', defensibleLetters: ['B'], supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'Now valid' }]), { status: 200 });
    };

    const res22 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      doubleCheck: true
    });
    assert.strictEqual(res22.source, 'ai');
    assert.strictEqual(res22.questions.length, 4);
    testPass('Failed question was repaired and included');

    // 2.3: One fails repair twice and is replaced via regeneration or hybrid (always 4 for CAT)
    console.log('  2.3: One fails two repair rounds -> targeted regeneration / hybrid maintains 4 questions...');
    let callCount23 = 0;
    globalThis.fetch = async (url: any, init: any) => {
      callCount23++;
      const bodyStr = init?.body ? String(init.body) : '';
      if (callCount23 === 1) return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
      if (callCount23 === 2) {
        const reviews = [
          { id: 'q1', chosenLetter: 'A', defensibleLetters: ['A'], supportingSentence: GROUNDED_SENTENCE, problem: 'wrong_key', note: 'Mismatch' },
          allPassReviews[1],
          allPassReviews[2],
          allPassReviews[3]
        ];
        return new Response(makeMockReviewerResponse(reviews), { status: 200 });
      }
      if (bodyStr.includes('NEEDED REPLACEMENT SLOTS:')) {
        const rep = { ...makeMockAiQuestions()[0], id: 'regen_1', subtypeId: 'author_agrees', stem: 'Targeted regen replacement question' };
        return new Response(makeMockGeminiApiResponse([rep]), { status: 200 });
      }
      if (bodyStr.includes('QUESTIONS TO REVIEW:')) {
        if (bodyStr.includes('regen_1')) {
          return new Response(makeMockReviewerResponse([{ id: 'regen_1', chosenLetter: 'B', defensibleLetters: ['B'], supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'Regen verified' }]), { status: 200 });
        }
        return new Response(makeMockReviewerResponse([{ id: 'q1', chosenLetter: 'C', defensibleLetters: ['C'], supportingSentence: GROUNDED_SENTENCE, problem: 'wrong_key', note: 'Still flawed' }]), { status: 200 });
      }
      // Repair rounds 1 & 2 return q1
      return new Response(makeMockGeminiApiResponse([makeMockAiQuestions()[0]]), { status: 200 });
    };

    const res23 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      doubleCheck: true
    });
    assert.strictEqual(res23.source, 'ai');
    assert.strictEqual(res23.questions.length, 4, 'Always returns 4 questions for CAT via regeneration');
    assert.strictEqual(res23.diagnostics?.questionsPassed, 4);
    testPass('Question failing two repair rounds triggers regeneration and CAT delivers 4 verified questions');

    // 2.4: Two fail review, repair, and regen -> never discards surviving 2 AI questions (hybrid fills missing 2)
    console.log('  2.4: Two fail all repair/regen -> hybrid retains 2 surviving AI questions + 2 rule-based...');
    let callCount24 = 0;
    globalThis.fetch = async (url: any, init: any) => {
      callCount24++;
      const bodyStr = init?.body ? String(init.body) : '';
      if (callCount24 === 1) return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
      if (callCount24 === 2) {
        const reviews = [
          { id: 'q1', chosenLetter: 'A', defensibleLetters: ['A'], supportingSentence: GROUNDED_SENTENCE, problem: 'wrong_key', note: 'Mismatch' },
          { id: 'q2', chosenLetter: 'C', defensibleLetters: ['C'], supportingSentence: GROUNDED_SENTENCE, problem: 'wrong_key', note: 'Mismatch' },
          allPassReviews[2],
          allPassReviews[3]
        ];
        return new Response(makeMockReviewerResponse(reviews), { status: 200 });
      }
      if (bodyStr.includes('NEEDED REPLACEMENT SLOTS:')) {
        const r1 = { ...makeMockAiQuestions()[0], id: 'regen_1', subtypeId: 'author_agrees' };
        const r2 = { ...makeMockAiQuestions()[1], id: 'regen_2', subtypeId: 'example_role' };
        return new Response(makeMockGeminiApiResponse([r1, r2]), { status: 200 });
      }
      if (bodyStr.includes('QUESTIONS TO REVIEW:')) {
        return new Response(makeMockReviewerResponse([
          { id: 'q1', chosenLetter: 'A', defensibleLetters: ['A'], supportingSentence: GROUNDED_SENTENCE, problem: 'wrong_key', note: 'Still bad' },
          { id: 'q2', chosenLetter: 'C', defensibleLetters: ['C'], supportingSentence: GROUNDED_SENTENCE, problem: 'wrong_key', note: 'Still bad' },
          { id: 'regen_1', chosenLetter: 'D', defensibleLetters: ['D'], supportingSentence: GROUNDED_SENTENCE, problem: 'wrong_key', note: 'Regen bad' },
          { id: 'regen_2', chosenLetter: 'D', defensibleLetters: ['D'], supportingSentence: GROUNDED_SENTENCE, problem: 'wrong_key', note: 'Regen bad' }
        ]), { status: 200 });
      }
      return new Response(makeMockGeminiApiResponse([makeMockAiQuestions()[0], makeMockAiQuestions()[1]]), { status: 200 });
    };

    const res24 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      doubleCheck: true
    });
    assert.strictEqual(res24.source, 'ai', 'Hybrid set retains AI source without failing user');
    assert.strictEqual(res24.questions.length, 4, 'Always returns 4 questions');
    assert.strictEqual(res24.diagnostics?.assemblyMode, 'hybrid');
    assert.strictEqual(res24.diagnostics?.questionsPassed, 2, '2 surviving AI questions preserved');
    assert.strictEqual(res24.diagnostics?.ruleBasedCount, 2, 'Missing 2 slots filled with rule-based questions');
    testPass('Hybrid assembly keeps surviving AI questions and fills only missing slots');

    // 2.5: Real quote with wrong key fails at review
    console.log('  2.5: Real quote with wrong key fails at review...');
    const originalQ = makeMockAiQuestions()[0];
    const wrongKeyReview: ReviewerQuestionResult = {
      id: originalQ.id,
      chosenLetter: 'A',
      defensibleLetters: ['A'],
      problem: 'wrong_key',
      note: 'Option A is directly stated in paragraph 1'
    };
    const judge1 = judgeQuestion(originalQ, wrongKeyReview);
    assert.strictEqual(judge1.passed, false, 'Must fail when reviewer chose different letter');
    assert.strictEqual(judge1.failureReason, 'Reviewer selected option A instead of intended key B');
    testPass('Wrong key fails review');

    // 2.6: Key correct while second option is defensible fails
    console.log('  2.6: Key correct while second option is defensible fails...');
    const ambiguousReview: ReviewerQuestionResult = {
      id: originalQ.id,
      chosenLetter: 'B',
      defensibleLetters: ['B', 'C'],
      problem: 'ambiguous',
      note: 'Both B and C are defensible'
    };
    const judge2 = judgeQuestion(originalQ, ambiguousReview);
    assert.strictEqual(judge2.passed, false, 'Must fail when multiple options are defensible');
    testPass('Multiple defensible options fails review');

    // =========================================================================
    // SECTION 3: GROQ REVIEWER & ADAPTERS
    // =========================================================================
    console.log('--- 3. GROQ REVIEWER & ADAPTERS ---');
    resetGroqSessionFailed();

    // 3.1: Groq succeeds and is recorded as reviewer
    console.log('  3.1: Groq succeeds and is recorded as reviewer...');
    globalThis.fetch = async (url: any) => {
      const urlStr = String(url);
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
      }
      if (urlStr.includes('api.groq.com')) {
        return new Response(makeMockGroqResponse(allPassReviews), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const resGroq = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      useGroq: true,
      doubleCheck: true
    });
    assert.strictEqual(resGroq.source, 'ai');
    assert.strictEqual(resGroq.verification_info?.reviewer, 'groq');
    assert.strictEqual(resGroq.verification_info?.groqUnavailable, false);
    testPass('Groq verified questions and is recorded as reviewer');

    // 3.2: Groq network error -> Gemini reviews, Groq not retried
    console.log('  3.2: Groq network error -> Gemini reviews, Groq not retried...');
    let groqCallAttempts = 0;
    resetGroqSessionFailed();
    globalThis.fetch = async (url: any) => {
      const urlStr = String(url);
      if (urlStr.includes('api.groq.com')) {
        groqCallAttempts++;
        throw new TypeError('Failed to fetch (CORS/Network error)');
      }
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
      }
      return new Response(makeMockReviewerResponse(allPassReviews), { status: 200 });
    };

    const resGroqBlocked = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      useGroq: true,
      doubleCheck: true
    });
    assert.strictEqual(groqCallAttempts, 1, 'Groq must NOT be retried on network error');
    assert.strictEqual(resGroqBlocked.source, 'ai');
    assert.strictEqual(resGroqBlocked.verification_info?.groqUnavailable, true);
    assert.strictEqual(isGroqSessionFailed(), true, 'Session failure must be remembered');
    testPass('Groq network failure smoothly switches to Gemini review and sets session failure');

    // 3.3: Groq 429 rate limit -> Gemini reviews
    console.log('  3.3: Groq 429 rate limit -> Gemini reviews...');
    resetGroqSessionFailed();
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.includes('api.groq.com')) {
        return new Response('Rate limit exceeded', { status: 429 });
      }
      const body = init?.body ? String(init.body) : '';
      if (body.includes('Independent CAT Reading Comprehension Expert Reviewer') || body.includes('reviews')) {
        return new Response(makeMockReviewerResponse(allPassReviews), { status: 200 });
      }
      return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
    };

    const resGroq429 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      useGroq: true,
      doubleCheck: true
    });
    assert.strictEqual(resGroq429.source, 'ai');
    assert.strictEqual(resGroq429.verification_info?.reviewer, 'gemini');
    testPass('Groq 429 delegates to Gemini reviewer without retrying Groq');

    // 3.4: Groq toggle off means Groq is never called
    console.log('  3.4: Groq toggle off means Groq is never called...');
    resetGroqSessionFailed();
    let groqWasCalled34 = false;
    globalThis.fetch = async (url: any) => {
      const urlStr = String(url);
      if (urlStr.includes('api.groq.com')) groqWasCalled34 = true;
      return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
    };

    await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      useGroq: false,
      doubleCheck: true
    });
    assert.strictEqual(groqWasCalled34, false, 'Groq must NOT be called when toggle is off');
    testPass('Groq toggle respected');

    // 3.5: Both reviewers fail -> questions kept marked "answers were not double-checked"
    console.log('  3.5: Both reviewers fail -> questions kept marked "answers were not double-checked"...');
    resetGroqSessionFailed();
    let geminiReviewFailedCalls = 0;
    globalThis.fetch = async (url: any) => {
      const urlStr = String(url);
      if (urlStr.includes('api.groq.com')) throw new Error('Groq unavailable');
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        geminiReviewFailedCalls++;
        if (geminiReviewFailedCalls === 1) {
          return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
        }
        throw new Error('Gemini reviewer unavailable');
      }
      return new Response('{}', { status: 200 });
    };

    const resBothFail = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      useGroq: true,
      doubleCheck: true
    });
    assert.strictEqual(resBothFail.source, 'ai');
    assert.strictEqual(resBothFail.verification_info?.reviewer, 'none');
    testPass('Both reviewers failing keeps questions with reviewer "none"');

    // 3.6: Key testing flows
    console.log('  3.6: "Test my Gemini key" and "Test my Groq key" flows...');
    globalThis.fetch = async (url: any) => {
      const urlStr = String(url);
      if (urlStr.includes('api.groq.com/openai/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'llama-3.3-70b-versatile' }] }), { status: 200 });
      }
      if (urlStr.includes('api.groq.com/openai/v1/chat/completions')) {
        return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok": true}' } }] }), { status: 200 });
      }
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'OK' }] } }] }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const geminiTest = await testGeminiKey(SECRET_GEMINI_KEY);
    assert.strictEqual(geminiTest.ok, true);

    const groqTest = await testGroqKey(SECRET_GROQ_KEY, 'llama-3.3-70b-versatile');
    assert.strictEqual(groqTest.ok, true);
    assert.deepStrictEqual(groqTest.models, ['llama-3.3-70b-versatile']);
    testPass('Key testing flows and browser-blocked message verified');

    // 3.7: Groq returns malformed JSON, one retry, then Gemini reviews
    console.log('  3.7: Groq returns malformed JSON, one retry, then Gemini reviews...');
    resetGroqSessionFailed();
    let groqAttempts37 = 0;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.includes('api.groq.com')) {
        groqAttempts37++;
        // Returns malformed JSON both on initial call and on the single retry
        return new Response(JSON.stringify({ choices: [{ message: { content: '{"reviews": [ INVALID JSON HERE' } }] }), { status: 200 });
      }
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        const body = init?.body ? String(init.body) : '';
        if (body.includes('Independent CAT Reading Comprehension Expert Reviewer') || body.includes('reviews')) {
          return new Response(makeMockReviewerResponse(allPassReviews), { status: 200 });
        }
        return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const res37 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      useGroq: true,
      doubleCheck: true
    });
    assert.strictEqual(groqAttempts37, 2, 'Groq must be retried exactly once on malformed JSON');
    assert.strictEqual(res37.source, 'ai');
    assert.strictEqual(res37.verification_info?.reviewer, 'gemini', 'Falls back to Gemini reviewer');
    assert.strictEqual(res37.verification_info?.groqUnavailable, true);
    assert.strictEqual(isGroqSessionFailed(), true, 'Groq session failure must be remembered');
    testPass('Groq malformed JSON triggers one retry then falls back cleanly to Gemini review');

    // 3.8: Groq session failure memory: subsequent generations skip Groq
    console.log('  3.8: Groq session failure memory skips Groq and goes straight to Gemini...');
    assert.strictEqual(isGroqSessionFailed(), true);
    let groqCalledInNextGen = false;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.includes('api.groq.com')) groqCalledInNextGen = true;
      const body = init?.body ? String(init.body) : '';
      if (body.includes('Independent CAT Reading Comprehension Expert Reviewer') || body.includes('reviews')) {
        return new Response(makeMockReviewerResponse(allPassReviews), { status: 200 });
      }
      return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
    };

    const res38 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      useGroq: true,
      doubleCheck: true
    });
    assert.strictEqual(groqCalledInNextGen, false, 'Groq must be skipped when session failed');
    assert.strictEqual(res38.verification_info?.reviewer, 'gemini');

    // Reset memory
    resetGroqSessionFailed();
    assert.strictEqual(isGroqSessionFailed(), false, 'resetGroqSessionFailed restores session memory');
    testPass('Groq session failure memory skips Groq and resets properly');

    // =========================================================================
    // SECTION 4: PIPELINE CONTROLS, TIMEOUTS, ABORT, REPAIR & STORAGE
    // =========================================================================
    console.log('--- 4. PIPELINE CONTROLS, TIMEOUTS, ABORT, REPAIR & STORAGE ---');

    // 4.1: MAX_TOKENS then successful retry
    console.log('  4.1: MAX_TOKENS then successful retry...');
    let maxTokensAttempt = 0;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        maxTokensAttempt++;
        if (maxTokensAttempt === 1) {
          return new Response(
            JSON.stringify({
              candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '' }] } }]
            }),
            { status: 200 }
          );
        }
        return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const resMaxTokens = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      doubleCheck: false
    });
    assert.strictEqual(resMaxTokens.source, 'ai');
    assert.strictEqual(maxTokensAttempt, 2, 'MAX_TOKENS must trigger a retry with higher limit');
    testPass('MAX_TOKENS triggers retry and succeeds');

    // 4.2: Gemini call timeout
    console.log('  4.2: Gemini call timeout falls back to algorithm...');
    globalThis.fetch = async (url: any) => {
      const urlStr = String(url);
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        const timeoutErr: any = new Error('Gemini API request timed out after 30s');
        timeoutErr.name = 'AbortError';
        throw timeoutErr;
      }
      return new Response('{}', { status: 200 });
    };

    const resTimeout = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY
    });
    assert.strictEqual(resTimeout.source, 'fallback');
    assert.ok(
      resTimeout.diagnostics?.errorMessage?.includes('timed out') || resTimeout.reason?.includes('timed out'),
      'Must record timeout in diagnostics error message'
    );
    testPass('Gemini call timeout falls back gracefully to algorithm');

    // 4.3: User abort handling
    console.log('  4.3: User abort handling...');
    const abortCtrl = new AbortController();
    abortCtrl.abort();

    let abortedThrown = false;
    try {
      await generateRcQuestions({
        paragraphs: SAMPLE_PASSAGE,
        examType: 'CAT',
        engine: 'gemini',
        geminiKey: SECRET_GEMINI_KEY,
        signal: abortCtrl.signal
      });
    } catch (e: any) {
      abortedThrown = true;
      assert.strictEqual(e.message, 'User aborted generation');
    }
    assert.strictEqual(abortedThrown, true);
    testPass('AbortSignal properly stops execution');

    // 4.4: Double-check switched off
    console.log('  4.4: Double-check switched off (no reviewer call at all)...');
    let anyReviewerCall = false;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      const body = init?.body ? String(init.body) : '';
      if (urlStr.includes('api.groq.com')) anyReviewerCall = true;
      if (body.includes('QUESTIONS TO REVIEW:')) anyReviewerCall = true;
      return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
    };

    const resNoDoubleCheck = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      useGroq: true,
      doubleCheck: false
    });
    assert.strictEqual(anyReviewerCall, false, 'No reviewer call must be made when doubleCheck is off');
    assert.strictEqual(resNoDoubleCheck.source, 'ai');
    assert.strictEqual(resNoDoubleCheck.verification_info?.reviewer, 'none');
    assert.strictEqual(resNoDoubleCheck.diagnostics?.questionsChecked, 4);
    testPass('Double-check off completely skips reviewer calls');

    // 4.5 & 4.6: Length bias is a soft flag (never rejects to repair)
    console.log('  4.5: Length bias records soft flag without triggering repair...');
    let callCount45 = 0;
    globalThis.fetch = async () => {
      callCount45++;
      const biased = makeMockAiQuestions();
      biased[0].options[1].text = 'Correct B is by far the longest option with vast detailed context and phrases extending far beyond';
      biased[1].options[0].text = 'Correct A is also overwhelmingly the longest option with elaborate wording extending far beyond';
      return new Response(makeMockGeminiApiResponse(biased), { status: 200 });
    };

    const res45 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      doubleCheck: false
    });
    assert.strictEqual(callCount45, 1, 'Length bias must not trigger repair call');
    assert.strictEqual(res45.source, 'ai');
    assert.strictEqual(res45.questions.length, 4);
    assert.ok(res45.diagnostics?.flags?.includes('length_bias'), 'Must flag length_bias in diagnostics.flags');
    testPass('Length bias is a soft flag (never rejects or drops)');

    // 4.7: Storage remove and erase all data
    console.log('  4.7: Storage remove and erase all data...');
    saveGeminiKey('AIzaSyDummy123');
    saveGroqKey('gsk_Dummy456');
    assert.strictEqual(getGeminiKey(), 'AIzaSyDummy123');
    assert.strictEqual(getGroqKey(), 'gsk_Dummy456');

    clearGeminiKey();
    assert.strictEqual(getGeminiKey(), '');

    clearGroqKey();
    assert.strictEqual(getGroqKey(), '');

    saveGeminiKey('AIzaSyDummyToErase');
    saveGroqKey('gsk_DummyToErase');
    eraseAllData();
    assert.strictEqual(getGeminiKey(), '');
    assert.strictEqual(getGroqKey(), '');
    testPass('Key removal and eraseAllData clean all storage keys');

    // 4.8: Zero secret leakage in client
    console.log('  4.8: Zero secret leakage check across logs, errors, and output objects...');
    const allLoggedText = loggedStrings.join('\n');
    assert.strictEqual(allLoggedText.includes(SECRET_GEMINI_KEY), false, 'SECRET_GEMINI_KEY must not appear in any log');
    assert.strictEqual(allLoggedText.includes(SECRET_GROQ_KEY), false, 'SECRET_GROQ_KEY must not appear in any log');

    const scrubbedSample = scrubSecret(`Error with ${SECRET_GEMINI_KEY} and ${SECRET_GROQ_KEY}`, SECRET_GEMINI_KEY);
    assert.strictEqual(scrubbedSample.includes(SECRET_GEMINI_KEY), false);
    assert.strictEqual(scrubbedSample.includes(SECRET_GROQ_KEY), false);
    testPass('Zero API key leakage confirmed in geminiClient');

    // =========================================================================
    // SECTION 5: AUDIT SCRIPT (scripts/audit-questions.mjs)
    // =========================================================================
    console.log('--- 5. AUDIT SCRIPT (scripts/audit-questions.mjs) ---');

    const sampleAuditTest = {
      id: 'test-audit-sample',
      title: 'Attention Economy Sample Test',
      word_count: 512,
      passage_paragraphs: SAMPLE_PASSAGE,
      questions: makeMockAiQuestions()
    };

    // 5.1: Audit: All agree
    console.log('  5.1: Audit questions: all agree...');
    globalThis.fetch = async (url: any) => {
      const urlStr = String(url);
      if (urlStr.includes('api.groq.com')) {
        return new Response(makeMockGroqResponse(allPassReviews), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const report51 = await auditSingleTest({
      test: sampleAuditTest,
      groqKey: SECRET_GROQ_KEY
    });
    assert.strictEqual(report51.results.length, 4);
    assert.ok(report51.results.every((r) => r.status === 'OK'));
    testPass('Audit script: all agree (all questions status OK)');

    // 5.2: Audit: One mismatch
    console.log('  5.2: Audit questions: one mismatch...');
    const mismatchReviews: ReviewerQuestionResult[] = [
      allPassReviews[0],
      { id: 'q2', chosenLetter: 'D', defensibleLetters: ['D'], problem: 'wrong_key', note: 'Option D is supported' },
      allPassReviews[2],
      allPassReviews[3]
    ];
    globalThis.fetch = async () => new Response(makeMockGroqResponse(mismatchReviews), { status: 200 });

    const report52 = await auditSingleTest({
      test: sampleAuditTest,
      groqKey: SECRET_GROQ_KEY
    });
    const q2Res = report52.results.find((r) => r.id === 'q2');
    assert.strictEqual(q2Res?.status, 'MISMATCH');
    testPass('Audit script: one mismatch properly flagged');

    // 5.3: Audit: One multiple-defensible
    console.log('  5.3: Audit questions: one multiple-defensible...');
    const multipleReviews: ReviewerQuestionResult[] = [
      allPassReviews[0],
      allPassReviews[1],
      { id: 'q3', chosenLetter: 'C', defensibleLetters: ['A', 'C'], problem: 'ambiguous', note: 'Both A and C could be argued' },
      allPassReviews[3]
    ];
    globalThis.fetch = async () => new Response(makeMockGroqResponse(multipleReviews), { status: 200 });

    const report53 = await auditSingleTest({
      test: sampleAuditTest,
      groqKey: SECRET_GROQ_KEY
    });
    const q3Res = report53.results.find((r) => r.id === 'q3');
    assert.strictEqual(q3Res?.status, 'MULTIPLE');
    testPass('Audit script: one multiple-defensible properly flagged');

    // 5.4: Audit: Malformed reply then a good retry
    console.log('  5.4: Audit questions: malformed reply then good retry...');
    let groqAuditCalls54 = 0;
    globalThis.fetch = async () => {
      groqAuditCalls54++;
      if (groqAuditCalls54 === 1) {
        return new Response(JSON.stringify({ choices: [{ message: { content: '{"reviews": [ MALFORMED' } }] }), { status: 200 });
      }
      return new Response(makeMockGroqResponse(allPassReviews), { status: 200 });
    };

    const report54 = await auditSingleTest({
      test: sampleAuditTest,
      groqKey: SECRET_GROQ_KEY
    });
    assert.strictEqual(groqAuditCalls54, 2, 'Must retry once on malformed reply');
    assert.ok(report54.results.every((r) => r.status === 'OK'));
    testPass('Audit script: malformed reply retries and succeeds');

    // 5.5: Audit: 429 with Retry-After
    console.log('  5.5: Audit questions: 429 with Retry-After header...');
    let groq429Calls = 0;
    globalThis.fetch = async () => {
      groq429Calls++;
      if (groq429Calls === 1) {
        return new Response('Rate limited', {
          status: 429,
          headers: { 'retry-after': '0' }
        });
      }
      return new Response(makeMockGroqResponse(allPassReviews), { status: 200 });
    };

    const rawChat = await fetchGroqChat(SECRET_GROQ_KEY, 'llama-3.3-70b-versatile', 'Prompt');
    assert.ok(rawChat.includes('reviews'));
    assert.strictEqual(groq429Calls, 2);
    testPass('Audit script: 429 with Retry-After backs off and retries');

    // 5.6: Audit: Missing key gives clear error
    console.log('  5.6: Audit questions: missing key gives clear error...');
    let caughtMissingKey = false;
    try {
      await fetchGroqChat('', 'llama-3.3-70b-versatile', 'Prompt');
    } catch (e: any) {
      caughtMissingKey = true;
    }
    // Also check main() key validation message in audit-questions.mjs
    const auditFileContent = fs.readFileSync(path.join(process.cwd(), 'scripts', 'audit-questions.mjs'), 'utf8');
    assert.ok(auditFileContent.includes('GROQ_API_KEY environment variable is not set'));
    assert.ok(auditFileContent.includes('Read-Host "Groq key" -AsSecureString'));
    assert.ok(auditFileContent.includes('Remove-Item Env:GROQ_API_KEY'));
    testPass('Audit script: missing key gives clear error with PowerShell instructions');

    // 5.7: Audit: Zero key leakage in output or saved reports
    console.log('  5.7: Audit questions: zero key leakage in output or saved reports...');
    const scrubbedReport = scrubAuditSecret(`Groq returned error with key ${SECRET_GROQ_KEY} and ${SECRET_GEMINI_KEY}`, SECRET_GROQ_KEY);
    assert.strictEqual(scrubbedReport.includes(SECRET_GROQ_KEY), false);
    assert.strictEqual(scrubbedReport.includes(SECRET_GEMINI_KEY), false);

    // Check that audit-out directory does not contain secret keys
    const auditOutDir = path.join(process.cwd(), 'scripts', 'audit-out');
    if (fs.existsSync(auditOutDir)) {
      for (const file of fs.readdirSync(auditOutDir)) {
        if (file.endsWith('.json')) {
          const content = fs.readFileSync(path.join(auditOutDir, file), 'utf8');
          assert.strictEqual(content.includes(SECRET_GROQ_KEY), false, `Audit report ${file} must not leak Groq key`);
          assert.strictEqual(content.includes(SECRET_GEMINI_KEY), false, `Audit report ${file} must not leak Gemini key`);
        }
      }
    }
    testPass('Audit script: zero key leakage in output or saved reports');

    // =========================================================================
    // SECTION 6: GROQ MODEL SELECTION, VALIDATION, RETRY & ERROR HANDLING
    // =========================================================================
    console.log('--- 6. GROQ MODEL SELECTION, VALIDATION, RETRY & ERROR HANDLING ---');

    // 6.1: openai/gpt-oss-120b saved in localStorage and reloaded, value is kept
    console.log('  6.1: openai/gpt-oss-120b saved in localStorage and reloaded...');
    saveGroqModel('openai/gpt-oss-120b');
    assert.strictEqual(getGroqModel(), 'openai/gpt-oss-120b', 'Saved openai/gpt-oss-120b must be preserved on reload');
    testPass('openai/gpt-oss-120b saved and reloaded, value is kept');

    // 6.2: "Auto" saved and reloaded, value is kept
    console.log('  6.2: "Auto" saved in localStorage and reloaded...');
    saveGroqModel('Auto');
    assert.strictEqual(getGroqModel(), 'Auto', 'Saved Auto must be preserved on reload');
    testPass('"Auto" saved and reloaded, value is kept');

    // 6.3: A saved model that fails isUsableGroqChatModel (e.g. "llama-guard-3-8b") is replaced with "Auto" and notice shown
    console.log('  6.3: Saved model failing isUsableGroqChatModel is replaced with "Auto" with notice...');
    const invalidModel = 'llama-guard-3-8b';
    assert.strictEqual(isUsableGroqChatModel(invalidModel), false, 'llama-guard-3-8b must not be a usable chat model');
    saveGroqModel(invalidModel);
    assert.strictEqual(getGroqModel(), invalidModel);
    // Profile loading logic:
    const loadedModel = getGroqModel();
    let effectiveProfileModel = loadedModel;
    let modelNotice: string | null = null;
    if (!isUsableGroqChatModel(loadedModel)) {
      effectiveProfileModel = 'Auto';
      modelNotice = `Your saved model ${loadedModel} is not available, so Auto is used.`;
      saveGroqModel('Auto');
    }
    assert.strictEqual(effectiveProfileModel, 'Auto');
    assert.strictEqual(modelNotice, 'Your saved model llama-guard-3-8b is not available, so Auto is used.');
    assert.strictEqual(getGroqModel(), 'Auto', 'Model must be replaced with Auto without silent disappearance');
    testPass('Invalid saved model replaced with Auto and explicit notice generated');

    // 6.4: The live model list filters out prompt-guard, llama-guard, whisper, orpheus, embed, moderation
    console.log('  6.4: Live model list filters out safety, guard, whisper, orpheus, and embedding models...');
    const mockRawModels = [
      'meta-llama/llama-prompt-guard-2-22m',
      'llama-guard-3-8b',
      'whisper-large-v3',
      'whisper-large-v3-turbo',
      'orpheus-music-v1',
      'playdialog-tts',
      'text-embedding-bge-m3',
      'moderation-guard-v1',
      'safeguard-classifier-v2',
      'openai/gpt-oss-120b',
      'llama-3.3-70b-versatile',
      'openai/gpt-oss-20b',
      'llama-3.1-8b-instant'
    ];
    const usableList = mockRawModels.filter(isUsableGroqChatModel);
    assert.deepStrictEqual(usableList, [
      'openai/gpt-oss-120b',
      'llama-3.3-70b-versatile',
      'openai/gpt-oss-20b',
      'llama-3.1-8b-instant'
    ]);
    testPass('Live model list strictly filters out non-chat / safety / audio / embedding models');

    // 6.5: HTTP 400 on response_format in test completion reported as model problem, not network problem
    console.log('  6.5: HTTP 400 on response_format reported as model problem (not network)...');
    globalThis.fetch = async (url: any) => {
      const urlStr = String(url);
      if (urlStr.includes('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'llama-3.3-70b-versatile' }] }), { status: 200 });
      }
      if (urlStr.includes('/chat/completions')) {
        // Return 400 with response_format rejection
        return new Response('This model does not support JSON output (param response_format)', {
          status: 400,
          statusText: 'Bad Request'
        });
      }
      return new Response('{}', { status: 200 });
    };

    const res400Test = await testGroqKey(SECRET_GROQ_KEY, 'llama-3.3-70b-versatile');
    assert.strictEqual(res400Test.ok, false);
    assert.strictEqual(res400Test.httpStatus, 400);
    assert.ok(
      !res400Test.message.includes('Your browser could not reach Groq'),
      'Must NOT say browser could not reach Groq when HTTP 400 is returned'
    );
    assert.ok(
      res400Test.message.includes('HTTP 400') || res400Test.message.includes('rejected'),
      'Must report HTTP 400 model problem'
    );
    testPass('HTTP 400 on response_format reported as model problem, not network error');

    // 6.6: Each HTTP error class gives the exact sentence required
    console.log('  6.6: Strict error formatting for each HTTP error class...');
    // Network / No status
    const netErr = formatGroqErrorMessage({ message: 'Failed to fetch' });
    assert.strictEqual(netErr.message, 'Your browser could not reach Groq.');
    assert.strictEqual(netErr.failureClass, 'network_or_blocked');

    // 400
    const err400 = formatGroqErrorMessage({ httpStatus: 400, message: 'Invalid parameter' }, 'Invalid parameter');
    assert.strictEqual(err400.message, 'Groq rejected the request (HTTP 400): Invalid parameter. Pick another model in the Profile.');
    assert.strictEqual(err400.failureClass, 'rejected_400');

    // 401
    const err401 = formatGroqErrorMessage({ httpStatus: 401, message: 'Unauthorized' });
    assert.strictEqual(err401.message, 'Groq did not accept your key.');
    assert.strictEqual(err401.failureClass, 'auth_failed');

    // 403
    const err403 = formatGroqErrorMessage({ httpStatus: 403, message: 'Forbidden' });
    assert.strictEqual(err403.message, 'Groq did not accept your key.');
    assert.strictEqual(err403.failureClass, 'auth_failed');

    // 404
    const err404 = formatGroqErrorMessage({ httpStatus: 404, message: 'Model Not Found' });
    assert.strictEqual(err404.message, 'Groq does not have that model.');
    assert.strictEqual(err404.failureClass, 'model_not_found');

    // 429
    const err429 = formatGroqErrorMessage({ httpStatus: 429, message: 'Rate limit exceeded' });
    assert.strictEqual(err429.message, "Groq's free limit is used up for now.");
    assert.strictEqual(err429.failureClass, 'rate_limited');

    testPass('All HTTP error classes (400, 401/403, 404, 429, network) match exact required sentences');

    // 6.7: Auto preference order and test-passing model memory
    console.log('  6.7: Auto preference order and remembered passing model...');
    resetGroqModelSession();
    // Default top candidate
    assert.strictEqual(resolveAutoGroqModel(), 'openai/gpt-oss-120b');
    // When live models subset is known
    const subset = ['llama-3.1-8b-instant', 'llama-3.3-70b-versatile'];
    assert.strictEqual(resolveAutoGroqModel(subset), 'llama-3.3-70b-versatile');
    // When a model passed in session
    setRememberedPassingModel('openai/gpt-oss-20b');
    assert.strictEqual(getRememberedPassingModel(), 'openai/gpt-oss-20b');
    assert.strictEqual(resolveAutoGroqModel(), 'openai/gpt-oss-20b');
    resetGroqModelSession();
    testPass('Auto preference order and session remembered model verified');

    // 6.8: Robust JSON parser accepts fences and extracts outermost object/array
    console.log('  6.8: Robust JSON extractor handles code fences and surrounding noise...');
    const withFences = '```json\n{\n  "ok": true,\n  "reviews": []\n}\n```';
    assert.deepStrictEqual(extractJsonFromText(withFences), { ok: true, reviews: [] });
    const withNoise = 'Here is the JSON you requested:\n{"ok": true}\nHope that helps!';
    assert.deepStrictEqual(extractJsonFromText(withNoise), { ok: true });
    testPass('Robust JSON extractor handles clean JSON, code fences, and surrounding noise');

    // 6.9: Gemini review fallback records exact failure message and model used in diagnostics
    console.log('  6.9: Groq 400 error in generation falls back to Gemini review with diagnostics...');
    resetGroqSessionFailed();
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.includes('api.groq.com')) {
        return new Response(JSON.stringify({ error: { message: 'Invalid request' } }), {
          status: 400,
          statusText: 'Bad Request'
        });
      }
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        const body = init?.body ? String(init.body) : '';
        if (body.includes('Independent CAT Reading Comprehension Expert Reviewer') || body.includes('reviews')) {
          return new Response(makeMockReviewerResponse(allPassReviews), { status: 200 });
        }
        return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const resGenGroq400 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      groqModel: 'openai/gpt-oss-120b',
      useGroq: true,
      doubleCheck: true
    });
    assert.strictEqual(resGenGroq400.source, 'ai');
    assert.strictEqual(resGenGroq400.verification_info?.reviewer, 'gemini', 'Falls back to Gemini reviewer');
    assert.strictEqual(resGenGroq400.verification_info?.groqUnavailable, true);
    assert.strictEqual(resGenGroq400.diagnostics?.groqModelUsed, 'openai/gpt-oss-120b');
    assert.strictEqual(resGenGroq400.diagnostics?.groqFailureClass, 'rejected_400');
    assert.ok(
      resGenGroq400.diagnostics?.groqFailureMessage?.includes('Groq rejected the request (HTTP 400)'),
      'Must contain exact 400 error sentence'
    );
    testPass('Groq 400 fallback records groqModelUsed, groqFailureClass, and exact failure sentence');

    // 6.10: Zero secret leakage across all Groq error and testing flows
    console.log('  6.10: Zero secret leakage in Groq tests, diagnostics, and error messages...');
    const formattedWithSecret = formatGroqErrorMessage(
      { httpStatus: 400, message: `Bad request with ${SECRET_GROQ_KEY}` },
      scrubSecret(`Bad request with ${SECRET_GROQ_KEY}`, SECRET_GROQ_KEY)
    );
    assert.strictEqual(formattedWithSecret.message.includes(SECRET_GROQ_KEY), false);
    assert.strictEqual(JSON.stringify(resGenGroq400.diagnostics).includes(SECRET_GROQ_KEY), false);
    assert.strictEqual(JSON.stringify(resGenGroq400.diagnostics).includes(SECRET_GEMINI_KEY), false);
    testPass('Zero API key leakage confirmed across all Groq error formats and diagnostics');

    // 6.11: GMAT review prompt contains A to E
    console.log('  6.11: GMAT review prompt contains A to E; CAT contains A to D...');
    const gmatPrompt = buildReviewerPrompt('Passage text', [
      {
        id: 'q1',
        stem: 'GMAT Stem',
        options: [
          { letter: 'A', text: 'Opt A' },
          { letter: 'B', text: 'Opt B' },
          { letter: 'C', text: 'Opt C' },
          { letter: 'D', text: 'Opt D' },
          { letter: 'E', text: 'Opt E' }
        ]
      }
    ], 'GMAT');
    assert.ok(gmatPrompt.includes('Options are lettered A to E'));
    assert.ok(gmatPrompt.includes('(E) Opt E'));
    assert.ok(!gmatPrompt.includes('Options are lettered A to D'));

    const catPrompt = buildReviewerPrompt('Passage text', [
      {
        id: 'q1',
        stem: 'CAT Stem',
        options: [
          { letter: 'A', text: 'Opt A' },
          { letter: 'B', text: 'Opt B' },
          { letter: 'C', text: 'Opt C' },
          { letter: 'D', text: 'Opt D' }
        ]
      }
    ], 'CAT');
    assert.ok(catPrompt.includes('Options are lettered A to D'));
    assert.ok(!catPrompt.includes('Options are lettered A to E'));
    testPass('GMAT review prompt contains A to E; CAT contains A to D');

    // 6.12: A reply missing defensibleLetters is treated as malformed and falls back to Gemini after one retry
    console.log('  6.12: Reply missing defensibleLetters is malformed and falls back to Gemini after one retry...');
    resetGroqSessionFailed();
    let groqCalls612 = 0;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.includes('api.groq.com')) {
        groqCalls612++;
        // Reply intentionally missing defensibleLetters
        const missingDef = {
          reviews: [
            { id: 'q1', chosenLetter: 'B', problem: 'none', note: 'test note' },
            { id: 'q2', chosenLetter: 'A', problem: 'none', note: 'test note' },
            { id: 'q3', chosenLetter: 'C', problem: 'none', note: 'test note' },
            { id: 'q4', chosenLetter: 'B', problem: 'none', note: 'test note' }
          ]
        };
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(missingDef) } }] }), { status: 200 });
      }
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        const body = init?.body ? String(init.body) : '';
        if (body.includes('reviews') || body.includes('strict exam reviewer')) {
          return new Response(makeMockReviewerResponse(allPassReviews), { status: 200 });
        }
        return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const res612 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      useGroq: true,
      doubleCheck: true
    });
    assert.strictEqual(groqCalls612, 2, 'Must retry once on reply missing defensibleLetters');
    assert.strictEqual(res612.source, 'ai');
    assert.strictEqual(res612.verification_info?.reviewer, 'gemini', 'Must fall back to Gemini reviewer');
    assert.strictEqual(res612.verification_info?.groqUnavailable, true);
    testPass('Reply missing defensibleLetters treated as malformed and falls back to Gemini after one retry');

    // 6.13: A 400 on a reasoning parameter is retried without it
    console.log('  6.13: HTTP 400 on a reasoning parameter is retried without it...');
    resetGroqSessionFailed();
    resetGroqModelSession();
    let groqCalls613 = 0;
    let receivedWithoutReasoning = false;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.includes('api.groq.com')) {
        groqCalls613++;
        const body = JSON.parse(init.body || '{}');
        if (body.reasoning_format || body.reasoning_effort) {
          return new Response('Parameter reasoning_format is not supported for this model', {
            status: 400,
            statusText: 'Bad Request'
          });
        }
        receivedWithoutReasoning = true;
        return new Response(makeMockGroqResponse(allPassReviews), { status: 200 });
      }
      return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
    };

    const res613 = await reviewQuestionsWithGroq({
      apiKey: SECRET_GROQ_KEY,
      passage: SAMPLE_PASSAGE.join('\n\n'),
      inputs: buildReviewerInput(makeMockAiQuestions()),
      model: 'openai/gpt-oss-120b'
    });
    assert.strictEqual(groqCalls613, 2, 'Must retry call without reasoning parameters');
    assert.strictEqual(receivedWithoutReasoning, true, 'Retry request must not have reasoning parameters');
    assert.strictEqual(res613.length, 4);
    testPass('HTTP 400 on reasoning parameter retries without it and succeeds');

    // 6.14: Empty content with finish_reason length is retried with a higher limit
    console.log('  6.14: Empty content with finish_reason length is retried with a higher limit...');
    resetGroqSessionFailed();
    let groqCalls614 = 0;
    let retryMaxTokens = 0;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.includes('api.groq.com')) {
        groqCalls614++;
        const body = JSON.parse(init.body || '{}');
        if (groqCalls614 === 1) {
          assert.strictEqual(body.max_tokens, 3072);
          return new Response(
            JSON.stringify({
              choices: [{ finish_reason: 'length', message: { content: '' } }]
            }),
            { status: 200 }
          );
        }
        retryMaxTokens = body.max_tokens;
        return new Response(makeMockGroqResponse(allPassReviews), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const res614 = await reviewQuestionsWithGroq({
      apiKey: SECRET_GROQ_KEY,
      passage: SAMPLE_PASSAGE.join('\n\n'),
      inputs: buildReviewerInput(makeMockAiQuestions()),
      model: 'llama-3.3-70b-versatile'
    });
    assert.strictEqual(groqCalls614, 2, 'finish_reason length must trigger retry');
    assert.strictEqual(retryMaxTokens, 6144, 'Retry must request higher token limit');
    assert.strictEqual(res614.length, 4);
    testPass('Empty content with finish_reason length is retried with a higher limit');

    // 6.15: A 429 on the first Auto model moves to the second
    console.log('  6.15: HTTP 429 on the first Auto model moves to the second model...');
    resetGroqSessionFailed();
    resetGroqModelSession();
    clearRateLimitedModels();
    let modelsReceived615: string[] = [];
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.includes('api.groq.com')) {
        const body = JSON.parse(init.body || '{}');
        modelsReceived615.push(body.model);
        if (body.model === 'openai/gpt-oss-120b') {
          return new Response('Rate limit reached', { status: 429, statusText: 'Too Many Requests' });
        }
        // Second model (llama-3.3-70b-versatile) succeeds
        return new Response(makeMockGroqResponse(allPassReviews), { status: 200 });
      }
      return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
    };

    const res615 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      groqModel: 'Auto',
      useGroq: true,
      doubleCheck: true
    });
    assert.strictEqual(res615.source, 'ai');
    assert.strictEqual(res615.verification_info?.reviewer, 'groq');
    assert.deepStrictEqual(modelsReceived615, ['openai/gpt-oss-120b', 'llama-3.3-70b-versatile']);
    assert.strictEqual(res615.verification_info?.groqModelUsed, 'llama-3.3-70b-versatile');
    assert.deepStrictEqual(res615.verification_info?.groqModelsTried, ['openai/gpt-oss-120b', 'llama-3.3-70b-versatile']);
    testPass('HTTP 429 on first Auto model successfully moves to second model');

    // 6.16: An explicitly chosen model does not move on 429
    console.log('  6.16: An explicitly chosen model does not move on 429...');
    resetGroqSessionFailed();
    resetGroqModelSession();
    clearRateLimitedModels();
    let modelsReceived616: string[] = [];
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.includes('api.groq.com')) {
        const body = JSON.parse(init.body || '{}');
        modelsReceived616.push(body.model);
        return new Response('Rate limit reached', { status: 429, statusText: 'Too Many Requests' });
      }
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        const body = init?.body ? String(init.body) : '';
        if (body.includes('reviews') || body.includes('strict exam reviewer')) {
          return new Response(makeMockReviewerResponse(allPassReviews), { status: 200 });
        }
        return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const res616 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      groqModel: 'llama-3.3-70b-versatile', // Explicitly chosen
      useGroq: true,
      doubleCheck: true
    });
    assert.strictEqual(res616.source, 'ai');
    assert.strictEqual(res616.verification_info?.reviewer, 'gemini', 'Explicit model 429 must fall back directly to Gemini');
    assert.deepStrictEqual(modelsReceived616, ['llama-3.3-70b-versatile'], 'Explicit model must never try another model');
    assert.deepStrictEqual(res616.verification_info?.groqModelsTried, ['llama-3.3-70b-versatile']);
    testPass('An explicitly chosen model does not move on 429 and falls back to Gemini');

    // ======================================================
    // 7. QUESTION UNPREDICTABILITY, PLANNING, SHUFFLING & CHECKS
    // ======================================================
    console.log('\n--- 7. QUESTION UNPREDICTABILITY, PLANNING, SHUFFLING & CHECKS ---');

    // 7.1: Constraints hold across 10,000 random plans for CAT and GMAT (seeded PRNG)
    console.log('  7.1: Constraints hold across 10,000 random plans for CAT and GMAT...');
    const statsRng71 = createSeededRng(runSeed ^ 7101);
    for (let i = 0; i < 10000; i++) {
      const catPlan = planQuestions('CAT', 'Challenging', statsRng71);
      const catVal = validateSubtypeList(catPlan.slots.map((s) => s.primary), 'CAT');
      assert.strictEqual(catVal.valid, true, `CAT plan constraint violation: ${catVal.reason}`);

      const gmatPlan = planQuestions('GMAT', 'Challenging', statsRng71);
      const gmatVal = validateSubtypeList(gmatPlan.slots.map((s) => s.primary), 'GMAT');
      assert.strictEqual(gmatVal.valid, true, `GMAT plan constraint violation: ${gmatVal.reason}`);
    }
    testPass('Constraints hold across 10,000 random plans for CAT and GMAT');

    // 7.2: GMAT always has exactly one Strengthen / Weaken slot (seeded PRNG)
    console.log('  7.2: GMAT always has exactly one Strengthen / Weaken slot...');
    const statsRng72 = createSeededRng(runSeed ^ 7201);
    for (let i = 0; i < 1000; i++) {
      const gmatPlan = planQuestions('GMAT', 'Challenging', statsRng72);
      const swSlots = gmatPlan.slots.filter((s) => s.primary.archetype === 'Strengthen / Weaken');
      assert.strictEqual(swSlots.length, 1, 'GMAT must have exactly 1 Strengthen / Weaken slot');
      assert.strictEqual(swSlots[0].backups[0].id, 'according_to', 'GMAT SW slot backup must be according_to');
    }
    testPass('GMAT always has exactly one Strengthen / Weaken slot with backup according_to');

    // 7.3: A substitution to a backup is accepted when valid
    console.log('  7.3: A substitution to a backup is accepted when valid...');
    const catPlan73 = planQuestions('CAT', 'Challenging', createSeededRng(runSeed ^ 7301));
    const slot0 = catPlan73.slots[0];
    const backupSubtype = slot0.backups[0];
    const mockQuestions73 = catPlan73.slots.map((s, idx) => {
      const chosenSubtype = idx === 0 ? backupSubtype : s.primary;
      let stem = `Which of the following is most accurate regarding ${chosenSubtype.label}?`;
      if (chosenSubtype.archetype === 'Vocabulary in Context') {
        stem = `In the passage, the word "linear" most nearly means:`;
      } else if (chosenSubtype.archetype === 'Paragraph Function') {
        stem = `The paragraph that begins "Discussions of modern digital technology" primarily serves to:`;
      }
      return {
        id: `q${idx + 1}`,
        subtypeId: chosenSubtype.id,
        substituted: idx === 0,
        stem,
        correctLetter: 'B',
        evidence: 'expanding access to networked information',
        paragraphsNeeded: ['Discussions of modern digital technology', 'What the linear view obscures'],
        options: [
          { letter: 'A', text: 'First plausible interpretation of digital platform dynamics and systemic evaluation across domains', explanation: 'Distorts argument', tempting: 'digital platform' },
          { letter: 'B', text: 'Second accurate synthesis directly supported by text', explanation: 'Directly supported', tempting: '' },
          { letter: 'C', text: 'Third perspective reversing empirical causality in contemporary technology', explanation: 'Reverses argument', tempting: 'empirical causality' },
          { letter: 'D', text: 'Fourth viewpoint overshooting scope of linear discussions', explanation: 'Too extreme', tempting: 'linear discussions' }
        ]
      };
    });
    const check73 = performPhase3Checks(mockQuestions73, { contextWords: ['linear'] }, SAMPLE_PASSAGE, 'CAT', catPlan73);
    assert.strictEqual(check73.validQuestions.length, 4, 'All 4 questions including valid substitution should pass');
    const q1Accepted = check73.validQuestions.find((q) => q.id === 'q1');
    assert.strictEqual(q1Accepted?.type, backupSubtype.archetype);
    assert.strictEqual(q1Accepted?.subtype, backupSubtype.label);
    testPass('A substitution to a backup is accepted when valid');

    // 7.4: A substitution with unknown subtypeId is sent to repair
    console.log('  7.4: A substitution that breaks a constraint is sent to repair...');
    const mockQuestions74 = catPlan73.slots.map((s, idx) => {
      let stem = `Stem for question slot ${idx + 1}`;
      if (s.primary.archetype === 'Vocabulary in Context') {
        stem = `In the passage, the word "linear" most nearly means:`;
      } else if (s.primary.archetype === 'Paragraph Function') {
        stem = `The paragraph that begins "Discussions of modern digital technology" primarily serves to:`;
      }
      return {
        id: `q${idx + 1}`,
        subtypeId: idx === 0 ? 'unknown_subtype_xyz' : s.primary.id,
        substituted: idx === 0,
        stem,
        correctLetter: 'B',
        evidence: 'expanding access to networked information',
        options: [
          { letter: 'A', text: 'First plausible interpretation of digital platform dynamics and systemic evaluation across domains', explanation: 'Distorts argument', tempting: 'trap 1' },
          { letter: 'B', text: 'Second accurate synthesis directly supported by text', explanation: 'Directly supported', tempting: '' },
          { letter: 'C', text: 'Third perspective reversing empirical causality', explanation: 'Reverses argument', tempting: 'trap 2' },
          { letter: 'D', text: 'Fourth viewpoint overshooting scope of discussion', explanation: 'Too extreme', tempting: 'trap 3' }
        ]
      };
    });
    const check74 = performPhase3Checks(mockQuestions74, { contextWords: ['linear'] }, SAMPLE_PASSAGE, 'CAT', catPlan73);
    assert.ok(check74.needsRepair.some((nr) => nr.question.id === 'q1'), 'Invalid subtypeId must be sent to repair');
    testPass('A substitution that breaks a constraint is sent to repair');

    // 7.5: Options shuffle updates correctLetter correctly
    console.log('  7.5: Options shuffle updates correctLetter correctly...');
    const originalQuestions75 = [
      {
        id: 'q1',
        type: 'Main Idea' as const,
        stem: 'Test stem 1',
        correctLetter: 'C' as const,
        options: [
          { letter: 'A' as const, text: 'Text A', explanation: 'Exp A' },
          { letter: 'B' as const, text: 'Text B', explanation: 'Exp B' },
          { letter: 'C' as const, text: 'Target Correct Text C', explanation: 'Correct Explanation C' },
          { letter: 'D' as const, text: 'Text D', explanation: 'Exp D' }
        ]
      }
    ];
    const seededRng75 = createSeededRng(runSeed ^ 7501);
    for (let t = 0; t < 50; t++) {
      const shuffled75 = shuffleQuestionsAndOptions(originalQuestions75, false, seededRng75);
      const q = shuffled75[0];
      const correctOpt = q.options.find((o) => o.letter === q.correctLetter);
      assert.strictEqual(correctOpt?.text, 'Target Correct Text C', 'correctLetter must always point to the correct option text');
      assert.strictEqual(correctOpt?.explanation, 'Correct Explanation C', 'correctLetter must point to the correct explanation');
    }
    testPass('Options shuffle updates correctLetter correctly');

    // 7.6: A question whose explanation mentions an option letter is sent to repair
    console.log('  7.6: A question whose explanation mentions an option letter is sent to repair...');
    const mockQuestion76 = [
      {
        id: 'q1',
        subtypeId: 'central_idea',
        stem: 'What is the central idea?',
        correctLetter: 'A',
        options: [
          { letter: 'A', text: 'Valid option text', explanation: 'Correct answer' },
          { letter: 'B', text: 'Valid wrong option', explanation: 'Option A is much better than choice B' },
          { letter: 'C', text: 'Valid wrong option 2', explanation: 'Distorts premise' },
          { letter: 'D', text: 'Valid wrong option 3', explanation: 'Too extreme' }
        ]
      }
    ];
    const check76 = performPhase3Checks(mockQuestion76, {}, SAMPLE_PASSAGE, 'CAT');
    assert.ok(check76.needsRepair.some((nr) => nr.question.id === 'q1'), 'Mentioning option letter in explanation must send question to repair');
    assert.ok(check76.needsRepair[0].reason.includes('cross-option references'), 'Reason must specify cross-option prohibition');
    testPass('A question whose explanation mentions an option letter is sent to repair');

    // 7.7: Question order shuffle keeps ids consistent for answers and attempts
    console.log('  7.7: Question order shuffle keeps ids consistent for answers and attempts...');
    const originalQuestions77 = [
      { id: 'orig_1', type: 'Main Idea' as const, stem: 'Stem 1', correctLetter: 'A' as const, options: [{ letter: 'A' as const, text: 'A1', explanation: 'E1' }, { letter: 'B' as const, text: 'B1', explanation: 'E1' }, { letter: 'C' as const, text: 'C1', explanation: 'E1' }, { letter: 'D' as const, text: 'D1', explanation: 'E1' }] },
      { id: 'orig_2', type: 'Inference' as const, stem: 'Stem 2', correctLetter: 'B' as const, options: [{ letter: 'A' as const, text: 'A2', explanation: 'E2' }, { letter: 'B' as const, text: 'B2', explanation: 'E2' }, { letter: 'C' as const, text: 'C2', explanation: 'E2' }, { letter: 'D' as const, text: 'D2', explanation: 'E2' }] },
      { id: 'orig_3', type: 'Paragraph Function' as const, stem: 'Stem 3', correctLetter: 'C' as const, options: [{ letter: 'A' as const, text: 'A3', explanation: 'E3' }, { letter: 'B' as const, text: 'B3', explanation: 'E3' }, { letter: 'C' as const, text: 'C3', explanation: 'E3' }, { letter: 'D' as const, text: 'D3', explanation: 'E3' }] },
      { id: 'orig_4', type: 'Tone & Attitude' as const, stem: 'Stem 4', correctLetter: 'D' as const, options: [{ letter: 'A' as const, text: 'A4', explanation: 'E4' }, { letter: 'B' as const, text: 'B4', explanation: 'E4' }, { letter: 'C' as const, text: 'C4', explanation: 'E4' }, { letter: 'D' as const, text: 'D4', explanation: 'E4' }] }
    ];
    const shuffled77 = shuffleQuestionsAndOptions(originalQuestions77, false, createSeededRng(runSeed ^ 7701));
    assert.deepStrictEqual(shuffled77.map((q) => q.id), ['q1', 'q2', 'q3', 'q4'], 'Shuffled questions must be renumbered sequentially q1..qN');
    for (const q of shuffled77) {
      assert.ok(q.options.every((o) => ['A', 'B', 'C', 'D'].includes(o.letter)), 'All option letters must be A to D');
    }
    testPass('Question order shuffle keeps ids consistent for answers and attempts');

    // 7.8: Authored tests are never shuffled
    console.log('  7.8: Authored tests are never shuffled...');
    const libRaw = JSON.parse(fs.readFileSync('src/data/library.json', 'utf8'));
    const test1 = libRaw[0];
    assert.strictEqual(test1.questions[0].correctLetter, 'B', 'Authored test 1 Q1 key must remain B');
    assert.strictEqual(test1.questions[1].correctLetter, 'C', 'Authored test 1 Q2 key must remain C');
    assert.strictEqual(test1.questions[2].correctLetter, 'A', 'Authored test 1 Q3 key must remain A');
    assert.strictEqual(test1.questions[3].correctLetter, 'D', 'Authored test 1 Q4 key must remain D');
    assert.strictEqual(test1.questions[0].type, 'Main Idea');
    assert.strictEqual(test1.questions[1].type, 'Inference');
    assert.strictEqual(test1.questions[2].type, 'Paragraph Function');
    assert.strictEqual(test1.questions[3].type, 'Tone & Attitude');
    testPass('Authored tests are never shuffled');

    // 7.9: The rule-based generator output differs across 100 runs and its key letters are roughly uniform per position
    console.log('  7.9: The rule-based generator output differs across 100 runs and keys are roughly uniform...');
    const { paragraphs: normParas } = normalizeParagraphs(SAMPLE_PASSAGE.join('\n\n'));
    const topic79 = detectTopic(SAMPLE_PASSAGE.join('\n\n'));
    const runs79: string[] = [];
    const pos1Letters: Record<string, number> = { A: 0, B: 0, C: 0, D: 0 };
    for (let r = 0; r < 100; r++) {
      const qs = buildExamQuestions({ paragraphs: normParas, topic: topic79, examType: 'CAT' });
      runs79.push(qs.map((q) => q.correctLetter).join(''));
      pos1Letters[qs[0].correctLetter]++;
    }
    const uniqueKeyRuns = new Set(runs79);
    assert.ok(uniqueKeyRuns.size > 5, `Expected multiple key variations across 100 runs, got ${uniqueKeyRuns.size}`);
    assert.ok(Object.values(pos1Letters).every((cnt) => cnt > 5), 'All four letters must appear at position 1 across 100 runs');
    testPass('The rule-based generator output differs across 100 runs and key letters are roughly uniform per position');

    // 7.10: The reviewer prompt contains the negative-stem instruction
    console.log('  7.10: The reviewer prompt contains the negative-stem instruction...');
    const sampleRevInput = buildReviewerInput(makeMockAiQuestions());
    const prompt710 = buildReviewerPrompt(SAMPLE_PASSAGE.join('\n\n'), sampleRevInput, 'CAT');
    assert.ok(
      prompt710.includes('Some stems are negative (EXCEPT, NOT, cannot be inferred, least likely to agree)'),
      'Reviewer prompt must contain negative-stem instruction'
    );
    assert.ok(
      prompt710.includes('chosenLetter is the one option the passage does NOT support'),
      'Reviewer prompt must instruct chosenLetter as unsupported option'
    );
    testPass('The reviewer prompt contains the negative-stem instruction');

    // 7.11: The type pill is not rendered before submission
    console.log('  7.11: The type pill is not rendered before submission...');
    const playerPageSrc = fs.readFileSync('src/pages/PlayerPage.tsx', 'utf8');
    assert.ok(
      playerPageSrc.includes('{submitted && (\n                  <span\n                    className="px-2.5 py-0.5 rounded-full font-semibold"'),
      'Question type pill must only be rendered when submitted is true'
    );
    assert.ok(
      !playerPageSrc.includes('Q{idx + 1} - {q.type}'),
      'Question palette must not leak question types'
    );
    testPass('The type pill is not rendered before submission');

    // 7.12: No key appears in any output
    console.log('  7.12: No key appears in any output...');
    const fakeKey = 'AIzaSyFAKEKEY_TEST_NO_LEAKAGE_12345';
    const fakeGroqKey = 'gsk_FAKEGROQKEY_TEST_NO_LEAKAGE_67890';
    let leakedInLog = false;
    const testLogSpy = (...args: any[]) => {
      const str = args.map(String).join(' ');
      if (str.includes(fakeKey) || str.includes(fakeGroqKey)) leakedInLog = true;
    };
    const origLog = console.log;
    const origWarn = console.warn;
    const origErr = console.error;
    console.log = testLogSpy;
    console.warn = testLogSpy;
    console.error = testLogSpy;

    try {
      globalThis.fetch = async (url: any, init: any) => {
        return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
      };
      const res712 = await generateRcQuestions({
        paragraphs: SAMPLE_PASSAGE,
        examType: 'CAT',
        engine: 'gemini',
        geminiKey: fakeKey,
        groqKey: fakeGroqKey,
        doubleCheck: false
      });
      const serialized = JSON.stringify(res712);
      assert.strictEqual(serialized.includes(fakeKey), false, 'Gemini key must not appear in result object');
      assert.strictEqual(serialized.includes(fakeGroqKey), false, 'Groq key must not appear in result object');
      assert.strictEqual(leakedInLog, false, 'Keys must never appear in console logs');
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origErr;
    }
    testPass('No key appears in any output or logs');

    // 7.13: Newly generated AI question missing subtypeId goes to repair
    console.log('  7.13: Newly generated AI question missing subtypeId goes to repair...');
    let callCount713 = 0;
    globalThis.fetch = async (url: any, init: any) => {
      callCount713++;
      if (callCount713 === 1) {
        const qs = makeMockAiQuestions();
        delete (qs[0] as any).subtypeId;
        return new Response(makeMockGeminiApiResponse(qs), { status: 200 });
      }
      if (callCount713 === 2) {
        const plannedIds = extractPlannedSubtypeIdsFromPrompt(lastGeminiPrompt);
        const slot1Id = plannedIds[0] || 'example_role';
        const catItem = SUBTYPE_BY_ID.get(slot1Id);
        const repaired = [
          {
            id: 'q1',
            type: catItem?.archetype || 'Paragraph Function',
            subtypeId: slot1Id,
            stem: 'The author discusses modern digital technology primarily in order to develop the central thesis.',
            correctLetter: 'A',
            evidence: 'expanding access to networked information',
            options: [
              { letter: 'A', text: 'Repaired valid statement directly supported by the passage context and claims', explanation: 'Correct', tempting: '' },
              { letter: 'B', text: 'Wrong statement B', explanation: 'Wrong', tempting: 'trap B' },
              { letter: 'C', text: 'Wrong statement C', explanation: 'Wrong', tempting: 'trap C' },
              { letter: 'D', text: 'Wrong statement D', explanation: 'Wrong', tempting: 'trap D' }
            ]
          }
        ];
        return new Response(makeMockGeminiApiResponse(repaired), { status: 200 });
      }
      return new Response(makeMockReviewerResponse(allPassReviews), { status: 200 });
    };

    const res713 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      doubleCheck: false
    });
    assert.strictEqual(callCount713, 2, 'Missing subtypeId in new AI generation must trigger repair call');
    assert.strictEqual(res713.source, 'ai');
    assert.strictEqual(res713.questions.length, 4);
    assert.ok(
      res713.diagnostics?.rejectionReasons?.some((r) => r.includes('Missing subtypeId')),
      'Diagnostics must record missing subtypeId rejection'
    );
    testPass('Newly generated AI question missing subtypeId fails validation and is sent to repair');

    // 7.14: Newly generated AI question with unknown subtypeId goes to repair
    console.log('  7.14: Newly generated AI question with unknown subtypeId goes to repair...');
    let callCount714 = 0;
    globalThis.fetch = async (url: any, init: any) => {
      callCount714++;
      if (callCount714 === 1) {
        const qs = makeMockAiQuestions();
        qs[0].subtypeId = 'bogus_unknown_subtype_id';
        return new Response(makeMockGeminiApiResponse(qs), { status: 200 });
      }
      if (callCount714 === 2) {
        const plannedIds = extractPlannedSubtypeIdsFromPrompt(lastGeminiPrompt);
        const slot1Id = plannedIds[0] || 'example_role';
        const catItem = SUBTYPE_BY_ID.get(slot1Id);
        const repaired = [
          {
            id: 'q1',
            type: catItem?.archetype || 'Paragraph Function',
            subtypeId: slot1Id,
            stem: 'The author discusses modern digital technology primarily in order to develop the central thesis.',
            correctLetter: 'A',
            evidence: 'expanding access to networked information',
            options: [
              { letter: 'A', text: 'Repaired valid statement directly supported by the passage context and claims', explanation: 'Correct', tempting: '' },
              { letter: 'B', text: 'Wrong statement B', explanation: 'Wrong', tempting: 'trap B' },
              { letter: 'C', text: 'Wrong statement C', explanation: 'Wrong', tempting: 'trap C' },
              { letter: 'D', text: 'Wrong statement D', explanation: 'Wrong', tempting: 'trap D' }
            ]
          }
        ];
        return new Response(makeMockGeminiApiResponse(repaired), { status: 200 });
      }
      return new Response(makeMockReviewerResponse(allPassReviews), { status: 200 });
    };

    const res714 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      doubleCheck: false
    });
    assert.strictEqual(callCount714, 2, 'Unknown subtypeId in new AI generation must trigger repair call');
    assert.strictEqual(res714.source, 'ai');
    assert.strictEqual(res714.questions.length, 4);
    assert.ok(
      res714.diagnostics?.rejectionReasons?.some((r) => r.includes('Unknown subtypeId')),
      'Diagnostics must record unknown subtypeId rejection'
    );
    testPass('Newly generated AI question with unknown subtypeId fails validation and is sent to repair');

    // 7.15: Saved legacy tests and old attempts missing or unknown subtypeId are exempt from repair
    console.log('  7.15: Saved legacy tests and old attempts are exempt from subtypeId validation...');
    const legacyQuestions = [
      {
        id: 'q1',
        type: 'Main Idea',
        subtype: 'Primary purpose of the passage',
        stem: 'What is the primary purpose of the passage?',
        correctLetter: 'A',
        options: [
          { letter: 'A', text: 'Valid primary purpose statement that captures the core thesis of the author', explanation: 'Correct' },
          { letter: 'B', text: 'First incorrect alternative describing an unmentioned tangential controversy', explanation: 'Wrong' },
          { letter: 'C', text: 'Second incorrect alternative exaggerating peripheral details into absolutes', explanation: 'Wrong' },
          { letter: 'D', text: 'Third incorrect alternative reversing the empirical sequence of events', explanation: 'Wrong' }
        ]
      },
      {
        id: 'q2',
        type: 'Inference',
        subtypeId: 'legacy_custom_unknown_id',
        stem: 'It can be inferred from the passage that:',
        correctLetter: 'B',
        options: [
          { letter: 'A', text: 'Initial faulty deduction contradicting the second paragraph', explanation: 'Wrong' },
          { letter: 'B', text: 'Valid deduction supported by the relationship between ideas in the text', explanation: 'Correct' },
          { letter: 'C', text: 'Extrapolated scenario extending far beyond the scope of evidence', explanation: 'Wrong' },
          { letter: 'D', text: 'Unwarranted assumption that conflates correlation with causal influence', explanation: 'Wrong' }
        ]
      }
    ];

    const legacyCheck = performPhase3Checks(legacyQuestions, null, SAMPLE_PASSAGE, 'CAT', undefined, false);
    assert.strictEqual(legacyCheck.needsRepair.length, 0, 'Legacy questions must not be sent to repair');
    assert.strictEqual(legacyCheck.validQuestions.length, 2, 'Legacy questions must pass validation');
    assert.strictEqual(legacyCheck.validQuestions[0].type, 'Main Idea');
    assert.strictEqual(legacyCheck.validQuestions[1].type, 'Inference');
    testPass('Saved legacy tests and old attempts are exempt from subtypeId validation');

    // ======================================================
    // 8. QUESTION-SET THEME, COGNITIVE BALANCE & QUALITY CHECKS
    // ======================================================
    console.log('\n--- 8. QUESTION-SET THEME, COGNITIVE BALANCE & QUALITY CHECKS ---');

    // 8.1: 10,000 runs of the planner for CAT and 10,000 for GMAT satisfy all rules (seeded PRNG)
    console.log('  8.1: Planner constraints over 10,000 runs for CAT and GMAT satisfy all theme rules...');
    const statsRng81 = createSeededRng(runSeed ^ 8101);
    for (let i = 0; i < 10000; i++) {
      const catPlan = planQuestions('CAT', 'Challenging', statsRng81);
      const catOps = new Set(catPlan.slots.map((s) => s.operation));
      assert.ok(catOps.size >= MIN_DISTINCT_OPERATIONS, `CAT plan ${i} distinct operations < 3`);
      const catLocate = catPlan.slots.filter((s) => s.operation === 'locate').length;
      assert.ok(catLocate <= MAX_LOCATE_SLOTS['CAT'], `CAT plan ${i} locate count ${catLocate} > 1`);
      const catDeep = catPlan.slots.filter((s) => DEEP_SUBTYPES.has(s.primary.id)).length;
      assert.ok(catDeep >= MIN_DEEP_SLOTS, `CAT plan ${i} deep count ${catDeep} < 1`);
      const catMulti = catPlan.slots.filter((s) => s.multiParagraph).length;
      assert.strictEqual(catMulti, REQUIRED_MULTI_PARAGRAPH_SLOTS, `CAT plan ${i} multiParagraph ${catMulti} !== 1`);

      const gmatPlan = planQuestions('GMAT', 'Challenging', statsRng81);
      const gmatOps = new Set(gmatPlan.slots.map((s) => s.operation));
      assert.ok(gmatOps.size >= MIN_DISTINCT_OPERATIONS, `GMAT plan ${i} distinct operations < 3`);
      const gmatLocate = gmatPlan.slots.filter((s) => s.operation === 'locate').length;
      assert.ok(gmatLocate <= MAX_LOCATE_SLOTS['GMAT'], `GMAT plan ${i} locate count ${gmatLocate} > 2`);
      const gmatDeep = gmatPlan.slots.filter((s) => DEEP_SUBTYPES.has(s.primary.id)).length;
      assert.ok(gmatDeep >= MIN_DEEP_SLOTS, `GMAT plan ${i} deep count ${gmatDeep} < 1`);
      const gmatMulti = gmatPlan.slots.filter((s) => s.multiParagraph).length;
      assert.strictEqual(gmatMulti, REQUIRED_MULTI_PARAGRAPH_SLOTS, `GMAT plan ${i} multiParagraph ${gmatMulti} !== 1`);
    }
    testPass('10,000 planner runs for CAT and GMAT satisfy all theme constraints');

    // 8.2: Forced plan: if redraws fail, falls back to deterministic compliant plan (forced: true)
    console.log('  8.2: Forced plan fallback when redraws fail...');
    const createMockFailingRng = (exam: ExamType) => (items?: any[]) => {
      if (items && Array.isArray(items)) {
        const targetIds = exam === 'CAT'
          ? ['according_to', 'not_according_to', 'word_meaning', 'phrase_meaning']
          : ['strengthen', 'para_function', 'example_role', 'attitude', 'word_meaning'];
        const targetIdx = items.findIndex((i) => targetIds.includes(i.id));
        if (targetIdx !== -1) {
          let sumBefore = 0;
          for (let j = 0; j < targetIdx; j++) {
            sumBefore += getSubtypeWeight(items[j].id, exam);
          }
          const total = items.reduce((acc: number, curr: any) => acc + getSubtypeWeight(curr.id, exam), 0);
          return (sumBefore + 0.0001) / total;
        }
      }
      return 0.5;
    };

    const catForced = planQuestions('CAT', 'Challenging', createMockFailingRng('CAT') as any);
    assert.strictEqual(catForced.forced, true, 'CAT plan must fallback to forced plan when RNG fails');
    assert.ok(new Set(catForced.slots.map((s) => s.operation)).size >= MIN_DISTINCT_OPERATIONS);
    assert.ok(catForced.slots.filter((s) => s.operation === 'locate').length <= MAX_LOCATE_SLOTS['CAT']);
    assert.ok(catForced.slots.filter((s) => DEEP_SUBTYPES.has(s.primary.id)).length >= MIN_DEEP_SLOTS);
    assert.strictEqual(catForced.slots.filter((s) => s.multiParagraph).length, 1);

    const gmatForced = planQuestions('GMAT', 'Challenging', createMockFailingRng('GMAT') as any);
    assert.strictEqual(gmatForced.forced, true, 'GMAT plan must fallback to forced plan when RNG fails');
    assert.ok(new Set(gmatForced.slots.map((s) => s.operation)).size >= MIN_DISTINCT_OPERATIONS);
    assert.ok(gmatForced.slots.filter((s) => s.operation === 'locate').length <= MAX_LOCATE_SLOTS['GMAT']);
    assert.ok(gmatForced.slots.filter((s) => DEEP_SUBTYPES.has(s.primary.id)).length >= MIN_DEEP_SLOTS);
    assert.strictEqual(gmatForced.slots.filter((s) => s.multiParagraph).length, 1);
    testPass('Planner falls back to compliant forced plan (forced: true) when redraws fail');

    // 8.3: paragraphsNeeded is stripped before saving (soft multi-paragraph check does not drop questions)
    console.log('  8.3: paragraphsNeeded is stripped cleanly before saving and returns 4 questions...');
    let callCount83 = 0;
    globalThis.fetch = async () => {
      callCount83++;
      const withPara = makeMockAiQuestions();
      for (const q of withPara) {
        q.paragraphsNeeded = ['Discussions of modern digital technology'];
      }
      return new Response(makeMockGeminiApiResponse(withPara), { status: 200 });
    };

    const res83 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      doubleCheck: false
    });
    assert.strictEqual(res83.source, 'ai');
    assert.strictEqual(res83.questions.length, 4);
    for (const q of res83.questions) {
      assert.strictEqual(q.paragraphsNeeded, undefined, 'paragraphsNeeded must be stripped before saving');
    }
    testPass('paragraphsNeeded is stripped cleanly before saving');

    // 8.4: Author-side distractor check: missing tempting goes to repair; stripped before saving
    console.log('  8.4: Author-side distractor check: missing tempting goes to repair...');
    let callCount84 = 0;
    globalThis.fetch = async () => {
      callCount84++;
      if (callCount84 === 1) {
        const noTempting = makeMockAiQuestions();
        for (const opt of noTempting[0].options) {
          if (opt.letter !== noTempting[0].correctLetter) {
            delete opt.tempting;
          }
        }
        return new Response(makeMockGeminiApiResponse(noTempting), { status: 200 });
      }
      if (callCount84 === 2) {
        const repaired = makeMockAiQuestions().slice(0, 1);
        return new Response(makeMockGeminiApiResponse(repaired), { status: 200 });
      }
      return new Response(makeMockReviewerResponse(allPassReviews), { status: 200 });
    };

    const res84 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      doubleCheck: false
    });
    assert.strictEqual(callCount84, 2, 'Missing tempting on wrong options must trigger repair');
    assert.strictEqual(res84.source, 'ai');
    for (const q of res84.questions) {
      for (const opt of q.options) {
        assert.strictEqual(opt.tempting, undefined, 'tempting must be stripped before saving');
      }
    }
    testPass('Author-side distractor check: missing tempting triggers repair and strips tempting before saving');

    // 8.5: Lexical distractor check is a soft flag (keeps question and records flag without rejecting)
    console.log('  8.5: Lexical distractor check records soft flag without triggering repair...');
    let callCount85 = 0;
    globalThis.fetch = async () => {
      callCount85++;
      const offtopic = makeMockAiQuestions();
      offtopic[1].options[1].text = 'Completely unrelated interstellar asteroid trajectory dynamics.';
      offtopic[1].options[2].text = 'Medieval culinary recipes with lavender seasoning elements.';
      offtopic[1].options[3].text = 'Deepwater submarine acoustic frequency monitoring devices.';
      return new Response(makeMockGeminiApiResponse(offtopic), { status: 200 });
    };

    const res85 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      doubleCheck: false
    });
    assert.strictEqual(callCount85, 1, 'Off-topic distractors soft check must not trigger repair');
    assert.strictEqual(res85.source, 'ai');
    assert.strictEqual(res85.questions.length, 4, 'Must retain 4 questions');
    assert.ok(
      res85.diagnostics?.flags?.includes('distractors_offtopic') || res85.diagnostics?.qualityFlags?.includes('distractors_offtopic'),
      'Diagnostics must record distractors_offtopic flag'
    );
    testPass('Lexical distractor check: soft flag recorded without unnecessary repair');

    // 8.6: Direct-paraphrase check is a soft flag (never rejects per Part C.5)
    console.log('  8.6: Direct-paraphrase check records direct_paraphrase soft flag without rejecting...');
    let callCount86 = 0;
    const passageSentence = splitPassageIntoSentences(SAMPLE_PASSAGE[0])[0];
    globalThis.fetch = async () => {
      callCount86++;
      const copyQuestions = makeMockAiQuestions();
      copyQuestions[0].options[1].text = passageSentence;
      copyQuestions[1].options[0].text = passageSentence;
      return new Response(makeMockGeminiApiResponse(copyQuestions), { status: 200 });
    };

    const res86 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      doubleCheck: false
    });
    assert.strictEqual(callCount86, 1, 'Paraphrase cap is soft and must NOT trigger repair');
    assert.strictEqual(res86.source, 'ai');
    assert.strictEqual(res86.questions.length, 4);
    assert.ok(
      res86.diagnostics?.flags?.includes('direct_paraphrase') || res86.diagnostics?.qualityFlags?.includes('direct_paraphrase'),
      'Diagnostics must record direct_paraphrase flag'
    );
    testPass('Direct-paraphrase check records soft direct_paraphrase flag without rejecting');

    // 8.7: deepSupported: false in passage analysis waives deep requirement
    console.log('  8.7: deepSupported: false in passage analysis waives deep requirement...');
    let callCount87 = 0;
    globalThis.fetch = async (_url: any, opts?: any) => {
      callCount87++;
      if (opts?.body) lastGeminiPrompt = String(opts.body);
      if (callCount87 === 1) {
        const noDeepQuestions = makeMockAiQuestions();
        const candidates = QUESTION_CATALOG.filter((c) => !DEEP_SUBTYPES.has(c.id));
        for (const q of noDeepQuestions) {
          if (DEEP_SUBTYPES.has(q.subtypeId)) {
            for (const cand of candidates) {
              const currentItems = noDeepQuestions
                .map((other: any) => (other.id === q.id ? cand : SUBTYPE_BY_ID.get(other.subtypeId)))
                .filter(Boolean);
              if (currentItems.length === 4) {
                const testVal = validateSubtypeList(currentItems as any, 'CAT', true, true);
                if (testVal.valid) {
                  q.subtypeId = cand.id;
                  q.type = cand.archetype;
                  q.subtype = cand.label;
                  break;
                }
              }
            }
          }
        }
        const customAnalysis = {
          genre: 'factual report',
          thesis: 'Linear data report.',
          contextWords: ['linear', 'digital'],
          paragraphs: [
            { firstSixWords: 'Discussions of modern digital technology routinely', role: 'fact 1' },
            { firstSixWords: 'What the linear view obscures however', role: 'fact 2' },
            { firstSixWords: 'Defenders of engagement-driven ranking reply that', role: 'fact 3' }
          ],
          deepSupported: false
        };
        return new Response(makeMockGeminiApiResponse(noDeepQuestions, customAnalysis), { status: 200 });
      }
      return new Response(makeMockReviewerResponse(allPassReviews), { status: 200 });
    };

    const res87 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      doubleCheck: false
    });
    assert.strictEqual(callCount87, 1, 'deepSupported: false must NOT trigger repair for missing deep slot');
    assert.strictEqual(res87.source, 'ai');
    assert.ok(
      res87.diagnostics?.flags?.includes('deep_waived') || res87.diagnostics?.qualityFlags?.includes('deep_waived'),
      'Diagnostics must record deep_waived flag'
    );
    testPass('deepSupported: false in passage analysis waives deep requirement and records deep_waived flag');

    // 8.8: Reviewer obviouslyWrongLetters is strictly a soft flag (never triggers repair)
    console.log('  8.8: Reviewer obviouslyWrongLetters (>1 is soft weak_distractors flag, does not trigger repair)...');
    let callCount88a = 0;
    const revWithoutObvious: ReviewerQuestionResult[] = [
      { id: 'q1', chosenLetter: 'B', defensibleLetters: ['B'], supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'All good' },
      { id: 'q2', chosenLetter: 'A', defensibleLetters: ['A'], supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'All good' },
      { id: 'q3', chosenLetter: 'C', defensibleLetters: ['C'], supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'All good' },
      { id: 'q4', chosenLetter: 'D', defensibleLetters: ['D'], supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'All good' }
    ];
    globalThis.fetch = async () => {
      callCount88a++;
      if (callCount88a === 1) {
        return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
      }
      return new Response(makeMockReviewerResponse(revWithoutObvious), { status: 200 });
    };

    const res88a = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      doubleCheck: true
    });
    assert.strictEqual(res88a.source, 'ai');
    assert.strictEqual(res88a.questions.length, 4);

    let callCount88b = 0;
    const revWithWeakDistractors: ReviewerQuestionResult[] = [
      { id: 'q1', chosenLetter: 'B', defensibleLetters: ['B'], supportingSentence: GROUNDED_SENTENCE, obviouslyWrongLetters: ['A', 'C', 'D'], problem: 'none', note: '3 distractors flagged' },
      { id: 'q2', chosenLetter: 'A', defensibleLetters: ['A'], supportingSentence: GROUNDED_SENTENCE, obviouslyWrongLetters: [], problem: 'none', note: 'Good' },
      { id: 'q3', chosenLetter: 'C', defensibleLetters: ['C'], supportingSentence: GROUNDED_SENTENCE, obviouslyWrongLetters: ['A'], problem: 'none', note: 'Good' },
      { id: 'q4', chosenLetter: 'D', defensibleLetters: ['D'], supportingSentence: GROUNDED_SENTENCE, obviouslyWrongLetters: [], problem: 'none', note: 'Good' }
    ];
    globalThis.fetch = async () => {
      callCount88b++;
      if (callCount88b === 1) {
        return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
      }
      return new Response(makeMockReviewerResponse(revWithWeakDistractors), { status: 200 });
    };

    const res88b = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      doubleCheck: true
    });
    assert.strictEqual(callCount88b, 2, 'obviouslyWrongLetters > 1 alone must NOT trigger repair');
    assert.strictEqual(res88b.source, 'ai');
    assert.strictEqual(res88b.questions.length, 4);
    assert.ok(res88b.diagnostics?.flags?.includes('weak_distractors'), 'Must record weak_distractors soft flag');
    testPass('Reviewer obviouslyWrongLetters is soft: kept with weak_distractors flag and zero unnecessary repair');

    // 8.9: Quality notes in UI formatting and honest AI badge label retention
    console.log('  8.9: Quality notes in UI formatting and honest AI badge label retention...');
    assert.strictEqual(formatQualityNote('weak_distractors'), 'Distractors: some options were more easily eliminated than intended.');
    assert.strictEqual(formatQualityNote('length_bias'), 'Distractor length: the correct option was noticeably longer in several questions.');
    assert.strictEqual(formatQualityNote('theme_unmet:multi_paragraph'), 'Question variety: all questions focus on single-paragraph details.');
    assert.strictEqual(formatQualityNote('theme_unmet:deep'), 'Question variety: set lacked a subtle implication or multi-level reasoning question.');
    assert.strictEqual(formatQualityNote('theme_unmet:cognitive_diversity'), 'Question variety: fewer distinct operations than planned.');
    assert.strictEqual(formatQualityNote('direct_paraphrase'), 'Direct paraphrase: more questions than usual closely mirror the passage text.');
    assert.strictEqual(formatQualityNote('deep_waived'), 'Deep reasoning: passage was treated as factual; deep-inference question waived.');
    assert.strictEqual(formatQualityNote('distractors_offtopic'), 'Distractors: some options did not reuse passage vocabulary.');
    assert.strictEqual(formatQualityNote('missing_tempting'), 'Distractors: distractors lacked explicit rationale.');
    assert.strictEqual(formatQualityNote('theme_unmet:custom'), 'Question variety: custom criteria unmet.');
    assert.strictEqual(formatQualityNote('completely_unknown_flag'), null);

    const testWithQualityFlags: any = {
      id: 'test-1',
      generation_source: 'ai',
      verification_info: { reviewer: 'groq', groqModelUsed: 'openai/gpt-oss-120b', questionsChecked: 4, questionsKept: 4 },
      generation_diagnostics: {
        assemblyMode: 'ai_reviewed',
        reviewerUsed: 'groq',
        groqModelUsed: 'openai/gpt-oss-120b',
        qualityFlags: ['weak_distractors', 'length_bias']
      }
    };
    const tagLabel = formatAssemblyBadgeLabel(testWithQualityFlags);
    assert.strictEqual(tagLabel, 'AI · reviewed by Groq (openai/gpt-oss-120b)');
    assert.strictEqual(tagLabel.includes('Successful'), false);
    testPass('formatQualityNote produces plain English notes, null for unknown, and honest AI badge label is retained');

    // 8.10: Zero API key leakage in mock request bodies, diagnostics, errors, or saved objects
    console.log('  8.10: Zero API key leakage in mock request bodies, diagnostics, errors, or saved objects...');
    const recordedBodies: string[] = [];
    globalThis.fetch = async (url: any, init: any) => {
      if (init?.body) {
        recordedBodies.push(typeof init.body === 'string' ? init.body : JSON.stringify(init.body));
      }
      return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
    };

    const res810 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      doubleCheck: false
    });

    for (const bodyStr of recordedBodies) {
      assert.strictEqual(bodyStr.includes(SECRET_GEMINI_KEY), false, 'SECRET_GEMINI_KEY must never appear in request body');
      assert.strictEqual(bodyStr.includes(SECRET_GROQ_KEY), false, 'SECRET_GROQ_KEY must never appear in request body');
    }

    const resJson = JSON.stringify(res810);
    assert.strictEqual(resJson.includes(SECRET_GEMINI_KEY), false, 'SECRET_GEMINI_KEY must never appear in result object or diagnostics');
    assert.strictEqual(resJson.includes(SECRET_GROQ_KEY), false, 'SECRET_GROQ_KEY must never appear in result object or diagnostics');

    const scrubbedErr = scrubSecret(`Error with ${SECRET_GEMINI_KEY} and ${SECRET_GROQ_KEY}`, [SECRET_GEMINI_KEY, SECRET_GROQ_KEY]);
    assert.strictEqual(scrubbedErr.includes(SECRET_GEMINI_KEY), false, 'Secret must be scrubbed from errors');
    assert.strictEqual(scrubbedErr.includes(SECRET_GROQ_KEY), false, 'Secret must be scrubbed from errors');
    testPass('API key security verified: key never appears in request bodies, diagnostics, error messages, or saved objects');

    // =========================================================================
    // SECTION 9: NEW PIPELINE, OVER-GENERATION, GROUNDING, ASSEMBLY & DIAGNOSTICS
    // =========================================================================
    console.log('\n--- 9. REBUILT PIPELINE, GROUNDING, HYBRID ASSEMBLY & SPOILER-SAFE DIAGNOSTICS ---');

    const assertDiagnosticsComplete = (res: any, expectedMinSelected: number = 4) => {
      assert.ok(res.diagnostics, 'Diagnostics object must exist');
      assert.ok(Array.isArray(res.diagnostics.timeline) && res.diagnostics.timeline.length >= 3, 'Timeline must be populated');
      assert.ok(Array.isArray(res.diagnostics.questionDetails) && res.diagnostics.questionDetails.length >= expectedMinSelected, 'Per-question details must be populated');
      assert.ok(res.diagnostics.reviewerProof, 'Reviewer proof must exist');
      assert.ok(typeof res.diagnostics.summary === 'string' && res.diagnostics.summary.length > 10, 'Plain-language summary must exist');
    };

    // 9.1: Part A real-run scenario now returns 4 AI-sourced questions
    console.log('  9.1: Part A scenario (Q4 lacks tempting, Q1-Q3 3 obviouslyWrong, Q2 repair fail) -> 4 AI questions...');
    resetGroqSessionFailed();
    let callCount91 = 0;
    globalThis.fetch = async (url: any, init: any) => {
      callCount91++;
      const urlStr = String(url);
      const bodyStr = init?.body ? String(init.body) : '';
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        if (callCount91 === 1) {
          const qs = makeMockAiQuestions();
          // Q4 lacks tempting on wrong options
          for (const opt of qs[3].options) {
            if (opt.letter !== qs[3].correctLetter) delete opt.tempting;
          }
          return new Response(makeMockGeminiApiResponse(qs), { status: 200 });
        }
        // Repair Q4 cleanly
        const rep4 = [makeMockAiQuestions()[3]];
        return new Response(makeMockGeminiApiResponse(rep4), { status: 200 });
      }
      if (urlStr.includes('api.groq.com')) {
        if (bodyStr.includes('QUESTION 1 [id: q1]') && bodyStr.includes('QUESTION 2 [id: q2]')) {
          return new Response(makeMockGroqResponse([
            { id: 'q1', chosenLetter: 'B', defensibleLetters: ['B'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'OK', obviouslyWrongLetters: ['A', 'C', 'D'] },
            { id: 'q2', chosenLetter: 'A', defensibleLetters: ['A'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'OK', obviouslyWrongLetters: ['B', 'C', 'D'] },
            { id: 'q3', chosenLetter: 'C', defensibleLetters: ['C'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'OK', obviouslyWrongLetters: ['A', 'B', 'D'] }
          ]), { status: 200 });
        }
        // Re-review passes Q4
        return new Response(makeMockGroqResponse([
          { id: 'q4', chosenLetter: 'D', defensibleLetters: ['D'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'Repaired Q4 valid', obviouslyWrongLetters: [] }
        ]), { status: 200 });
      }
      throw new Error('Unexpected fetch');
    };

    const res91 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      useGroq: true,
      doubleCheck: true,
      groqModel: 'openai/gpt-oss-120b'
    });
    assert.strictEqual(res91.source, 'ai');
    assert.strictEqual(res91.questions.length, 4, 'Part A scenario must now yield 4 AI questions');
    assert.strictEqual(res91.diagnostics?.questionsPassed, 4);
    assert.strictEqual(res91.diagnostics?.assemblyMode, 'ai_reviewed');
    assert.ok(res91.diagnostics?.flags?.includes('weak_distractors'), 'Records weak_distractors softly without rejecting Q1-Q3');
    assertDiagnosticsComplete(res91);
    testPass('9.1: Part A scenario cleanly produces 4 AI-verified questions');

    // 9.2: Reviewer request contains exact full passage and word count; shortens only options if over budget
    console.log('  9.2: Reviewer prompt contains exact full passage & word count; shortens only options when over token limit...');
    resetGroqSessionFailed();
    const fullPassageJoined = SAMPLE_PASSAGE.join('\n\n');
    const expectedWc = countWords(fullPassageJoined);
    let groqSentPrompt92 = '';
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        return new Response(makeMockGeminiApiResponse(makeMockAiQuestions(undefined, undefined, true)), { status: 200 });
      }
      if (urlStr.includes('api.groq.com')) {
        const body = JSON.parse(init.body || '{}');
        groqSentPrompt92 = body.messages?.[1]?.content || '';
        const revList = [0, 1, 2, 3, 4, 5].map((i) => ({
          id: `q${i + 1}`,
          chosenLetter: makeMockAiQuestions(undefined, undefined, true)[i].correctLetter,
          defensibleLetters: [makeMockAiQuestions(undefined, undefined, true)[i].correctLetter],
          exactlyOneDefensible: true,
          supportingSentence: GROUNDED_SENTENCE,
          problem: 'none',
          note: 'OK'
        }));
        return new Response(makeMockGroqResponse(revList), { status: 200 });
      }
      throw new Error('Unexpected fetch');
    };

    const res92 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      useGroq: true,
      doubleCheck: true
    });
    assert.ok(groqSentPrompt92.includes(fullPassageJoined), 'Groq request MUST contain exact uncut passage');
    assert.strictEqual(res92.diagnostics?.reviewerProof?.passageSeenByReviewer, true);
    assert.strictEqual(res92.diagnostics?.reviewerProof?.sourcePassageWordCount, expectedWc);
    assert.strictEqual(res92.diagnostics?.reviewerProof?.reviewerPassageWordCount, expectedWc);

    // Check tight prompt budget triggers option shortening without truncating passage
    const checkedTight = buildCheckedReviewerPrompt(fullPassageJoined, buildReviewerInput(makeMockAiQuestions()), 'CAT', 600);
    assert.strictEqual(checkedTight.optionsShortened, true, 'Must shorten options when over prompt limit');
    assert.strictEqual(checkedTight.passageIncludedFull, true, 'Must keep FULL passage even when shortening options');
    assert.strictEqual(checkedTight.reviewerPassageWordCount, expectedWc);
    testPass('9.2: Reviewer always receives full passage + matching word count (options shorten cleanly if needed)');

    // 9.3: Ungrounded evidence or reviewer quote goes to repair; grounded passes cleanly
    console.log('  9.3: Ungrounded evidence or reviewer quote goes to repair; grounded does not...');
    resetGroqSessionFailed();
    let callCount93 = 0;
    globalThis.fetch = async (url: any, init: any) => {
      callCount93++;
      const urlStr = String(url);
      const bodyStr = init?.body ? String(init.body) : '';
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        if (callCount93 === 1) {
          const qs = makeMockAiQuestions();
          // q1 has fabricated evidence NOT in passage -> structural ungrounded -> repair
          qs[0].evidence = 'this fabricated quote completely lacks any basis in the source essay';
          return new Response(makeMockGeminiApiResponse(qs), { status: 200 });
        }
        // Repair call fixes q1 & q2
        return new Response(makeMockGeminiApiResponse([makeMockAiQuestions()[0], makeMockAiQuestions()[1]]), { status: 200 });
      }
      if (urlStr.includes('api.groq.com')) {
        if (bodyStr.includes('QUESTION 1 [id: q2]')) {
          // Initial review of q2..q4: q2 gets fabricated reviewer quote -> ungrounded -> repair!
          return new Response(makeMockGroqResponse([
            { id: 'q2', chosenLetter: 'A', defensibleLetters: ['A'], exactlyOneDefensible: true, supportingSentence: 'nonexistent sentence fabricated by reviewer model', problem: 'none', note: 'OK' },
            allPassReviews[2],
            allPassReviews[3]
          ]), { status: 200 });
        }
        // Re-review passes repaired q1 & q2 with grounded quotes
        return new Response(makeMockGroqResponse([allPassReviews[0], allPassReviews[1]]), { status: 200 });
      }
      throw new Error('Unexpected URL');
    };

    const res93 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      useGroq: true,
      doubleCheck: true
    });
    assert.strictEqual(res93.source, 'ai');
    assert.strictEqual(res93.questions.length, 4);
    assert.ok(
      res93.diagnostics?.whereItWentWrong?.some((e) => e.code === 'ungrounded' && e.questionId === 'q1'),
      'Ungrounded Gemini evidence on q1 must trigger repair'
    );
    assert.ok(
      res93.diagnostics?.whereItWentWrong?.some((e) => e.code === 'ungrounded' && e.questionId === 'q2'),
      'Ungrounded reviewer quote on q2 must trigger repair'
    );
    assertDiagnosticsComplete(res93);
    testPass('9.3: Ungrounded Gemini evidence and ungrounded reviewer quotes both trigger repair cleanly');

    // 9.4: Wrong key still goes to repair; weak distractors alone do not
    console.log('  9.4: Wrong key triggers repair while weak distractors alone do not...');
    resetGroqSessionFailed();
    let repairWasCalled94 = false;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      const bodyStr = init?.body ? String(init.body) : '';
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        if (bodyStr.includes('MUST BE REWRITTEN')) {
          repairWasCalled94 = true;
          return new Response(makeMockGeminiApiResponse([makeMockAiQuestions()[1]]), { status: 200 });
        }
        return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
      }
      if (urlStr.includes('api.groq.com')) {
        if (bodyStr.includes('REWRITTEN') || !bodyStr.includes('q1')) {
          return new Response(makeMockGroqResponse([allPassReviews[1]]), { status: 200 });
        }
        return new Response(makeMockGroqResponse([
          { ...allPassReviews[0], obviouslyWrongLetters: ['A', 'C', 'D'] }, // only weak distractors
          { id: 'q2', chosenLetter: 'C', defensibleLetters: ['C'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'Disagree' }, // wrong key
          allPassReviews[2],
          allPassReviews[3]
        ]), { status: 200 });
      }
      throw new Error('Unexpected fetch');
    };
    const res94 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      useGroq: true,
      doubleCheck: true
    });
    assert.strictEqual(repairWasCalled94, true, 'Wrong key must trigger repair');
    assert.strictEqual(res94.questions.length, 4);
    assert.ok(
      !res94.diagnostics?.whereItWentWrong?.some((e) => e.questionId === 'q1'),
      'Weak distractors alone on q1 must NOT trigger failure/repair'
    );
    assert.ok(
      res94.diagnostics?.whereItWentWrong?.some((e) => e.questionId === 'q2' && e.code === 'key_mismatch'),
      'Wrong key on q2 must be recorded under key_mismatch'
    );
    testPass('9.4: Wrong key triggers repair; weak distractors alone stay soft flag');

    // 9.5: Missing tempting on wrong option rejected; empty tempting on correct option allowed
    console.log('  9.5: Missing tempting on wrong option rejected; empty tempting on correct option allowed...');
    const qCorrectEmptyTempt = makeMockAiQuestions()[0];
    qCorrectEmptyTempt.options[1].tempting = ''; // correct option B empty tempting
    const checkCorrectEmpty = performPhase3Checks([qCorrectEmptyTempt], {}, SAMPLE_PASSAGE, 'CAT', undefined, true);
    assert.strictEqual(checkCorrectEmpty.validQuestions.length, 1, 'Empty tempting on correct option must be allowed');
    assert.strictEqual(checkCorrectEmpty.needsRepair.length, 0);

    const qWrongEmptyTempt = JSON.parse(JSON.stringify(qCorrectEmptyTempt));
    qWrongEmptyTempt.options[0].tempting = ''; // wrong option A empty tempting
    const checkWrongEmpty = performPhase3Checks([qWrongEmptyTempt], {}, SAMPLE_PASSAGE, 'CAT', undefined, true);
    assert.strictEqual(checkWrongEmpty.validQuestions.length, 0);
    assert.strictEqual(checkWrongEmpty.needsRepair.length, 1, 'Missing tempting on wrong option must be rejected');
    assert.strictEqual(checkWrongEmpty.needsRepair[0].issueCode, 'missing_tempting');
    testPass('9.5: Missing tempting on wrong option rejected; empty tempting on correct allowed');

    // 9.6: Only 2 of 6 candidates acceptable -> 2 repair rounds fail -> targeted regeneration fills gap to 4
    console.log('  9.6: 2 of 6 pass -> 2 repair rounds short -> targeted regeneration fills gap cleanly to 4...');
    resetGroqSessionFailed();
    let regenCalled96 = false;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      const bodyStr = init?.body ? String(init.body) : '';
      const sixQs = makeMockAiQuestions(undefined, undefined, true);
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        if (bodyStr.includes('NEEDED REPLACEMENT SLOTS:')) {
          regenCalled96 = true;
          const rep1 = { ...sixQs[4], id: 'regen_1', subtypeId: 'author_least_agrees', stem: 'Targeted regen 1' };
          const rep2 = { ...sixQs[5], id: 'regen_2', subtypeId: 'structure', stem: 'Targeted regen 2' };
          return new Response(makeMockGeminiApiResponse([rep1, rep2]), { status: 200 });
        }
        if (bodyStr.includes('MUST BE REWRITTEN')) {
          return new Response(makeMockGeminiApiResponse(sixQs.slice(2, 6)), { status: 200 });
        }
        return new Response(makeMockGeminiApiResponse(sixQs), { status: 200 });
      }
      if (urlStr.includes('api.groq.com')) {
        if (bodyStr.includes('regen_1')) {
          return new Response(makeMockGroqResponse([
            { id: 'regen_1', chosenLetter: 'B', defensibleLetters: ['B'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'OK' },
            { id: 'regen_2', chosenLetter: 'C', defensibleLetters: ['C'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'OK' }
          ]), { status: 200 });
        }
        if (bodyStr.includes('q1') && bodyStr.includes('q2') && bodyStr.includes('q3')) {
          // Only q1 and q2 pass; q3..q6 fail key check
          return new Response(makeMockGroqResponse([
            { id: 'q1', chosenLetter: 'B', defensibleLetters: ['B'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'OK' },
            { id: 'q2', chosenLetter: 'A', defensibleLetters: ['A'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'OK' },
            { id: 'q3', chosenLetter: 'A', defensibleLetters: ['A'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'Wrong' },
            { id: 'q4', chosenLetter: 'A', defensibleLetters: ['A'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'Wrong' },
            { id: 'q5', chosenLetter: 'A', defensibleLetters: ['A'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'Wrong' },
            { id: 'q6', chosenLetter: 'A', defensibleLetters: ['A'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'Wrong' }
          ]), { status: 200 });
        }
        // Repair rounds 1 & 2 re-review still fail q3..q6
        return new Response(makeMockGroqResponse([
          { id: 'q3', chosenLetter: 'A', defensibleLetters: ['A'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'Still wrong' },
          { id: 'q4', chosenLetter: 'A', defensibleLetters: ['A'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'Still wrong' },
          { id: 'q5', chosenLetter: 'A', defensibleLetters: ['A'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'Still wrong' },
          { id: 'q6', chosenLetter: 'A', defensibleLetters: ['A'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'Still wrong' }
        ]), { status: 200 });
      }
      throw new Error('Unexpected fetch');
    };
    const res96 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      useGroq: true,
      doubleCheck: true
    });
    assert.strictEqual(regenCalled96, true, 'Must invoke targeted regeneration when repairs fall short');
    assert.strictEqual(res96.source, 'ai');
    assert.strictEqual(res96.questions.length, 4);
    assert.strictEqual(res96.diagnostics?.questionsPassed, 4);
    assertDiagnosticsComplete(res96);
    testPass('9.6: Targeted regeneration fills remaining slots to 4 AI verified questions');

    // 9.7: ThinkingConfig 400 fallback + Groq down (429 / timeout / malformed JSON) -> Gemini reviews instead
    console.log('  9.7: ThinkingConfig 400 retries cleanly & Groq down delegates to Gemini reviewer...');
    resetGroqSessionFailed();
    resetThinkingModelSupport();
    let sawThinking400Retry = false;
    let sawThinkingFieldInCall1 = false;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      const bodyObj = init?.body ? JSON.parse(String(init.body)) : {};
      if (urlStr.includes('api.groq.com')) {
        return new Response('Rate limited', { status: 429 });
      }
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        const prompt = bodyObj?.contents?.[0]?.parts?.[0]?.text || '';
        if (prompt.includes('QUESTIONS TO REVIEW:')) {
          return new Response(makeMockReviewerResponse(allPassReviews), { status: 200 });
        }
        if (bodyObj?.generationConfig?.thinkingConfig) {
          sawThinkingFieldInCall1 = true;
          sawThinking400Retry = true;
          return new Response('Unknown field thinkingConfig in generationConfig', { status: 400 });
        }
        return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
      }
      throw new Error('Unexpected URL');
    };
    const res97 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      geminiModel: 'gemini-2.5-flash',
      useGroq: true,
      doubleCheck: true
    });
    assert.strictEqual(sawThinkingFieldInCall1, true);
    assert.strictEqual(sawThinking400Retry, true);
    assert.strictEqual(res97.source, 'ai');
    assert.strictEqual(res97.verification_info?.reviewer, 'gemini');
    assert.strictEqual(res97.diagnostics?.groqUnavailable, true);
    assertDiagnosticsComplete(res97);
    testPass('9.7: ThinkingConfig 400 retried without field, and Groq down cleanly delegated to Gemini reviewer');

    // 9.8: Both reviewers down -> 4 unreviewed AI questions, labelled unreviewed (not verified)
    console.log('  9.8: Both reviewers down -> 4 unreviewed structurally valid AI questions...');
    resetGroqSessionFailed();
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      const bodyStr = init?.body ? String(init.body) : '';
      if (urlStr.includes('api.groq.com')) {
        throw new Error('Groq network timeout');
      }
      if (bodyStr.includes('QUESTIONS TO REVIEW:')) {
        throw new Error('Gemini reviewer down');
      }
      return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
    };
    const res98 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      useGroq: true,
      doubleCheck: true
    });
    assert.strictEqual(res98.source, 'ai');
    assert.strictEqual(res98.questions.length, 4);
    assert.strictEqual(res98.diagnostics?.assemblyMode, 'ai_unreviewed');
    assert.strictEqual(res98.diagnostics?.questionsPassed, 0, 'Unreviewed questions MUST have 0 counted as verified');
    assert.strictEqual(res98.diagnostics?.unreviewedCount, 4);
    assert.ok(res98.diagnostics?.questionDetails?.slice(0, 4).every((q) => q.status === 'unreviewed'));
    assertDiagnosticsComplete(res98);
    testPass('9.8: Both reviewers down returns 4 unreviewed AI questions cleanly labeled unreviewed');

    // 9.9: Gemini down on first call (rule-based) vs Gemini dies after round 1 (hybrid keeping surviving AI)
    console.log('  9.9: Gemini down initially -> rule-based; Gemini dies after round 1 -> hybrid keeping AI...');
    resetGroqSessionFailed();
    globalThis.fetch = async () => new Response('Server error', { status: 500 });
    const res99Down = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      doubleCheck: true
    });
    assert.strictEqual(res99Down.source, 'fallback');
    assert.strictEqual(res99Down.questions.length, 4);
    assert.strictEqual(res99Down.diagnostics?.assemblyMode, 'rule_based');
    assert.strictEqual(res99Down.diagnostics?.ruleBasedCount, 4);
    assertDiagnosticsComplete(res99Down);

    // Gemini dies during repair round 1 after 2 questions already passed review
    resetGroqSessionFailed();
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      const bodyStr = init?.body ? String(init.body) : '';
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        if (bodyStr.includes('MUST BE REWRITTEN')) {
          return new Response('Quota exceeded', { status: 429 });
        }
        return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
      }
      if (urlStr.includes('api.groq.com')) {
        return new Response(makeMockGroqResponse([
          allPassReviews[0],
          allPassReviews[1],
          { id: 'q3', chosenLetter: 'A', defensibleLetters: ['A'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'Mismatch' },
          { id: 'q4', chosenLetter: 'A', defensibleLetters: ['A'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'Mismatch' }
        ]), { status: 200 });
      }
      throw new Error('Unexpected URL');
    };
    const res99Hybrid = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      useGroq: true,
      doubleCheck: true
    });
    assert.strictEqual(res99Hybrid.source, 'ai');
    assert.strictEqual(res99Hybrid.questions.length, 4);
    assert.strictEqual(res99Hybrid.diagnostics?.assemblyMode, 'hybrid');
    assert.strictEqual(res99Hybrid.diagnostics?.questionsPassed, 2);
    assert.strictEqual(res99Hybrid.diagnostics?.ruleBasedCount, 2);
    assertDiagnosticsComplete(res99Hybrid);
    testPass('9.9: Full fallback when Gemini down on call 1; hybrid keeping AI when Gemini dies after round 1');

    // 9.10: User cancel (AbortController) aborts cleanly at every stage
    console.log('  9.10: User cancel (AbortController) aborts cleanly during generation, Groq review, and repair...');
    for (const stageToAbort of ['generation', 'review', 'repair'] as const) {
      resetGroqSessionFailed();
      const ac = new AbortController();
      globalThis.fetch = async (url: any, init: any) => {
        const urlStr = String(url);
        const bodyStr = init?.body ? String(init.body) : '';
        if (stageToAbort === 'generation') {
          ac.abort();
          throw new DOMException('Aborted', 'AbortError');
        }
        if (urlStr.includes('api.groq.com')) {
          if (stageToAbort === 'review') {
            ac.abort();
            throw new DOMException('Aborted', 'AbortError');
          }
          return new Response(makeMockGroqResponse([
            { id: 'q1', chosenLetter: 'A', defensibleLetters: ['A'], supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'Mismatch' },
            allPassReviews[1],
            allPassReviews[2],
            allPassReviews[3]
          ]), { status: 200 });
        }
        if (bodyStr.includes('MUST BE REWRITTEN') && stageToAbort === 'repair') {
          ac.abort();
          throw new DOMException('Aborted', 'AbortError');
        }
        return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
      };

      let threwAbort = false;
      try {
        await generateRcQuestions({
          paragraphs: SAMPLE_PASSAGE,
          examType: 'CAT',
          engine: 'gemini',
          geminiKey: SECRET_GEMINI_KEY,
          groqKey: SECRET_GROQ_KEY,
          useGroq: true,
          doubleCheck: true,
          signal: ac.signal
        });
      } catch (err: any) {
        threwAbort = /aborted/i.test(err?.message || '');
      }
      assert.strictEqual(threwAbort, true, `Abort at ${stageToAbort} must reject cleanly`);
    }
    testPass('9.10: AbortController aborts cleanly at generation, review, and repair stages');

    // 9.11 & 9.12: GMAT returns 5 questions and complete diagnostics
    console.log('  9.11 & 9.12: GMAT returns 5 questions and complete structured diagnostics...');
    resetGroqSessionFailed();
    globalThis.fetch = async (url: any) => {
      const urlStr = String(url);
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        const gmatQs = makeMockAiQuestions(undefined, ['central_idea', 'can_be_inferred', 'para_function', 'attitude', 'strengthen']);
        return new Response(makeMockGeminiApiResponse(gmatQs), { status: 200 });
      }
      if (urlStr.includes('api.groq.com')) {
        return new Response(makeMockGroqResponse([
          ...allPassReviews,
          { id: 'q5', chosenLetter: 'E', defensibleLetters: ['E'], exactlyOneDefensible: true, supportingSentence: GROUNDED_SENTENCE, problem: 'none', note: 'GMAT q5' }
        ]), { status: 200 });
      }
      throw new Error('Unexpected URL');
    };
    const res911 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'GMAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      useGroq: true,
      doubleCheck: true
    });
    assert.strictEqual(res911.source, 'ai');
    assert.strictEqual(res911.questions.length, 5, 'GMAT must return 5 questions');
    assert.ok(res911.questions.every((q) => q.options.length === 5), 'GMAT questions must have 5 options A-E');
    assertDiagnosticsComplete(res911, 5);
    testPass('9.11 & 9.12: GMAT returns 5 questions with full diagnostics');

    // 9.13: Spoiler safety before vs after submit + zero keys in formatted copy output
    console.log('  9.13: Diagnostics rendering & copy output spoiler safety before/after submit + zero keys...');
    const sampleTestObj: any = {
      id: 'custom-spoiler-test',
      title: 'Attention Economy',
      topic: 'Technology',
      source_label: 'Custom Paste',
      category: 'custom',
      exam_type: 'CAT',
      difficulty: 'Challenging',
      word_count: 150,
      target_seconds: 360,
      passage_paragraphs: SAMPLE_PASSAGE,
      questions: res91.questions,
      generation_source: res91.source,
      generation_diagnostics: {
        ...res91.diagnostics,
        whereItWentWrong: [
          {
            stage: 'groq_review',
            questionId: 'q2',
            code: 'key_mismatch',
            reason: `Reviewer selected option C instead of intended key D (${SECRET_GEMINI_KEY})`,
            outcome: 'Sent to repair round 1'
          }
        ],
        questionDetails: [
          {
            id: 'q1',
            finalNumber: 1,
            questionType: 'Main Idea',
            status: 'reviewed',
            passedOn: 'initial',
            issues: [],
            intendedLetter: 'B',
            reviewerChosenLetter: 'B',
            evidenceQuote: 'expanding access to networked information',
            reviewerQuote: GROUNDED_SENTENCE
          },
          {
            id: 'q2',
            finalNumber: 2,
            questionType: 'Inference',
            status: 'repaired',
            passedOn: 'repair_1',
            issues: [
              {
                code: 'key_mismatch',
                plainText: 'Reviewer disagreed with the intended answer (key_mismatch)',
                severity: 'hard',
                action: 'sent_to_repair',
                stage: 'groq_review'
              }
            ],
            intendedLetter: 'D',
            reviewerChosenLetter: 'C',
            evidenceQuote: 'conflates instinctive impulse with reflective preference',
            reviewerQuote: GROUNDED_SENTENCE
          }
        ]
      }
    };

    const preSubmitCopy = formatDiagnosticsCopyText(sampleTestObj, false, [SECRET_GEMINI_KEY, SECRET_GROQ_KEY]);
    assert.strictEqual(preSubmitCopy.includes(SECRET_GEMINI_KEY), false, 'Pre-submit copy must scrub API key');
    assert.strictEqual(preSubmitCopy.includes(SECRET_GROQ_KEY), false, 'Pre-submit copy must scrub Groq key');
    assert.strictEqual(preSubmitCopy.includes('expanding access to networked information'), false, 'Pre-submit copy must hide evidence quotes');
    assert.strictEqual(preSubmitCopy.includes(GROUNDED_SENTENCE), false, 'Pre-submit copy must hide reviewer quotes');
    assert.strictEqual(preSubmitCopy.includes('selected option C'), false, 'Pre-submit copy must hide reviewer option letters');
    assert.strictEqual(preSubmitCopy.includes('intended key D'), false, 'Pre-submit copy must hide intended key letters');
    assert.strictEqual(preSubmitCopy.includes('Main Idea'), false, 'Pre-submit copy must mask question types');
    assert.ok(preSubmitCopy.includes('Per-Question Report:'), 'Pre-submit copy retains structured per-question report');
    assert.ok(preSubmitCopy.includes('Passage Seen by Reviewer: yes'), 'Pre-submit copy includes reviewer proof');

    const postSubmitCopy = formatDiagnosticsCopyText(sampleTestObj, true, [SECRET_GEMINI_KEY, SECRET_GROQ_KEY]);
    assert.strictEqual(postSubmitCopy.includes(SECRET_GEMINI_KEY), false, 'Post-submit copy must still scrub API keys');
    assert.ok(postSubmitCopy.includes('Key: D | Reviewer Pick: C'), 'Post-submit copy reveals keys and reviewer pick');
    assert.ok(postSubmitCopy.includes('expanding access to networked information'), 'Post-submit copy shows evidence quote');
    assert.ok(postSubmitCopy.includes('[Main Idea]'), 'Post-submit copy reveals question types');
    testPass('9.13: Spoiler safety verified (before submit hides all answer spoilers; after submit reveals full detail; keys always scrubbed)');

    // =========================================================================
    // SECTION 10: AUDIT FIXES (STRUCTURAL SPOILER GUARD, HONEST BADGES, BUDGET, RETRY)
    // =========================================================================
    console.log('\n--- 10. AUDIT FIXES VERIFICATION (PARTS 1-4) ---');

    // 10.1: Structural pre-submit spoiler gate + regex sanitizer (uppercase, colon, brackets, parens)
    console.log('  10.1: Adversarial spoiler sanitization & pre-submit structural gating...');
    const adversarialCases = [
      'Reviewer selected option C instead of intended key D',
      'Multiple options defensible (A, B in addition to C)',
      'Reviewer flagged problem "ambiguous": Option B and C are equally valid because of "short quote"',
      'Q1 [Main Idea]: Intended Key: D | Reviewer Chose: C',
      'Wrong option A: To catalogue breakthroughs in platform software design.',
      'Reviewer supporting quote "reflexive" was not found verbatim in the passage.',
      'OPTION B is better; CHOSE C INSTEAD OF D with key: D inside [A, B, D] and (C)'
    ];

    for (const rawCase of adversarialCases) {
      const sanitized = sanitizeDiagnosticsText(rawCase, false, [SECRET_GEMINI_KEY, SECRET_GROQ_KEY]);
      assert.strictEqual(/intended\s+key/i.test(sanitized), false, `Must hide "intended key" in: ${sanitized}`);
      assert.strictEqual(sanitized.includes('optionefensible'), false, `Must not corrupt "options defensible": ${sanitized}`);
      assert.strictEqual(/\b[A-E]\b/.test(sanitized), false, `Must not leave standalone option letter in: ${sanitized}`);
      assert.strictEqual(sanitized.includes('short quote'), false, `Must hide short quote in: ${sanitized}`);
      assert.strictEqual(sanitized.includes('reflexive'), false, `Must hide short quote "reflexive" in: ${sanitized}`);
      assert.strictEqual(sanitized.includes('Main Idea'), false, `Must hide question type in: ${sanitized}`);
    }

    const adversarialEventTest: any = {
      ...sampleTestObj,
      generation_diagnostics: {
        ...sampleTestObj.generation_diagnostics,
        rejectionReasons: ['LEAK_RAW_REJECTION OPTION B key: D "secret quote"'],
        whereItWentWrong: adversarialCases.map((raw, i) => ({
          stage: 'groq_review',
          questionId: `q${i + 1}`,
          code: i % 2 === 0 ? 'key_mismatch' : 'multiple_defensible',
          reason: `RAW_REVIEWER_OUTPUT ${raw}`,
          outcome: 'Sent to repair round 1'
        }))
      }
    };

    const advPreCopy = formatDiagnosticsCopyText(adversarialEventTest, false, [SECRET_GEMINI_KEY, SECRET_GROQ_KEY]);
    assert.strictEqual(advPreCopy.includes('RAW_REVIEWER_OUTPUT'), false, 'Pre-submit copy MUST NOT render raw ev.reason');
    assert.strictEqual(advPreCopy.includes('LEAK_RAW_REJECTION'), false, 'Pre-submit copy MUST NOT render raw rejectionReasons');
    assert.strictEqual(/intended\s+key/i.test(advPreCopy), false, 'Pre-submit copy must not contain "intended key"');
    assert.strictEqual(advPreCopy.includes('OPTION B'), false);
    assert.strictEqual(advPreCopy.includes('Option B and C'), false);
    assert.strictEqual(advPreCopy.includes('key: D'), false);
    assert.strictEqual(advPreCopy.includes('CHOSE C INSTEAD OF D'), false);
    assert.strictEqual(advPreCopy.includes('short quote'), false);
    assert.strictEqual(advPreCopy.includes('To catalogue breakthroughs'), false);

    // Also test legacy fallback without whereItWentWrong (only rejectionReasons present)
    const legacyRejTest: any = {
      ...sampleTestObj,
      generation_diagnostics: {
        ...sampleTestObj.generation_diagnostics,
        whereItWentWrong: [],
        rejectionReasons: ['RAW_LEGACY_REJECTION Option B and C key: D']
      }
    };
    const legacyPreCopy = formatDiagnosticsCopyText(legacyRejTest, false, [SECRET_GEMINI_KEY]);
    assert.strictEqual(legacyPreCopy.includes('RAW_LEGACY_REJECTION'), false, 'Pre-submit copy must suppress rejectionReasons');
    const legacyPostCopy = formatDiagnosticsCopyText(legacyRejTest, true, [SECRET_GEMINI_KEY]);
    assert.ok(legacyPostCopy.includes('RAW_LEGACY_REJECTION'), 'Post-submit copy retains rejectionReasons');

    // Test shared formatStructuredFailureReason helper directly
    const preStruct = formatStructuredFailureReason(
      { stage: 'groq_review', questionId: 'q1', code: 'key_mismatch', reason: 'Reviewer note quotes "exact phrase" Option B', outcome: 'Sent to repair' },
      false
    );
    assert.strictEqual(preStruct.reasonText.includes('exact phrase'), false);
    assert.strictEqual(preStruct.reasonText.includes('Option B'), false);
    assert.ok(preStruct.reasonText.includes('key_mismatch'));

    const advPostCopy = formatDiagnosticsCopyText(adversarialEventTest, true, [SECRET_GEMINI_KEY, SECRET_GROQ_KEY]);
    assert.ok(advPostCopy.includes('OPTION B'), 'Post-submit copy reveals full detail');
    assert.ok(advPostCopy.includes('Key: D | Reviewer Pick: C'), 'Post-submit reveals intended & reviewer letters');
    testPass('10.1: Pre-submit structural gate and regex sanitizer block all option letters, quotes, raw reasons & "intended key"');

    // 10.2: Honest badges, tooltips, summaries & copy text for all assembly modes
    console.log('  10.2: Honest badges, tooltips, summaries & copy output by assemblyMode...');
    const badgeCases: { name: string; testObj: any; expectedBadge: string }[] = [
      {
        name: 'ai_reviewed + groq',
        testObj: {
          generation_source: 'ai',
          questions: [1, 2, 3, 4],
          verification_info: { reviewer: 'groq', groqModelUsed: 'openai/gpt-oss-120b', questionsChecked: 4, questionsKept: 4 },
          generation_diagnostics: { assemblyMode: 'ai_reviewed', reviewerUsed: 'groq', groqModelUsed: 'openai/gpt-oss-120b', selectedCount: 4, questionsPassed: 4 }
        },
        expectedBadge: 'AI · reviewed by Groq (openai/gpt-oss-120b)'
      },
      {
        name: 'ai_reviewed + gemini',
        testObj: {
          generation_source: 'ai',
          questions: [1, 2, 3, 4],
          verification_info: { reviewer: 'gemini', questionsChecked: 4, questionsKept: 4 },
          generation_diagnostics: { assemblyMode: 'ai_reviewed', reviewerUsed: 'gemini', selectedCount: 4, questionsPassed: 4 }
        },
        expectedBadge: 'AI · reviewed by Gemini'
      },
      {
        name: 'ai_unreviewed',
        testObj: {
          generation_source: 'ai',
          questions: [1, 2, 3, 4],
          verification_info: { reviewer: 'none', questionsChecked: 4, questionsKept: 0 },
          generation_diagnostics: { assemblyMode: 'ai_unreviewed', reviewerUsed: 'none', selectedCount: 4, questionsPassed: 0, unreviewedCount: 4 }
        },
        expectedBadge: 'AI · not independently reviewed'
      },
      {
        name: 'hybrid',
        testObj: {
          generation_source: 'ai',
          questions: [1, 2, 3, 4],
          verification_info: { reviewer: 'groq', groqModelUsed: 'openai/gpt-oss-120b', questionsChecked: 4, questionsKept: 2 },
          generation_diagnostics: { assemblyMode: 'hybrid', reviewerUsed: 'groq', groqModelUsed: 'openai/gpt-oss-120b', selectedCount: 4, questionsPassed: 2, ruleBasedCount: 2 }
        },
        expectedBadge: 'AI + rule-based (2 of 4 questions from AI)'
      },
      {
        name: 'rule_based (fallback)',
        testObj: {
          generation_source: 'fallback',
          questions: [1, 2, 3, 4],
          generation_diagnostics: { assemblyMode: 'rule_based', reviewerUsed: 'none', selectedCount: 4, ruleBasedCount: 4 }
        },
        expectedBadge: 'Rule-based (Gemini unavailable)'
      },
      {
        name: 'rule_based (algorithm)',
        testObj: {
          generation_source: 'algorithm',
          questions: [1, 2, 3, 4],
          generation_diagnostics: { assemblyMode: 'rule_based', reviewerUsed: 'none', selectedCount: 4, ruleBasedCount: 4 }
        },
        expectedBadge: 'Algorithm'
      }
    ];

    for (const bc of badgeCases) {
      const actual = formatAssemblyBadgeLabel(bc.testObj);
      assert.strictEqual(actual, bc.expectedBadge, `${bc.name}: expected "${bc.expectedBadge}", got "${actual}"`);
      const tip = computeVerificationSentence(bc.testObj);
      const copyOut = formatDiagnosticsCopyText(bc.testObj, false);
      assert.ok(copyOut.includes(`Label: ${bc.expectedBadge}`), `Copy text must include exact label for ${bc.name}`);
      assert.strictEqual(/successful/i.test(actual + ' ' + tip + ' ' + copyOut), false, `Must never contain "Successful" (${bc.name})`);
      if (bc.testObj.generation_diagnostics.assemblyMode !== 'ai_reviewed') {
        assert.strictEqual(/verified/i.test(actual + ' ' + tip + ' ' + copyOut), false, `Unreviewed/hybrid/rule-based must never claim "verified" (${bc.name})`);
      }
    }
    testPass('10.2: All 5 assemblyMode badge labels, tooltips & copy outputs are honest and free of "Successful"');

    // 10.3: Deadline reached mid-pipeline -> stops new stages, logs timeline & summary, assembles reviewed > unreviewed AI > rule-based
    console.log('  10.3: Deadline reached mid-pipeline stops new stages and assembles available questions...');
    resetGroqSessionFailed();
    let deadlineCalls103 = 0;
    globalThis.fetch = async (url: any, init: any) => {
      deadlineCalls103++;
      const urlStr = String(url);
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
      }
      if (urlStr.includes('api.groq.com')) {
        // Simulate slow Groq review exceeding tight test pipeline budget (80ms)
        await new Promise((resolve) => setTimeout(resolve, 140));
        if (init?.signal?.aborted) {
          throw new DOMException('Timed out', 'AbortError');
        }
        return new Response(makeMockGroqResponse(allPassReviews), { status: 200 });
      }
      throw new Error('Unexpected URL');
    };
    const res103 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      useGroq: true,
      doubleCheck: true,
      pipelineBudgetMs: 80
    });
    assert.strictEqual(res103.source, 'ai', 'Deadline mid-review should retain structurally valid AI questions');
    assert.strictEqual(res103.questions.length, 4, 'Always returns 4 CAT questions when deadline hits');
    assert.ok(
      res103.diagnostics?.timeline?.some((st) => /time budget reached/i.test(st.label)),
      'Timeline must contain "Time budget reached" entry'
    );
    assert.ok(
      /time budget reached/i.test(res103.diagnostics?.summary || ''),
      'Summary must mention time budget reached'
    );
    assert.ok(
      res103.diagnostics?.timeline?.some((st) => st.step === 'repair_round_1' && st.status === 'skipped'),
      'Repair round must be skipped once budget is exhausted'
    );
    testPass('10.3: Pipeline deadline stops new stages, logs timeline/summary, and preserves structurally valid AI questions');

    // 10.4: User cancel vs Deadline distinction
    console.log('  10.4: User Cancel aborts cleanly while Deadline returns fallback/partial questions...');
    const userAc = new AbortController();
    globalThis.fetch = async () => {
      userAc.abort();
      throw new DOMException('Aborted by user', 'AbortError');
    };
    let cancelErrMsg = '';
    try {
      await generateRcQuestions({
        paragraphs: SAMPLE_PASSAGE,
        examType: 'CAT',
        engine: 'gemini',
        geminiKey: SECRET_GEMINI_KEY,
        signal: userAc.signal,
        pipelineBudgetMs: 5000
      });
    } catch (e: any) {
      cancelErrMsg = e?.message || '';
    }
    assert.strictEqual(cancelErrMsg, 'User aborted generation', 'User Cancel must reject with "User aborted generation"');

    // Same slow call hitting deadline WITHOUT user abort must resolve gracefully instead of throwing
    globalThis.fetch = async (_url: any, init: any) => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      if (init?.signal?.aborted) {
        throw new DOMException('Deadline exceeded', 'AbortError');
      }
      return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
    };
    const resDeadline104 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      doubleCheck: false,
      pipelineBudgetMs: 30
    });
    assert.strictEqual(resDeadline104.source, 'fallback');
    assert.strictEqual(resDeadline104.questions.length, 4);
    assert.ok(/time budget reached/i.test(resDeadline104.diagnostics?.summary || ''));
    testPass('10.4: User Cancel cleanly aborts while Deadline falls back without throwing');

    // 10.5: Single retry on temporary errors (429 + Retry-After, 503->503 fail, 403/401 no retry, repair 502 retry)
    console.log('  10.5: Gemini single retry on 429/5xx vs zero retry on 401/403...');
    resetGroqSessionFailed();
    // (a) 429 then success (waits Retry-After: 1s)
    let calls429 = 0;
    const t429Start = Date.now();
    globalThis.fetch = async () => {
      calls429++;
      if (calls429 === 1) {
        return new Response('Rate limited', { status: 429, headers: { 'retry-after': '1' } });
      }
      return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
    };
    const res429 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      doubleCheck: false
    });
    const elapsed429 = Date.now() - t429Start;
    assert.strictEqual(calls429, 2, '429 must retry exactly once');
    assert.ok(elapsed429 >= 850, `429 Retry-After: 1 must wait (~1000ms), waited ${elapsed429}ms`);
    assert.strictEqual(res429.source, 'ai');
    assert.strictEqual(res429.diagnostics?.timeline?.find((s) => s.step === 'gemini_generation')?.retries, 1);
    assert.strictEqual(res429.diagnostics?.timeline?.find((s) => s.step === 'gemini_generation')?.status, 'retried');

    // (b) 503 then 503 -> retries ONCE (2 total), then falls back
    let calls503 = 0;
    globalThis.fetch = async () => {
      calls503++;
      return new Response('Service Unavailable', { status: 503 });
    };
    const res503 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      doubleCheck: false
    });
    assert.strictEqual(calls503, 2, '503 must retry once and stop at 2 attempts');
    assert.strictEqual(res503.source, 'fallback');
    assert.strictEqual(res503.diagnostics?.timeline?.find((s) => s.step === 'gemini_generation')?.retries, 1);

    // (c) 403 and 401 -> NEVER retry (1 call each)
    for (const authCode of [403, 401] as const) {
      let authCalls = 0;
      globalThis.fetch = async () => {
        authCalls++;
        return new Response('Auth error', { status: authCode });
      };
      const resAuth = await generateRcQuestions({
        paragraphs: SAMPLE_PASSAGE,
        examType: 'CAT',
        engine: 'gemini',
        geminiKey: SECRET_GEMINI_KEY,
        doubleCheck: false
      });
      assert.strictEqual(authCalls, 1, `HTTP ${authCode} must NEVER retry`);
      assert.strictEqual(resAuth.source, 'fallback');
      assert.strictEqual(resAuth.diagnostics?.timeline?.find((s) => s.step === 'gemini_generation')?.retries, 0);
    }

    // (d) Repair 502 retries once & records retry on repair_round_1 timeline
    let repairCalls105 = 0;
    globalThis.fetch = async (_url: any, init: any) => {
      const bodyStr = init?.body ? String(init.body) : '';
      if (bodyStr.includes('MUST BE REWRITTEN')) {
        repairCalls105++;
        if (repairCalls105 === 1) {
          return new Response('Bad Gateway', { status: 502 });
        }
        return new Response(makeMockGeminiApiResponse([makeMockAiQuestions()[0]]), { status: 200 });
      }
      const badInit = makeMockAiQuestions();
      badInit[0].evidence = 'ungrounded fabricated sentence not in passage';
      return new Response(makeMockGeminiApiResponse(badInit), { status: 200 });
    };
    const resRepairRetry = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      doubleCheck: false
    });
    assert.strictEqual(repairCalls105, 2, 'Repair 502 must retry once and succeed');
    assert.strictEqual(resRepairRetry.source, 'ai');
    assert.strictEqual(resRepairRetry.diagnostics?.timeline?.find((s) => s.step === 'repair_round_1')?.status, 'retried');
    assert.strictEqual(resRepairRetry.diagnostics?.timeline?.find((s) => s.step === 'repair_round_1')?.retries, 1);
    testPass('10.5: 429/5xx retry once with Retry-After & timeline tracking; 401/403 never retry');

    // 10.6: Groq HTTP 413 -> no retry on Groq, marks Groq unavailable for run & session, switches to Gemini with plain-language note
    console.log('  10.6: Groq HTTP 413 -> no retry, session unavailable, Gemini reviewer + plain-language note...');
    resetGroqSessionFailed();
    resetGroqModelSession();
    clearRateLimitedModels();
    let groqCalls413 = 0;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.includes('api.groq.com')) {
        groqCalls413++;
        return new Response('Request Entity Too Large: TPM limit exceeded', { status: 413, statusText: 'Payload Too Large' });
      }
      const bodyStr = init?.body ? String(init.body) : '';
      if (bodyStr.includes('QUESTIONS TO REVIEW:')) {
        return new Response(makeMockReviewerResponse(allPassReviews), { status: 200 });
      }
      return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
    };
    const res413 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      groqModel: 'Auto',
      useGroq: true,
      doubleCheck: true
    });
    assert.strictEqual(groqCalls413, 1, 'HTTP 413 must NOT retry Groq even in Auto mode');
    assert.strictEqual(isGroqSessionFailed(), true, 'HTTP 413 must mark Groq unavailable for session');
    assert.strictEqual(res413.verification_info?.reviewer, 'gemini');
    assert.strictEqual(res413.diagnostics?.groqFailureMessage, "Groq's free-tier limit was reached");
    assert.ok(formatDiagnosticsCopyText(res413 as any, false).includes("Groq's free-tier limit was reached"));
    testPass("10.6: Groq HTTP 413 does not retry, switches to Gemini, and records Groq's free-tier limit note");

    // 10.7: Groq daily-cap HTTP 429 (multi-minute Retry-After / TPD message) -> no retry on Groq, marks session unavailable, Gemini reviews
    console.log('  10.7: Groq daily-cap HTTP 429 -> no retry in Auto mode, session unavailable, Gemini reviewer...');
    resetGroqSessionFailed();
    resetGroqModelSession();
    clearRateLimitedModels();
    let groqCallsDaily429 = 0;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.includes('api.groq.com')) {
        groqCallsDaily429++;
        return new Response(
          JSON.stringify({ error: { message: 'Rate limit reached for tokens per day (TPD): Limit 100000' } }),
          { status: 429, headers: { 'retry-after': '1800' } }
        );
      }
      const bodyStr = init?.body ? String(init.body) : '';
      if (bodyStr.includes('QUESTIONS TO REVIEW:')) {
        return new Response(makeMockReviewerResponse(allPassReviews), { status: 200 });
      }
      return new Response(makeMockGeminiApiResponse(makeMockAiQuestions()), { status: 200 });
    };
    const resDaily429 = await generateRcQuestions({
      paragraphs: SAMPLE_PASSAGE,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      groqModel: 'Auto',
      useGroq: true,
      doubleCheck: true
    });
    assert.strictEqual(groqCallsDaily429, 1, 'Daily-cap HTTP 429 must NOT retry another Auto Groq model');
    assert.strictEqual(isGroqSessionFailed(), true, 'Daily-cap 429 must mark Groq unavailable for session');
    assert.strictEqual(resDaily429.verification_info?.reviewer, 'gemini');
    assert.strictEqual(resDaily429.diagnostics?.groqFailureMessage, "Groq's free-tier limit was reached");
    testPass("10.7: Groq daily-cap 429 does not retry Groq, marks session unavailable, and falls back to Gemini");

    // 10.8: REVIEWER_MAX_PROMPT_CHARS=16000 keeps full passage, shortens long options, and skips Groq on extra-long passages
    console.log('  10.8: REVIEWER_MAX_PROMPT_CHARS=16000 shortens options only and skips Groq if passage alone is too long...');
    assert.strictEqual(REVIEWER_MAX_PROMPT_CHARS, 16000, 'REVIEWER_MAX_PROMPT_CHARS must be 16000');

    // (a) Moderately long passage (~10,000 chars) with verbose options (>16k unshortened, <=16k after option shortening)
    const modPara = Array.from({ length: 95 }, (_, i) => `Analytic sentence number ${i} discussing episteme and platform economics with detailed historical framing.`).join(' ');
    const verboseQs = makeMockAiQuestions().map((q) => ({
      ...q,
      options: q.options.map((o: any) => ({
        ...o,
        text: `${o.text} ${'elaborating methodological distinctions across empirical studies '.repeat(7)}`
      }))
    }));
    const checkedMod = buildCheckedReviewerPrompt(modPara, buildReviewerInput(verboseQs), 'CAT');
    assert.strictEqual(checkedMod.optionsShortened, true, 'Verbose options on long passage must be shortened');
    assert.strictEqual(checkedMod.passageIncludedFull, true, 'Passage itself must remain completely uncut');
    assert.ok(checkedMod.prompt.length <= 16000, `Shortened prompt must fit within 16000 chars (got ${checkedMod.prompt.length})`);

    // (b) Extra-long passage (>16,500 chars alone): must skip Groq completely without cutting passage and review via Gemini
    resetGroqSessionFailed();
    const extraLongPara = Array.from({ length: 195 }, (_, i) => `Sentence ${i} examines institutional media architecture and evaluative attention across digital platforms.`).join(' ');
    const longParas = [extraLongPara.slice(0, 6000), extraLongPara.slice(6000, 12000), extraLongPara.slice(12000)];
    const longJoined = longParas.join('\n\n');
    let groqCalledOnExtraLong = false;
    let geminiReviewSawFullLong = false;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.includes('api.groq.com')) {
        groqCalledOnExtraLong = true;
        return new Response(makeMockGroqResponse(allPassReviews), { status: 200 });
      }
      const bodyStr = init?.body ? String(init.body) : '';
      if (bodyStr.includes('QUESTIONS TO REVIEW:')) {
        geminiReviewSawFullLong = bodyStr.includes(longParas[0].slice(0, 100)) && bodyStr.includes(longParas[2].slice(-100));
        return new Response(makeMockReviewerResponse(allPassReviews.map((r) => ({ ...r, supportingSentence: extraLongPara.slice(0, 90) }))), { status: 200 });
      }
      return new Response(
        makeMockGeminiApiResponse(
          makeMockAiQuestions(extraLongPara.slice(0, 60)).map((q) => ({ ...q, evidence: extraLongPara.slice(0, 60) }))
        ),
        { status: 200 }
      );
    };
    const resExtraLong = await generateRcQuestions({
      paragraphs: longParas,
      examType: 'CAT',
      engine: 'gemini',
      geminiKey: SECRET_GEMINI_KEY,
      groqKey: SECRET_GROQ_KEY,
      useGroq: true,
      doubleCheck: true
    });
    assert.strictEqual(groqCalledOnExtraLong, false, 'Extra-long passage exceeding 16k limit must skip Groq without calling api.groq.com');
    assert.strictEqual(resExtraLong.verification_info?.reviewer, 'gemini');
    assert.strictEqual(geminiReviewSawFullLong, true, 'Gemini reviewer must receive the full uncut passage');
    assert.strictEqual(resExtraLong.diagnostics?.groqFailureClass, 'passage_too_long');
    assert.ok(/too long/i.test(resExtraLong.diagnostics?.groqFailureMessage || ''));
    assert.ok(/too long/i.test(resExtraLong.diagnostics?.summary || ''));
    assert.strictEqual(resExtraLong.diagnostics?.reviewerProof?.sourcePassageWordCount, countWords(longJoined));
    // Extra-long passage is per-passage and should NOT poison shorter Groq passages later in session:
    assert.strictEqual(isGroqSessionFailed(), false, 'Long-passage Groq skip must not mark Groq globally broken');
    testPass('10.8: 16k limit shortens options only for long passages and skips Groq -> Gemini for extra-long passages');

    console.log(`\n======================================================`);
    console.log(`TEST SUITE SUMMARY [seed=0x${(runSeed >>> 0).toString(16)}]: Passed ${passedTests} of ${totalTests} tests.`);
    console.log(`======================================================\n`);
    return { seed: runSeed, passed: passedTests, total: totalTests };
  } finally {
    Math.random = originalMathRandom;
    if (cryptoProto && originalGetRandomValues) {
      cryptoProto.getRandomValues = originalGetRandomValues;
    }
    Object.defineProperty(globalThis, 'fetch', {
      value: originalFetch,
      writable: true,
      configurable: true
    });
    console.error = originalConsoleError;
    console.warn = originalConsoleWarn;
    console.log = originalConsoleLog;
  }
}

const FIXED_SEEDS = [0x52434745, 1337, 424242, 987654, 20261128];

(async () => {
  const summaries: { seed: number; passed: number; total: number }[] = [];
  for (const seed of FIXED_SEEDS) {
    const res = await runAllTests(seed);
    summaries.push(res);
  }
  console.log('ALL FIXED-SEED RUNS SUMMARY:');
  for (const s of summaries) {
    console.log(`- Seed 0x${(s.seed >>> 0).toString(16)}: ${s.passed} / ${s.total} passed`);
  }
})().catch((err) => {
  console.error('\n❌ Test suite failed with error:', err);
  process.exit(1);
});
