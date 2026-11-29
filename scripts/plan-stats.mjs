import {
  planQuestions,
  shuffleQuestionsAndOptions,
  QUESTION_CATALOG,
  SUBTYPE_BY_ID,
  DEEP_SUBTYPES,
  MAX_LOCATE_SLOTS,
  MIN_DISTINCT_OPERATIONS,
  getSubtypeWeight,
  isSubtypeAllowedForMode,
  meetsFocusQuota,
  cryptoRng
} from '../src/lib/questionPlan.ts';
import { pickExtraCandidateSubtypes } from '../src/lib/rcPrompt.ts';

function runPlanSimulation(
  examType,
  totalRuns = 10000,
  difficulty = 'Challenging',
  focusMode = 'Balanced Exam Mix'
) {
  const isGmat = examType === 'GMAT';
  const numQuestions = isGmat ? 5 : 4;
  const letters = isGmat ? ['A', 'B', 'C', 'D', 'E'] : ['A', 'B', 'C', 'D'];
  const maxLocateAllowed = isGmat ? MAX_LOCATE_SLOTS.GMAT : MAX_LOCATE_SLOTS.CAT;

  const subtypeCounts = {};
  const backupCounts = {};
  const spareCounts = {};
  const archetypeCounts = {};
  const archetypePlanCounts = {};
  for (const c of QUESTION_CATALOG) {
    subtypeCounts[c.id] = 0;
    backupCounts[c.id] = 0;
    spareCounts[c.id] = 0;
    archetypeCounts[c.archetype] = 0;
    archetypePlanCounts[c.archetype] = 0;
  }

  const operations = ['locate', 'interpret', 'infer', 'synthesize', 'evaluate'];
  const operationTotalSlots = {};
  const operationPlanCounts = {};
  for (const op of operations) {
    operationTotalSlots[op] = 0;
    operationPlanCounts[op] = 0;
  }

  const distinctOpsDistribution = {};
  const multiParagraphSlotDistribution = Array(numQuestions).fill(0);

  let locateCapPassCount = 0;
  let minDistinctOpsPassCount = 0;
  let deepSlotPassCount = 0;
  let exactlyOneMultiParaPassCount = 0;
  let focusQuotaPassCount = 0;
  let forcedPlanCount = 0;

  let globalQuestionRuns = 0;
  let negativePlanRuns = 0;
  let zeroWeightPickCount = 0;
  let disallowedModePickCount = 0;
  const globalPositionCounts = Array(numQuestions).fill(0);
  const correctLetterByPosition = Array.from({ length: numQuestions }, () => {
    const obj = {};
    for (const l of letters) obj[l] = 0;
    return obj;
  });

  let consecutiveRepeatCount = 0;
  let previousSignature = null;

  for (let run = 0; run < totalRuns; run++) {
    const plan = planQuestions(examType, difficulty, cryptoRng, focusMode);

    if (plan.forced) {
      forcedPlanCount++;
    }

    // Consecutive repetition check
    if (previousSignature !== null && plan.signature === previousSignature) {
      consecutiveRepeatCount++;
    }
    previousSignature = plan.signature;

    // Track operations and constraints
    let locateCount = 0;
    let deepCount = 0;
    let multiParaCount = 0;
    let hasNegative = false;
    const opsInThisPlan = new Set();
    const archetypesInThisPlan = new Set();
    const backupIdsInPlan = new Set();
    let hasGlobal = false;

    plan.slots.forEach((slot, sIdx) => {
      if (getSubtypeWeight(slot.primary.id, examType) <= 0) zeroWeightPickCount++;
      if (!isSubtypeAllowedForMode(slot.primary, examType, difficulty, focusMode)) disallowedModePickCount++;
      subtypeCounts[slot.primary.id] = (subtypeCounts[slot.primary.id] || 0) + 1;
      for (const b of slot.backups) {
        if (getSubtypeWeight(b.id, examType) <= 0) zeroWeightPickCount++;
        if (!isSubtypeAllowedForMode(b, examType, difficulty, focusMode)) disallowedModePickCount++;
        backupIdsInPlan.add(b.id);
      }
      archetypeCounts[slot.primary.archetype] = (archetypeCounts[slot.primary.archetype] || 0) + 1;
      archetypesInThisPlan.add(slot.primary.archetype);

      const op = slot.operation;
      operationTotalSlots[op] = (operationTotalSlots[op] || 0) + 1;
      opsInThisPlan.add(op);
      if (op === 'locate') locateCount++;
      if (slot.primary.flags.negative) hasNegative = true;

      if (slot.deep || DEEP_SUBTYPES.has(slot.primary.id)) deepCount++;
      if (slot.multiParagraph) {
        multiParaCount++;
        multiParagraphSlotDistribution[sIdx]++;
      }

      if (slot.primary.flags.global) {
        hasGlobal = true;
      }
    });

    for (const bid of backupIdsInPlan) {
      backupCounts[bid] = (backupCounts[bid] || 0) + 1;
    }
    const spares = pickExtraCandidateSubtypes(plan, 2, cryptoRng, focusMode);
    for (const sp of spares) {
      if (getSubtypeWeight(sp.id, examType) <= 0) zeroWeightPickCount++;
      if (!isSubtypeAllowedForMode(sp, examType, difficulty, focusMode)) disallowedModePickCount++;
      spareCounts[sp.id] = (spareCounts[sp.id] || 0) + 1;
    }

    if (hasNegative) negativePlanRuns++;
    if (hasGlobal) globalQuestionRuns++;
    for (const arch of archetypesInThisPlan) {
      archetypePlanCounts[arch] = (archetypePlanCounts[arch] || 0) + 1;
    }
    for (const op of opsInThisPlan) {
      operationPlanCounts[op] = (operationPlanCounts[op] || 0) + 1;
    }

    const distinctCount = opsInThisPlan.size;
    distinctOpsDistribution[distinctCount] = (distinctOpsDistribution[distinctCount] || 0) + 1;

    if (locateCount <= (difficulty === 'Brutal' ? 0 : maxLocateAllowed)) locateCapPassCount++;
    if (distinctCount >= MIN_DISTINCT_OPERATIONS) minDistinctOpsPassCount++;
    if (deepCount >= 1) deepSlotPassCount++;
    if (multiParaCount === 1) exactlyOneMultiParaPassCount++;
    if (meetsFocusQuota(plan.slots.map((s) => s.primary), examType, focusMode)) focusQuotaPassCount++;

    // Create mock questions to test shuffling
    const mockQuestions = plan.slots.map((slot, idx) => {
      const isCorrectKey = letters[idx % letters.length];
      const opts = letters.map((l) => ({
        letter: l,
        text: `Option ${l} for ${slot.primary.label}`,
        explanation: `Explanation for ${l}`
      }));
      return {
        id: `q${idx + 1}`,
        type: slot.primary.archetype,
        subtype: slot.primary.label,
        stem: slot.primary.stemHint,
        correctLetter: isCorrectKey,
        options: opts,
        isGlobal: !!slot.primary.flags.global
      };
    });

    const shuffled = shuffleQuestionsAndOptions(mockQuestions, isGmat, cryptoRng);

    for (let pos = 0; pos < shuffled.length; pos++) {
      const q = shuffled[pos];
      correctLetterByPosition[pos][q.correctLetter]++;
      if (q.isGlobal) {
        globalPositionCounts[pos]++;
      }
    }
  }

  return {
    examType,
    difficulty,
    focusMode,
    totalRuns,
    subtypeCounts,
    backupCounts,
    spareCounts,
    archetypeCounts,
    archetypePlanCounts,
    operationTotalSlots,
    operationPlanCounts,
    distinctOpsDistribution,
    multiParagraphSlotDistribution,
    locateCapPassCount,
    minDistinctOpsPassCount,
    deepSlotPassCount,
    exactlyOneMultiParaPassCount,
    focusQuotaPassCount,
    forcedPlanCount,
    globalQuestionRuns,
    negativePlanRuns,
    zeroWeightPickCount,
    disallowedModePickCount,
    globalPositionCounts,
    correctLetterByPosition,
    consecutiveRepeatCount
  };
}

