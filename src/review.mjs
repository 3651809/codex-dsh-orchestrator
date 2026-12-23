const REVIEW_FOCUSES = new Set(['contract', 'integration']);
const REVIEW_VERDICTS = new Set(['APPROVE', 'REVISE', 'ESCALATE']);

function isNonBlankString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function assertGateId(task) {
  const gateId = task?.lastGate?.gateId;
  if (!isNonBlankString(gateId)) {
    throw new Error('Task lastGate must have a non-empty gateId.');
  }
  return gateId;
}

/**
 * Validate and record independent review attestation for a task.
 * Mutates task.review and task.status, returning task.review.
 */
export function recordReview(task, { attempt, gateId, reviews } = {}) {
  if (!task || typeof task !== 'object') {
    throw new Error('task must be an object.');
  }
  if (task.status !== 'VERIFYING') {
    throw new Error(`Task must be VERIFYING to record review; current status: ${task.status}.`);
  }
  if (!task.lastGate || task.lastGate.passed !== true) {
    throw new Error('Task must have a passed lastGate before review.');
  }
  if (!Number.isInteger(attempt) || attempt !== task.attempt) {
    throw new Error(`Review attempt ${attempt} does not match task attempt ${task.attempt}.`);
  }
  const expectedGateId = assertGateId(task);
  if (!isNonBlankString(gateId)) {
    throw new Error('gateId must be a non-empty string.');
  }
  if (gateId !== expectedGateId) {
    throw new Error(`Review gateId "${gateId}" does not match lastGate.gateId "${expectedGateId}".`);
  }
  if (!Array.isArray(reviews)) {
    throw new Error('reviews must be an array.');
  }
  if (reviews.length < 2) {
    throw new Error('At least 2 reviews are required.');
  }

  const seen = new Set();
  const focuses = new Set();
  const normalized = [];
  for (const review of reviews) {
    if (!review || typeof review !== 'object') {
      throw new Error('Each review must be an object.');
    }
    const { reviewer, focus, verdict, summary } = review;
    if (!isNonBlankString(reviewer)) {
      throw new Error('Each review must have a non-empty reviewer id.');
    }
    const reviewerId = reviewer.trim();
    if (seen.has(reviewerId)) {
      throw new Error(`Duplicate reviewer id "${reviewerId}".`);
    }
    if (isNonBlankString(task.sessionId) && reviewerId === task.sessionId.trim()) {
      throw new Error(`Implementing session "${reviewerId}" cannot review its own work.`);
    }
    if (!REVIEW_FOCUSES.has(focus)) {
      throw new Error(`Reviewer "${reviewerId}" focus must be "contract" or "integration".`);
    }
    if (!REVIEW_VERDICTS.has(verdict)) {
      throw new Error(`Reviewer "${reviewerId}" verdict must be APPROVE, REVISE, or ESCALATE.`);
    }
    if (!isNonBlankString(summary)) {
      throw new Error(`Reviewer "${reviewerId}" must provide a non-empty summary.`);
    }
    seen.add(reviewerId);
    focuses.add(focus);
    normalized.push({ reviewer: reviewerId, focus, verdict, summary: summary.trim() });
  }

  if (!focuses.has('contract') || !focuses.has('integration')) {
    throw new Error('Reviews must cover both "contract" and "integration" focus areas.');
  }

  let verdict;
  if (normalized.every((r) => r.verdict === 'APPROVE')) {
    verdict = 'APPROVED';
  } else if (normalized.some((r) => r.verdict === 'ESCALATE')) {
    verdict = 'ESCALATED';
  } else {
    const exhausted =
      Number.isFinite(task.maxRetries) && (task.retryCount ?? 0) >= task.maxRetries;
    verdict = exhausted ? 'ESCALATED' : 'GATE_FAILED';
  }

  task.review = { attempt, gateId, reviews: normalized, verdict };
  task.status = verdict;
  return task.review;
}

/**
 * Throw unless the task has a current approval backed by its passed gate.
 */
export function requireApproval(task) {
  if (!task || typeof task !== 'object') {
    throw new Error('task must be an object.');
  }
  if (task.status !== 'APPROVED' || task.review?.verdict !== 'APPROVED') {
    throw new Error('Task does not have a current approval.');
  }
  if (!task.lastGate || task.lastGate.passed !== true) {
    throw new Error('Task approval requires a passed lastGate.');
  }
  const expectedGateId = assertGateId(task);
  if (task.review.attempt !== task.attempt) {
    throw new Error('Task approval is stale: attempt mismatch.');
  }
  if (task.review.gateId !== expectedGateId) {
    throw new Error('Task approval is stale: gateId mismatch.');
  }
  return task.review;
}
