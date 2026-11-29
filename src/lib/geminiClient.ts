import type {
  RCQuestion,
  RCOption,
  ExamType,
  DifficultyLevel,
  QuestionType,
  RCTest,
  GenerationDiagnostics,
  DiagnosticsStageEntry,
  DiagnosticsCallTokenUsage,
  DiagnosticsIssue,
  DiagnosticsQuestionEntry,
  DiagnosticsFailureEvent,
  DiagnosticsReviewerProof,
  QuestionAssemblyStatus
} from '../types.ts';
import { mapSubtypeToType } from '../types.ts';
import {
  planQuestions,
  validateSubtypeList,
  shuffleQuestionsAndOptions,
  QUESTION_CATALOG,
  SUBTYPE_BY_ID,
  MAX_LOCATE_SLOTS,
  MIN_DISTINCT_OPERATIONS,
  MIN_DEEP_SLOTS,
  DEEP_SUBTYPES,
  SUBTYPE_OPERATIONS,
  getSubtypeWeight,
  cryptoRng,
  isSubtypeAllowedForMode,
  getSubtypeFocusFamily,
  type QuestionPlan,
  type SubtypeCatalogItem,
  type CognitiveOperation
} from './questionPlan.ts';
import {
  GEMINI_MODEL,
  VERIFIER_MODEL,
  GEMINI_CALL_TIMEOUT_MS,
  TOTAL_PIPELINE_TIMEOUT_MS,
  REVIEWER_MAX_PROMPT_CHARS,
  COPY_LIKE_OVERLAP,
  MAX_COPY_LIKE_CAT,
  MAX_COPY_LIKE_GMAT,
  MAX_OBVIOUS_WRONG,
  MIN_CONTENT_WORD_LEN,
  MAX_TEMPTING_WORDS,
  CANDIDATE_COUNT_CAT,
  CANDIDATE_COUNT_GMAT,
  FINAL_COUNT_CAT,
  FINAL_COUNT_GMAT,
  MAX_REPAIR_ROUNDS,
  GEMINI_THINKING_BUDGET,
  MAX_EVIDENCE_WORDS
} from '../config.ts';
import {
  SYSTEM_INSTRUCTION,
  buildRigorPromptBlock,
  buildUserPrompt,
  buildTargetedRegenPrompt,
  GENERATION_JSON_SCHEMA
} from './rcPrompt.ts';
import { buildExamQuestions, type BuildQuestionsOptions } from './ruleGenerator.ts';
import {
  isSubstringLoose,
  checkEvidenceFound,
  extractQuotedPhrases,
  matchesParagraphBeginning,
  extractContentWords,
  splitPassageIntoSentences,
  getQuestionBestSentenceOverlap,
  findMatchingParagraphIndex
} from './textNorm.ts';
import {
  REVIEWER_SYSTEM_INSTRUCTION,
  REVIEWER_JSON_SCHEMA,
  buildReviewerInput,
  buildCheckedReviewerPrompt,
  parseReviewerOutput,
  judgeQuestion,
  countWords,
  type ReviewerQuestionInput,
  type ReviewerQuestionResult
} from './verifier.ts';
import { reviewQuestionsWithGroq, isGroqSessionFailed, setGroqSessionFailed } from './groqClient.ts';
import {
  isUsableGroqChatModel,
  resolveEffectiveGroqModel,
  getSessionLiveModels,
  formatGroqErrorMessage
} from './groqModels.ts';

export type { GenerationDiagnostics };

export function scrubSecret(text: string, apiKey?: string | string[]): string {
  let out = text || '';
  const keys = Array.isArray(apiKey) ? apiKey : apiKey ? [apiKey] : [];
  for (const k of keys) {
    if (k && k.length >= 8) {
      const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(esc, 'g'), '[REDACTED]');
    }
  }
  return out
    .replace(/AIza[0-9A-Za-z-_]{20,}/g, '[REDACTED]')
    .replace(/gsk_[0-9A-Za-z]{20,}/g, '[REDACTED]');
}

// Session memory for models whose API rejects thinkingConfig
const unsupportedThinkingModels = new Set<string>();

export function resetThinkingModelSupport(): void {
  unsupportedThinkingModels.clear();
}

export function supportsThinkingBudget(model: string): boolean {
  if (!model || unsupportedThinkingModels.has(model)) return false;
  return /gemini-2\.5|gemini-3/i.test(model);
}

/**
 * Backward-compatible evidence checker.
 * Uses loose normalization (NFKC, lowercase, punctuation to spaces, collapsed whitespace, ellipsis fragments).
 */
export function isEvidenceInPassage(evidence: string, passage: string): boolean {
  if (!evidence || typeof evidence !== 'string') return true;
  const raw = evidence.trim();
  if (raw.length < 5) return true;
  return isSubstringLoose(raw, passage);
}

export function isCorrectOptionLongest(q: RCQuestion): boolean {
  const correctOpt = q.options.find((o) => o.letter === q.correctLetter);
  if (!correctOpt) return false;
  const correctLen = correctOpt.text.length;
  return q.options.every(
    (o) => o.letter === q.correctLetter || correctLen > o.text.length
  );
}

export function getQuestionOperation(q: RCQuestion): CognitiveOperation {
  if (q.subtypeId && SUBTYPE_OPERATIONS[q.subtypeId]) {
    return SUBTYPE_OPERATIONS[q.subtypeId];
  }
  if (q.subtype) {
    const found = QUESTION_CATALOG.find((c) => c.label.toLowerCase() === q.subtype?.toLowerCase());
    if (found?.operation) return found.operation;
  }
  if (q.type === 'Detail & Logic' || q.type === 'Vocabulary in Context') return 'locate';
  if (q.type === 'Paragraph Function') return 'interpret';
  if (q.type === 'Main Idea') return 'synthesize';
  if (q.type === 'Strengthen / Weaken') return 'evaluate';
  return 'infer';
}

export function formatQualityNote(flag: string): string | null {
  switch (flag) {
    case 'weak_distractors':
      return 'Distractors: some options were more easily eliminated than intended.';
    case 'length_bias':
      return 'Distractor length: the correct option was noticeably longer in several questions.';
    case 'theme_unmet:multi_paragraph':
      return 'Question variety: all questions focus on single-paragraph details.';
    case 'theme_unmet:deep':
      return 'Question variety: set lacked a subtle implication or multi-level reasoning question.';
    case 'theme_unmet:cognitive_diversity':
      return 'Question variety: fewer distinct operations than planned.';
    case 'direct_paraphrase':
      return 'Direct paraphrase: more questions than usual closely mirror the passage text.';
    case 'deep_waived':
      return 'Deep reasoning: passage was treated as factual; deep-inference question waived.';
    case 'distractors_offtopic':
      return 'Distractors: some options did not reuse passage vocabulary.';
    case 'missing_tempting':
      return 'Distractors: distractors lacked explicit rationale.';
    default:
      if (flag.startsWith('theme_unmet:')) {
        return `Question variety: ${flag.replace('theme_unmet:', '')} criteria unmet.`;
      }
      return null;
  }
}

export function formatIssueDescription(code: string, rawDetail?: string): string {
  switch (code) {
    case 'weak_distractors':
      return 'Wrong answers were too easy to eliminate (weak_distractors)';
    case 'key_mismatch':
      return 'Reviewer disagreed with the intended answer (key_mismatch)';
    case 'multiple_defensible':
    case 'ambiguous':
      return 'More than one option appeared defensible (multiple_defensible)';
    case 'no_correct_option':
      return 'Reviewer could not verify a passage-supported answer (no_correct_option)';
    case 'needs_outside_knowledge':
      return 'Question appeared to depend on outside knowledge (needs_outside_knowledge)';
    case 'stem_unclear':
      return 'Question stem was unclear or misquoted passage text (stem_unclear)';
    case 'ungrounded':
    case 'ungrounded_evidence':
    case 'ungrounded_reviewer_quote':
      return 'Supporting quote was not found in the passage (ungrounded)';
    case 'ungrounded_stem_quote':
      return 'Stem quoted text not found in the passage (ungrounded_stem_quote)';
    case 'missing_tempting':
      return 'A wrong option had no explanation of why it is tempting (missing_tempting)';
    case 'cross_option_leak':
      return 'Options reference each other (cross_option_leak)';
    case 'duplicate_option':
      return 'Two options had identical wording (duplicate_option)';
    case 'empty_option':
      return 'An option was incomplete (empty_option)';
    case 'length_bias':
      return 'Correct option was noticeably longer than distractors (length_bias)';
    case 'direct_paraphrase':
      return 'Correct option closely mirrored a single passage sentence (direct_paraphrase)';
    case 'distractors_offtopic':
      return 'Distractors reused few passage terms (distractors_offtopic)';
    case 'duplicate_subtype':
      return 'Question repeated an already-used subtype (duplicate_subtype)';
    case 'missing_subtype':
    case 'unknown_subtype':
      return `Question subtype identifier needed normalization (${code})`;
    case 'reviewer_missing':
      return 'Reviewer omitted this question from output (reviewer_missing)';
    case 'reviewer_unavailable':
      return 'Blind reviewer was unavailable for this batch (reviewer_unavailable)';
    case 'groq_unavailable':
      return 'Groq reviewer was unavailable; fell back to Gemini reviewer (groq_unavailable)';
    case 'gemini_unavailable':
      return 'Gemini API could not complete initial question generation (gemini_unavailable)';
    case 'gemini_mid_pipeline_error':
      return 'Gemini could not complete a repair or replacement step (gemini_mid_pipeline_error)';
    case 'repair_omitted':
      return 'Repair call did not return a rewrite for this question (repair_omitted)';
    case 'reviewer_problem':
      return 'Reviewer flagged a structural or logical problem (reviewer_problem)';
    case 'time_budget_reached':
      return 'Pipeline time budget was reached before this step completed (time_budget_reached)';
    default:
      return rawDetail ? `${rawDetail} (${code})` : `Quality check flag (${code})`;
  }
}

export function isCopyLikeQuestion(
  q: RCQuestion,
  passageSentences: string[],
  threshold: number = COPY_LIKE_OVERLAP
): boolean {
  const correctOpt = q.options.find((o) => o.letter === q.correctLetter);
  if (!correctOpt) return false;
  const overlap = getQuestionBestSentenceOverlap(correctOpt.text, passageSentences);
  return overlap >= threshold;
}

export interface GenerationResult {
  questions: RCQuestion[];
  source: 'ai' | 'fallback' | 'algorithm';
  reason?: string;
  diagnostics?: GenerationDiagnostics;
  verification_info?: {
    reviewer: 'groq' | 'gemini' | 'none';
    questionsChecked: number;
    questionsKept: number;
    groqUnavailable?: boolean;
    groqModelUsed?: string;
    groqModelsTried?: string[];
    groqFailureMessage?: string;
    groqFailureClass?: string;
  };
}

export interface GeminiTestResult {
  ok: boolean;
  message: string;
  models?: string[];
  httpStatus?: number;
}

/**
 * Tests Gemini API key validity by querying Google's model list endpoint.
 */
