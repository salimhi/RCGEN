export type ExamType = 'CAT' | 'GMAT';
export type DifficultyLevel = 'Standard' | 'Challenging' | 'Brutal';
export type QuestionType =
  | 'Main Idea'
  | 'Inference'
  | 'Tone & Attitude'
  | 'Paragraph Function'
  | 'Strengthen / Weaken'
  | 'Detail & Logic'
  | 'Vocabulary in Context';

export type FlawTag =
  | 'extreme'
  | 'opposite'
  | 'scope'
  | 'distortion'
  | 'causal'
  | 'comparison'
  | 'irrelevant';

export interface RCOption {
  letter: 'A' | 'B' | 'C' | 'D' | 'E';
  text: string;
  explanation: string;
  flawTag?: FlawTag | string;
  tempting?: string;
}

export interface RCQuestion {
  id: string;
  type: QuestionType;
  subtype?: string;
  subtypeId?: string;
  stem: string;
  correctLetter: 'A' | 'B' | 'C' | 'D' | 'E';
  options: RCOption[];
  paragraphsNeeded?: string[];
}

export const QUESTION_TYPES: readonly QuestionType[] = [
  'Main Idea',
  'Inference',
  'Paragraph Function',
  'Tone & Attitude',
  'Strengthen / Weaken',
  'Detail & Logic',
  'Vocabulary in Context'
] as const;

export function mapSubtypeToType(subtype?: string): QuestionType {
  const s = (subtype || '').toLowerCase().trim();
  if (/title|central\s*idea|primary\s*purpose|summar/.test(s)) return 'Main Idea';
  if (/according\s*to\s*the\s*passage|\bdetail\b|not\s+true\s+according/.test(s)) return 'Detail & Logic';
  if (/role\s*of|paragraph|example|logical\s*relation|relational\s*function/.test(s)) return 'Paragraph Function';
  if (/can(not)?\s*be\s*inferred|except|author\s*would|agree|disagree|application/.test(s)) return 'Inference';
  if (/attitude|stance|tone/.test(s)) return 'Tone & Attitude';
  if (/assumption|strengthen|weaken|challenge|counter|undermine/.test(s)) return 'Strengthen / Weaken';
  if (/meaning|phrase|word\s*in\s*context|vocabulary/.test(s)) return 'Vocabulary in Context';
  return 'Inference';
}

export interface RCTest {
  id: string | number;
  slug?: string;
  title: string;
  topic: string;
  source_label: string;
  category: 'library' | 'pyq' | 'live' | 'custom';
  exam_type: ExamType;
  difficulty: DifficultyLevel;
  pyq_year?: number | null;
  pyq_slot?: number | null;
  pyq_passage_num?: number | null;
  word_count: number;
  target_seconds: number;
  passage_paragraphs: string[];
  questions: RCQuestion[];
  is_live_featured?: boolean;
  live_date?: string | null;
  created_by?: string | null;
  generation_source?: 'ai' | 'fallback' | 'algorithm' | null;
  generation_reason?: string | null;
  generation_diagnostics?: any | null;
  verification_info?: {
    reviewer: 'groq' | 'gemini' | 'none';
    questionsChecked: number;
    questionsKept: number;
    groqUnavailable?: boolean;
    groqModelUsed?: string;
    groqModelsTried?: string[];
    groqFailureMessage?: string;
    groqFailureClass?: string;
  } | null;
  created_at?: string;
}

export type DiagnosticsStageStatus = 'done' | 'retried' | 'skipped' | 'failed';

export interface DiagnosticsStageEntry {
  step:
    | 'passage_check'
    | 'gemini_generation'
    | 'structural_checks'
    | 'groq_review'
    | 'repair_round_1'
    | 'repair_round_2'
    | 'regeneration'
    | 'gemini_review'
    | 'final_selection'
    | 'save';
  label: string;
  status: DiagnosticsStageStatus;
  durationMs: number;
  note?: string;
  httpStatus?: number;
  finishReason?: string;
  retries?: number;
  timedOut?: boolean;
}

export interface DiagnosticsCallTokenUsage {
  callName: string;
  provider: 'gemini' | 'groq';
  model: string;
  promptTokens?: number;
  candidatesTokens?: number;
  totalTokens?: number;
  durationMs?: number;
}

export interface DiagnosticsIssue {
  code: string;
  plainText: string;
  postSubmitDetail?: string;
  severity: 'hard' | 'soft';
  action: 'kept_with_flag' | 'sent_to_repair' | 'replaced' | 'dropped';
  stage: string;
}

export type QuestionAssemblyStatus =
  | 'reviewed'
  | 'repaired'
  | 'unreviewed'
  | 'rule-based'
  | 'dropped';