function printStats(stats) {
  const {
    examType,
    difficulty,
    focusMode,
    totalRuns,
    subtypeCounts,
    backupCounts,
    spareCounts,
    archetypeCounts,
    archetypePlanCounts,
    operationTotalSlots,
    operationPlanCounts,
    distinctOpsDistribution,
    multiParagraphSlotDistribution,
    locateCapPassCount,
    minDistinctOpsPassCount,
    deepSlotPassCount,
    exactlyOneMultiParaPassCount,
    focusQuotaPassCount,
    forcedPlanCount,
    globalQuestionRuns,
    negativePlanRuns,
    zeroWeightPickCount,
    disallowedModePickCount,
    globalPositionCounts,
    correctLetterByPosition,
    consecutiveRepeatCount
  } = stats;

  const pct = (val, denom = totalRuns) => ((val / denom) * 100).toFixed(2) + '%';

  console.log(`\n======================================================`);
  console.log(`PLANNER STATS SIMULATION: ${examType} [${difficulty} | ${focusMode}] (${totalRuns.toLocaleString()} runs)`);
  console.log(`======================================================`);

  console.log(`\n1. CONSTRAINT VERIFICATION (Target: 100% compliance):`);
  console.log(`   - Distinct operations >= 3:              ${minDistinctOpsPassCount} / ${totalRuns} (${pct(minDistinctOpsPassCount)})`);
  console.log(`   - Locate questions <= cap:               ${locateCapPassCount} / ${totalRuns} (${pct(locateCapPassCount)})`);
  console.log(`   - Deep reasoning slots >= 1:             ${deepSlotPassCount} / ${totalRuns} (${pct(deepSlotPassCount)})`);
  console.log(`   - Exactly 1 [MULTI-PARAGRAPH] slot:      ${exactlyOneMultiParaPassCount} / ${totalRuns} (${pct(exactlyOneMultiParaPassCount)})`);
  console.log(`   - Focus quota compliant:                 ${focusQuotaPassCount} / ${totalRuns} (${pct(focusQuotaPassCount)})`);
  console.log(`   - Forced fallback plans:                 ${forcedPlanCount} / ${totalRuns} (${pct(forcedPlanCount)})`);
  console.log(`   - Zero-weight / disallowed mode picks:   ${zeroWeightPickCount} / ${disallowedModePickCount}`);
  console.log(`   - Plans with >= 1 negative stem:         ${negativePlanRuns} / ${totalRuns} (${pct(negativePlanRuns)})`);

  console.log(`\n2. COGNITIVE OPERATIONS DISTRIBUTION:`);
  for (const [op, count] of Object.entries(operationPlanCounts)) {
    const totalSlots = operationTotalSlots[op] || 0;
    console.log(`   - ${op.padEnd(14)}: ${pct(count).padStart(7)} of plans (${count.toString().padStart(5)} / ${totalRuns}) | Total primary slots: ${totalSlots.toString().padStart(5)}`);
  }

  console.log(`\n3. DISTINCT OPERATIONS PER PLAN DISTRIBUTION:`);
  for (const [distinctCount, count] of Object.entries(distinctOpsDistribution).sort((a, b) => Number(a[0]) - Number(b[0]))) {
    console.log(`   - ${distinctCount} distinct operations: ${count.toString().padStart(5)} plans (${pct(count)})`);
  }

  console.log(`\n4. MULTI-PARAGRAPH TAG SLOT DISTRIBUTION:`);
  for (let s = 0; s < multiParagraphSlotDistribution.length; s++) {
    const count = multiParagraphSlotDistribution[s];
    console.log(`   - Slot ${s + 1}: ${count.toString().padStart(5)} (${pct(count)})`);
  }

  console.log(`\n5. ARCHETYPE OCCURRENCE ACROSS PLANS:`);
  const sortedArchetypes = Object.entries(archetypePlanCounts).sort((a, b) => b[1] - a[1]);
  for (const [arch, count] of sortedArchetypes) {
    const totalSlots = archetypeCounts[arch] || 0;
    console.log(`   - ${arch.padEnd(25)}: ${pct(count).padStart(7)} of plans (${count.toString().padStart(5)} / ${totalRuns}) | Total primary slots: ${totalSlots.toString().padStart(5)}`);
  }

  console.log(`\n6. SUBTYPE FREQUENCIES (% of plans as Primary / Backup / Spare):`);
  const sortedSubtypes = Object.entries(subtypeCounts).sort((a, b) => b[1] - a[1]);
  for (const [id, count] of sortedSubtypes) {
    const item = SUBTYPE_BY_ID.get(id);
    const bCnt = backupCounts[id] || 0;
    const sCnt = spareCounts[id] || 0;
    console.log(`   - ${id.padEnd(22)} [${item?.archetype.padEnd(22)} / ${item?.operation.padEnd(10)}]: P=${pct(count).padStart(7)} B=${pct(bCnt).padStart(7)} S=${pct(sCnt).padStart(7)}`);
  }

  console.log(`\n7. GLOBAL QUESTION OCCURRENCE & POSITION:`);
  console.log(`   - Plans containing a global question: ${globalQuestionRuns} / ${totalRuns} (${pct(globalQuestionRuns)})`);
  for (let i = 0; i < globalPositionCounts.length; i++) {
    const count = globalPositionCounts[i];
    console.log(`   - Question ${i + 1}: ${count.toString().padStart(6)} (${pct(count, globalQuestionRuns || 1)} of global questions)`);
  }

  console.log(`\n8. CORRECT LETTER DISTRIBUTION BY POSITION (after shuffling):`);
  for (let pos = 0; pos < correctLetterByPosition.length; pos++) {
    const row = correctLetterByPosition[pos];
    const lettersStr = Object.entries(row)
      .map(([l, cnt]) => `${l}: ${pct(cnt)}`)
      .join(' | ');
    console.log(`   - Position ${pos + 1}: [ ${lettersStr} ]`);
  }

  console.log(`\n9. CONSECUTIVE ORDERED ARCHETYPE REPETITIONS:`);
  console.log(`   - Consecutive identical archetype sequence: ${consecutiveRepeatCount} / ${totalRuns} (${pct(consecutiveRepeatCount)})\n`);
}

