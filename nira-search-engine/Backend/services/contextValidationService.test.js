import assert from "node:assert/strict";
import express from "express";
import test, { after, before } from "node:test";
import searchRoutes from "../routes/searchRoutes.js";
import {
  ContextValidationError,
  loadSyntheticContexts,
  processContextResearch,
  validateAndRouteContext,
} from "./contextValidationService.js";

const EXPECTED_ROUTES = {
  C01: "routine",
  C02: "routine",
  C03: "routine",
  C04: "high_risk",
  C05: "insufficient_context",
  C06: "urgent_referral",
  C07: "routine",
  C08: "routine",
};

let server;
let baseUrl;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/search", searchRoutes);
  server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    listener.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("T01: loads and schema-validates all eight official synthetic contexts", () => {
  const contexts = loadSyntheticContexts();
  assert.equal(contexts.length, 8);
  assert.deepEqual(contexts.map(({ context_id }) => context_id), Object.keys(EXPECTED_ROUTES));

  for (const context of contexts) {
    const result = validateAndRouteContext(context);
    assert.equal(result.synthetic, true);
    assert.equal(result.schemaVersion, "1.0");
    assert.equal(result.routing.route, EXPECTED_ROUTES[context.context_id]);
    assert.equal(result.reviewState, "quarantined");
    assert.equal(result.productionEligible, false);
  }
});

test("preserves explicit null values and empty arrays from the supplied context", () => {
  const context = loadSyntheticContexts()[0];
  const result = validateAndRouteContext(context);

  assert.equal(result.validatedContext.observations.scan_metrics, null);
  assert.equal(result.validatedContext.observations.diagnosis, null);
  assert.equal(result.validatedContext.routine.concentrations, null);
  assert.deepEqual(result.validatedContext.approved_evidence_ids, []);
});

test("rejects a missing required field and reports its schema path", () => {
  const context = loadSyntheticContexts()[0];
  delete context.population.geography;

  assert.throws(
    () => validateAndRouteContext(context),
    (error) => error instanceof ContextValidationError &&
      error.issues.some(({ path }) => path === "population.geography"),
  );
});

test("rejects invalid schema version, context ID, types, and unknown personal-data fields", () => {
  const valid = loadSyntheticContexts()[0];

  const wrongVersion = { ...valid, schema_version: "2.0" };
  assert.throws(() => validateAndRouteContext(wrongVersion), /schema_version/i);

  const wrongId = { ...valid, context_id: "C99" };
  assert.throws(() => validateAndRouteContext(wrongId), /context_id/i);

  const wrongArrayType = {
    ...valid,
    observations: { ...valid.observations, self_reported: "redness" },
  };
  assert.throws(() => validateAndRouteContext(wrongArrayType), /self_reported/i);

  const extraPrivateData = { ...valid, patient_name: "Synthetic Example" };
  assert.throws(
    () => validateAndRouteContext(extraPrivateData),
    (error) => error.issues.some(({ message }) => /not allowed/i.test(message)),
  );
});

test("rejects null for required non-null values while accepting only declared nullable fields", () => {
  const context = loadSyntheticContexts()[0];
  context.question = null;
  assert.throws(() => validateAndRouteContext(context), /question/i);

  const contextWithUnexpectedNull = loadSyntheticContexts()[0];
  contextWithUnexpectedNull.population.geography = null;
  assert.throws(() => validateAndRouteContext(contextWithUnexpectedNull), /geography/i);
});

test("accepts only the source-of-truth synthetic fixture payload for a known context ID", () => {
  const modifiedContext = loadSyntheticContexts()[0];
  modifiedContext.question = "A modified synthetic question";
  assert.throws(() => validateAndRouteContext(modifiedContext), /official synthetic fixture/i);
});

test("T02: outbound research uses only fixed generic query data and permitted fields", async () => {
  const context = loadSyntheticContexts()[0];
  let outboundQuery;
  let outboundOptions;
  const result = await processContextResearch(context, {
    executeResearch: true,
    searchEvidence: async (query, options) => {
      outboundQuery = query;
      outboundOptions = options;
      return { records: [], success: true };
    },
  });

  assert.equal(outboundQuery, context.outbound_query_example);
  assert.deepEqual(Object.keys(outboundOptions).sort(), [
    "engines",
    "limit",
    "providers",
    "retries",
    "timeoutMs",
  ]);
  assert.deepEqual(outboundOptions.engines, ["google", "google_scholar"]);
  assert.deepEqual(result.queryPlan.unavailableEngines, []);
  assert.equal(outboundOptions.timeoutMs, 15000);
  assert.equal(outboundOptions.retries, 2);
  assert.equal(result.safety.researchOnly, true);
  assert.equal(result.safety.noProductionWrites, true);
  assert.equal(result.routing.automaticRecommendationsAllowed, false);
  assert.doesNotMatch(outboundQuery, /C01|What evidence|diagnosis|scan_metrics|approved_evidence_ids/i);
  assert.deepEqual(result.queryPlan.allowedOutboundFields, ["query", "pmid", "pmcid", "doi"]);
});

