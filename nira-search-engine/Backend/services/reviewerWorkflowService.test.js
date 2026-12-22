import assert from "node:assert/strict";
import express from "express";
import test, { after, before } from "node:test";
import searchRoutes from "../routes/searchRoutes.js";
import {
  createReviewerWorkflow,
  ReviewerWorkflowError,
} from "./reviewerWorkflowService.js";

const authorizedReviewer = {
  id: "synthetic-reviewer-01",
  roles: ["evidence_reviewer"],
};
const unauthorizedReviewer = {
  id: "synthetic-observer-01",
  roles: ["observer"],
};

function createWorkflow() {
  let timestamp = 0;
  return createReviewerWorkflow({
    authorizeReviewer: (reviewer) => reviewer.roles.includes("evidence_reviewer"),
    clock: () => new Date(Date.UTC(2026, 11, 22, 0, 0, timestamp++)),
  });
}

test("T23 accepts and revokes research review decisions with append-only audit events", async () => {
  const workflow = createWorkflow();
  const first = await workflow.recordDecision({
    recordId: "doi:10.9999/synthetic-review",
    decision: "accept_for_research",
    reason: "Synthetic reviewer accepted metadata for research review.",
    reviewer: authorizedReviewer,
  });
  const second = await workflow.recordDecision({
    recordId: "doi:10.9999/synthetic-review",
    decision: "revoke",
    reason: "Synthetic reviewer revoked the research review decision.",
    reviewer: authorizedReviewer,
  });

  assert.equal(first.reviewState, "accepted_for_research");
  assert.equal(second.reviewState, "quarantined");
  assert.equal(first.productionEligible, false);
  assert.equal(first.claimSupportAllowed, false);
  assert.equal(second.productionEligible, false);

  const history = await workflow.getAuditHistory({
    recordId: "doi:10.9999/synthetic-review",
    reviewer: authorizedReviewer,
  });
  assert.equal(history.length, 2);
  assert.deepEqual(history.map((event) => event.decision), [
    "accept_for_research",
    "revoke",
  ]);
  assert.deepEqual(history.map((event) => event.sequence), [1, 2]);
  assert.deepEqual(history.map((event) => event.reviewerId), [
    authorizedReviewer.id,
    authorizedReviewer.id,
  ]);
  assert.ok(history.every((event) =>
    event.mode === "research_only" && event.productionEligible === false
  ));
});

test("T23 rejects quarantined evidence and records reviewer, reason, and timestamp", async () => {
  const workflow = createWorkflow();
  const result = await workflow.recordDecision({
    recordId: "pmid:99002301",
    decision: "reject",
    reason: "Synthetic evidence metadata is incomplete.",
    reviewer: authorizedReviewer,
  });

  assert.equal(result.reviewState, "rejected");
  assert.equal(result.auditEvent.reviewerId, authorizedReviewer.id);
  assert.equal(result.auditEvent.reason, "Synthetic evidence metadata is incomplete.");
  assert.equal(result.auditEvent.timestamp, "2026-12-22T00:00:00.000Z");
  await assert.rejects(() => workflow.recordDecision({
    recordId: "pmid:99002301",
    decision: "accept_for_research",
    reason: "Attempt to overwrite a decision.",
    reviewer: authorizedReviewer,
  }), (error) => error instanceof ReviewerWorkflowError && error.statusCode === 409);
});

test("T23 denies unauthorized changes and audit reads without modifying history", async () => {
  const workflow = createWorkflow();
  await assert.rejects(() => workflow.recordDecision({
    recordId: "doi:10.9999/unauthorized",
    decision: "reject",
    reason: "Unauthorized synthetic attempt.",
    reviewer: unauthorizedReviewer,
  }), (error) => error.statusCode === 403);
  await assert.rejects(() => workflow.getAuditHistory({
    recordId: "doi:10.9999/unauthorized",
    reviewer: unauthorizedReviewer,
  }), (error) => error.statusCode === 403);
  assert.deepEqual(await workflow.getAuditHistory({
    recordId: "doi:10.9999/unauthorized",
    reviewer: authorizedReviewer,
  }), []);
});