console.log('Running 10,000 simulations for CAT [Challenging | Balanced Exam Mix]...');
const catStats = runPlanSimulation('CAT', 10000, 'Challenging', 'Balanced Exam Mix');
printStats(catStats);

console.log('Running 10,000 simulations for CAT [Brutal | Balanced Exam Mix]...');
const catBrutal = runPlanSimulation('CAT', 10000, 'Brutal', 'Balanced Exam Mix');
printStats(catBrutal);

console.log('Running 10,000 simulations for CAT [Challenging | Inference & Implicit Logic]...');
const catInfChal = runPlanSimulation('CAT', 10000, 'Challenging', 'Inference & Implicit Logic');
printStats(catInfChal);

console.log('Running 10,000 simulations for CAT [Brutal | Inference & Implicit Logic]...');
const catInfBrutal = runPlanSimulation('CAT', 10000, 'Brutal', 'Inference & Implicit Logic');
printStats(catInfBrutal);

console.log('Running 10,000 simulations for CAT [Challenging | Main Idea & Structure]...');
const catStrChal = runPlanSimulation('CAT', 10000, 'Challenging', 'Main Idea & Structure');
printStats(catStrChal);

console.log('Running 10,000 simulations for CAT [Brutal | Main Idea & Structure]...');
const catStrBrutal = runPlanSimulation('CAT', 10000, 'Brutal', 'Main Idea & Structure');
printStats(catStrBrutal);

