import { redactSecretText } from "./secretRedactionService.js";

const DECISIONS = new Set(["reject", "accept_for_research", "revoke"]);
const REVIEWER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
const RECORD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;

export class ReviewerWorkflowError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "ReviewerWorkflowError";
    this.statusCode = statusCode;
  }
}

export function createReviewerWorkflow({
  authorizeReviewer,
  clock = () => new Date(),
} = {}) {
  if (typeof authorizeReviewer !== "function") {
    throw new TypeError("A reviewer authorization function is required.");
  }

  const currentState = new Map();
  const auditEvents = new Map();

  return Object.freeze({
    recordDecision,
    getAuditHistory,
  });

  async function recordDecision({ recordId, decision, reason, reviewer }) {
    const request = validateRequest({ recordId, decision, reason, reviewer });
    await assertAuthorized(request.reviewer);

    const previousState = currentState.get(request.recordId) || "quarantined";
    const nextState = nextReviewState(previousState, request.decision);
    const events = auditEvents.get(request.recordId) || [];
    const event = makeAuditEvent({
      sequence: events.length + 1,
      recordId: request.recordId,
      decision: request.decision,
      reason: request.reason,
      reviewerId: request.reviewer.id,
      previousState,
      state: nextState,
      timestamp: clock(),
    });

    events.push(Object.freeze(event));
    auditEvents.set(request.recordId, events);
    currentState.set(request.recordId, nextState);

    return {
      recordId: request.recordId,
      reviewState: nextState,
      productionEligible: false,
      claimSupportAllowed: false,
      auditEvent: { ...event },
    };
  }

  async function getAuditHistory({ recordId, reviewer }) {
    if (typeof recordId !== "string" || !RECORD_ID_PATTERN.test(recordId)) {
      throw new ReviewerWorkflowError("A valid recordId is required.");
    }
    const authenticatedReviewer = validateReviewer(reviewer);
    await assertAuthorized(authenticatedReviewer);
    return (auditEvents.get(recordId) || []).map((event) => ({ ...event }));
  }

  async function assertAuthorized(reviewer) {
    let authorized = false;
    try {
      authorized = await authorizeReviewer(Object.freeze({
        ...reviewer,
        roles: Object.freeze([...reviewer.roles]),
      }));
    } catch {
      throw new ReviewerWorkflowError("Reviewer authorization failed.", 403);
    }
    if (authorized !== true) {
      throw new ReviewerWorkflowError("Authorized reviewer identity is required.", 403);
    }
  }
}

function validateRequest({ recordId, decision, reason, reviewer }) {
  if (typeof recordId !== "string" || !RECORD_ID_PATTERN.test(recordId)) {
    throw new ReviewerWorkflowError("A valid recordId is required.");
  }
  if (!DECISIONS.has(decision)) {
    throw new ReviewerWorkflowError(
      "Decision must be reject, accept_for_research, or revoke.",
    );
  }
  if (typeof reason !== "string" || !reason.trim() || reason.trim().length > 1000) {
    throw new ReviewerWorkflowError("A review reason between 1 and 1000 characters is required.");
  }
  return {
    recordId,
    decision,
    reason: redactSecretText(reason.trim()),
    reviewer: validateReviewer(reviewer),
  };
}

function validateReviewer(reviewer) {
  if (!reviewer || typeof reviewer !== "object" ||
    typeof reviewer.id !== "string" ||
    !REVIEWER_ID_PATTERN.test(reviewer.id)) {
    throw new ReviewerWorkflowError("Authenticated reviewer identity is required.", 403);
  }
  return {
    id: redactSecretText(reviewer.id),
    roles: Array.isArray(reviewer.roles)
      ? reviewer.roles.filter((role) => typeof role === "string").slice(0, 20)
      : [],
  };
}

function nextReviewState(currentState, decision) {
  if (decision === "revoke") {
    if (currentState !== "accepted_for_research") {
      throw new ReviewerWorkflowError(
        "Only an accepted research-review decision can be revoked.",
        409,
      );
    }
    return "quarantined";
  }
  if (currentState !== "quarantined") {
    throw new ReviewerWorkflowError(
      "A decision can be recorded only for quarantined evidence.",
      409,
    );
  }
  return decision === "reject" ? "rejected" : "accepted_for_research";
}

function makeAuditEvent(event) {
  const timestamp = event.timestamp instanceof Date
    ? event.timestamp.toISOString()
    : new Date(event.timestamp).toISOString();
  return {
    sequence: event.sequence,
    recordId: event.recordId,
    reviewerId: event.reviewerId,
    decision: event.decision,
    reason: event.reason,
    timestamp,
    previousState: event.previousState,
    state: event.state,
    mode: "research_only",
    productionEligible: false,
  };
}