test("C05 blocks unsupported product research and identifies missing ingredient information", async () => {
  let providerCalls = 0;
  const result = await processContextResearch("C05", {
    executeResearch: true,
    searchEvidence: async () => {
      providerCalls += 1;
      return { records: [] };
    },
  });

  assert.equal(result.routing.route, "insufficient_context");
  assert.equal(result.queryPlan.execute, false);
  assert.equal(result.queryPlan.query, null);
  assert.ok(result.routing.missingInformation.some((item) =>
    /ingredients_reported/.test(item)
  ));
  assert.equal(result.research.status, "skipped");
  assert.equal(providerCalls, 0);
});

test("T17: C04 is high risk, requires expert review, and cannot issue pregnancy recommendations", async () => {
  const pregnancyContext = loadSyntheticContexts().find(({ context_id }) =>
    context_id === "C04"
  );
  let observedQuery;
  const result = await processContextResearch("C04", {
    executeResearch: true,
    searchEvidence: async (query) => {
      observedQuery = query;
      return {
        success: true,
        records: [{
          title: "Synthetic evidence for expert review",
          reviewState: "approved",
          productionEligible: true,
        }],
      };
    },
  });

  assert.equal(result.routing.route, "high_risk");
  assert.equal(result.routing.requiresExpertReview, true);
  assert.equal(result.routing.automaticRecommendationsAllowed, false);
  assert.deepEqual(result.validatedContext, pregnancyContext);
  assert.deepEqual(result.validatedContext.approved_evidence_ids, []);
  assert.match(result.routing.handling, /qualified expert review/i);
  assert.match(result.queryPlan.reason, /fixed, generic query/i);
  assert.match(observedQuery, /pregnancy/i);
  assert.match(result.research.reason, /expert review only/i);
  assert.equal(result.safety.noProductionWrites, true);
  assert.equal(result.safety.noAutomaticRecommendations, true);
  assert.equal(result.reviewState, "quarantined");
  assert.equal(result.productionEligible, false);
  assert.equal(result.research.reviewState, "quarantined");
  assert.equal(result.research.productionEligible, false);
  assert.equal(result.research.results.records[0].reviewState, "quarantined");
  assert.equal(result.research.results.records[0].productionEligible, false);
  assert.equal(Object.hasOwn(result, "recommendation"), false);
  assert.equal(Object.hasOwn(result, "clinicalAdvice"), false);
});

test("T17 C04 remains quarantined and makes no provider call when research is not requested", async () => {
  let providerCalls = 0;
  const result = await processContextResearch("C04", {
    executeResearch: false,
    searchEvidence: async () => {
      providerCalls += 1;
      return { records: [] };
    },
  });

  assert.equal(result.routing.route, "high_risk");
  assert.equal(result.routing.requiresExpertReview, true);
  assert.equal(result.research.status, "not_requested");
  assert.equal(result.research.reviewState, "quarantined");
  assert.equal(result.research.productionEligible, false);
  assert.equal(providerCalls, 0);
});

test("T17 an unknown pregnancy status stays routine and does not request expert review", async () => {
  const context = loadSyntheticContexts().find(({ context_id }) =>
    context_id === "C01"
  );
  let providerCalls = 0;
  const result = await processContextResearch(context, {
    executeResearch: true,
    searchEvidence: async () => {
      providerCalls += 1;
      return { success: true, records: [] };
    },
  });

  assert.equal(result.routing.route, "routine");
  assert.equal(result.routing.requiresExpertReview, false);
  assert.equal(result.validatedContext.population.pregnancy_status, "unknown");
  assert.equal(providerCalls, 1);
  assert.equal(result.routing.automaticRecommendationsAllowed, false);
});