console.log('Running 10,000 simulations for GMAT [Challenging | Balanced Exam Mix]...');
const gmatStats = runPlanSimulation('GMAT', 10000, 'Challenging', 'Balanced Exam Mix');
printStats(gmatStats);

console.log('\n=== PHASE 2 MODE COMPARISON SUMMARY (10,000 runs each) ===');
for (const s of [catStats, catBrutal, catInfChal, catInfBrutal, catStrChal, catStrBrutal, gmatStats]) {
  const n = s.totalRuns;
  const pct = (v) => ((v / n) * 100).toFixed(2) + '%';
  const locPlans = pct(s.operationPlanCounts.locate || 0);
  const evalPlans = pct(s.operationPlanCounts.evaluate || 0);
  const infPlans = pct(s.archetypePlanCounts['Inference'] || 0);
  const miPlans = pct(s.archetypePlanCounts['Main Idea'] || 0);
  const pfPlans = pct(s.archetypePlanCounts['Paragraph Function'] || 0);
  const attPlans = pct(s.subtypeCounts['attitude'] || 0);
  console.log(
    `${s.examType.padEnd(4)} | ${s.difficulty.padEnd(11)} | ${s.focusMode.padEnd(26)} | forced=${s.forcedPlanCount} | focusOK=${pct(s.focusQuotaPassCount)} | loc=${locPlans} | eval=${evalPlans} | Inf=${infPlans} | MI=${miPlans} | PF=${pfPlans} | attitude=${attPlans}`
  );
}