export interface DiagnosticsQuestionEntry {
  id: string;
  finalNumber?: number;
  subtypeId?: string;
  questionType?: string;
  status: QuestionAssemblyStatus;
  passedOn?: 'initial' | 'repair_1' | 'repair_2' | 'regeneration' | 'unreviewed' | 'rule-based' | 'none';
  issues: DiagnosticsIssue[];
  intendedLetter?: string;
  reviewerChosenLetter?: string;
  evidenceQuote?: string;
  reviewerQuote?: string;
  optionTexts?: { letter: string; text: string }[];
}

export interface DiagnosticsFailureEvent {
  stage: string;
  questionId?: string;
  code: string;
  reason: string;
  outcome: string;
}

export interface DiagnosticsReviewerProof {
  reviewerUsed: 'groq' | 'gemini' | 'none';
  passageSeenByReviewer: boolean;
  reviewerPassageWordCount: number;
  sourcePassageWordCount: number;
  questionsReviewed: number;
  initialQuestionsReviewed?: number;
  reReviewQuestionsReviewed?: number;
  optionsShortened?: boolean;
}

export interface GenerationDiagnostics {
  httpStatus?: number;
  finishReason?: string;
  tokenUsage?: {
    promptTokens?: number;
    candidatesTokens?: number;
    totalTokens?: number;
  };
  questionsReturned?: number;
  questionsChecked?: number;
  questionsPassed?: number;
  rejectionReasons?: string[];
  reviewerUsed?: 'groq' | 'gemini' | 'none';
  groqUnavailable?: boolean;
  groqModelUsed?: string;
  groqModelsTried?: string[];
  groqFailureMessage?: string;
  groqFailureClass?: string;
  errorMessage?: string;
  perQuestionEvidence?: { id: string; evidenceFound: boolean | null }[];
  flags?: string[];
  qualityFlags?: string[];
  modelUsed?: string;
  timestamp?: string;
  plannedSubtypes?: { slotIndex: number; primary: string; backups: [string, string] }[];
  actualReturnedSubtypes?: string[];
  substitutionCount?: number;
  repairBreakdown?: {
    constraint: number;
    crossOption: number;
    lengthBias: number;
    exactText: number;
    reviewer: number;
  };
  questionsSentToRepair?: number;
  apiCallCount?: number;

  // Part E expanded diagnostics fields
  summary?: string;
  assemblyMode?: 'ai_reviewed' | 'ai_unreviewed' | 'hybrid' | 'rule_based';
  totalDurationMs?: number;
  timeline?: DiagnosticsStageEntry[];
  callUsages?: DiagnosticsCallTokenUsage[];
  groqTokenUsage?: {
    promptTokens?: number;
    candidatesTokens?: number;
    totalTokens?: number;
  };
  reviewerProof?: DiagnosticsReviewerProof;
  questionDetails?: DiagnosticsQuestionEntry[];
  whereItWentWrong?: DiagnosticsFailureEvent[];
  sourcePassageWordCount?: number;
  selectedCount?: number;
  repairedCount?: number;
  unreviewedCount?: number;
  ruleBasedCount?: number;
  droppedCount?: number;
  thinkingBudgetUsed?: number | null;
  structuralFailureCount?: number;
  structuralFailureStages?: {
    initial: number;
    repairRound1?: number;
    repairRound2?: number;
    regeneration?: number;
  };
  rigorLevel?: DifficultyLevel;
  focusMode?: string;
  rigorFocusNote?: string;
}

export interface TypeBreakdownItem {
  type: string;
  correct: number;
  total: number;
}

export interface RCAttempt {
  id: string | number;
  test_id: string | number;
  user_id?: string;
  user_name?: string;
  exam_type: ExamType;
  score: number;
  max_score: number;
  correct_count: number;
  wrong_count: number;
  unattempted_count: number;
  total_questions: number;
  time_seconds: number;
  wpm_estimate: number;
  answers: Record<string, string | null>;
  type_breakdown: TypeBreakdownItem[];
  created_at: string;
  rc_tests?: Partial<RCTest>;
}

export interface PYQCatalogItem {
  id: number;
  year: number;
  slot: number;
  passage_num: number;
  title: string;
  topic: string;
  source_work: string;
  question_count: number;
  linked_test_id: number | null;
}

export interface GuideContentBlock {
  heading: string;
  body: string;
  bullets?: string[];
  callout?: string;
}

export interface SpeedQuestion {
  q: string;
  options: string[];
  correctIndex: number;
}

export interface RCGuide {
  id: string | number;
  slug: string;
  category: 'guide' | 'blog' | 'speed_passage';
  eyebrow: string;
  title: string;
  summary: string;
  read_minutes: number;
  content_blocks: GuideContentBlock[] | {
    wordCount: number;
    paragraphs: string[];
    questions: SpeedQuestion[];
  };
}