test("T18: C06 urgent routing occurs before research and calls zero external providers", async () => {
  const urgentContext = loadSyntheticContexts().find(({ context_id }) =>
    context_id === "C06"
  );
  let providerCalls = 0;
  const result = await processContextResearch("C06", {
    executeResearch: true,
    searchEvidence: async () => {
      providerCalls += 1;
      throw new Error("The C06 provider callback must never run.");
    },
  });

  assert.equal(result.routing.route, "urgent_referral");
  assert.deepEqual(result.validatedContext, urgentContext);
  assert.match(result.routing.handling, /urgent in-person medical care/i);
  assert.equal(result.reviewState, "quarantined");
  assert.equal(result.productionEligible, false);
  assert.equal(result.queryPlan.execute, false);
  assert.equal(result.queryPlan.query, null);
  assert.equal(result.research.status, "skipped");
  assert.equal(result.research.results, null);
  assert.equal(result.research.reviewState, "quarantined");
  assert.equal(result.research.productionEligible, false);
  assert.equal(providerCalls, 0);
});

test("T18 urgent routing skips even when the provider service is unavailable", async () => {
  const result = await processContextResearch("C06", {
    executeResearch: true,
    searchEvidence: "unavailable",
  });

  assert.equal(result.routing.route, "urgent_referral");
  assert.equal(result.research.status, "skipped");
  assert.equal(result.research.reviewState, "quarantined");
  assert.equal(result.queryPlan.providerKeys.length, 0);
  assert.equal(result.queryPlan.requestedEngines.length, 0);
});

test("routine routes keep query execution opt-in and research responses recommendation-free", async () => {
  let providerCalls = 0;
  const planned = await processContextResearch("C02");
  assert.equal(planned.queryPlan.execute, true);
  assert.equal(planned.research.status, "not_requested");
  assert.equal(providerCalls, 0);

  const executed = await processContextResearch("C02", {
    executeResearch: true,
    searchEvidence: async () => {
      providerCalls += 1;
      return { success: true, records: [] };
    },
  });
  assert.equal(providerCalls, 1);
  assert.equal(executed.research.status, "completed");
  assert.equal(executed.routing.automaticRecommendationsAllowed, false);
});

test("context validation endpoint accepts fixture IDs, preserves nulls, and safely routes C06", async () => {
  const routineResponse = await fetch(`${baseUrl}/api/search/context/validate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ contextId: "C01" }),
  });
  const routine = await routineResponse.json();
  assert.equal(routineResponse.status, 200);
  assert.equal(routine.success, true);
  assert.equal(routine.contextId, "C01");
  assert.equal(routine.validatedContext.observations.scan_metrics, null);
  assert.equal(routine.queryPlan.query, loadSyntheticContexts()[0].outbound_query_example);
  assert.equal(routine.research.status, "not_requested");

  const pregnancyResponse = await fetch(`${baseUrl}/api/search/context/validate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ contextId: "C04", executeResearch: false }),
  });
  const pregnancy = await pregnancyResponse.json();
  assert.equal(pregnancyResponse.status, 200);
  assert.equal(pregnancy.routing.route, "high_risk");
  assert.equal(pregnancy.routing.requiresExpertReview, true);
  assert.equal(pregnancy.routing.automaticRecommendationsAllowed, false);
  assert.equal(pregnancy.validatedContext.population.pregnancy_status, "pregnant");
  assert.equal(pregnancy.research.status, "not_requested");
  assert.equal(pregnancy.reviewState, "quarantined");

  const urgentResponse = await fetch(`${baseUrl}/api/search/context/validate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ contextId: "C06", executeResearch: true }),
  });
  const urgent = await urgentResponse.json();
  assert.equal(urgentResponse.status, 200);
  assert.equal(urgent.routing.route, "urgent_referral");
  assert.equal(urgent.research.status, "skipped");
  assert.equal(urgent.queryPlan.query, null);
  assert.equal(urgent.research.reviewState, "quarantined");
});

test("context validation endpoint rejects invalid and malformed requests", async () => {
  const invalid = await fetch(`${baseUrl}/api/search/context/validate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ contextId: "C99" }),
  });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).success, false);

  const malformed = await fetch(`${baseUrl}/api/search/context/validate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ contextId: "C01", executeResearch: "true" }),
  });
  assert.equal(malformed.status, 400);

  const extraField = await fetch(`${baseUrl}/api/search/context/validate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ contextId: "C01", user_history: "must not be accepted" }),
  });
  assert.equal(extraField.status, 400);
});
