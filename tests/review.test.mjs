import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { recordReview, requireApproval } from '../src/review.mjs';

function makeTask(overrides = {}) {
  return {
    id: 't1',
    status: 'VERIFYING',
    attempt: 2,
    retryCount: 0,
    maxRetries: 2,
    sessionId: 'session-impl',
    lastGate: { passed: true, gateId: 'gate-42' },
    ...overrides,
  };
}

function reviews(overrides = {}) {
  return [
    { reviewer: 'r-contract', focus: 'contract', verdict: 'APPROVE', summary: 'contract ok', ...overrides },
    { reviewer: 'r-integration', focus: 'integration', verdict: 'APPROVE', summary: 'integration ok', ...overrides },
  ];
}

describe('recordReview', () => {
  it('records unanimous approval and marks task APPROVED', () => {
    const task = makeTask();
    const result = recordReview(task, { attempt: 2, gateId: 'gate-42', reviews: reviews() });
    assert.equal(result, task.review);
    assert.equal(task.status, 'APPROVED');
    assert.equal(task.review.verdict, 'APPROVED');
    assert.equal(task.review.attempt, 2);
    assert.equal(task.review.gateId, 'gate-42');
    assert.equal(task.review.reviews.length, 2);
  });

  it('marks ESCALATED when any reviewer escalates', () => {
    const task = makeTask();
    const rs = reviews();
    rs[1].verdict = 'ESCALATE';
    recordReview(task, { attempt: 2, gateId: 'gate-42', reviews: rs });
    assert.equal(task.status, 'ESCALATED');
    assert.equal(task.review.verdict, 'ESCALATED');
  });

  it('marks GATE_FAILED on revise and ESCALATED when retries are exhausted', () => {
    const task = makeTask();
    const rs = reviews();
    rs[0].verdict = 'REVISE';
    recordReview(task, { attempt: 2, gateId: 'gate-42', reviews: rs });
    assert.equal(task.status, 'GATE_FAILED');
    assert.equal(task.review.verdict, 'GATE_FAILED');

    const exhausted = makeTask({ retryCount: 2, maxRetries: 2 });
    recordReview(exhausted, { attempt: 2, gateId: 'gate-42', reviews: rs });
    assert.equal(exhausted.status, 'ESCALATED');
    assert.equal(exhausted.review.verdict, 'ESCALATED');
  });

  it('requires VERIFYING status, passed gate, matching attempt and non-empty gateId', () => {
    const opts = { attempt: 2, gateId: 'gate-42', reviews: reviews() };
    assert.throws(() => recordReview(makeTask({ status: 'AWAITING_GATE' }), opts), /VERIFYING/);
    assert.throws(() => recordReview(makeTask({ lastGate: { passed: false, gateId: 'gate-42' } }), opts), /passed lastGate/);
    assert.throws(() => recordReview(makeTask({ lastGate: null }), opts), /passed lastGate/);
    assert.throws(() => recordReview(makeTask(), { ...opts, attempt: 1 }), /attempt/);
    assert.throws(() => recordReview(makeTask(), { ...opts, gateId: 'other' }), /gateId/);
    assert.throws(() => recordReview(makeTask(), { ...opts, gateId: '' }), /gateId/);
    assert.throws(() => recordReview(makeTask({ lastGate: { passed: true } }), opts), /gateId/);
  });

  it('rejects invalid review sets', () => {
    const task = makeTask();
    const base = { attempt: 2, gateId: 'gate-42' };
    assert.throws(() => recordReview(task, { ...base, reviews: 'nope' }), /array/);
    assert.throws(() => recordReview(task, { ...base, reviews: [reviews()[0]] }), /At least 2/);
    assert.throws(
      () => recordReview(task, { ...base, reviews: [reviews()[0], { ...reviews()[1], reviewer: 'r-contract' }] }),
      /Duplicate reviewer/
    );
    assert.throws(
      () => recordReview(task, { ...base, reviews: [reviews()[0], { ...reviews()[1], focus: 'contract' }] }),
      /both "contract" and "integration"/
    );
    assert.throws(
      () => recordReview(task, { ...base, reviews: [reviews()[0], { ...reviews()[1], focus: 'security' }] }),
      /focus/
    );
    assert.throws(
      () => recordReview(task, { ...base, reviews: [reviews()[0], { ...reviews()[1], verdict: 'MAYBE' }] }),
      /verdict/
    );
    assert.throws(
      () => recordReview(task, { ...base, reviews: [reviews()[0], { ...reviews()[1], summary: '   ' }] }),
      /summary/
    );
    assert.throws(
      () => recordReview(task, { ...base, reviews: [{ ...reviews()[0], reviewer: 'session-impl' }, reviews()[1]] }),
      /cannot review its own work/
    );
    assert.equal(task.review, undefined);
    assert.equal(task.status, 'VERIFYING');
  });
});

describe('requireApproval', () => {
  it('returns the approval when current and gate matches', () => {
    const task = makeTask();
    recordReview(task, { attempt: 2, gateId: 'gate-42', reviews: reviews() });
    assert.equal(requireApproval(task), task.review);
  });

  it('throws for missing, stale, or unapproved state', () => {
    assert.throws(() => requireApproval(makeTask()), /approval/);
    const approved = makeTask();
    recordReview(approved, { attempt: 2, gateId: 'gate-42', reviews: reviews() });
    assert.throws(() => requireApproval({ ...approved, status: 'VERIFYING' }), /approval/);
    assert.throws(() => requireApproval({ ...approved, attempt: 3 }), /attempt mismatch/);
    assert.throws(
      () => requireApproval({ ...approved, lastGate: { passed: true, gateId: 'gate-other' } }),
      /gateId mismatch/
    );
    assert.throws(
      () => requireApproval({ ...approved, lastGate: { passed: false, gateId: 'gate-42' } }),
      /passed lastGate/
    );
    assert.throws(
      () => requireApproval({ ...approved, lastGate: null }),
      /passed lastGate/
    );
  });
});