test("T23 audit snapshots cannot be mutated and decisions cannot create production approval", async () => {
  const workflow = createWorkflow();
  await workflow.recordDecision({
    recordId: "pmid:99002302",
    decision: "accept_for_research",
    reason: "Synthetic research-only acceptance.",
    reviewer: authorizedReviewer,
  });
  const firstRead = await workflow.getAuditHistory({
    recordId: "pmid:99002302",
    reviewer: authorizedReviewer,
  });
  firstRead[0].reason = "tampered";
  firstRead.push({ decision: "approve" });
  const secondRead = await workflow.getAuditHistory({
    recordId: "pmid:99002302",
    reviewer: authorizedReviewer,
  });

  assert.equal(secondRead.length, 1);
  assert.equal(secondRead[0].reason, "Synthetic research-only acceptance.");
  assert.equal(secondRead[0].decision, "accept_for_research");
  await assert.rejects(() => workflow.recordDecision({
    recordId: "pmid:99002302",
    decision: "approve",
    reason: "Unsupported approval.",
    reviewer: authorizedReviewer,
  }), (error) => error.statusCode === 400);
});

let server;
let baseUrl;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.headers["x-synthetic-auth"] === "authorized") {
      req.auth = { reviewer: authorizedReviewer };
    } else if (req.headers["x-synthetic-auth"] === "unauthorized") {
      req.auth = { reviewer: unauthorizedReviewer };
    }
    next();
  });
  app.locals.reviewerWorkflow = createWorkflow();
  app.use("/api/search", searchRoutes);
  server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    listener.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("T23 route takes identity only from trusted auth middleware and exposes reviewer audit", async () => {
  const url = `${baseUrl}/api/search/evidence/review`;
  const payload = {
    recordId: "doi:10.9999/route-review",
    decision: "reject",
    reason: "Synthetic route rejection.",
  };
  const unauthenticated = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert.equal(unauthenticated.status, 403);

  const spoofedIdentity = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-synthetic-auth": "authorized",
    },
    body: JSON.stringify({ ...payload, reviewer: unauthorizedReviewer }),
  });
  assert.equal(spoofedIdentity.status, 400);

  const unauthorized = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-synthetic-auth": "unauthorized",
    },
    body: JSON.stringify(payload),
  });
  assert.equal(unauthorized.status, 403);

  const recorded = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-synthetic-auth": "authorized",
    },
    body: JSON.stringify(payload),
  });
  assert.equal(recorded.status, 200);
  const recordBody = await recorded.json();
  assert.equal(recordBody.reviewState, "rejected");
  assert.equal(recordBody.productionEligible, false);
  assert.equal(recordBody.auditEvent.reviewerId, authorizedReviewer.id);

  const audit = await fetch(
    `${baseUrl}/api/search/evidence/review/${encodeURIComponent(payload.recordId)}/audit`,
    { headers: { "x-synthetic-auth": "authorized" } },
  );
  assert.equal(audit.status, 200);
  assert.equal((await audit.json()).events.length, 1);
});

test("T24 API validation errors and logs redact synthetic credential values", async () => {
  const syntheticCredential = "NIRA_SYNTHETIC_T24_LOG_SECRET";
  const prior = process.env.NIRA_TEST_SECRET;
  const originalConsoleError = console.error;
  const capturedLogs = [];
  process.env.NIRA_TEST_SECRET = syntheticCredential;
  console.error = (...values) => capturedLogs.push(values.join(" "));

  try {
    const response = await fetch(
      `${baseUrl}/api/search/crossref/details?doi=${encodeURIComponent(`invalid api_key=${syntheticCredential}`)}`,
    );
    assert.equal(response.status, 400);
    const responseBody = await response.text();
    assert.equal(responseBody.includes(syntheticCredential), false);
    assert.equal(capturedLogs.join(" ").includes(syntheticCredential), false);
    assert.match(responseBody, /\[redacted\]/);
  } finally {
    console.error = originalConsoleError;
    if (prior === undefined) {
      delete process.env.NIRA_TEST_SECRET;
    } else {
      process.env.NIRA_TEST_SECRET = prior;
    }
  }
});