export async function testGeminiKey(
  apiKey: string,
  signal?: AbortSignal
): Promise<GeminiTestResult> {
  const cleanKey = apiKey.trim();
  if (!cleanKey) {
    return { ok: false, message: 'Please enter a Gemini API key.' };
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models`;

  try {
    const res = await fetch(endpoint, {
      method: 'GET',
      headers: {
        'x-goog-api-key': cleanKey
      },
      signal
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const scrubbed = scrubSecret(errText.slice(0, 200), cleanKey);
      if (res.status === 404) {
        return {
          ok: false,
          message:
            'Google Gemini endpoint returned 404. Please verify your model and API endpoint.',
          httpStatus: 404
        };
      }
      return {
        ok: false,
        message: `Gemini error (HTTP ${res.status}): ${scrubbed || res.statusText}`,
        httpStatus: res.status
      };
    }

    const data = await res.json();
    const modelList = Array.isArray(data?.models)
      ? data.models
        .filter((m: any) =>
          Array.isArray(m?.supportedGenerationMethods)
            ? m.supportedGenerationMethods.includes('generateContent')
            : true
        )
        .map((m: any) => String(m.name || '').replace(/^models\//, ''))
        .filter(Boolean)
      : [];

    return {
      ok: true,
      message: `Gemini key verified successfully (${modelList.length} models accessible).`,
      models: modelList,
      httpStatus: 200
    };
  } catch (err: any) {
    if (signal?.aborted || err.name === 'AbortError') {
      return { ok: false, message: 'Test cancelled.' };
    }
    return {
      ok: false,
      message: `Could not connect to Gemini API: ${scrubSecret(err.message, cleanKey)}`
    };
  }
}

interface RawGeminiResponse {
  parsedData: any;
  httpStatus: number;
  finishReason?: string;
  usageMetadata?: {
    promptTokens?: number;
    candidatesTokens?: number;
    totalTokens?: number;
  };
  retriedWithoutThinking?: boolean;
  thinkingBudgetUsed?: number | null;
}

const TEMPORARY_RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const NON_RETRYABLE_STATUSES = new Set([400, 401, 403]);
const MAX_RETRY_AFTER_WAIT_MS = 8000;
const DEFAULT_429_WAIT_MS = 3000;

function parseRetryAfterMs(headerVal: string | null | undefined): number {
  if (!headerVal) return DEFAULT_429_WAIT_MS;
  const trimmed = headerVal.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.min(MAX_RETRY_AFTER_WAIT_MS, Math.max(0, Math.round(Number(trimmed) * 1000)));
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.min(MAX_RETRY_AFTER_WAIT_MS, Math.max(0, dateMs - Date.now()));
  }
  return DEFAULT_429_WAIT_MS;
}

function isTemporaryGeminiError(err: any): boolean {
  if (!err || err.isDeadlineTimeout) return false;
  if (/User aborted/i.test(err?.message || '')) return false;
  const status = typeof err.httpStatus === 'number' ? err.httpStatus : undefined;
  if (status !== undefined) {
    if (NON_RETRYABLE_STATUSES.has(status)) return false;
    return TEMPORARY_RETRYABLE_STATUSES.has(status);
  }
  if (err.name === 'AbortError' || /timed out/i.test(err?.message || '')) {
    return false;
  }
  return true;
}

async function waitWithAbortAndDeadline(
  ms: number,
  userSignal?: AbortSignal,
  deadlineAt?: number
): Promise<void> {
  if (userSignal?.aborted) {
    throw new Error('User aborted generation');
  }
  if (deadlineAt !== undefined && Date.now() + ms >= deadlineAt) {
    const err: any = new Error('Time budget reached while waiting to retry.');
    err.name = 'AbortError';
    err.isDeadlineTimeout = true;
    throw err;
  }
  if (ms <= 0) return;

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (userSignal) userSignal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('User aborted generation'));
    };
    if (userSignal) {
      userSignal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

async function executeGeminiWithSingleTempRetry<T>(
  fn: () => Promise<T>,
  onAttempt: () => void,
  userSignal?: AbortSignal,
  deadlineAt?: number
): Promise<{ result: T; tempRetries: number; retryReason?: string }> {
  onAttempt();
  try {
    const result = await fn();
    return { result, tempRetries: 0 };
  } catch (err: any) {
    if (userSignal?.aborted || /User aborted/i.test(err?.message || '')) {
      throw new Error('User aborted generation');
    }
    if (err?.isDeadlineTimeout || (deadlineAt !== undefined && Date.now() >= deadlineAt && err?.name === 'AbortError')) {
      err.isDeadlineTimeout = true;
      throw err;
    }
    if (!isTemporaryGeminiError(err)) {
      throw err;
    }

    const waitMs = err.httpStatus === 429 ? (err.retryAfterMs ?? DEFAULT_429_WAIT_MS) : 0;
    const remainingMs = deadlineAt !== undefined ? deadlineAt - Date.now() : Infinity;
    if (remainingMs <= waitMs || remainingMs <= 0) {
      throw err;
    }

    if (waitMs > 0) {
      await waitWithAbortAndDeadline(waitMs, userSignal, deadlineAt);
    }

    const retryReason = err.httpStatus
      ? `retried once after HTTP ${err.httpStatus}${waitMs > 0 ? ` (waited ${Math.round(waitMs)}ms)` : ''}`
      : 'retried once after network error';

    onAttempt();
    try {
      const retryResult = await fn();
      return { result: retryResult, tempRetries: 1, retryReason };
    } catch (retryErr: any) {
      if (userSignal?.aborted || /User aborted/i.test(retryErr?.message || '')) {
        throw new Error('User aborted generation');
      }
      retryErr.tempRetriesAttempted = 1;
      retryErr.retryReason = retryReason;
      throw retryErr;
    }
  }
}

/**
 * Low-level call to Gemini generateContent.
 * Enables a modest thinking budget on models that support it and retries once without
 * thinkingConfig if the API rejects the field (HTTP 400).
 */
async function callGeminiApi(
  apiKey: string,
  model: string,
  promptText: string,
  systemInstructionText: string,
  jsonSchema: any,
  maxOutputTokens: number,
  temperature: number,
  userSignal?: AbortSignal,
  enableThinking: boolean = false,
  deadlineAt?: number
): Promise<RawGeminiResponse> {
  if (userSignal?.aborted) {
    throw new Error('User aborted generation');
  }

  const remainingMs = deadlineAt !== undefined ? deadlineAt - Date.now() : GEMINI_CALL_TIMEOUT_MS;
  if (remainingMs <= 0) {
    const deadlineErr: any = new Error('Time budget reached before calling Gemini API.');
    deadlineErr.name = 'AbortError';
    deadlineErr.isDeadlineTimeout = true;
    throw deadlineErr;
  }
  const effectiveTimeoutMs = Math.max(1, Math.min(GEMINI_CALL_TIMEOUT_MS, remainingMs));
  const clampedByDeadline = deadlineAt !== undefined && remainingMs <= GEMINI_CALL_TIMEOUT_MS;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    const timeoutErr: any = new Error(
      `Gemini API request timed out after ${(effectiveTimeoutMs / 1000).toFixed(1).replace(/\.0$/, '')}s`
    );
    timeoutErr.name = 'AbortError';
    if (clampedByDeadline) timeoutErr.isDeadlineTimeout = true;
    controller.abort(timeoutErr);
  }, effectiveTimeoutMs);

  const abortHandler = () => {
    clearTimeout(timeoutId);
    controller.abort(new Error('User aborted generation'));
  };

  if (userSignal) userSignal.addEventListener('abort', abortHandler, { once: true });

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

  const useThinking = enableThinking && supportsThinkingBudget(model);
  const generationConfig: any = {
    responseMimeType: 'application/json',
    responseSchema: jsonSchema,
    temperature,
    maxOutputTokens
  };
  if (useThinking) {
    generationConfig.thinkingConfig = { thinkingBudget: GEMINI_THINKING_BUDGET };
  }

  let retriedWithoutThinking = false;
  let thinkingBudgetUsed: number | null = useThinking ? GEMINI_THINKING_BUDGET : null;

  try {
    let res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey.trim()
      },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [{ text: promptText }]
          }
        ],
        systemInstruction: {
          parts: [{ text: systemInstructionText }]
        },
        generationConfig
      }),
      signal: controller.signal
    });

    if (!res.ok && res.status === 400 && useThinking) {
      const errText = await res.text().catch(() => '');
      if (/thinking|thinkingConfig|thinking_budget|unknown name/i.test(errText)) {
        unsupportedThinkingModels.add(model);
        delete generationConfig.thinkingConfig;
        retriedWithoutThinking = true;
        thinkingBudgetUsed = null;

        res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey.trim()
          },
          body: JSON.stringify({
            contents: [
              {
                role: 'user',
                parts: [{ text: promptText }]
              }
            ],
            systemInstruction: {
              parts: [{ text: systemInstructionText }]
            },
            generationConfig
          }),
          signal: controller.signal
        });
      } else {
        clearTimeout(timeoutId);
        if (userSignal) userSignal.removeEventListener('abort', abortHandler);
        const scrubbed = scrubSecret(errText.slice(0, 200), apiKey);
        const err: any = new Error(`Gemini API error (HTTP 400): ${scrubbed}`);
        err.httpStatus = 400;
        throw err;
      }
    }

    clearTimeout(timeoutId);
    if (userSignal) userSignal.removeEventListener('abort', abortHandler);

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const scrubbed = scrubSecret(errText.slice(0, 200), apiKey);
      const err: any = new Error(`Gemini API error (HTTP ${res.status}): ${scrubbed}`);
      err.httpStatus = res.status;
      if (res.status === 429) {
        err.retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'));
      }
      throw err;
    }

    const data = await res.json();
    const finishReason = data?.candidates?.[0]?.finishReason;
    const usage = data?.usageMetadata
      ? {
        promptTokens: data.usageMetadata.promptTokenCount,
        candidatesTokens: data.usageMetadata.candidatesTokenCount,
        totalTokens: data.usageMetadata.totalTokenCount
      }
      : undefined;

    if (finishReason === 'MAX_TOKENS') {
      const err: any = new Error(
        'Gemini generation reached the maximum output token limit (MAX_TOKENS).'
      );
      err.finishReason = finishReason;
      err.httpStatus = 200;
      throw err;
    }

    const parts = data?.candidates?.[0]?.content?.parts || [];
    // Prefer non-thought JSON part if thinking parts exist
    const textPart =
      parts.find((p: any) => p?.text && !p?.thought) ||
      parts.find((p: any) => typeof p?.text === 'string');
    const rawContent = textPart?.text;
    if (!rawContent) {
      const err: any = new Error('Gemini API returned an empty response.');
      err.httpStatus = 200;
      err.finishReason = finishReason;
      throw err;
    }

    let parsed: any;
    try {
      parsed = JSON.parse(rawContent);
    } catch {
      const err: any = new Error('Gemini response could not be parsed as valid JSON.');
      err.httpStatus = 200;
      err.finishReason = finishReason;
      throw err;
    }

    return {
      parsedData: parsed,
      httpStatus: 200,
      finishReason,
      usageMetadata: usage,
      retriedWithoutThinking,
      thinkingBudgetUsed
    };
  } catch (err: any) {
    clearTimeout(timeoutId);
    if (userSignal) userSignal.removeEventListener('abort', abortHandler);
    if (userSignal?.aborted || /User aborted/i.test(err?.message || '')) {
      throw new Error('User aborted generation');
    }
    if (err?.isDeadlineTimeout || (deadlineAt !== undefined && Date.now() >= deadlineAt && err?.name === 'AbortError')) {
      err.isDeadlineTimeout = true;
    }
    throw err;
  }
}

/**
 * Phase 3 Checks: Structural, Exact-Text, and Evidence Grounding Checks.
 * Hard failures trigger repair; soft flags (lengthBias, paraphrase cap, offtopic) never reject.
 */
export interface QuestionRepairItem {
  question: RCQuestion;
  evidence?: string;
  reason: string;
  postSubmitDetail?: string;
  issueCode: string;
  category?: 'constraint' | 'crossOption' | 'lengthBias' | 'exactText' | 'reviewer';
  softIssues?: DiagnosticsIssue[];
}

export interface Phase3CheckResult {
  validQuestions: RCQuestion[];
  validEvidences: Map<string, string>;
  validSoftIssues: Map<string, DiagnosticsIssue[]>;
  needsRepair: QuestionRepairItem[];
  perQuestionEvidence: { id: string; evidenceFound: boolean | null }[];
  diagnostics: string[];
  flags?: string[];
}

export function performPhase3Checks(
  rawQuestions: any[],
  analysis: any,
  paragraphs: string[],
  examType: ExamType,
  plan?: QuestionPlan,
  isNewAiGeneration: boolean = false,
  isAfterRepair: boolean = false
): Phase3CheckResult {
  const isGmat = examType === 'GMAT';
  const expectedLetters = isGmat ? ['A', 'B', 'C', 'D', 'E'] : ['A', 'B', 'C', 'D'];
  const fullPassageText = paragraphs.join('\n\n');
  const flags: string[] = [];

  const validArchetypes: QuestionType[] = [
    'Main Idea',
    'Inference',
    'Paragraph Function',
    'Tone & Attitude',
    'Strengthen / Weaken',
    'Detail & Logic',
    'Vocabulary in Context'
  ];

  let negativeStemCount = 0;
  let longestCorrectCount = 0;
  const isNew = isNewAiGeneration || Boolean(plan);

  const validQuestions: RCQuestion[] = [];
  const validEvidences = new Map<string, string>();
  const validSoftIssues = new Map<string, DiagnosticsIssue[]>();
  const needsRepair: QuestionRepairItem[] = [];
  const perQuestionEvidence: { id: string; evidenceFound: boolean | null }[] = [];
  const diagnostics: string[] = [];
  const deepSupported = analysis?.deepSupported !== false;

  const contextWords = Array.isArray(analysis?.contextWords)
    ? analysis.contextWords.map((w: any) => String(w).trim()).filter(Boolean)
    : [];

  const list = Array.isArray(rawQuestions) ? rawQuestions : [];

  for (let idx = 0; idx < list.length; idx++) {
    const q = list[idx];
    const qId = q?.id ? String(q.id) : `q${idx + 1}`;
    const label = `Q${idx + 1} (${qId})`;
    const qSoftIssues: DiagnosticsIssue[] = [];

    if (!q || typeof q !== 'object') {
      diagnostics.push(`${label}: Malformed object`);
      continue;
    }

    const rawEvidence = typeof q.evidence === 'string' ? q.evidence.trim() : '';

    // Structural checks
    const stem = String(q.stem || '').trim();
    if (!stem) {
      diagnostics.push(`${label}: Empty stem`);
      continue;
    }

    // Stem must not refer to paragraph numbers, ordinals (first..tenth), or ¶
    if (/¶|\b(?:paragraph|para)\s+\d+\b|\b(?:the\s+)?(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|1st|2nd|3rd|[4-9]th|10th)\s+paragraph\b/i.test(stem)) {
      const mockQ: RCQuestion = {
        id: qId,
        type: 'Paragraph Function',
        subtypeId: q.subtypeId ? String(q.subtypeId) : undefined,
        stem,
        correctLetter: 'A',
        options: []
      };
      needsRepair.push({
        question: mockQ,
        evidence: rawEvidence,
        reason:
          'Stem contains prohibited paragraph number, ordinal (e.g. "second/fourth paragraph"), or ¶. Quote the first words of the paragraph verbatim instead (e.g. "the paragraph that begins \'...\'").',
        issueCode: 'stem_unclear',
        category: 'constraint'
      });
      diagnostics.push(`${label}: Prohibited paragraph number, ordinal, or symbol in stem`);
      continue;
    }

    // Validate options count and structure
    const rawOpts = Array.isArray(q.options) ? q.options : [];
    if (rawOpts.length < expectedLetters.length) {
      diagnostics.push(`${label}: Only ${rawOpts.length} options provided (expected ${expectedLetters.length})`);
      continue;
    }

    const options: RCOption[] = [];
    const seenOptTexts = new Set<string>();
    const rawCorrectLetter = String(q.correctLetter || '').toUpperCase().trim();
    const emptyOptDetails: string[] = [];
    let optionHardFail: { code: string; reason: string; postSubmitDetail?: string; category: 'constraint' | 'crossOption' } | null = null;

    const CROSS_OPTION_REGEX = /\b(?:option|choice)\s+[A-E]\b|\([A-E]\)|\b[A-E]\s+and\s+[A-E]\b|\bboth\b|\ball\s+of\s+the\s+above\b|\bnone\s+of\s+the\s+above\b/i;

    for (let optIdx = 0; optIdx < expectedLetters.length; optIdx++) {
      const opt = rawOpts[optIdx];
      const letter = expectedLetters[optIdx] as 'A' | 'B' | 'C' | 'D' | 'E';
      const text = String(opt?.text || '').trim();
      const explanation = String(opt?.explanation || '').trim();
      const flawTag = opt?.flawTag ? String(opt.flawTag).toLowerCase().trim() : undefined;

      if (!text || !explanation) {
        const missingFields: string[] = [];
        if (!text) missingFields.push('wording');
        if (!explanation) missingFields.push('explanation');
        const isCorrectOpt = letter === rawCorrectLetter;
        const roleTag = isCorrectOpt ? 'correct option' : 'wrong option';
        const detail = `Option ${letter} missing ${missingFields.join(' and ')} (${roleTag})`;
        emptyOptDetails.push(detail);
        diagnostics.push(`${label}: ${detail}`);
        const combinedDetail = emptyOptDetails.join('; ');
        optionHardFail = {
          code: 'empty_option',
          reason: `${combinedDetail}. Provide complete text and explanation for every option (only tempting is "" for the correct option).`,
          postSubmitDetail: `${combinedDetail} (empty_option)`,
          category: 'constraint'
        };
        options.push({
          letter,
          text: text || '(missing)',
          explanation: explanation || '(missing)',
          ...(flawTag ? { flawTag } : {})
        });
        continue;
      }

      if (CROSS_OPTION_REGEX.test(text) || CROSS_OPTION_REGEX.test(explanation)) {
        diagnostics.push(`${label}: Option ${letter} text or explanation contains forbidden cross-option reference`);
        optionHardFail = {
          code: 'cross_option_leak',
          reason:
            'Remove forbidden cross-option references: options and explanations must not mention option letters, other options, "all of the above", "none of the above", or "both".',
          category: 'crossOption'
        };
      }

      const normOpt = text.toLowerCase().replace(/\s+/g, ' ');
      if (seenOptTexts.has(normOpt)) {
        diagnostics.push(`${label}: Duplicate option wording (${letter})`);
        optionHardFail = {
          code: 'duplicate_option',
          reason: `Two options had identical wording (${letter}). Rewrite so all options are distinct.`,
          category: 'constraint'
        };
      }
      seenOptTexts.add(normOpt);

      const temptingRaw = typeof opt?.tempting === 'string' ? opt.tempting.trim() : undefined;
      options.push({
        letter,
        text,
        explanation,
        ...(flawTag ? { flawTag } : {}),
        ...(temptingRaw !== undefined ? { tempting: temptingRaw } : {})
      });
    }

    if (optionHardFail) {
      const corrLetter = String(q.correctLetter || 'A').toUpperCase().trim() as 'A' | 'B' | 'C' | 'D' | 'E';
      needsRepair.push({
        question: {
          id: qId,
          type: 'Inference',
          subtypeId: q.subtypeId ? String(q.subtypeId) : undefined,
          stem,
          correctLetter: expectedLetters.includes(corrLetter) ? corrLetter : 'A',
          options
        },
        evidence: rawEvidence,
        reason: optionHardFail.reason,
        ...(optionHardFail.postSubmitDetail ? { postSubmitDetail: optionHardFail.postSubmitDetail } : {}),
        issueCode: optionHardFail.code,
        category: optionHardFail.category
      });
      continue;
    }

    const correctLetter = String(q.correctLetter || '').toUpperCase().trim() as 'A' | 'B' | 'C' | 'D' | 'E';
    if (!expectedLetters.includes(correctLetter)) {
      diagnostics.push(`${label}: Invalid correctLetter "${correctLetter}"`);
      continue;
    }

    const rawSubtypeId = q.subtypeId ? String(q.subtypeId).trim() : undefined;
    const catalogItem = rawSubtypeId ? SUBTYPE_BY_ID.get(rawSubtypeId) : undefined;

    // Resolve slot if index falls within core plan slots
    let slotIndex = idx;
    const idMatch = qId.match(/^q(\d+)$/i);
    if (idMatch) {
      const parsedNum = parseInt(idMatch[1], 10) - 1;
      if (parsedNum >= 0 && plan && parsedNum < plan.slots.length) {
        slotIndex = parsedNum;
      }
    }
    const slot = plan && slotIndex < plan.slots.length ? plan.slots[slotIndex] : undefined;

    // Resolve Question Type and Subtype early
    let questionType: QuestionType = 'Inference';
    let subtype: string | undefined = undefined;
    if (catalogItem) {
      questionType = catalogItem.archetype;
      subtype = catalogItem.label;
    } else if (q.type && validArchetypes.includes(q.type as QuestionType)) {
      questionType = q.type as QuestionType;
      subtype = q.subtype ? String(q.subtype).trim() : undefined;
    } else if (q.subtype) {
      questionType = mapSubtypeToType(q.subtype);
      subtype = String(q.subtype).trim();
    }

    const rawParaNeeded = Array.isArray(q.paragraphsNeeded)
      ? q.paragraphsNeeded.map((p: any) => String(p).trim()).filter(Boolean)
      : [];

    const candidateBase: RCQuestion = {
      id: qId,
      type: questionType,
      subtype,
      subtypeId: rawSubtypeId,
      stem,
      correctLetter,
      options,
      paragraphsNeeded: rawParaNeeded
    };

    // Distractor check: missing 'tempting' on WRONG options only (correct option MAY have empty tempting)
    if (isNew) {
      const missingTempting = options.some(
        (opt) => opt.letter !== correctLetter && (!opt.tempting || !opt.tempting.trim())
      );
      if (missingTempting) {
        diagnostics.push(`${label}: Missing tempting field on wrong option(s)`);
        needsRepair.push({
          question: candidateBase,
          evidence: rawEvidence,
          reason:
            "Provide a non-empty 'tempting' rationale (max 15 words) for EVERY wrong option, and empty string '' for the correct option.",
          issueCode: 'missing_tempting',
          category: 'constraint'
        });
        continue;
      }
    }

    // Evidence Grounding check: for new AI generation, evidence must be non-empty & found verbatim in passage
    const evCheck = checkEvidenceFound(rawEvidence, fullPassageText);
    const evidenceWords = countWords(rawEvidence);
    const isEvidenceGrounded = rawEvidence.length >= 5 && evCheck === true && evidenceWords <= MAX_EVIDENCE_WORDS + 5;
    perQuestionEvidence.push({ id: qId, evidenceFound: isNewAiGeneration && !rawEvidence ? false : evCheck });

    if (isNewAiGeneration && !isEvidenceGrounded) {
      const evReason = !rawEvidence
        ? 'Missing required verbatim evidence quote from passage.'
        : evCheck === false
          ? `Author evidence quote "${rawEvidence.slice(0, 80)}" was not found verbatim in the passage.`
          : `Author evidence quote exceeds ${MAX_EVIDENCE_WORDS} words.`;
      diagnostics.push(`${label}: Ungrounded evidence quote`);
      needsRepair.push({
        question: candidateBase,
        evidence: rawEvidence,
        reason: `${evReason} Copy an exact contiguous quote (max ${MAX_EVIDENCE_WORDS} words) from the passage supporting the correct option.`,
        issueCode: 'ungrounded',
        category: 'exactText'
      });
      continue;
    }

    // Exact-text checks in stem (hard)
    let textCheckFailed = false;
    let textFailureReason = '';

    if (questionType === 'Vocabulary in Context') {
      const quoted = extractQuotedPhrases(stem);
      if (quoted.length > 0) {
        const found = quoted.some((w) => isSubstringLoose(w, fullPassageText));
        if (!found) {
          textCheckFailed = true;
          textFailureReason = `Target vocabulary phrase "${quoted[0]}" does not appear in passage text.`;
        }
      }
    }

    if (!textCheckFailed) {
      const quotes = extractQuotedPhrases(stem);
      for (const quote of quotes) {
        if (quote.length >= 4 && !isSubstringLoose(quote, fullPassageText)) {
          textCheckFailed = true;
          textFailureReason = `Quoted text in stem "${quote}" does not appear in the passage.`;
          break;
        }
      }
    }

    if (!textCheckFailed) {
      const paraRef = matchesParagraphBeginning(stem, paragraphs);
      if (paraRef.isParagraphRef && !paraRef.matched) {
        textCheckFailed = true;
        textFailureReason = `Quoted paragraph beginning ("${paraRef.phrase || 'phrase'}") does not match the start of any paragraph.`;
      }
    }

    if (textCheckFailed) {
      diagnostics.push(`${label}: Exact-text check failed: ${textFailureReason}`);
      needsRepair.push({
        question: candidateBase,
        evidence: rawEvidence,
        reason: textFailureReason,
        issueCode: 'ungrounded_stem_quote',
        category: 'exactText'
      });
      continue;
    }

    // SubtypeId validation for new AI generations
    if (isNew && !isAfterRepair) {
      if (!rawSubtypeId) {
        diagnostics.push(`${label}: Missing subtypeId for newly generated AI question`);
        needsRepair.push({
          question: candidateBase,
          evidence: rawEvidence,
          reason: slot
            ? `Question is missing subtypeId. Must be assigned subtype "${slot.primary.id}" or backups "${slot.backups[0].id}", "${slot.backups[1].id}".`
            : 'Question is missing subtypeId. Choose a valid subtype from catalog.',
          issueCode: 'missing_subtype',
          category: 'constraint'
        });
        continue;
      }

      if (!catalogItem) {
        diagnostics.push(`${label}: Unknown subtypeId "${rawSubtypeId}"`);
        needsRepair.push({
          question: candidateBase,
          evidence: rawEvidence,
          reason: slot
            ? `Question has unknown subtypeId "${rawSubtypeId}". Must use assigned subtype "${slot.primary.id}" or backups "${slot.backups[0].id}", "${slot.backups[1].id}".`
            : `Question has unknown subtypeId "${rawSubtypeId}". Choose a valid subtype from catalog.`,
          issueCode: 'unknown_subtype',
          category: 'constraint'
        });
        continue;
      }
    }

    // Soft check: lexical off-topic distractors (never rejects)
    if (isNew) {
      const passageContentWords = new Set(extractContentWords(fullPassageText, MIN_CONTENT_WORD_LEN));
      let offtopicCount = 0;
      for (const opt of options) {
        if (opt.letter !== correctLetter) {
          const optWords = extractContentWords(opt.text, MIN_CONTENT_WORD_LEN);
          if (!optWords.some((w) => passageContentWords.has(w))) {
            offtopicCount++;
          }
        }
      }
      if (offtopicCount >= 2) {
        if (!flags.includes('distractors_offtopic')) flags.push('distractors_offtopic');
        qSoftIssues.push({
          code: 'distractors_offtopic',
          plainText: formatIssueDescription('distractors_offtopic'),
          severity: 'soft',
          action: 'kept_with_flag',
          stage: 'structural_checks'
        });
      }
    }

    // Soft check: duplicate_subtype is evaluated strictly on the final selected set in Stage 7

    // Soft check: negative stem count tracked
    const isNegativeStem =
      /\b(?:except|cannot\s+be\s+inferred|least\s+likely|not\s+true|not\s+supported|incorrect)\b/i.test(stem) ||
      Boolean(catalogItem?.flags.negative);
    const maxNegAllowed = isGmat ? 2 : 1;
    if (isNegativeStem) {
      negativeStemCount++;
      if (negativeStemCount > maxNegAllowed) {
        qSoftIssues.push({
          code: 'negative_stem_excess',
          plainText: `Additional negative-stem question retained for pool ranking (negative_stem_excess)`,
          severity: 'soft',
          action: 'kept_with_flag',
          stage: 'structural_checks'
        });
      }
    }

    // Soft check: length bias (never rejects per Part C.5)
    if (isCorrectOptionLongest(candidateBase)) {
      longestCorrectCount++;
      if (longestCorrectCount > 1) {
        if (!flags.includes('length_bias')) flags.push('length_bias');
        qSoftIssues.push({
          code: 'length_bias',
          plainText: formatIssueDescription('length_bias'),
          severity: 'soft',
          action: 'kept_with_flag',
          stage: 'structural_checks'
        });
      }
    }

    // Vocabulary context words check: warn softly if contextWords empty
    if (questionType === 'Vocabulary in Context' && contextWords.length === 0) {
      qSoftIssues.push({
        code: 'vocab_without_context_words',
        plainText: 'Vocabulary question had no analysis contextWords entry (vocab_without_context_words)',
        severity: 'soft',
        action: 'kept_with_flag',
        stage: 'structural_checks'
      });
    }

    if (!deepSupported && !flags.includes('deep_waived')) {
      flags.push('deep_waived');
    }

    validQuestions.push(candidateBase);
    validEvidences.set(qId, rawEvidence);
    validSoftIssues.set(qId, qSoftIssues);
  }

  // Soft set-level check: direct paraphrase cap (never rejects per Part C.5)
  if (isNew && validQuestions.length > 0) {
    const passageSentences = splitPassageIntoSentences(fullPassageText);
    const copyLikeQs = validQuestions.filter((vq) => isCopyLikeQuestion(vq, passageSentences));
    const maxCopyAllowed = isGmat ? MAX_COPY_LIKE_GMAT : MAX_COPY_LIKE_CAT;
    if (copyLikeQs.length > maxCopyAllowed) {
      if (!flags.includes('direct_paraphrase')) flags.push('direct_paraphrase');
      for (const vq of copyLikeQs) {
        const listForQ = validSoftIssues.get(vq.id) || [];
        if (!listForQ.some((i) => i.code === 'direct_paraphrase')) {
          listForQ.push({
            code: 'direct_paraphrase',
            plainText: formatIssueDescription('direct_paraphrase'),
            severity: 'soft',
            action: 'kept_with_flag',
            stage: 'structural_checks'
          });
          validSoftIssues.set(vq.id, listForQ);
        }
      }
    }
  }

  // Fix letter spread (never mutates evidence/rejection)
  fixLetterSpreadAndLongestOption(validQuestions, isGmat);

  return {
    validQuestions,
    validEvidences,
    validSoftIssues,
    needsRepair,
    perQuestionEvidence,
    diagnostics,
    flags
  };
}

/**
 * Fixes letter spread (no letter correct in > 2 questions) by shuffling options and updating correctLetter.
 */
export function fixLetterSpreadAndLongestOption(questions: RCQuestion[], isGmat: boolean): void {
  const letters: ('A' | 'B' | 'C' | 'D' | 'E')[] = isGmat
    ? ['A', 'B', 'C', 'D', 'E']
    : ['A', 'B', 'C', 'D'];

  const counts: Record<string, number> = {};
  for (const q of questions) {
    counts[q.correctLetter] = (counts[q.correctLetter] || 0) + 1;
  }

  for (const q of questions) {
    if (counts[q.correctLetter] > 2) {
      const underLetter = letters.find((l) => (counts[l] || 0) < 2);
      if (underLetter) {
        const currIdx = letters.indexOf(q.correctLetter);
        const targetIdx = letters.indexOf(underLetter);
        if (currIdx !== -1 && targetIdx !== -1 && q.options[currIdx] && q.options[targetIdx]) {
          const tempText = q.options[currIdx].text;
          const tempExp = q.options[currIdx].explanation;
          const tempFlaw = q.options[currIdx].flawTag;
          const tempTempt = q.options[currIdx].tempting;

          q.options[currIdx].text = q.options[targetIdx].text;
          q.options[currIdx].explanation = q.options[targetIdx].explanation;
          q.options[currIdx].flawTag = q.options[targetIdx].flawTag;
          q.options[currIdx].tempting = q.options[targetIdx].tempting;

          q.options[targetIdx].text = tempText;
          q.options[targetIdx].explanation = tempExp;
          q.options[targetIdx].flawTag = tempFlaw;
          q.options[targetIdx].tempting = tempTempt;

          counts[q.correctLetter]--;
          q.correctLetter = underLetter;
          counts[underLetter] = (counts[underLetter] || 0) + 1;
        }
      }
    }
  }
}

/**
 * Blind reviewer pass using Gemini.
 */
export async function reviewQuestionsWithGemini(
  apiKey: string,
  passage: string,
  inputs: ReviewerQuestionInput[],
  model: string = VERIFIER_MODEL,
  signal?: AbortSignal,
  examType?: ExamType,
  deadlineAt?: number
): Promise<ReviewerQuestionResult[]> {
  const checkedPrompt = buildCheckedReviewerPrompt(passage, inputs, examType);
  if (!checkedPrompt.passageIncludedFull) {
    throw new Error(
      `Reviewer passage word count mismatch (${checkedPrompt.reviewerPassageWordCount} vs ${checkedPrompt.sourcePassageWordCount}).`
    );
  }
  const userPrompt = checkedPrompt.prompt;

  let output: RawGeminiResponse;
  try {
    output = await callGeminiApi(
      apiKey,
      model,
      userPrompt,
      REVIEWER_SYSTEM_INSTRUCTION,
      REVIEWER_JSON_SCHEMA,
      4096,
      0,
      signal,
      false,
      deadlineAt
    );
  } catch (err: any) {
    if (signal?.aborted || /User aborted/i.test(err?.message || '')) {
      throw new Error('User aborted generation');
    }
    if (err?.isDeadlineTimeout) {
      throw err;
    }
    if (err.httpStatus === 400 || err.httpStatus === 401 || err.httpStatus === 403 || err.httpStatus === 429) {
      throw err;
    }
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
      const deadlineErr: any = new Error('Time budget reached before Gemini review retry.');
      deadlineErr.isDeadlineTimeout = true;
      throw deadlineErr;
    }
    output = await callGeminiApi(
      apiKey,
      model,
      userPrompt,
      REVIEWER_SYSTEM_INSTRUCTION,
      REVIEWER_JSON_SCHEMA,
      4096,
      0,
      signal,
      false,
      deadlineAt
    );
  }

  let results: ReviewerQuestionResult[];
  try {
    results = parseReviewerOutput(JSON.stringify(output.parsedData));
  } catch {
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
      const deadlineErr: any = new Error('Time budget reached before Gemini review JSON retry.');
      deadlineErr.isDeadlineTimeout = true;
      throw deadlineErr;
    }
    const retry = await callGeminiApi(
      apiKey,
      model,
      userPrompt + '\n\nIMPORTANT: Return valid JSON matching the schema.',
      REVIEWER_SYSTEM_INSTRUCTION,
      REVIEWER_JSON_SCHEMA,
      4096,
      0,
      signal,
      false,
      deadlineAt
    );
    output = retry;
    results = parseReviewerOutput(JSON.stringify(retry.parsedData));
  }

  const returnList: any = results;
  returnList.usage = output.usageMetadata;
  returnList.promptStats = {
    sourcePassageWordCount: checkedPrompt.sourcePassageWordCount,
    reviewerPassageWordCount: checkedPrompt.reviewerPassageWordCount,
    passageIncludedFull: checkedPrompt.passageIncludedFull,
    optionsShortened: checkedPrompt.optionsShortened
  };
  return returnList;
}

/**
 * Targeted repair call to Gemini rewrites only failed questions using the user's chosen model.
 */
export async function repairQuestionsWithGemini(
  apiKey: string,
  passage: string,
  failedItems: { question: RCQuestion; reason: string }[],
  examType: ExamType,
  model: string = GEMINI_MODEL,
  signal?: AbortSignal,
  plan?: QuestionPlan,
  outFlags?: string[],
  analysis?: any,
  outUsage?: { promptTokens?: number; candidatesTokens?: number; totalTokens?: number },
  deadlineAt?: number,
  difficulty: DifficultyLevel = 'Challenging'
): Promise<{
  validQuestions: RCQuestion[];
  validEvidences: Map<string, string>;
  validSoftIssues: Map<string, DiagnosticsIssue[]>;
  stillFailed: QuestionRepairItem[];
  diagnostics: string[];
}> {
  if (failedItems.length === 0) {
    return {
      validQuestions: [],
      validEvidences: new Map(),
      validSoftIssues: new Map(),
      stillFailed: [],
      diagnostics: []
    };
  }

  const isGmat = examType === 'GMAT';
  const numOpts = isGmat ? 5 : 4;

  const failureDescriptions = failedItems
    .map((item, idx) => {
      const q = item.question;
      return `QUESTION ${idx + 1} [id: ${q.id}, type: ${q.type}, subtype: ${q.subtype || 'none'}, subtypeId: ${q.subtypeId || 'can_be_inferred'}]:
Original Stem: ${q.stem}
Failure Feedback: ${item.reason}`;
    })
    .join('\n\n');

  const repairPrompt = `EXAM: ${examType}
${buildRigorPromptBlock(difficulty)}
OPTIONS PER QUESTION: ${numOpts}, lettered from A

PASSAGE:
${passage}

THE FOLLOWING QUESTIONS FAILED VERIFICATION AND MUST BE REWRITTEN:
${failureDescriptions}

INSTRUCTIONS:
1. Rewrite each failed question completely to fix the reported defect, keeping the exact same 'id' (${failedItems.map((i) => i.question.id).join(', ')}).
2. Maintain the assigned subtypeId if valid.
3. Ensure the stem does not use paragraph numbers, ordinals (e.g. 'second/fourth paragraph'), or ¶; quote the first words of the paragraph verbatim instead (any quoted phrase in the stem must exist verbatim in the passage).
4. Provide parallel, clear options of similar length with STRICTLY ONE defensible correct answer.
5. Provide 'evidence': an EXACT contiguous verbatim quote from the passage (max ${MAX_EVIDENCE_WORDS} words, non-empty) supporting the correct answer.
6. Provide 'tempting' on EVERY option: non-empty (max 15 words) explaining why a careful reader might pick each wrong option, and "" (empty string) for the correct option.
7. Provide explanations and assign a 'flawTag' (extreme, opposite, scope, distortion, comparison, causal, irrelevant) for wrong options.
8. Never mention option letters, other options, 'all of the above', 'none of the above', or 'both' in option texts or explanations.
9. Avoid direct single-sentence paraphrasing; ensure distractors are genuinely tempting traps using passage concepts.

Return JSON matching the schema with key "questions".`;

  const repairSchema = {
    type: 'OBJECT',
    properties: {
      questions: GENERATION_JSON_SCHEMA.properties.questions
    },
    required: ['questions']
  };

  const res = await callGeminiApi(
    apiKey,
    model,
    repairPrompt,
    SYSTEM_INSTRUCTION,
    repairSchema,
    8192,
    0.3,
    signal,
    true,
    deadlineAt
  );

  if (outUsage && res.usageMetadata) {
    outUsage.promptTokens = res.usageMetadata.promptTokens;
    outUsage.candidatesTokens = res.usageMetadata.candidatesTokens;
    outUsage.totalTokens = res.usageMetadata.totalTokens;
  }

  const rawList = res.parsedData?.questions || res.parsedData;
  const normalizedList = Array.isArray(rawList)
    ? rawList.map((rq: any, rIdx: number) => {
      if (rq && typeof rq === 'object') {
        const orig = failedItems.find((fi) => fi.question.id === rq.id) || failedItems[rIdx];
        return {
          ...rq,
          id: rq.id || orig?.question?.id || `q${rIdx + 1}`,
          subtypeId: rq.subtypeId || orig?.question?.subtypeId
        };
      }
      return rq;
    })
    : [];

  const checks = performPhase3Checks(
    normalizedList,
    analysis || {},
    passage.split('\n\n'),
    examType,
    plan,
    true,
    true
  );

  if (outFlags && checks.flags) {
    for (const f of checks.flags) {
      if (!outFlags.includes(f)) outFlags.push(f);
    }
  }

  return {
    validQuestions: checks.validQuestions,
    validEvidences: checks.validEvidences,
    validSoftIssues: checks.validSoftIssues,
    stillFailed: checks.needsRepair,
    diagnostics: checks.diagnostics
  };
}

/**
 * Selects the best targetCount (4 CAT, 5 GMAT) candidates from the pool,
 * prioritizing: reviewed > repaired > unreviewed > rule-based,
 * cognitive operation diversity, multi-paragraph & deep coverage, and lowest soft penalty.
 */
function selectBestCandidates(
  candidates: InternalCandidate[],
  targetCount: number,
  plan?: QuestionPlan,
  difficulty: DifficultyLevel = 'Challenging'
): { selected: InternalCandidate[]; unused: InternalCandidate[] } {
  const statusRank = (s: QuestionAssemblyStatus): number => {
    switch (s) {
      case 'reviewed':
        return 0;
      case 'repaired':
        return 1;
      case 'unreviewed':
        return 2;
      case 'rule-based':
        return 3;
      default:
        return 4;
    }
  };

  const plannedSubtypes = new Set(plan?.slots.map((s) => s.primary.id) || []);

  // Sort by quality tier first, then planned slot match, then soft penalty
  const pool = [...candidates].sort((a, b) => {
    const rankDiff = statusRank(a.status) - statusRank(b.status);
    if (rankDiff !== 0) return rankDiff;
    const penDiff = a.softPenalty - b.softPenalty;
    if (penDiff !== 0) return penDiff;
    const aPlanned = a.question.subtypeId && plannedSubtypes.has(a.question.subtypeId) ? 0 : 1;
    const bPlanned = b.question.subtypeId && plannedSubtypes.has(b.question.subtypeId) ? 0 : 1;
    return aPlanned - bPlanned;
  });

  const selected: InternalCandidate[] = [];
  const usedIndices = new Set<number>();
  const usedSubtypes = new Set<string>();
  const usedOps = new Set<CognitiveOperation>();

  // Greedy diverse selection respecting status tiers first
  for (let round = 0; round < targetCount && selected.length < targetCount; round++) {
    let bestIdx = -1;
    let bestScore = Infinity;

    for (let i = 0; i < pool.length; i++) {
      if (usedIndices.has(i)) continue;
      const cand = pool[i];
      const tierScore = statusRank(cand.status) * 100;
      const subId = cand.question.subtypeId || cand.question.type;
      const dupSubPenalty = usedSubtypes.has(subId) ? 30 : 0;
      const op = getQuestionOperation(cand.question);
      const dupOpPenalty = usedOps.has(op) ? 8 : 0;
      const locatePenalty =
        op === 'locate' && [...selected].filter((s) => getQuestionOperation(s.question) === 'locate').length >= 1
          ? 20
          : 0;
      const deepBonus =
        cand.question.subtypeId &&
          DEEP_SUBTYPES.has(cand.question.subtypeId) &&
          !selected.some((s) => s.question.subtypeId && DEEP_SUBTYPES.has(s.question.subtypeId))
          ? -5
          : 0;
      const multiBonus =
        (cand.question.paragraphsNeeded?.length || 0) >= 2 &&
          !selected.some((s) => (s.question.paragraphsNeeded?.length || 0) >= 2)
          ? -5
          : 0;
      const weakDistractorPenalty =
        difficulty === 'Brutal' && cand.issues.some((iss) => iss.code === 'weak_distractors')
          ? 12
          : 0;

      const score = tierScore + cand.softPenalty + dupSubPenalty + dupOpPenalty + locatePenalty + deepBonus + multiBonus + weakDistractorPenalty;
      if (score < bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }

    if (bestIdx === -1) break;
    usedIndices.add(bestIdx);
    const chosen = pool[bestIdx];
    selected.push(chosen);
    usedSubtypes.add(chosen.question.subtypeId || chosen.question.type);
    usedOps.add(getQuestionOperation(chosen.question));
  }

  const unused = pool.filter((_, idx) => !usedIndices.has(idx));
  return { selected, unused };
}

interface InternalCandidate {
  question: RCQuestion;
  evidence: string;
  originalId: string;
  status: QuestionAssemblyStatus;
  passedOn?: 'initial' | 'repair_1' | 'repair_2' | 'regeneration' | 'unreviewed' | 'rule-based' | 'none';
  issues: DiagnosticsIssue[];
  softPenalty: number;
  reviewerChosenLetter?: string;
  reviewerQuote?: string;
  failReason?: string;
  failCode?: string;
}

export interface GenerateRcOptions {
  paragraphs: string[];
  title?: string;
  topic?: string;
  examType: ExamType;
  difficulty?: DifficultyLevel;
  focusMode?: string;
  engine: 'gemini' | 'algorithm';
  geminiKey?: string;
  groqKey?: string;
  useGroq?: boolean;
  doubleCheck?: boolean;
  geminiModel?: string;
  groqModel?: string;
  onStage?: (stage: 'reading' | 'writing' | 'checking' | 'saving') => void;
  signal?: AbortSignal;
  pipelineBudgetMs?: number;
}

/**
 * Generates RC questions via Gemini over-generation + Groq blind review + multi-round repair
 * + targeted regeneration + graceful hybrid/rule-based assembly.
 * Always returns 4 questions for CAT (5 for GMAT) for valid passages.
 */
export async function generateRcQuestions(
  options: GenerateRcOptions
): Promise<GenerationResult> {
  const pipelineStart = Date.now();
  const {
    paragraphs,
    examType,
    difficulty = 'Challenging',
    focusMode = 'Balanced Exam Mix',
    engine,
    geminiKey,
    groqKey,
    useGroq = false,
    doubleCheck = true,
    geminiModel = GEMINI_MODEL,
    groqModel,
    onStage,
    signal,
    pipelineBudgetMs
  } = options;

  const targetCount = examType === 'GMAT' ? FINAL_COUNT_GMAT : FINAL_COUNT_CAT;
  const candidateCount = examType === 'GMAT' ? CANDIDATE_COUNT_GMAT : CANDIDATE_COUNT_CAT;
  const passageText = paragraphs.join('\n\n');
  const sourcePassageWordCount = countWords(passageText);
  const budgetMs = Math.max(1, pipelineBudgetMs ?? TOTAL_PIPELINE_TIMEOUT_MS);
  const deadlineAt = pipelineStart + budgetMs;
  const getRemainingMs = () => deadlineAt - Date.now();
  const focusNotAppliedReason =
    examType === 'GMAT' && focusMode !== 'Balanced Exam Mix'
      ? ' (focus not applied to GMAT; focus quotas apply to CAT sets only)'
      : '';

  const buildRigorFocusNote = (mode: 'ai_reviewed' | 'ai_unreviewed' | 'hybrid' | 'rule_based'): string => {
    if (mode === 'rule_based') {
      return `Rigor: ${difficulty} · Focus: ${focusMode} · Note: rigor and focus do not apply to rule-based questions.`;
    }
    if (mode === 'hybrid') {
      return `Rigor: ${difficulty} · Focus: ${focusMode}${focusNotAppliedReason} · applied to AI questions only (rigor and focus do not apply to rule-based fallback questions).`;
    }
    return `Rigor: ${difficulty} · Focus: ${focusMode}${focusNotAppliedReason} · applied to AI questions only.`;
  };

  if (signal?.aborted) {
    throw new Error('User aborted generation');
  }

  if (engine === 'algorithm' || !geminiKey?.trim()) {
    const algoQuestions = buildExamQuestions(options as BuildQuestionsOptions).slice(0, targetCount);
    const totalMs = Math.max(1, Date.now() - pipelineStart);
    const algoReason = !geminiKey?.trim() && engine === 'gemini' ? 'No Gemini API key configured.' : undefined;
    const rigorFocusNote = buildRigorFocusNote('rule_based');
    const summary =
      engine === 'algorithm'
        ? `Rule-based engine generated ${algoQuestions.length} questions directly. ${rigorFocusNote}`
        : `No Gemini API key was provided, so ${algoQuestions.length} rule-based questions were used. ${rigorFocusNote}`;

    const questionDetails: DiagnosticsQuestionEntry[] = algoQuestions.map((q, idx) => ({
      id: q.id,
      finalNumber: idx + 1,
      subtypeId: q.subtypeId,
      questionType: q.type,
      status: 'rule-based',
      passedOn: 'rule-based',
      issues: [],
      intendedLetter: q.correctLetter,
      optionTexts: q.options.map((o) => ({ letter: o.letter, text: o.text }))
    }));

    return {
      questions: algoQuestions,
      source: engine === 'gemini' ? 'fallback' : 'algorithm',
      ...(algoReason ? { reason: algoReason } : {}),
      diagnostics: {
        timestamp: new Date().toISOString(),
        modelUsed: geminiModel,
        reviewerUsed: 'none',
        groqUnavailable: false,
        questionsReturned: algoQuestions.length,
        questionsChecked: 0,
        questionsPassed: 0,
        sourcePassageWordCount,
        selectedCount: algoQuestions.length,
        repairedCount: 0,
        unreviewedCount: 0,
        ruleBasedCount: algoQuestions.length,
        droppedCount: 0,
        assemblyMode: 'rule_based',
        rigorLevel: difficulty,
        focusMode,
        rigorFocusNote,
        totalDurationMs: totalMs,
        summary,
        rejectionReasons: [],
        flags: [],
        qualityFlags: [],
        callUsages: [],
        whereItWentWrong: [],
        questionDetails,
        reviewerProof: {
          reviewerUsed: 'none',
          passageSeenByReviewer: false,
          reviewerPassageWordCount: 0,
          sourcePassageWordCount,
          questionsReviewed: 0
        },
        timeline: [
          {
            step: 'passage_check',
            label: 'Passage Check',
            status: 'done',
            durationMs: totalMs,
            note: `${sourcePassageWordCount} words across ${paragraphs.length} paragraphs`
          },
          {
            step: 'gemini_generation',
            label: 'Gemini Generation',
            status: 'skipped',
            durationMs: 0,
            note: engine === 'algorithm' ? 'Rule-based engine selected' : 'Missing Gemini API key'
          },
          {
            step: 'save',
            label: 'Assembly & Save',
            status: 'done',
            durationMs: 0,
            note: `${algoQuestions.length} rule-based questions assembled`
          }
        ]
      },
      verification_info: {
        reviewer: 'none',
        questionsChecked: 0,
        questionsKept: algoQuestions.length
      }
    };
  }

  const cleanGeminiKey = geminiKey.trim();
  const cleanGroqKey = groqKey?.trim();
  const effectiveGroqModel = resolveEffectiveGroqModel(groqModel, getSessionLiveModels());

  const timeline: DiagnosticsStageEntry[] = [];
  const callUsages: DiagnosticsCallTokenUsage[] = [];
  const whereItWentWrong: DiagnosticsFailureEvent[] = [];

  const diagnostics: GenerationDiagnostics = {
    timestamp: new Date().toISOString(),
    modelUsed: geminiModel,
    rejectionReasons: [],
    reviewerUsed: 'none',
    groqUnavailable: false,
    sourcePassageWordCount,
    flags: [],
    qualityFlags: []
  };

  let apiCallCount = 0;
  let groqTokenTotal = { promptTokens: 0, candidatesTokens: 0, totalTokens: 0, hasData: false };
  let timeBudgetReached = false;
  let timeBudgetEntryAdded = false;
  const recordTimeBudgetReached = (note?: string) => {
    timeBudgetReached = true;
    if (!timeBudgetEntryAdded) {
      timeBudgetEntryAdded = true;
      timeline.push({
        step: 'final_selection',
        label: 'Time budget reached',
        status: 'skipped',
        durationMs: 0,
        timedOut: true,
        note: note || 'Time budget reached; assembling from available questions'
      });
    }
  };
  const isBudgetError = (err: any): boolean => {
    if (signal?.aborted || /User aborted/i.test(err?.message || '')) return false;
    return Boolean(err?.isDeadlineTimeout) || getRemainingMs() <= 0;
  };

  // Helper to run blind review on a batch of questions (Groq -> Gemini fallback -> none)
  let activeReviewer: 'groq' | 'gemini' | 'none' = doubleCheck ? 'groq' : 'none';
  let groqUnavailable = false;
  let geminiReviewerUnavailable = false;
  const reviewerProof: DiagnosticsReviewerProof = {
    reviewerUsed: 'none',
    passageSeenByReviewer: false,
    reviewerPassageWordCount: 0,
    sourcePassageWordCount,
    questionsReviewed: 0,
    initialQuestionsReviewed: 0,
    reReviewQuestionsReviewed: 0,
    optionsShortened: false
  };

  const runReviewBatch = async (
    questionsToReview: RCQuestion[],
    stageStep: 'groq_review' | 'gemini_review' | 'repair_round_1' | 'repair_round_2' | 'regeneration',
    callLabel: string
  ): Promise<{ results: ReviewerQuestionResult[]; used: 'groq' | 'gemini' | 'none'; timedOutBudget?: boolean }> => {
    if (!doubleCheck || questionsToReview.length === 0) {
      return { results: [], used: 'none' };
    }
    if (signal?.aborted) {
      throw new Error('User aborted generation');
    }
    if (timeBudgetReached || getRemainingMs() <= 0) {
      recordTimeBudgetReached();
      return { results: [], used: 'none', timedOutBudget: true };
    }

    const inputs = buildReviewerInput(questionsToReview);
    const checkedCheck = buildCheckedReviewerPrompt(passageText, inputs, examType);
    reviewerProof.sourcePassageWordCount = checkedCheck.sourcePassageWordCount;
    reviewerProof.reviewerPassageWordCount = checkedCheck.reviewerPassageWordCount;
    if (checkedCheck.optionsShortened) reviewerProof.optionsShortened = true;

    const canUseGroq =
      Boolean(cleanGroqKey) &&
      Boolean(useGroq) &&
      !isGroqSessionFailed() &&
      isUsableGroqChatModel(effectiveGroqModel) &&
      !groqUnavailable;

    const groqPromptTooLong =
      canUseGroq &&
      (checkedCheck.prompt.length > REVIEWER_MAX_PROMPT_CHARS || !checkedCheck.passageIncludedFull);

    if (groqPromptTooLong) {
      groqUnavailable = true;
      diagnostics.groqUnavailable = true;
      const longMsg = `Passage is too long for one Groq review request (${checkedCheck.prompt.length} chars exceeds ${REVIEWER_MAX_PROMPT_CHARS} limit); reviewed with Gemini instead.`;
      diagnostics.groqFailureMessage = longMsg;
      diagnostics.groqFailureClass = 'passage_too_long';
      if (stageStep === 'groq_review') {
        timeline.push({
          step: 'groq_review',
          label: 'Groq Blind Review',
          status: 'skipped',
          durationMs: 0,
          note: longMsg
        });
      }
      whereItWentWrong.push({
        stage: 'groq_review',
        code: 'groq_unavailable',
        reason: longMsg,
        outcome: 'Skipped Groq and reviewed with Gemini instead'
      });
    } else if (canUseGroq) {
      const tStart = Date.now();
      diagnostics.groqModelUsed = diagnostics.groqModelUsed || effectiveGroqModel;
      try {
        apiCallCount++;
        const groqRes = await reviewQuestionsWithGroq({
          apiKey: cleanGroqKey!,
          passage: passageText,
          inputs,
          model: groqModel,
          signal,
          examType,
          isAutoMode: !groqModel || groqModel.trim().toLowerCase() === 'auto',
          deadlineAt
        });
        const dur = Date.now() - tStart;
        const usedModel = (groqRes as any).modelUsed || effectiveGroqModel;
        diagnostics.groqModelUsed = usedModel;
        diagnostics.groqModelsTried = (groqRes as any).modelsTried || [usedModel];
        const stats = (groqRes as any).promptStats;
        if (stats) {
          reviewerProof.passageSeenByReviewer = Boolean(stats.passageIncludedFull);
          reviewerProof.reviewerPassageWordCount = stats.reviewerPassageWordCount;
          if (stats.optionsShortened) reviewerProof.optionsShortened = true;
        } else {
          reviewerProof.passageSeenByReviewer = checkedCheck.passageIncludedFull;
        }
        reviewerProof.reviewerUsed = 'groq';
        reviewerProof.questionsReviewed += groqRes.length;
        if (stageStep === 'repair_round_1' || stageStep === 'repair_round_2' || stageStep === 'regeneration') {
          reviewerProof.reReviewQuestionsReviewed = (reviewerProof.reReviewQuestionsReviewed ?? 0) + groqRes.length;
        } else {
          reviewerProof.initialQuestionsReviewed = (reviewerProof.initialQuestionsReviewed ?? 0) + groqRes.length;
        }

        const gUsage = (groqRes as any).usage;
        if (gUsage) {
          groqTokenTotal.hasData = true;
          groqTokenTotal.promptTokens += gUsage.promptTokens || 0;
          groqTokenTotal.candidatesTokens += gUsage.candidatesTokens || 0;
          groqTokenTotal.totalTokens += gUsage.totalTokens || 0;
          callUsages.push({
            callName: `${callLabel} (Groq)`,
            provider: 'groq',
            model: usedModel,
            promptTokens: gUsage.promptTokens,
            candidatesTokens: gUsage.candidatesTokens,
            totalTokens: gUsage.totalTokens,
            durationMs: dur
          });
        } else {
          callUsages.push({
            callName: `${callLabel} (Groq)`,
            provider: 'groq',
            model: usedModel,
            durationMs: dur
          });
        }

        if (stageStep === 'groq_review') {
          timeline.push({
            step: 'groq_review',
            label: 'Groq Blind Review',
            status: 'done',
            durationMs: dur,
            note: `Reviewed ${questionsToReview.length} candidate(s) with ${usedModel}`
          });
        }

        return { results: groqRes, used: 'groq' };
      } catch (groqErr: any) {
        if (signal?.aborted || /User aborted/i.test(groqErr?.message || '')) {
          throw new Error('User aborted generation');
        }
        if (isBudgetError(groqErr)) {
          recordTimeBudgetReached('Time budget reached during Groq review');
          return { results: [], used: 'none', timedOutBudget: true };
        }
        const dur = Date.now() - tStart;
        groqUnavailable = true;
        setGroqSessionFailed(true);
        diagnostics.groqUnavailable = true;
        diagnostics.groqModelsTried = groqErr?.modelsTried || [effectiveGroqModel];
        diagnostics.groqModelUsed = groqErr?.groqModel || effectiveGroqModel;
        const formatted = formatGroqErrorMessage(
          groqErr,
          scrubSecret(groqErr?.message || '', [cleanGeminiKey, cleanGroqKey || ''])
        );
        const isFreeTierLimit =
          Boolean(groqErr?.isFreeTierLimit) ||
          groqErr?.httpStatus === 413 ||
          Boolean(groqErr?.isDailyCap429);
        const finalGroqMsg = isFreeTierLimit
          ? groqErr?.friendlyGroqMessage || "Groq's free-tier limit was reached"
          : formatted.message;
        const finalGroqClass = isFreeTierLimit
          ? groqErr?.httpStatus === 413
            ? 'request_too_large_413'
            : 'daily_limit_429'
          : formatted.failureClass;

        diagnostics.groqFailureMessage = finalGroqMsg;
        diagnostics.groqFailureClass = finalGroqClass;

        if (stageStep === 'groq_review') {
          timeline.push({
            step: 'groq_review',
            label: 'Groq Blind Review',
            status: 'failed',
            durationMs: dur,
            httpStatus: groqErr?.httpStatus,
            timedOut: /timed out/i.test(groqErr?.message || ''),
            note: finalGroqMsg
          });
        }
        whereItWentWrong.push({
          stage: 'groq_review',
          code: 'groq_unavailable',
          reason: finalGroqMsg,
          outcome: 'Switched to Gemini blind reviewer'
        });
      }
    } else if (stageStep === 'groq_review') {
      const skipReason = !cleanGroqKey
        ? 'No Groq key configured'
        : !useGroq
          ? 'Groq reviewer disabled in settings'
          : 'Groq marked unavailable for this session';
      if (isGroqSessionFailed() && cleanGroqKey && useGroq) {
        groqUnavailable = true;
        diagnostics.groqUnavailable = true;
      }
      timeline.push({
        step: 'groq_review',
        label: 'Groq Blind Review',
        status: 'skipped',
        durationMs: 0,
        note: skipReason
      });
    }

    // Fallback to Gemini reviewer using user's selected geminiModel (or VERIFIER_MODEL if unset)
    if (!geminiReviewerUnavailable && !timeBudgetReached && getRemainingMs() > 0) {
      const revModel = geminiModel || VERIFIER_MODEL;
      const tStart = Date.now();
      try {
        apiCallCount++;
        const gemRes = await reviewQuestionsWithGemini(
          cleanGeminiKey,
          passageText,
          inputs,
          revModel,
          signal,
          examType,
          deadlineAt
        );
        const dur = Date.now() - tStart;
        const stats = (gemRes as any).promptStats;
        reviewerProof.passageSeenByReviewer = stats ? Boolean(stats.passageIncludedFull) : checkedCheck.passageIncludedFull;
        reviewerProof.reviewerPassageWordCount = stats ? stats.reviewerPassageWordCount : checkedCheck.reviewerPassageWordCount;
        reviewerProof.reviewerUsed = 'gemini';
        reviewerProof.questionsReviewed += gemRes.length;
        if (stageStep === 'repair_round_1' || stageStep === 'repair_round_2' || stageStep === 'regeneration') {
          reviewerProof.reReviewQuestionsReviewed = (reviewerProof.reReviewQuestionsReviewed ?? 0) + gemRes.length;
        } else {
          reviewerProof.initialQuestionsReviewed = (reviewerProof.initialQuestionsReviewed ?? 0) + gemRes.length;
        }

        const mUsage = (gemRes as any).usage;
        callUsages.push({
          callName: `${callLabel} (Gemini Fallback Review)`,
          provider: 'gemini',
          model: revModel,
          promptTokens: mUsage?.promptTokens,
          candidatesTokens: mUsage?.candidatesTokens,
          totalTokens: mUsage?.totalTokens,
          durationMs: dur
        });

        if (stageStep === 'groq_review' || stageStep === 'gemini_review') {
          timeline.push({
            step: 'gemini_review',
            label: 'Gemini Fallback Review',
            status: 'done',
            durationMs: dur,
            httpStatus: 200,
            note: `Reviewed ${questionsToReview.length} candidate(s) with ${revModel}`
          });
        }
        return { results: gemRes, used: 'gemini' };
      } catch (gemErr: any) {
        if (signal?.aborted || /User aborted/i.test(gemErr?.message || '')) {
          throw new Error('User aborted generation');
        }
        if (isBudgetError(gemErr)) {
          recordTimeBudgetReached('Time budget reached during Gemini review');
          return { results: [], used: 'none', timedOutBudget: true };
        }
        const dur = Date.now() - tStart;
        geminiReviewerUnavailable = true;
        const safeErr = scrubSecret(gemErr?.message || 'Gemini review failed', [cleanGeminiKey, cleanGroqKey || '']);
        if (stageStep === 'groq_review' || stageStep === 'gemini_review') {
          timeline.push({
            step: 'gemini_review',
            label: 'Gemini Fallback Review',
            status: 'failed',
            durationMs: dur,
            httpStatus: gemErr?.httpStatus,
            note: safeErr
          });
        }
        whereItWentWrong.push({
          stage: 'gemini_review',
          code: 'reviewer_unavailable',
          reason: safeErr,
          outcome: 'Kept structurally valid AI questions marked unreviewed'
        });
      }
    }

    if (timeBudgetReached || getRemainingMs() <= 0) {
      recordTimeBudgetReached('Time budget reached before completing review');
      return { results: [], used: 'none', timedOutBudget: true };
    }
    activeReviewer = 'none';
    return { results: [], used: 'none' };
  };

  // Stage 1: Passage check
  const pCheckStart = Date.now();
  onStage?.('reading');
  timeline.push({
    step: 'passage_check',
    label: 'Passage Check',
    status: 'done',
    durationMs: Math.max(1, Date.now() - pCheckStart),
    note: `${sourcePassageWordCount} words across ${paragraphs.length} paragraphs`
  });

  // Stage 2: Gemini Generation (Over-generation: 6 CAT / 7 GMAT)
  onStage?.('writing');
  const plan = planQuestions(examType, difficulty, cryptoRng, focusMode);
  const userPrompt = buildUserPrompt({
    examType,
    difficulty,
    focusMode,
    passage: passageText,
    plan
  });

  let genResponse: RawGeminiResponse | null = null;
  let geminiGenFailedMsg: string | null = null;
  let geminiRetries = 0;
  let genRetryNote: string | undefined;
  let genTimedOut = false;
  let genHttpStatus: number | undefined;
  let genFinishReason: string | undefined;
  const genStart = Date.now();

  if (getRemainingMs() <= 0) {
    recordTimeBudgetReached('Time budget reached before initial generation');
  } else {
    try {
      const execGen = await executeGeminiWithSingleTempRetry(
        () =>
          callGeminiApi(
            cleanGeminiKey,
            geminiModel,
            userPrompt,
            SYSTEM_INSTRUCTION,
            GENERATION_JSON_SCHEMA,
            8192,
            0.4,
            signal,
            true,
            deadlineAt
          ),
        () => {
          apiCallCount++;
        },
        signal,
        deadlineAt
      );
      genResponse = execGen.result;
      geminiRetries = execGen.tempRetries;
      genRetryNote = execGen.retryReason;
    } catch (firstErr: any) {
      if (signal?.aborted || /User aborted/i.test(firstErr?.message || '')) {
        throw new Error('User aborted generation');
      }
      geminiRetries = firstErr?.tempRetriesAttempted || 0;
      genRetryNote = firstErr?.retryReason;
      genHttpStatus = firstErr?.httpStatus;
      genFinishReason = firstErr?.finishReason;
      genTimedOut = /timed out/i.test(firstErr?.message || '') || firstErr?.name === 'AbortError';

      if (isBudgetError(firstErr)) {
        recordTimeBudgetReached('Time budget reached during initial generation');
        geminiGenFailedMsg = 'Time budget reached before Gemini generation completed.';
      } else if (NON_RETRYABLE_STATUSES.has(firstErr?.httpStatus) || isTemporaryGeminiError(firstErr)) {
        // Non-retryable (400/401/403) OR temporary error already retried once (or skipped due to budget)
        geminiGenFailedMsg = scrubSecret(firstErr.message || 'Gemini API error', [cleanGeminiKey, cleanGroqKey || '']);
      } else if (firstErr.finishReason === 'MAX_TOKENS' && getRemainingMs() > 0) {
        geminiRetries += 1;
        genRetryNote = 'retried after MAX_TOKENS';
        try {
          apiCallCount++;
          genResponse = await callGeminiApi(
            cleanGeminiKey,
            geminiModel,
            userPrompt,
            SYSTEM_INSTRUCTION,
            GENERATION_JSON_SCHEMA,
            12000,
            0.4,
            signal,
            true,
            deadlineAt
          );
        } catch (retryErr: any) {
          if (signal?.aborted || /User aborted/i.test(retryErr?.message || '')) {
            throw new Error('User aborted generation');
          }
          if (isBudgetError(retryErr)) {
            recordTimeBudgetReached('Time budget reached during Gemini MAX_TOKENS retry');
          }
          geminiGenFailedMsg = scrubSecret(retryErr.message || 'Gemini MAX_TOKENS retry failed', [cleanGeminiKey, cleanGroqKey || '']);
          genHttpStatus = retryErr?.httpStatus || genHttpStatus;
          genFinishReason = retryErr?.finishReason || genFinishReason;
        }
      } else if (firstErr?.httpStatus === 200 && getRemainingMs() > 0) {
        // Malformed JSON or empty response retry once if budget permits
        geminiRetries += 1;
        genRetryNote = 'retried after incomplete response';
        try {
          apiCallCount++;
          genResponse = await callGeminiApi(
            cleanGeminiKey,
            geminiModel,
            userPrompt,
            SYSTEM_INSTRUCTION,
            GENERATION_JSON_SCHEMA,
            8192,
            0.4,
            signal,
            true,
            deadlineAt
          );
        } catch (retryErr: any) {
          if (signal?.aborted || /User aborted/i.test(retryErr?.message || '')) {
            throw new Error('User aborted generation');
          }
          if (isBudgetError(retryErr)) {
            recordTimeBudgetReached('Time budget reached during Gemini retry');
          }
          geminiGenFailedMsg = scrubSecret(retryErr.message || 'Gemini generation failed', [cleanGeminiKey, cleanGroqKey || '']);
          genHttpStatus = retryErr?.httpStatus || genHttpStatus;
          genFinishReason = retryErr?.finishReason || genFinishReason;
          genTimedOut = genTimedOut || /timed out/i.test(retryErr?.message || '') || retryErr?.name === 'AbortError';
        }
      } else {
        geminiGenFailedMsg = scrubSecret(firstErr.message || 'Gemini generation failed', [cleanGeminiKey, cleanGroqKey || '']);
      }
    }
  }

  const genDuration = Date.now() - genStart;

  if (!genResponse) {
    // Gemini unavailable or time budget exhausted on initial call -> graceful fallback to rule-based
    timeline.push({
      step: 'gemini_generation',
      label: 'Gemini Generation',
      status: timeBudgetReached ? 'skipped' : 'failed',
      durationMs: genDuration,
      httpStatus: genHttpStatus,
      finishReason: genFinishReason,
      retries: geminiRetries,
      timedOut: genTimedOut || timeBudgetReached,
      note: geminiGenFailedMsg || (timeBudgetReached ? 'Time budget reached before generation finished' : 'Gemini request failed')
    });
    whereItWentWrong.push({
      stage: 'gemini_generation',
      code: timeBudgetReached ? 'time_budget_reached' : 'gemini_unavailable',
      reason: geminiGenFailedMsg || (timeBudgetReached ? 'Time budget reached before generation finished' : 'Gemini request failed'),
      outcome: 'Used rule-based question engine instead'
    });

    const algoQuestions = buildExamQuestions(options as BuildQuestionsOptions).slice(0, targetCount);
    const totalMs = Math.max(1, Date.now() - pipelineStart);
    timeline.push({
      step: 'save',
      label: 'Rule-Based Fallback Assembly',
      status: 'done',
      durationMs: 1,
      note: `${algoQuestions.length} rule-based questions assembled`
    });

    diagnostics.httpStatus = genHttpStatus;
    diagnostics.finishReason = genFinishReason;
    diagnostics.errorMessage = geminiGenFailedMsg || (timeBudgetReached ? 'Time budget reached' : 'Gemini request failed');
    diagnostics.apiCallCount = apiCallCount;
    diagnostics.questionsReturned = 0;
    diagnostics.questionsChecked = 0;
    diagnostics.questionsPassed = 0;
    diagnostics.selectedCount = algoQuestions.length;
    diagnostics.ruleBasedCount = algoQuestions.length;
    diagnostics.repairedCount = 0;
    diagnostics.unreviewedCount = 0;
    diagnostics.droppedCount = 0;
    const rigorFocusNote = buildRigorFocusNote('rule_based');
    diagnostics.assemblyMode = 'rule_based';
    diagnostics.rigorLevel = difficulty;
    diagnostics.focusMode = focusMode;
    diagnostics.rigorFocusNote = rigorFocusNote;
    diagnostics.totalDurationMs = totalMs;
    diagnostics.timeline = timeline;
    diagnostics.callUsages = callUsages;
    diagnostics.whereItWentWrong = whereItWentWrong;
    diagnostics.reviewerProof = reviewerProof;
    diagnostics.summary = timeBudgetReached
      ? `Time budget reached before AI questions were ready, so ${algoQuestions.length} rule-based questions were used. ${rigorFocusNote}`
      : `Gemini could not be reached (${geminiGenFailedMsg || 'request error'}), so ${algoQuestions.length} rule-based questions were used. ${rigorFocusNote}`;
    diagnostics.questionDetails = algoQuestions.map((q, idx) => ({
      id: q.id,
      finalNumber: idx + 1,
      subtypeId: q.subtypeId,
      questionType: q.type,
      status: 'rule-based',
      passedOn: 'rule-based',
      issues: [],
      intendedLetter: q.correctLetter,
      optionTexts: q.options.map((o) => ({ letter: o.letter, text: o.text }))
    }));

    return {
      questions: algoQuestions,
      source: 'fallback',
      reason: geminiGenFailedMsg || 'Gemini request failed',
      diagnostics,
      verification_info: {
        reviewer: 'none',
        questionsChecked: 0,
        questionsKept: algoQuestions.length,
        groqUnavailable: diagnostics.groqUnavailable,
        groqModelUsed: diagnostics.groqModelUsed,
        groqModelsTried: diagnostics.groqModelsTried,
        groqFailureMessage: diagnostics.groqFailureMessage,
        groqFailureClass: diagnostics.groqFailureClass
      }
    };
  }

  // Gemini succeeded
  const totalGenRetries = geminiRetries + (genResponse.retriedWithoutThinking ? 1 : 0);
  diagnostics.httpStatus = genResponse.httpStatus;
  diagnostics.finishReason = genResponse.finishReason;
  diagnostics.tokenUsage = genResponse.usageMetadata;
  diagnostics.thinkingBudgetUsed = genResponse.thinkingBudgetUsed ?? null;

  callUsages.push({
    callName: `Initial Generation (${candidateCount} candidates)`,
    provider: 'gemini',
    model: geminiModel,
    promptTokens: genResponse.usageMetadata?.promptTokens,
    candidatesTokens: genResponse.usageMetadata?.candidatesTokens,
    totalTokens: genResponse.usageMetadata?.totalTokens,
    durationMs: genDuration
  });

  timeline.push({
    step: 'gemini_generation',
    label: 'Gemini Generation',
    status: totalGenRetries > 0 ? 'retried' : 'done',
    durationMs: genDuration,
    httpStatus: genResponse.httpStatus,
    finishReason: genResponse.finishReason,
    retries: totalGenRetries,
    note: `Generated candidate set (${genRetryNote || (genResponse.retriedWithoutThinking ? 'retried without thinkingConfig' : 'OK')})`
  });

  const parsedData = genResponse.parsedData;
  const rawQuestions = Array.isArray(parsedData)
    ? parsedData
    : Array.isArray(parsedData?.questions)
      ? parsedData.questions
      : [];
  const analysis = parsedData?.analysis || {};
  diagnostics.questionsReturned = rawQuestions.length;

  // Stage 3: Structural & Evidence Grounding Checks
  const p3Start = Date.now();
  const p3Result = performPhase3Checks(rawQuestions, analysis, paragraphs, examType, plan, true, false);
  diagnostics.perQuestionEvidence = p3Result.perQuestionEvidence;
  diagnostics.rejectionReasons = [...p3Result.diagnostics];
  const initialStructFailed = Math.max(
    p3Result.needsRepair.length,
    rawQuestions.length - p3Result.validQuestions.length
  );
  diagnostics.structuralFailureCount = initialStructFailed;
  diagnostics.structuralFailureStages = { initial: initialStructFailed };
  if (p3Result.flags && p3Result.flags.length > 0) {
    diagnostics.flags = [...(diagnostics.flags || []), ...p3Result.flags];
  }

  const reviewedPool: InternalCandidate[] = [];
  const unreviewedPool: InternalCandidate[] = [];
  const droppedPool: InternalCandidate[] = [];
  let repairQueue: InternalCandidate[] = p3Result.needsRepair.map((item) => {
    const issue: DiagnosticsIssue = {
      code: item.issueCode,
      plainText: formatIssueDescription(item.issueCode),
      ...(item.postSubmitDetail ? { postSubmitDetail: item.postSubmitDetail } : {}),
      severity: 'hard',
      action: 'sent_to_repair',
      stage: 'structural_checks'
    };
    whereItWentWrong.push({
      stage: 'structural_checks',
      questionId: item.question.id,
      code: item.issueCode,
      reason: item.reason,
      outcome: 'Sent to repair round 1'
    });
    return {
      question: item.question,
      evidence: item.evidence || '',
      originalId: item.question.id,
      status: 'dropped',
      issues: [issue],
      softPenalty: 0,
      failReason: item.reason,
      failCode: item.issueCode
    };
  });

  timeline.push({
    step: 'structural_checks',
    label: 'Structural & Grounding Checks',
    status: 'done',
    durationMs: Math.max(1, Date.now() - p3Start),
    note: `${p3Result.validQuestions.length} passed, ${repairQueue.length} queued for repair`
  });

  // Track structurally valid initial candidates
  const initialValidCandidates: InternalCandidate[] = p3Result.validQuestions.map((q) => {
    const softList = p3Result.validSoftIssues.get(q.id) || [];
    return {
      question: q,
      evidence: p3Result.validEvidences.get(q.id) || '',
      originalId: q.id,
      status: 'unreviewed',
      passedOn: 'unreviewed',
      issues: [...softList],
      softPenalty: softList.length * 2
    };
  });

  // Stage 4: Initial Blind Review
  onStage?.('checking');
  let initialReviewerUsed: 'groq' | 'gemini' | 'none' = 'none';
  if (doubleCheck && initialValidCandidates.length > 0 && !timeBudgetReached && getRemainingMs() > 0) {
    const batchRes = await runReviewBatch(
      initialValidCandidates.map((c) => c.question),
      'groq_review',
      'Initial Review'
    );
    initialReviewerUsed = batchRes.used;

    if (batchRes.used !== 'none') {
      for (const cand of initialValidCandidates) {
        const rev = batchRes.results.find((r) => r.id === cand.question.id);
        if (!rev) {
          cand.failCode = 'reviewer_missing';
          cand.failReason = 'Reviewer omitted assessment for this question.';
          cand.issues.push({
            code: 'reviewer_missing',
            plainText: 'Reviewer omitted this question from output (reviewer_missing)',
            severity: 'hard',
            action: 'sent_to_repair',
            stage: `${batchRes.used}_review`
          });
          whereItWentWrong.push({
            stage: `${batchRes.used}_review`,
            questionId: cand.originalId,
            code: 'reviewer_missing',
            reason: cand.failReason,
            outcome: 'Sent to repair round 1'
          });
          repairQueue.push(cand);
          continue;
        }

        cand.reviewerChosenLetter = rev.chosenLetter;
        cand.reviewerQuote = rev.supportingSentence;

        const judge = judgeQuestion(cand.question, rev);
        const revQuoteText = rev.supportingSentence?.trim() || '';
        const revQuoteGrounded = revQuoteText.length >= 5 && isSubstringLoose(revQuoteText, passageText);

        // Soft check: obviouslyWrongLetters is ALWAYS soft (never rejects)
        if (rev.obviouslyWrongLetters && rev.obviouslyWrongLetters.length > MAX_OBVIOUS_WRONG) {
          if (!diagnostics.flags!.includes('weak_distractors')) {
            diagnostics.flags!.push('weak_distractors');
          }
          cand.softPenalty += 1;
          cand.issues.push({
            code: 'weak_distractors',
            plainText: formatIssueDescription('weak_distractors'),
            severity: 'soft',
            action: 'kept_with_flag',
            stage: `${batchRes.used}_review`
          });
          diagnostics.rejectionReasons?.push(
            `Q (${cand.originalId}): Reviewer flagged distractors (${rev.obviouslyWrongLetters.join(', ')}) [kept as soft flag]`
          );
        }

        if (judge.passed && revQuoteGrounded) {
          cand.status = 'reviewed';
          cand.passedOn = 'initial';
          reviewedPool.push(cand);
        } else {
          const failCode = !judge.passed ? judge.issueCode || 'reviewer_problem' : 'ungrounded';
          const failReason = !judge.passed
            ? judge.failureReason || `Reviewer chose ${rev.chosenLetter}: ${rev.note}`
            : !revQuoteText
              ? 'Reviewer did not quote a supporting sentence from the passage.'
              : `Reviewer supporting quote "${revQuoteText.slice(0, 80)}" was not found verbatim in the passage.`;

          cand.failCode = failCode;
          cand.failReason = failReason;
          cand.issues.push({
            code: failCode,
            plainText: formatIssueDescription(failCode),
            severity: 'hard',
            action: 'sent_to_repair',
            stage: `${batchRes.used}_review`
          });
          diagnostics.rejectionReasons?.push(`Q (${cand.originalId}): ${failReason}`);
          whereItWentWrong.push({
            stage: `${batchRes.used}_review`,
            questionId: cand.originalId,
            code: failCode,
            reason: failReason,
            outcome: 'Sent to repair'
          });
          repairQueue.push(cand);
        }
      }
    } else {
      // Both reviewers unavailable or time budget reached before review completed
      unreviewedPool.push(...initialValidCandidates);
    }
  } else {
    if (doubleCheck && initialValidCandidates.length > 0 && (timeBudgetReached || getRemainingMs() <= 0)) {
      recordTimeBudgetReached('Time budget reached before blind review');
    } else if (!doubleCheck) {
      timeline.push({
        step: 'groq_review',
        label: 'Blind Review',
        status: 'skipped',
        durationMs: 0,
        note: 'Double-check switched off'
      });
    }
    unreviewedPool.push(...initialValidCandidates);
  }

  diagnostics.questionsChecked = initialValidCandidates.length;

  // Stage 5: Up to TWO Targeted Repair Rounds (ONLY while reviewed/usable < targetCount)
  let geminiDiedMidPipeline = false;
  const effectiveAvailableCount = () =>
    doubleCheck && activeReviewer !== 'none'
      ? reviewedPool.length
      : reviewedPool.length + unreviewedPool.length;

  for (let round = 1; round <= MAX_REPAIR_ROUNDS; round++) {
    const stepKey = round === 1 ? 'repair_round_1' : 'repair_round_2';
    const stepLabel = `Repair Round ${round}`;

    if (timeBudgetReached || getRemainingMs() <= 0) {
      recordTimeBudgetReached(`Time budget reached before ${stepLabel}`);
      timeline.push({
        step: stepKey,
        label: stepLabel,
        status: 'skipped',
        durationMs: 0,
        note: 'Time budget reached'
      });
      continue;
    }

    if (effectiveAvailableCount() >= targetCount || repairQueue.length === 0 || geminiDiedMidPipeline) {
      timeline.push({
        step: stepKey,
        label: stepLabel,
        status: 'skipped',
        durationMs: 0,
        note:
          effectiveAvailableCount() >= targetCount
            ? `Already have ${effectiveAvailableCount()} acceptable questions`
            : geminiDiedMidPipeline
              ? 'Gemini unavailable'
              : 'No failed questions left to repair'
      });
      continue;
    }

    onStage?.('writing');
    const rStart = Date.now();
    const neededCount = Math.max(0, targetCount - effectiveAvailableCount());
    const parseSlotOrder = (origId: string) => {
      const m = String(origId || '').match(/^q(\d+)$/i);
      return m ? parseInt(m[1], 10) : 999;
    };
    const isCoreSlotCand = (c: InternalCandidate) => {
      const slotNum = parseSlotOrder(c.originalId);
      return slotNum >= 1 && slotNum <= targetCount;
    };
    let batch: InternalCandidate[];
    if (round === 1 && repairQueue.length > neededCount) {
      const prioritized = [...repairQueue].sort((a, b) => {
        const aCore = isCoreSlotCand(a) ? 0 : 1;
        const bCore = isCoreSlotCand(b) ? 0 : 1;
        if (aCore !== bCore) return aCore - bCore;
        return parseSlotOrder(a.originalId) - parseSlotOrder(b.originalId);
      });
      batch = prioritized.slice(0, neededCount);
      repairQueue = prioritized.slice(neededCount);
    } else {
      batch = [...repairQueue];
      repairQueue = [];
    }

    try {
      const repairUsage: { promptTokens?: number; candidatesTokens?: number; totalTokens?: number } = {};
      const execRepair = await executeGeminiWithSingleTempRetry(
        () =>
          repairQuestionsWithGemini(
            cleanGeminiKey,
            passageText,
            batch.map((c) => ({
              question: c.question,
              reason: c.failReason || 'Fix structural or verification issue.'
            })),
            examType,
            geminiModel,
            signal,
            plan,
            diagnostics.flags,
            analysis,
            repairUsage,
            deadlineAt,
            difficulty
          ),
        () => {
          apiCallCount++;
        },
        signal,
        deadlineAt
      );
      const repairOut = execRepair.result;
      const roundStructFailed = Math.max(
        repairOut.stillFailed.length,
        batch.length - repairOut.validQuestions.length
      );
      if (diagnostics.structuralFailureStages) {
        if (round === 1) diagnostics.structuralFailureStages.repairRound1 = roundStructFailed;
        else diagnostics.structuralFailureStages.repairRound2 = roundStructFailed;
      }
      const repairRetries = execRepair.tempRetries;
      const repairRetryReason = execRepair.retryReason;
      const rDur = Date.now() - rStart;
      callUsages.push({
        callName: `${stepLabel} (${batch.length} question${batch.length > 1 ? 's' : ''})`,
        provider: 'gemini',
        model: geminiModel,
        promptTokens: repairUsage.promptTokens,
        candidatesTokens: repairUsage.candidatesTokens,
        totalTokens: repairUsage.totalTokens,
        durationMs: rDur
      });

      // Map stillFailed back to repairQueue
      for (const sf of repairOut.stillFailed) {
        const prev = batch.find((b) => b.originalId === sf.question.id) || batch[0];
        const issue: DiagnosticsIssue = {
          code: sf.issueCode,
          plainText: formatIssueDescription(sf.issueCode),
          ...(sf.postSubmitDetail ? { postSubmitDetail: sf.postSubmitDetail } : {}),
          severity: 'hard',
          action: round < MAX_REPAIR_ROUNDS ? 'sent_to_repair' : 'dropped',
          stage: stepKey
        };
        const nextCand: InternalCandidate = {
          question: sf.question,
          evidence: sf.evidence || '',
          originalId: prev?.originalId || sf.question.id,
          status: 'dropped',
          issues: [...(prev?.issues || []), issue],
          softPenalty: prev?.softPenalty || 0,
          failReason: sf.reason,
          failCode: sf.issueCode
        };
        if (round < MAX_REPAIR_ROUNDS) {
          repairQueue.push(nextCand);
        } else {
          droppedPool.push(nextCand);
        }
        diagnostics.rejectionReasons?.push(`Repaired Q (${nextCand.originalId}): ${sf.reason}`);
      }

      // Any input batch item completely omitted by Gemini response -> carry forward or drop
      for (const orig of batch) {
        const returned =
          repairOut.validQuestions.some((vq) => vq.id === orig.question.id) ||
          repairOut.stillFailed.some((sf) => sf.question.id === orig.question.id);
        if (!returned) {
          if (round < MAX_REPAIR_ROUNDS) {
            repairQueue.push(orig);
          } else {
            orig.issues.push({
              code: 'repair_omitted',
              plainText: 'Repair call did not return a rewrite for this question (repair_omitted)',
              severity: 'hard',
              action: 'dropped',
              stage: stepKey
            });
            droppedPool.push(orig);
          }
        }
      }

      // Re-review repaired Phase 3 passers
      let roundPassedCount = 0;
      if (doubleCheck && activeReviewer !== 'none' && repairOut.validQuestions.length > 0) {
        const reRevBatch = await runReviewBatch(repairOut.validQuestions, stepKey, `${stepLabel} Re-Review`);
        for (const rq of repairOut.validQuestions) {
          const prev = batch.find((b) => b.originalId === rq.id);
          const softList = repairOut.validSoftIssues.get(rq.id) || [];
          const cand: InternalCandidate = {
            question: rq,
            evidence: repairOut.validEvidences.get(rq.id) || '',
            originalId: prev?.originalId || rq.id,
            status: 'repaired',
            passedOn: round === 1 ? 'repair_1' : 'repair_2',
            issues: [...(prev?.issues || []), ...softList],
            softPenalty: (prev?.softPenalty || 0) + softList.length * 2
          };

          if (reRevBatch.used === 'none') {
            cand.status = 'unreviewed';
            cand.passedOn = 'unreviewed';
            unreviewedPool.push(cand);
            roundPassedCount++;
            continue;
          }

          const rev = reRevBatch.results.find((r) => r.id === rq.id);
          if (!rev) {
            cand.failCode = 'reviewer_missing';
            cand.failReason = 'Reviewer omitted re-review response.';
            if (round < MAX_REPAIR_ROUNDS) {
              repairQueue.push(cand);
            } else {
              cand.status = 'dropped';
              droppedPool.push(cand);
            }
            continue;
          }

          cand.reviewerChosenLetter = rev.chosenLetter;
          cand.reviewerQuote = rev.supportingSentence;

          const judge = judgeQuestion(rq, rev);
          const revQuoteText = rev.supportingSentence?.trim() || '';
          const revQuoteGrounded = revQuoteText.length >= 5 && isSubstringLoose(revQuoteText, passageText);

          if (rev.obviouslyWrongLetters && rev.obviouslyWrongLetters.length > MAX_OBVIOUS_WRONG) {
            if (!diagnostics.flags!.includes('weak_distractors')) {
              diagnostics.flags!.push('weak_distractors');
            }
            cand.softPenalty += 1;
            cand.issues.push({
              code: 'weak_distractors',
              plainText: formatIssueDescription('weak_distractors'),
              severity: 'soft',
              action: 'kept_with_flag',
              stage: stepKey
            });
          }

          if (judge.passed && revQuoteGrounded) {
            cand.status = 'repaired';
            cand.passedOn = round === 1 ? 'repair_1' : 'repair_2';
            reviewedPool.push(cand);
            roundPassedCount++;
          } else {
            const failCode = !judge.passed ? judge.issueCode || 'reviewer_problem' : 'ungrounded';
            const failReason = !judge.passed
              ? judge.failureReason || `Reviewer chose ${rev.chosenLetter}: ${rev.note}`
              : !revQuoteText
                ? 'Reviewer did not quote a supporting sentence.'
                : `Reviewer supporting quote "${revQuoteText.slice(0, 80)}" not found in passage.`;

            cand.failCode = failCode;
            cand.failReason = failReason;
            cand.status = 'dropped';
            cand.issues.push({
              code: failCode,
              plainText: formatIssueDescription(failCode),
              severity: 'hard',
              action: round < MAX_REPAIR_ROUNDS ? 'sent_to_repair' : 'dropped',
              stage: stepKey
            });
            diagnostics.rejectionReasons?.push(`Repaired Q (${cand.originalId}): Re-review failed: ${failReason}`);
            whereItWentWrong.push({
              stage: stepKey,
              questionId: cand.originalId,
              code: failCode,
              reason: failReason,
              outcome: round < MAX_REPAIR_ROUNDS ? 'Sent to repair round 2' : 'Marked dropped after repair round 2'
            });
            if (round < MAX_REPAIR_ROUNDS) {
              repairQueue.push(cand);
            } else {
              droppedPool.push(cand);
            }
          }
        }
      } else {
        for (const rq of repairOut.validQuestions) {
          const prev = batch.find((b) => b.originalId === rq.id);
          const softList = repairOut.validSoftIssues.get(rq.id) || [];
          unreviewedPool.push({
            question: rq,
            evidence: repairOut.validEvidences.get(rq.id) || '',
            originalId: prev?.originalId || rq.id,
            status: 'unreviewed',
            passedOn: 'unreviewed',
            issues: [...(prev?.issues || []), ...softList],
            softPenalty: (prev?.softPenalty || 0) + softList.length * 2
          });
          roundPassedCount++;
        }
      }

      timeline.push({
        step: stepKey,
        label: stepLabel,
        status: repairRetries > 0 ? 'retried' : 'done',
        durationMs: Date.now() - rStart,
        httpStatus: 200,
        retries: repairRetries,
        note: `Repaired ${roundPassedCount} of ${batch.length} question(s)${repairRetryReason ? ` (${repairRetryReason})` : ''}`
      });
    } catch (repErr: any) {
      if (signal?.aborted || /User aborted/i.test(repErr?.message || '')) {
        throw new Error('User aborted generation');
      }
      if (isBudgetError(repErr)) {
        recordTimeBudgetReached(`Time budget reached during ${stepLabel}`);
        timeline.push({
          step: stepKey,
          label: stepLabel,
          status: 'skipped',
          durationMs: Date.now() - rStart,
          retries: repErr?.tempRetriesAttempted || 0,
          timedOut: true,
          note: 'Time budget reached; kept already available questions'
        });
        for (const rem of batch) {
          rem.status = 'dropped';
          droppedPool.push(rem);
        }
        break;
      }
      geminiDiedMidPipeline = true;
      const safeMsg = scrubSecret(repErr?.message || 'Repair failed', [cleanGeminiKey, cleanGroqKey || '']);
      timeline.push({
        step: stepKey,
        label: stepLabel,
        status: 'failed',
        durationMs: Date.now() - rStart,
        httpStatus: repErr?.httpStatus,
        retries: repErr?.tempRetriesAttempted || 0,
        note: `${safeMsg}${repErr?.retryReason ? ` (${repErr.retryReason})` : ''}`
      });
      whereItWentWrong.push({
        stage: stepKey,
        code: 'gemini_mid_pipeline_error',
        reason: safeMsg,
        outcome: 'Kept completed AI questions; remaining slots will use rule-based fallback'
      });
      for (const rem of batch) {
        rem.status = 'dropped';
        droppedPool.push(rem);
      }
      break;
    }
  }

  // Stage 6: ONE Targeted Regeneration Call (if still < targetCount and Gemini still alive)
  // Also archive any un-processed repairQueue items as dropped/replaced if repair rounds were skipped
  if (repairQueue.length > 0 && (effectiveAvailableCount() >= targetCount || timeBudgetReached || geminiDiedMidPipeline)) {
    for (const rem of repairQueue) {
      rem.status = 'dropped';
      rem.issues = rem.issues.map((iss) => ({
        ...iss,
        action: effectiveAvailableCount() >= targetCount ? 'replaced' : 'dropped'
      }));
      droppedPool.push(rem);
    }
    repairQueue = [];
  }

  const missingBeforeRegen = targetCount - effectiveAvailableCount();
  if (missingBeforeRegen > 0 && !geminiDiedMidPipeline && !timeBudgetReached && getRemainingMs() > 0) {
    const regStart = Date.now();
    onStage?.('writing');

    const usedSubtypes = new Set(
      [...reviewedPool, ...unreviewedPool]
        .map((c) => c.question.subtypeId)
        .filter(Boolean) as string[]
    );
    const avoidStems = [...reviewedPool, ...unreviewedPool].map((c) => c.question.stem);
    const targetFocus =
      examType === 'CAT' &&
      (focusMode === 'Inference & Implicit Logic' || focusMode === 'Inference & Logic Heavy')
        ? ('INFERENCE' as const)
        : examType === 'CAT' &&
            (focusMode === 'Main Idea & Structure' || focusMode === 'Argument Structure')
          ? ('STRUCTURE' as const)
          : null;
    const allowedUnused = QUESTION_CATALOG.filter(
      (c) => isSubtypeAllowedForMode(c, examType, difficulty, focusMode) && !usedSubtypes.has(c.id)
    );
    const orderedAllowed = targetFocus
      ? [
          ...allowedUnused.filter(
            (c) => getSubtypeFocusFamily(c.id) === targetFocus && !c.flags.vocab && c.operation !== 'locate'
          ),
          ...allowedUnused.filter(
            (c) => getSubtypeFocusFamily(c.id) === targetFocus && (c.flags.vocab || c.operation === 'locate')
          ),
          ...allowedUnused.filter(
            (c) => getSubtypeFocusFamily(c.id) !== targetFocus && !c.flags.vocab && c.operation !== 'locate'
          ),
          ...allowedUnused.filter(
            (c) => getSubtypeFocusFamily(c.id) !== targetFocus && (c.flags.vocab || c.operation === 'locate')
          )
        ]
      : [
          ...allowedUnused.filter((c) => !c.flags.vocab && c.operation !== 'locate'),
          ...allowedUnused.filter((c) => c.flags.vocab || c.operation === 'locate')
        ];
    const neededSubtypes = orderedAllowed.slice(0, missingBeforeRegen);

    const regenPrompt = buildTargetedRegenPrompt({
      examType,
      difficulty,
      passage: passageText,
      missingCount: missingBeforeRegen,
      neededSubtypes,
      avoidStems,
      avoidSubtypeIds: [...usedSubtypes]
    });

    const regenSchema = {
      type: 'OBJECT',
      properties: {
        questions: GENERATION_JSON_SCHEMA.properties.questions
      },
      required: ['questions']
    };

    try {
      const execRegen = await executeGeminiWithSingleTempRetry(
        () =>
          callGeminiApi(
            cleanGeminiKey,
            geminiModel,
            regenPrompt,
            SYSTEM_INSTRUCTION,
            regenSchema,
            8192,
            0.4,
            signal,
            true,
            deadlineAt
          ),
        () => {
          apiCallCount++;
        },
        signal,
        deadlineAt
      );
      const regenRes = execRegen.result;
      const regenRetries = execRegen.tempRetries;
      const regenRetryReason = execRegen.retryReason;
      const regDur = Date.now() - regStart;
      callUsages.push({
        callName: `Targeted Regeneration (${missingBeforeRegen} slot${missingBeforeRegen > 1 ? 's' : ''})`,
        provider: 'gemini',
        model: geminiModel,
        promptTokens: regenRes.usageMetadata?.promptTokens,
        candidatesTokens: regenRes.usageMetadata?.candidatesTokens,
        totalTokens: regenRes.usageMetadata?.totalTokens,
        durationMs: regDur
      });

      const rawRegenList = Array.isArray(regenRes.parsedData?.questions)
        ? regenRes.parsedData.questions
        : Array.isArray(regenRes.parsedData)
          ? regenRes.parsedData
          : [];
      const normalizedRegen = rawRegenList.map((rq: any, idx: number) => ({
        ...rq,
        id: rq?.id || `regen_${idx + 1}`,
        subtypeId: rq?.subtypeId || neededSubtypes[idx]?.id || 'can_be_inferred'
      }));

      const p3Regen = performPhase3Checks(
        normalizedRegen,
        analysis,
        paragraphs,
        examType,
        undefined,
        true,
        false
      );
      if (diagnostics.structuralFailureStages) {
        diagnostics.structuralFailureStages.regeneration = Math.max(
          p3Regen.needsRepair.length,
          normalizedRegen.length - p3Regen.validQuestions.length
        );
      }

      for (const nf of p3Regen.needsRepair) {
        droppedPool.push({
          question: nf.question,
          evidence: nf.evidence || '',
          originalId: nf.question.id,
          status: 'dropped',
          issues: [
            {
              code: nf.issueCode,
              plainText: formatIssueDescription(nf.issueCode),
              ...(nf.postSubmitDetail ? { postSubmitDetail: nf.postSubmitDetail } : {}),
              severity: 'hard',
              action: 'dropped',
              stage: 'regeneration'
            }
          ],
          softPenalty: 0,
          failReason: nf.reason,
          failCode: nf.issueCode
        });
      }

      let regenAdded = 0;
      if (doubleCheck && activeReviewer !== 'none' && p3Regen.validQuestions.length > 0) {
        onStage?.('checking');
        const regRevBatch = await runReviewBatch(
          p3Regen.validQuestions,
          'regeneration',
          'Regeneration Review'
        );
        for (const rq of p3Regen.validQuestions) {
          const softList = p3Regen.validSoftIssues.get(rq.id) || [];
          const cand: InternalCandidate = {
            question: rq,
            evidence: p3Regen.validEvidences.get(rq.id) || '',
            originalId: rq.id,
            status: 'repaired',
            passedOn: 'regeneration',
            issues: [...softList],
            softPenalty: softList.length * 2
          };
          if (regRevBatch.used === 'none') {
            cand.status = 'unreviewed';
            cand.passedOn = 'unreviewed';
            unreviewedPool.push(cand);
            regenAdded++;
            continue;
          }
          const rev = regRevBatch.results.find((r) => r.id === rq.id);
          const judge = rev ? judgeQuestion(rq, rev) : null;
          const revQuote = rev?.supportingSentence?.trim() || '';
          const grounded = revQuote.length >= 5 && isSubstringLoose(revQuote, passageText);
          if (rev && judge?.passed && grounded) {
            cand.reviewerChosenLetter = rev.chosenLetter;
            cand.reviewerQuote = revQuote;
            if (rev.obviouslyWrongLetters && rev.obviouslyWrongLetters.length > MAX_OBVIOUS_WRONG) {
              if (!diagnostics.flags!.includes('weak_distractors')) diagnostics.flags!.push('weak_distractors');
              cand.softPenalty += 1;
              cand.issues.push({
                code: 'weak_distractors',
                plainText: formatIssueDescription('weak_distractors'),
                severity: 'soft',
                action: 'kept_with_flag',
                stage: 'regeneration'
              });
            }
            reviewedPool.push(cand);
            regenAdded++;
          } else {
            const failCode = !rev ? 'reviewer_missing' : !judge?.passed ? judge?.issueCode || 'reviewer_problem' : 'ungrounded';
            const failReason = !rev
              ? 'Reviewer omitted assessment'
              : !judge?.passed
                ? judge?.failureReason || 'Review failed'
                : 'Reviewer supporting quote not found in passage';
            cand.status = 'dropped';
            cand.issues.push({
              code: failCode,
              plainText: formatIssueDescription(failCode),
              severity: 'hard',
              action: 'dropped',
              stage: 'regeneration'
            });
            droppedPool.push(cand);
            whereItWentWrong.push({
              stage: 'regeneration',
              questionId: cand.originalId,
              code: failCode,
              reason: failReason,
              outcome: 'Dropped; hybrid slot will fill if needed'
            });
          }
        }
      } else {
        for (const rq of p3Regen.validQuestions) {
          const softList = p3Regen.validSoftIssues.get(rq.id) || [];
          unreviewedPool.push({
            question: rq,
            evidence: p3Regen.validEvidences.get(rq.id) || '',
            originalId: rq.id,
            status: 'unreviewed',
            passedOn: 'unreviewed',
            issues: [...softList],
            softPenalty: softList.length * 2
          });
          regenAdded++;
        }
      }

      timeline.push({
        step: 'regeneration',
        label: 'Targeted Regeneration',
        status: regenRetries > 0 ? 'retried' : 'done',
        durationMs: Date.now() - regStart,
        httpStatus: 200,
        retries: regenRetries,
        note: `Added ${regenAdded} replacement question(s) for ${missingBeforeRegen} missing slot(s)${regenRetryReason ? ` (${regenRetryReason})` : ''}`
      });
    } catch (regenErr: any) {
      if (signal?.aborted || /User aborted/i.test(regenErr?.message || '')) {
        throw new Error('User aborted generation');
      }
      if (isBudgetError(regenErr)) {
        recordTimeBudgetReached('Time budget reached during targeted regeneration');
        timeline.push({
          step: 'regeneration',
          label: 'Targeted Regeneration',
          status: 'skipped',
          durationMs: Date.now() - regStart,
          retries: regenErr?.tempRetriesAttempted || 0,
          timedOut: true,
          note: 'Time budget reached; assembled from available questions'
        });
      } else {
        geminiDiedMidPipeline = true;
        const safeMsg = scrubSecret(regenErr?.message || 'Regeneration failed', [cleanGeminiKey, cleanGroqKey || '']);
        timeline.push({
          step: 'regeneration',
          label: 'Targeted Regeneration',
          status: 'failed',
          durationMs: Date.now() - regStart,
          httpStatus: regenErr?.httpStatus,
          retries: regenErr?.tempRetriesAttempted || 0,
          note: `${safeMsg}${regenErr?.retryReason ? ` (${regenErr.retryReason})` : ''}`
        });
        whereItWentWrong.push({
          stage: 'regeneration',
          code: 'gemini_mid_pipeline_error',
          reason: safeMsg,
          outcome: 'Filled remaining slots with rule-based questions'
        });
      }
    }
  } else {
    if (missingBeforeRegen > 0 && !geminiDiedMidPipeline && !timeBudgetReached && getRemainingMs() <= 0) {
      recordTimeBudgetReached('Time budget reached before targeted regeneration');
    }
    timeline.push({
      step: 'regeneration',
      label: 'Targeted Regeneration',
      status: 'skipped',
      durationMs: 0,
      note: timeBudgetReached
        ? 'Time budget reached'
        : geminiDiedMidPipeline
          ? 'Gemini unavailable after repair failure'
          : 'Enough questions already ready'
    });
  }

  // Stage 7: Final Selection & Hybrid Fill (never discard AI questions!)
  const selStart = Date.now();
  const selectableCandidates: InternalCandidate[] = [...reviewedPool];
  if (!doubleCheck || activeReviewer === 'none' || timeBudgetReached) {
    selectableCandidates.push(...unreviewedPool);
  }

  const { selected, unused } = selectBestCandidates(selectableCandidates, targetCount, plan, difficulty);

  // Fill only missing slots with rule-based questions if still < targetCount
  const missingFinal = targetCount - selected.length;
  if (missingFinal > 0) {
    const ruleSet = buildExamQuestions(options as BuildQuestionsOptions);
    const existingStems = new Set(selected.map((s) => s.question.stem.toLowerCase()));
    const filteredRule = ruleSet.filter((rq) => !existingStems.has(rq.stem.toLowerCase()));
    const fillers = (filteredRule.length >= missingFinal ? filteredRule : ruleSet).slice(0, missingFinal);
    for (const fq of fillers) {
      selected.push({
        question: fq,
        evidence: '',
        originalId: fq.id,
        status: 'rule-based',
        passedOn: 'rule-based',
        issues: [],
        softPenalty: 100
      });
    }
  }

  // Drop unused surplus over-generated candidates cleanly and clear any stale duplicate_subtype flags
  const finalUnusedDropped: InternalCandidate[] = unused.map((u) => ({
    ...u,
    status: 'dropped',
    issues: u.issues.filter((iss) => iss.code !== 'duplicate_subtype')
  }));
  const allDropped = [...droppedPool, ...finalUnusedDropped].map((dc) => ({
    ...dc,
    issues: dc.issues.filter((iss) => iss.code !== 'duplicate_subtype')
  }));

  // Evaluate duplicate_subtype strictly across the final selected questions
  if (diagnostics.flags) {
    diagnostics.flags = diagnostics.flags.filter((f) => f !== 'duplicate_subtype');
  }
  const seenSelectedSubtypes = new Set<string>();
  for (const cand of selected) {
    cand.issues = cand.issues.filter((iss) => iss.code !== 'duplicate_subtype');
    const subKey = (cand.question.subtypeId || cand.question.subtype || '').toLowerCase().trim();
    if (subKey && seenSelectedSubtypes.has(subKey)) {
      if (!diagnostics.flags!.includes('duplicate_subtype')) {
        diagnostics.flags!.push('duplicate_subtype');
      }
      cand.issues.push({
        code: 'duplicate_subtype',
        plainText: formatIssueDescription('duplicate_subtype'),
        severity: 'soft',
        action: 'kept_with_flag',
        stage: 'final_selection'
      });
    }
    if (subKey) {
      seenSelectedSubtypes.add(subKey);
    }
  }

  // Prepare clean RCQuestions (strip internal metadata: paragraphsNeeded, tempting)
  const preShuffleQuestions: RCQuestion[] = selected.map((c) => {
    const { paragraphsNeeded, ...restQ } = c.question;
    return {
      ...restQ,
      options: restQ.options.map((opt) => {
        const { tempting, ...restOpt } = opt;
        return restOpt;
      })
    };
  });

  // Track mapping before shuffle so finalNumber (1..N) aligns with shuffled order
  const candByPreObj = new Map<RCQuestion, InternalCandidate>();
  preShuffleQuestions.forEach((pq, idx) => candByPreObj.set(pq, selected[idx]));

  // Evaluate final set-level soft flags cleanly on the chosen subset
  const finalSentences = splitPassageIntoSentences(passageText);
  const finalCopyLikeCount = preShuffleQuestions.filter((q) => isCopyLikeQuestion(q, finalSentences)).length;
  const maxCopyAllowed = examType === 'GMAT' ? MAX_COPY_LIKE_GMAT : MAX_COPY_LIKE_CAT;
  if (finalCopyLikeCount > maxCopyAllowed && !diagnostics.flags!.includes('direct_paraphrase')) {
    diagnostics.flags!.push('direct_paraphrase');
  }
  const finalOps = new Set(preShuffleQuestions.map(getQuestionOperation));
  if (finalOps.size < MIN_DISTINCT_OPERATIONS && !diagnostics.flags!.includes('theme_unmet:cognitive_diversity')) {
    diagnostics.flags!.push('theme_unmet:cognitive_diversity');
  }
  const finalLongestCount = preShuffleQuestions.filter(isCorrectOptionLongest).length;
  if (finalLongestCount > 1 && !diagnostics.flags!.includes('length_bias')) {
    diagnostics.flags!.push('length_bias');
  }

  diagnostics.qualityFlags = [...(diagnostics.flags || [])];

  fixLetterSpreadAndLongestOption(preShuffleQuestions, examType === 'GMAT');
  const revTextByPreQuestion = new Map<RCQuestion, string>();
  preShuffleQuestions.forEach((pq, idx) => {
    const revLetter = selected[idx]?.reviewerChosenLetter;
    if (revLetter) {
      const matchedOpt = pq.options.find((o) => o.letter === revLetter);
      if (matchedOpt) revTextByPreQuestion.set(pq, matchedOpt.text);
    }
  });
  const finalShuffled = shuffleQuestionsAndOptions(preShuffleQuestions, examType === 'GMAT');

  // Re-align selected candidates and mapped reviewer picks to final shuffled order by matching stem safely
  const matchedSet = new Set<InternalCandidate>();
  const mappedRevLetterByCand = new Map<InternalCandidate, string>();
  const orderedSelected: InternalCandidate[] = finalShuffled.map((fq) => {
    const match =
      selected.find((c) => !matchedSet.has(c) && c.question.stem === fq.stem) ||
      selected.find((c) => !matchedSet.has(c)) ||
      selected[0];
    matchedSet.add(match);
    if (match.reviewerChosenLetter) {
      const preIdx = selected.indexOf(match);
      const preQ = preIdx !== -1 ? preShuffleQuestions[preIdx] : undefined;
      const revOptText = preQ ? revTextByPreQuestion.get(preQ) : undefined;
      const postOpt = revOptText ? fq.options.find((o) => o.text === revOptText) : undefined;
      if (postOpt) {
        mappedRevLetterByCand.set(match, postOpt.letter);
      }
    }
    return match;
  });

  // Counts
  const reviewedCleanCount = orderedSelected.filter((c) => c.status === 'reviewed').length;
  const repairedCount = orderedSelected.filter((c) => c.status === 'repaired').length;
  const verifiedTotal = reviewedCleanCount + repairedCount;
  const unreviewedCount = orderedSelected.filter((c) => c.status === 'unreviewed').length;
  const ruleBasedCount = orderedSelected.filter((c) => c.status === 'rule-based').length;

  let assemblyMode: 'ai_reviewed' | 'ai_unreviewed' | 'hybrid' | 'rule_based' = 'ai_reviewed';
  if (ruleBasedCount === targetCount) {
    assemblyMode = 'rule_based';
  } else if (ruleBasedCount > 0) {
    assemblyMode = 'hybrid';
  } else if (unreviewedCount > 0) {
    assemblyMode = 'ai_unreviewed';
  }

  const finalReviewerUsed: 'groq' | 'gemini' | 'none' = !doubleCheck
    ? 'none'
    : reviewerProof.questionsReviewed > 0
      ? reviewerProof.reviewerUsed
      : initialReviewerUsed;

  diagnostics.reviewerUsed = finalReviewerUsed;
  diagnostics.groqUnavailable = groqUnavailable;
  diagnostics.questionsPassed = verifiedTotal;
  diagnostics.selectedCount = finalShuffled.length;
  diagnostics.repairedCount = repairedCount;
  diagnostics.unreviewedCount = unreviewedCount;
  diagnostics.ruleBasedCount = ruleBasedCount;
  diagnostics.droppedCount = allDropped.length;
  diagnostics.assemblyMode = assemblyMode;
  diagnostics.apiCallCount = apiCallCount;
  diagnostics.reviewerProof = reviewerProof;
  diagnostics.callUsages = callUsages;
  diagnostics.whereItWentWrong = whereItWentWrong;

  if (groqTokenTotal.hasData) {
    diagnostics.groqTokenUsage = {
      promptTokens: groqTokenTotal.promptTokens,
      candidatesTokens: groqTokenTotal.candidatesTokens,
      totalTokens: groqTokenTotal.totalTokens
    };
  }

  if (plan) {
    diagnostics.plannedSubtypes = plan.slots.map((s) => ({
      slotIndex: s.slotIndex,
      primary: s.primary.id,
      backups: [s.backups[0].id, s.backups[1].id]
    }));
  }
  diagnostics.actualReturnedSubtypes = finalShuffled.map(
    (q) =>
      q.subtypeId ||
      (q.subtype ? QUESTION_CATALOG.find((c) => c.label.toLowerCase() === q.subtype?.toLowerCase())?.id || q.subtype : '')
  );

  // Build per-question diagnostics table (both selected Q1..QN and dropped candidates)
  const questionDetails: DiagnosticsQuestionEntry[] = orderedSelected.map((cand, idx) => {
    const fq = finalShuffled[idx];
    return {
      id: fq.id,
      finalNumber: idx + 1,
      subtypeId: fq.subtypeId,
      questionType: fq.type,
      status: cand.status,
      passedOn: cand.passedOn || (cand.status === 'reviewed' ? 'initial' : 'none'),
      issues: cand.issues,
      intendedLetter: fq.correctLetter,
      reviewerChosenLetter: mappedRevLetterByCand.get(cand) ?? cand.reviewerChosenLetter,
      evidenceQuote: cand.evidence || undefined,
      reviewerQuote: cand.reviewerQuote || undefined,
      optionTexts: fq.options.map((o) => ({ letter: o.letter, text: o.text }))
    };
  });

  // Include candidates that failed repair/regeneration as dropped (exclude cleanly unused surplus)
  const failedDropped = droppedPool;
  for (const dc of failedDropped) {
    questionDetails.push({
      id: dc.originalId,
      subtypeId: dc.question.subtypeId,
      questionType: dc.question.type,
      status: 'dropped',
      passedOn: 'none',
      issues: dc.issues,
      intendedLetter: dc.question.correctLetter,
      reviewerChosenLetter: dc.reviewerChosenLetter,
      evidenceQuote: dc.evidence || undefined,
      reviewerQuote: dc.reviewerQuote || undefined
    });
  }
  diagnostics.questionDetails = questionDetails;

  // Build calm plain-language summary (Part 2 + Part 3 honest wording)
  const retCount = diagnostics.questionsReturned || rawQuestions.length;
  const badgeLabel = formatAssemblyBadgeLabel({
    generation_source: assemblyMode === 'rule_based' ? 'fallback' : 'ai',
    questions: finalShuffled,
    generation_diagnostics: diagnostics,
    verification_info: {
      reviewer: finalReviewerUsed,
      questionsChecked: diagnostics.questionsChecked || 0,
      questionsKept: verifiedTotal,
      groqModelUsed: diagnostics.groqModelUsed
    }
  });
  const revName = finalReviewerUsed === 'groq' ? 'Groq' : finalReviewerUsed === 'gemini' ? 'Gemini' : 'no reviewer';
  const budgetNote = timeBudgetReached ? ' Time budget reached before all stages finished.' : '';

  const initReviewed = reviewerProof.initialQuestionsReviewed ?? reviewerProof.questionsReviewed;
  const reReviewed = reviewerProof.reReviewQuestionsReviewed ?? 0;
  const reviewedPhrase =
    reReviewed > 0
      ? `${initReviewed} candidate${initReviewed === 1 ? '' : 's'} (+ ${reReviewed} re-review${reReviewed === 1 ? '' : 's'})`
      : `${initReviewed} candidate${initReviewed === 1 ? '' : 's'}`;

  const rigorFocusNote = buildRigorFocusNote(assemblyMode);
  diagnostics.rigorLevel = difficulty;
  diagnostics.focusMode = focusMode;
  diagnostics.rigorFocusNote = rigorFocusNote;

  let summary = '';
  if (assemblyMode === 'rule_based') {
    summary = timeBudgetReached
      ? `Time budget reached before usable AI questions completed, so ${finalShuffled.length} rule-based questions were used. ${rigorFocusNote}`
      : `Gemini could not complete usable questions, so ${finalShuffled.length} rule-based questions were used. ${rigorFocusNote}`;
  } else if (assemblyMode === 'hybrid') {
    const aiParts: string[] = [];
    if (verifiedTotal > 0) aiParts.push(`${verifiedTotal} passed ${revName} review`);
    if (unreviewedCount > 0) aiParts.push(`${unreviewedCount} not independently reviewed`);
    const aiDetail = aiParts.length > 0 ? aiParts.join(', ') : `${targetCount - ruleBasedCount} AI`;
    summary = `${badgeLabel}. Gemini wrote ${retCount} candidates (${aiDetail}) and ${ruleBasedCount} rule-based question(s) filled remaining slots.${budgetNote} ${rigorFocusNote}`;
  } else if (assemblyMode === 'ai_unreviewed') {
    if (timeBudgetReached) {
      summary = `${badgeLabel}. Time budget reached during review/repair: ${verifiedTotal} passed review and ${unreviewedCount} structurally checked AI question(s) were selected without completed review. ${rigorFocusNote}`;
    } else if (!doubleCheck) {
      summary = `${badgeLabel}. Gemini wrote ${retCount} candidates with blind review turned off; ${finalShuffled.length} AI questions were selected. ${rigorFocusNote}`;
    } else {
      summary = `${badgeLabel}. Reviewers were unavailable, so ${finalShuffled.length} structurally checked AI questions were selected. ${rigorFocusNote}`;
    }
  } else if (finalReviewerUsed === 'gemini' && groqUnavailable) {
    const groqSkipReason =
      diagnostics.groqFailureClass === 'passage_too_long'
        ? 'Passage is too long for one Groq request'
        : diagnostics.groqFailureMessage || 'Groq was unavailable';
    summary = `${badgeLabel}. ${groqSkipReason}, so Gemini reviewed ${reviewedPhrase}. ${finalShuffled.length} were selected: ${reviewedCleanCount} passed review${repairedCount > 0 ? `, ${repairedCount} repaired & passed` : ''}.${budgetNote} ${rigorFocusNote}`;
  } else {
    summary = `${badgeLabel}. Gemini wrote ${retCount} candidates and ${revName} reviewed ${reviewedPhrase}. ${finalShuffled.length} were selected: ${reviewedCleanCount} passed review${repairedCount > 0 ? `, ${repairedCount} repaired & passed` : ''}.${budgetNote} ${rigorFocusNote}`;
  }
  diagnostics.summary = summary;

  timeline.push({
    step: 'final_selection',
    label: 'Final Selection & Shuffle',
    status: 'done',
    durationMs: Math.max(1, Date.now() - selStart),
    note: `${finalShuffled.length} questions selected (${assemblyMode})`
  });

  onStage?.('saving');
  const totalDurationMs = Math.max(1, Date.now() - pipelineStart);
  diagnostics.totalDurationMs = totalDurationMs;

  timeline.push({
    step: 'save',
    label: 'Save Test',
    status: 'done',
    durationMs: 1,
    note: 'Ready for exam player'
  });
  diagnostics.timeline = timeline;

  const finalSource: 'ai' | 'fallback' = assemblyMode === 'rule_based' ? 'fallback' : 'ai';

  return {
    questions: finalShuffled,
    source: finalSource,
    diagnostics,
    verification_info: {
      reviewer: finalReviewerUsed,
      questionsChecked: diagnostics.questionsChecked || 0,
      questionsKept: verifiedTotal,
      groqUnavailable: diagnostics.groqUnavailable,
      groqModelUsed: diagnostics.groqModelUsed,
      groqModelsTried: diagnostics.groqModelsTried,
      groqFailureMessage: diagnostics.groqFailureMessage,
      groqFailureClass: diagnostics.groqFailureClass
    }
  };
}

// ============================================================================
// Part E: Pure Spoiler-Safe Diagnostics Text Builders (used by PlayerPage & tests)
// ============================================================================

const escapeRegexLiteral = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ARCHETYPE_NAMES_SORTED = [
  'Vocabulary in Context',
  'Strengthen / Weaken',
  'Paragraph Function',
  'Tone & Attitude',
  'Detail & Logic',
  'Inference',
  'Main Idea'
]
  .map(escapeRegexLiteral)
  .join('|');
const SUBTYPE_IDS_SORTED = [...QUESTION_CATALOG]
  .map((c) => c.id)
  .sort((a, b) => b.length - a.length)
  .map(escapeRegexLiteral)
  .join('|');
const SUBTYPE_LABELS_SORTED = [...QUESTION_CATALOG]
  .map((c) => c.label)
  .sort((a, b) => b.length - a.length)
  .map(escapeRegexLiteral)
  .join('|');

// Leading capture group avoids lookbehind so older Safari versions never throw a module-load SyntaxError.
const QUESTION_TYPE_REGEX = new RegExp(
  `(^|[^\\p{L}\\p{N}_])(${ARCHETYPE_NAMES_SORTED})(?![\\p{L}\\p{N}_])`,
  'giu'
);
const SUBTYPE_ID_REGEX = new RegExp(
  `(^|[^\\p{L}\\p{N}_])(${SUBTYPE_IDS_SORTED})(?![\\p{L}\\p{N}_])`,
  'giu'
);
const SUBTYPE_LABEL_REGEX = new RegExp(
  `(^|[^\\p{L}\\p{N}_])(${SUBTYPE_LABELS_SORTED})(?![\\p{L}\\p{N}_])`,
  'giu'
);
const SUBTYPE_FIELD_REGEX = /\b(subtypeId|subtype)\s*[:=]\s*["']?[a-z_]+["']?/gi;
const FOCUS_LABEL_REGEX =
  /\bFocus:\s*(Balanced Exam Mix|Inference & Implicit Logic|Main Idea & Structure|Inference & Logic Heavy|Argument Structure)\b/gi;

/**
 * Strips any option letters, keys, question-type spoilers, or quotes before test submission,
 * and scrubs any API keys in all states.
 */
export function sanitizeDiagnosticsText(
  text: string,
  submitted: boolean,
  secrets?: string | string[]
): string {
  let out = scrubSecret(text || '', secrets);
  if (!submitted) {
    const allUpperLetters = (s: string) =>
      s
        .split(/[\s,]+|\b(?:and|or|to)\b/i)
        .filter(Boolean)
        .every((tok) => /^[A-E]$/.test(tok));

    const stashedFocusLabels: string[] = [];
    out = out.replace(FOCUS_LABEL_REGEX, (m) => {
      const idx = stashedFocusLabels.length;
      stashedFocusLabels.push(m);
      return `@@FOCUS_MODE_${idx}@@`;
    });

    out = out
      .replace(SUBTYPE_LABEL_REGEX, '$1Question')
      .replace(QUESTION_TYPE_REGEX, '$1Question')
      .replace(SUBTYPE_ID_REGEX, '$1question_type')
      .replace(SUBTYPE_FIELD_REGEX, 'subtype masked')
      .replace(
        /\(\s*([A-E](?:\s*,\s*[A-E])*(?:\s*,?\s*(?:and|or)\s+[A-E])?)\s+in\s+addition\s+to\s+([A-E])\s*\)/g,
        '(multiple options)'
      )
      .replace(
        /\b(options?)\s+([A-E](?:\s*,\s*[A-E])*(?:\s*,?\s*(?:and|or|to)\s+[A-E])?)\b/gi,
        (m, _kw, letters) => (allUpperLetters(letters) ? 'an option' : m)
      )
      .replace(
        /\b((?:reviewer\s+)?(?:selected|chose|picked|pick)(?:\s+option)?(?:\s*[:=]\s*|\s+))([A-E])(?:\s+instead\s+of(?:\s+(?:the\s+)?(?:intended\s+)?(?:key|option))?\s+([A-E]))?\b/gi,
        (m, _kw, l1, l2) =>
          /^[A-E]$/.test(l1) && (!l2 || /^[A-E]$/.test(l2))
            ? 'selected an alternative option'
            : m
      )
      .replace(
        /\b(instead\s+of\s+(?:the\s+)?(?:intended\s+)?(?:key|option)?\s*)([A-E])\b/gi,
        (m, _prefix, l) => (/^[A-E]$/.test(l) ? 'instead of another option' : m)
      )
      .replace(
        /\b(intended\s+key|correct\s+letter|answer|key)(?:\s*[:=]\s*|\s+)([A-E])\b/gi,
        (m, _kw, l) => (/^[A-E]$/.test(l) ? 'the intended answer' : m)
      )
      .replace(
        /(?:\boptions?\s+)?\[\s*[A-E](?:\s*[,/]\s*[A-E]|\s+(?:and|or)\s+[A-E]|\s+[A-E])*\s*\]/g,
        '[some options]'
      )
      .replace(
        /\(\s*[A-E](?:\s*[,/]\s*[A-E]|\s+(?:and|or)\s+[A-E]|\s+[A-E])*\s*\)/g,
        '(multiple options)'
      )
      .replace(/(?:"[^"\n]{3,}"|“[^”\n]{3,}”)/g, (m) => {
        const inner = m.slice(1, -1);
        return /^(?:none|ambiguous|wrong_key|no_correct_option|needs_outside_knowledge|stem_unclear|bad_distractor|grammar|passage_error)$/i.test(
          inner
        )
          ? m
          : '"[excerpt hidden until submit]"';
      });

    if (stashedFocusLabels.length > 0) {
      out = out.replace(/@@FOCUS_MODE_(\d+)@@/g, (_, idx) => stashedFocusLabels[Number(idx)] || '');
    }
  }
  return out;
}

/**
 * Formats failure events strictly from safe structured fields before submit (never raw reviewer strings),
 * and shows full sanitized detail after submit.
 */
export function formatStructuredFailureReason(
  ev: DiagnosticsFailureEvent,
  submitted: boolean,
  secrets?: string | string[]
): { reasonText: string; outcomeText: string } {
  if (submitted) {
    return {
      reasonText: sanitizeDiagnosticsText(ev.reason || formatIssueDescription(ev.code), true, secrets),
      outcomeText: sanitizeDiagnosticsText(ev.outcome || '', true, secrets)
    };
  }
  return {
    reasonText: sanitizeDiagnosticsText(formatIssueDescription(ev.code), false, secrets),
    outcomeText: sanitizeDiagnosticsText(ev.outcome || '', false, secrets)
  };
}

/**
 * Resolves the canonical assembly-mode label required by UI badge, tooltip, modal, and copy text.
 */
export function formatAssemblyBadgeLabel(test?: Partial<RCTest> | null): string {
  if (!test) return 'Algorithm';
  if (test.generation_source === 'fallback') return 'Rule-based (Gemini unavailable)';
  if (test.generation_source === 'algorithm') return 'Algorithm';

  const diag = test.generation_diagnostics as GenerationDiagnostics | undefined;
  const info = test.verification_info;
  const totalCount = diag?.selectedCount ?? test.questions?.length ?? 4;
  const ruleBasedCount = diag?.ruleBasedCount ?? 0;
  const reviewerUsed =
    diag?.reviewerUsed || diag?.reviewerProof?.reviewerUsed || info?.reviewer || 'none';
  const groqModel = diag?.groqModelUsed || info?.groqModelUsed;

  let mode = diag?.assemblyMode;
  if (!mode) {
    if (ruleBasedCount >= totalCount && totalCount > 0) {
      mode = 'rule_based';
    } else if (ruleBasedCount > 0) {
      mode = 'hybrid';
    } else if (reviewerUsed === 'none') {
      mode = 'ai_unreviewed';
    } else {
      mode = 'ai_reviewed';
    }
  }

  if (mode === 'rule_based') {
    return 'Rule-based (Gemini unavailable)';
  }
  if (mode === 'hybrid') {
    const aiCount = Math.max(0, totalCount - ruleBasedCount);
    return `AI + rule-based (${aiCount} of ${totalCount} questions from AI)`;
  }
  if (mode === 'ai_unreviewed' || reviewerUsed === 'none') {
    return 'AI · not independently reviewed';
  }
  if (reviewerUsed === 'groq') {
    return groqModel ? `AI · reviewed by Groq (${groqModel})` : 'AI · reviewed by Groq';
  }
  return 'AI · reviewed by Gemini';
}

export function computePlainReason(reason?: string | null, test?: Partial<RCTest> | null): string {
  const diag = test?.generation_diagnostics as GenerationDiagnostics | undefined;
  if (diag?.summary && test?.generation_source === 'ai') {
    return diag.summary;
  }
  if (!reason) {
    if (test?.generation_source === 'ai') {
      return computeVerificationSentence(test);
    }
    if (diag?.summary) {
      return diag.summary;
    }
    return 'Rule-based questions were used for this passage.';
  }
  if (reason.includes('HTTP 429') || reason.includes('rate_limited')) {
    return 'Google Gemini API rate limit or quota was exceeded.';
  }
  if (reason.includes('HTTP 403') || reason.includes('API_KEY_INVALID') || reason.includes('missing_key')) {
    return 'Google Gemini API key was rejected as invalid, missing, or unauthorized.';
  }
  if (reason.includes('timed out') || reason.includes('timeout')) {
    return 'Gemini API request exceeded the timeout window.';
  }
  if (reason.includes('MAX_TOKENS')) {
    return 'Gemini generation reached the maximum output token limit before completing.';
  }
  return reason;
}

export function computeVerificationSentence(test?: Partial<RCTest> | null): string {
  if (!test) return '';
  const diag = test.generation_diagnostics as GenerationDiagnostics | undefined;
  if (diag?.summary) return diag.summary;

  const badge = formatAssemblyBadgeLabel(test);
  const info = test.verification_info;
  if (!info && !diag) return badge;

  const passedCount = info?.questionsKept ?? diag?.questionsPassed ?? 0;
  const totalCount = diag?.selectedCount ?? test.questions?.length ?? 4;
  const reviewerUsed = info?.reviewer || diag?.reviewerUsed || 'none';
  const groqFailMsg = diag?.groqFailureMessage || info?.groqFailureMessage;

  if (diag?.assemblyMode === 'hybrid' || (diag?.ruleBasedCount ?? 0) > 0) {
    return reviewerUsed === 'none'
      ? `${badge}. AI questions were not independently reviewed.`
      : `${badge}. ${passedCount} of ${totalCount} passed ${reviewerUsed === 'groq' ? 'Groq' : 'Gemini'} review.`;
  }
  if (reviewerUsed === 'none' || diag?.assemblyMode === 'ai_unreviewed') {
    return `${badge}. Questions passed structural checks without independent review.`;
  }
  if (info?.groqUnavailable || diag?.groqUnavailable) {
    const reasonMsg = groqFailMsg ? ` (${groqFailMsg})` : '';
    return `${badge}. Groq failed${reasonMsg}, so Gemini reviewed the questions (${passedCount} of ${totalCount} passed review).`;
  }
  return `${badge}. ${passedCount} of ${totalCount} questions passed review.`;
}

export function formatQuestionStatusLabel(status: QuestionAssemblyStatus): string {
  switch (status) {
    case 'reviewed':
      return 'Reviewed & passed';
    case 'repaired':
      return 'Repaired & passed';
    case 'unreviewed':
      return 'Unreviewed';
    case 'rule-based':
      return 'Rule-based';
    case 'dropped':
      return 'Dropped';
    default:
      return String(status);
  }
}

export function formatDiagnosticsCopyText(
  test: RCTest | null | undefined,
  submitted: boolean,
  secrets?: string | string[]
): string {
  if (!test) return 'PracticeRC Generation Diagnostics\nNo active test.';
  const diag = (test.generation_diagnostics || {}) as GenerationDiagnostics;
  const sanitize = (s: string) => sanitizeDiagnosticsText(s, submitted, secrets);

  const summary = sanitize(
    diag.summary ||
    (test.generation_source === 'fallback'
      ? computePlainReason(test.generation_reason, test)
      : computeVerificationSentence(test))
  );

  const lines: string[] = [
    'RCgen Generation Diagnostics',
    `Timestamp: ${diag.timestamp || new Date().toISOString()}`,
    `Label: ${formatAssemblyBadgeLabel(test)}`,
    `Summary: ${summary}`,
    `Source: ${test.generation_source || 'N/A'}${diag.assemblyMode ? ` (${diag.assemblyMode})` : ''}`,
    `Total Time: ${diag.totalDurationMs !== undefined ? `${diag.totalDurationMs} ms` : 'N/A'}`,
    ...(diag.rigorFocusNote ? [`Rigor & Focus: ${sanitize(diag.rigorFocusNote)}`] : [])
  ];

  lines.push('');
  lines.push('Models & Tokens:');
  lines.push(`- Gemini Model: ${diag.modelUsed || GEMINI_MODEL}`);
  if (diag.thinkingBudgetUsed) {
    lines.push(`- Thinking Budget: ${diag.thinkingBudgetUsed} tokens`);
  }
  if (diag.callUsages && diag.callUsages.length > 0) {
    for (const c of diag.callUsages) {
      lines.push(
        `- ${c.callName} [${c.model}]: prompt=${c.promptTokens ?? 'N/A'}, candidates=${c.candidatesTokens ?? 'N/A'}, total=${c.totalTokens ?? 'N/A'}, time=${c.durationMs ?? 'N/A'}ms`
      );
    }
  } else if (diag.tokenUsage) {
    lines.push(
      `- Initial Token Usage: prompt=${diag.tokenUsage.promptTokens ?? 'N/A'}, candidates=${diag.tokenUsage.candidatesTokens ?? 'N/A'}, total=${diag.tokenUsage.totalTokens ?? 'N/A'}`
    );
  }
  if (diag.groqModelUsed || test.verification_info?.groqModelUsed) {
    lines.push(`- Groq Model: ${diag.groqModelUsed || test.verification_info?.groqModelUsed}`);
  }
  if (diag.groqTokenUsage) {
    lines.push(
      `- Groq Tokens Total: prompt=${diag.groqTokenUsage.promptTokens ?? 0}, candidates=${diag.groqTokenUsage.candidatesTokens ?? 0}, total=${diag.groqTokenUsage.totalTokens ?? 0}`
    );
  }

  lines.push('');
  lines.push('Reviewer Proof:');
  const proof = diag.reviewerProof;
  lines.push(`- Reviewer Used: ${proof?.reviewerUsed || diag.reviewerUsed || test.verification_info?.reviewer || 'none'}`);
  lines.push(`- Passage Seen by Reviewer: ${proof?.passageSeenByReviewer ? 'yes' : 'no'}`);
  lines.push(
    `- Word Count Sent vs Source: ${proof?.reviewerPassageWordCount ?? 0} / ${proof?.sourcePassageWordCount ?? diag.sourcePassageWordCount ?? 'N/A'}`
  );
  const initRevCopy = proof?.initialQuestionsReviewed ?? proof?.questionsReviewed ?? diag.questionsChecked ?? 0;
  const reRevCopy = proof?.reReviewQuestionsReviewed ?? 0;
  lines.push(
    `- Questions Reviewed: ${initRevCopy}${reRevCopy > 0 ? ` (+ ${reRevCopy} re-review${reRevCopy === 1 ? '' : 's'})` : ''}`
  );
  if (diag.structuralFailureCount !== undefined) {
    lines.push(`- Initial Structural Failures: ${diag.structuralFailureCount}`);
  }
  if (proof?.optionsShortened) {
    lines.push(`- Options Shortened for Token Limit: yes (full passage preserved)`);
  }
  if (diag.groqFailureMessage || test.verification_info?.groqFailureMessage) {
    lines.push(`- Groq Note: ${sanitize(diag.groqFailureMessage || test.verification_info?.groqFailureMessage || '')}`);
  }

  if (diag.timeline && diag.timeline.length > 0) {
    lines.push('');
    lines.push('Stage Timeline:');
    for (const st of diag.timeline) {
      const metaParts = [
        st.status.toUpperCase(),
        `${st.durationMs}ms`,
        st.httpStatus ? `HTTP ${st.httpStatus}` : '',
        st.finishReason ? `finishReason=${st.finishReason}` : '',
        st.retries ? `retries=${st.retries}` : '',
        st.timedOut ? 'timedOut' : ''
      ].filter(Boolean);
      lines.push(`- ${st.label}: [${metaParts.join(' | ')}]${st.note ? ` — ${sanitize(st.note)}` : ''}`);
    }
  }

  if (diag.questionDetails && diag.questionDetails.length > 0) {
    lines.push('');
    lines.push('Per-Question Report:');
    for (const qd of diag.questionDetails) {
      const qLabel = qd.finalNumber ? `Q${qd.finalNumber}` : `Dropped (${qd.id})`;
      const subLabel = qd.subtypeId ? SUBTYPE_BY_ID.get(qd.subtypeId)?.label : undefined;
      const typeLabel = submitted && qd.questionType
        ? ` [${qd.questionType}${subLabel ? ` — ${subLabel}` : ''}]`
        : '';
      const passInfo = qd.passedOn && qd.passedOn !== 'none' ? ` (on ${qd.passedOn})` : '';
      const issueStr =
        qd.issues && qd.issues.length > 0
          ? qd.issues
              .map((i) => `${sanitize(submitted && i.postSubmitDetail ? i.postSubmitDetail : i.plainText)} -> ${i.action}`)
              .join('; ')
          : 'No issues';
      lines.push(`- ${qLabel}${typeLabel}: ${formatQuestionStatusLabel(qd.status)}${passInfo} — ${issueStr}`);
      if (submitted) {
        if (qd.intendedLetter) {
          lines.push(
            `  Key: ${qd.intendedLetter}${qd.reviewerChosenLetter ? ` | Reviewer Pick: ${qd.reviewerChosenLetter}` : ''}`
          );
        }
        if (qd.evidenceQuote) {
          lines.push(`  Evidence Quote: "${sanitize(qd.evidenceQuote)}"`);
        }
        if (qd.reviewerQuote) {
          lines.push(`  Reviewer Quote: "${sanitize(qd.reviewerQuote)}"`);
        }
      }
    }
  }

  if (diag.whereItWentWrong && diag.whereItWentWrong.length > 0) {
    lines.push('');
    lines.push('Where It Went Wrong:');
    diag.whereItWentWrong.forEach((ev, idx) => {
      const qTag = ev.questionId ? ` [${ev.questionId}]` : '';
      const formatted = formatStructuredFailureReason(ev, submitted, secrets);
      lines.push(
        `${idx + 1}. (${ev.stage})${qTag} ${formatted.reasonText} -> Outcome: ${formatted.outcomeText}`
      );
    });
  } else if (submitted && diag.rejectionReasons && diag.rejectionReasons.length > 0) {
    // Group legacy rejectionReasons once (never shown pre-submit to prevent raw failure string leaks)
    lines.push('');
    lines.push('Issue Log:');
    const seen = new Set<string>();
    for (const r of diag.rejectionReasons) {
      const sanitized = sanitize(r);
      if (!seen.has(sanitized)) {
        seen.add(sanitized);
        lines.push(`- ${sanitized}`);
      }
    }
  }

  return scrubSecret(lines.join('\n'), secrets);
}
