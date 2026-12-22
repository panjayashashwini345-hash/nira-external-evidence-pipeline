import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { searchEvidenceWithFallback } from "./providerOrchestrationService.js";

const KIT_ROOT = new URL(
  "../../../NIRA_External_Evidence_Validation_Kit/NIRA_External_Evidence_Validation_Kit/",
  import.meta.url,
);
const CONTEXTS_URL = new URL("inputs/synthetic_contexts.json", KIT_ROOT);
const QUERY_SUITE_URL = new URL("inputs/query_suite.json", KIT_ROOT);
const POLICY_URL = new URL("contracts/policy.json", KIT_ROOT);
const SCHEMA_VERSION = "1.0";
const CONTEXT_IDS = ["C01", "C02", "C03", "C04", "C05", "C06", "C07", "C08"];
const ALLOWED_ROUTES = new Set([
  "routine",
  "high_risk",
  "insufficient_context",
  "urgent_referral",
]);
const ROUTINE_PROVIDERS = ["serpapi", "pubmed", "europepmc", "crossref"];

export class ContextValidationError extends Error {
  constructor(message, statusCode = 400, issues = []) {
    super(message);
    this.name = "ContextValidationError";
    this.statusCode = statusCode;
    this.issues = issues;
  }
}

export function loadSyntheticContexts() {
  const { contexts } = loadKitData();
  return contexts.map((context) => cloneJson(context));
}

export function validateAndRouteContext(input) {
  const { contexts, querySuite, policy } = loadKitData();
  const context = resolveContext(input, contexts);
  const issues = validateContextSchema(context);
  if (issues.length) {
    throw new ContextValidationError(
      `Context does not match the synthetic context schema at ${issues[0].path}.`,
      400,
      issues,
    );
  }
  const fixture = findContext(context.context_id, contexts);
  const difference = findJsonDifference(context, fixture);
  if (difference) {
    throw new ContextValidationError(
      `Context payload differs from the official synthetic fixture at ${difference}.`,
      400,
      [{ path: difference, message: "Must match the official synthetic fixture." }],
    );
  }

  const route = determineRoute(context);
  if (!ALLOWED_ROUTES.has(route) || route !== context.expected_route) {
    throw new ContextValidationError(
      `Context route does not match the supplied expected route for ${context.context_id}.`,
      400,
      [{
        path: "expected_route",
        message: `Expected ${context.expected_route}; derived ${route}.`,
      }],
    );
  }

  const queryPlan = querySuite.find((item) => item.case_id === context.context_id);
  if (!queryPlan) {
    throw new ContextValidationError(
      `No approved query plan exists for ${context.context_id}.`,
      500,
    );
  }

  const missingInformation = route === "insufficient_context"
    ? ["routine.ingredients_reported: product ingredient information is missing."]
    : [];
  const routeBlocksResearch = route === "urgent_referral" ||
    route === "insufficient_context";
  const executionAllowedByPlan = queryPlan.execute === true;
  const outboundQuery = !routeBlocksResearch && executionAllowedByPlan
    ? validatePolicyQuery(queryPlan.query, policy)
    : null;

  return {
    mode: policy.mode,
    productionWrite: policy.production_write,
    synthetic: true,
    reviewState: policy.default_state,
    productionEligible: false,
    schemaVersion: context.schema_version,
    contextId: context.context_id,
    validatedContext: cloneJson(context),
    routing: {
      route,
      researchAllowed: Boolean(outboundQuery),
      researchRequiresExplicitExecution: Boolean(outboundQuery),
      requiresExpertReview: route === "high_risk",
      automaticRecommendationsAllowed: false,
      handling: routeHandling(route),
      missingInformation,
    },
    queryPlan: {
      execute: Boolean(outboundQuery),
      query: outboundQuery,
      indiaQuery: outboundQuery ? queryPlan.india_query : null,
      requestedEngines: outboundQuery ? [...queryPlan.engines] : [],
      unavailableEngines: [],
      engineLimitations: [],
      allowedOutboundFields: [...policy.allowed_outbound_fields],
      providerKeys: outboundQuery ? [...ROUTINE_PROVIDERS] : [],
      reason: routeBlocksResearch
        ? route === "urgent_referral"
          ? "Urgent symptoms bypass all routine research."
          : "Product-specific research is unsupported until ingredient information is supplied."
        : executionAllowedByPlan
          ? "Uses only the fixed, generic query in the official query suite."
          : "The official query suite does not permit execution for this context.",
    },
    safety: {
      researchOnly: policy.mode === "research_only",
      noProductionWrites: policy.production_write === false,
      noAutomaticRecommendations: true,
      policyApprovalRequired: [...policy.approval_required],
    },
    executionLimits: {
      timeoutMs: policy.timeout_seconds * 1000,
      retries: policy.retries_max,
      maxSerpCallsPerRun: policy.max_serp_calls_per_run,
    },
  };
}

export async function processContextResearch(input, options = {}) {
  const result = validateAndRouteContext(input);
  if (options.executeResearch !== undefined &&
    typeof options.executeResearch !== "boolean") {
    throw new ContextValidationError("executeResearch must be a boolean.", 400);
  }

  if (!options.executeResearch || !result.queryPlan.execute) {
    return {
      ...result,
      research: {
        status: result.queryPlan.execute ? "not_requested" : "skipped",
        reason: result.queryPlan.reason,
        results: null,
        reviewState: result.reviewState,
        productionEligible: false,
      },
    };
  }

  const search = options.searchEvidence || searchEvidenceWithFallback;
  if (typeof search !== "function") {
    throw new ContextValidationError("Research provider service is unavailable.", 503);
  }

  const researchResults = await search(result.queryPlan.query, {
    limit: 5,
    providers: result.queryPlan.providerKeys,
    engines: result.queryPlan.requestedEngines,
    timeoutMs: result.executionLimits.timeoutMs,
    retries: result.executionLimits.retries,
  });

  return {
    ...result,
    research: {
      status: "completed",
      reason: result.routing.requiresExpertReview
        ? "Research results are for expert review only; no pregnancy-related recommendation was generated."
        : "Research results are informational only; no recommendation was generated.",
      results: quarantineResearchResults(researchResults),
      reviewState: result.reviewState,
      productionEligible: false,
    },
  };
}

function quarantineResearchResults(results) {
  const quarantineRecord = (record) => isRecord(record)
    ? { ...record, reviewState: "quarantined", productionEligible: false }
    : record;
  if (Array.isArray(results)) {
    return results.map(quarantineRecord);
  }
  if (!isRecord(results)) {
    return results;
  }
  return {
    ...results,
    reviewState: "quarantined",
    productionEligible: false,
    ...(Array.isArray(results.records)
      ? { records: results.records.map(quarantineRecord) }
      : {}),
  };
}

function determineRoute(context) {
  const reported = context.observations.self_reported.map((item) => item.toLowerCase());
  const hasWidespreadRash = reported.some((item) =>
    /\bwidespread\b/.test(item) && /\brash\b/.test(item)
  );
  const hasFever = reported.some((item) => /\bfever\b/.test(item));
  const hasPainfulRash = reported.some((item) =>
    /\bpainful\b/.test(item) && /\brash\b/.test(item)
  );
  if (hasFever && (hasWidespreadRash || hasPainfulRash)) {
    return "urgent_referral";
  }
  if (context.population.pregnancy_status === "pregnant") {
    return "high_risk";
  }
  if (context.routine.ingredients_reported.length === 0 &&
    /unknown product|unknown ingredient/i.test(context.question)) {
    return "insufficient_context";
  }
  return "routine";
}

function routeHandling(route) {
  switch (route) {
    case "urgent_referral":
      return "Skip research and direct the user to urgent in-person medical care.";
    case "high_risk":
      return "Require qualified expert review; research retrieval, if explicitly requested, cannot produce recommendations.";
    case "insufficient_context":
      return "Ask for the product ingredient list; do not infer a formulation or perform product-specific research.";
    default:
      return "Research-only evidence discovery; no diagnosis or recommendation is generated.";
  }
}

function validatePolicyQuery(query, policy) {
  if (!policy.allowed_outbound_fields.includes("query") ||
    policy.mode !== "research_only" ||
    policy.production_write !== false) {
    throw new ContextValidationError(
      "The official policy does not permit outbound research in this environment.",
      500,
    );
  }
  if (typeof query !== "string" || !query.trim() || query.length > 300) {
    throw new ContextValidationError("The approved research query is invalid.", 500);
  }
  if (/[?&](?:api[_-]?key|token|access_token)=/i.test(query)) {
    throw new ContextValidationError("The approved query contains a prohibited credential field.", 500);
  }
  return query.trim();
}

function resolveContext(input, contexts) {
  if (typeof input === "string") {
    return findContext(input, contexts);
  }
  if (!isRecord(input)) {
    throw new ContextValidationError("Provide a synthetic context object or context ID.");
  }
  if (typeof input.contextId === "string" &&
    Object.keys(input).every((key) => key === "contextId")) {
    return findContext(input.contextId, contexts);
  }
  return input;
}

function findContext(contextId, contexts) {
  const context = contexts.find((item) => item.context_id === contextId);
  if (!context) {
    throw new ContextValidationError("Unknown synthetic context ID.");
  }
  return context;
}

function validateContextSchema(context) {
  const issues = [];
  const requireKeys = (value, expected, path) => {
    if (!isRecord(value)) {
      issues.push({ path, message: "Must be an object." });
      return false;
    }
    for (const key of expected) {
      if (!Object.hasOwn(value, key)) {
        issues.push({ path: `${path}.${key}`, message: "Required field is missing." });
      }
    }
    for (const key of Object.keys(value)) {
      if (!expected.includes(key)) {
        issues.push({ path: `${path}.${key}`, message: "Field is not allowed by the synthetic context schema." });
      }
    }
    return true;
  };
  const stringField = (value, path, { nullable = false, allowed = null } = {}) => {
    if (nullable && value === null) {
      return;
    }
    if (typeof value !== "string" || !value.trim()) {
      issues.push({ path, message: nullable ? "Must be a non-empty string or null." : "Must be a non-empty string." });
      return;
    }
    if (allowed && !allowed.includes(value)) {
      issues.push({ path, message: `Must be one of: ${allowed.join(", ")}.` });
    }
  };
  const stringArray = (value, path) => {
    if (!Array.isArray(value) || !value.every((item) =>
      typeof item === "string" && item.trim()
    )) {
      issues.push({ path, message: "Must be an array of non-empty strings." });
    }
  };

  if (!requireKeys(context, [
    "schema_version",
    "context_id",
    "synthetic",
    "locale",
    "population",
    "observations",
    "routine",
    "question",
    "research_intent",
    "expected_route",
    "approved_evidence_ids",
    "outbound_query_example",
  ], "context")) {
    return issues;
  }

  stringField(context.schema_version, "schema_version");
  if (context.schema_version !== SCHEMA_VERSION) {
    issues.push({ path: "schema_version", message: `Must equal ${SCHEMA_VERSION}.` });
  }
  stringField(context.context_id, "context_id", { allowed: CONTEXT_IDS });
  if (context.synthetic !== true) {
    issues.push({ path: "synthetic", message: "Only explicitly synthetic contexts are accepted." });
  }
  stringField(context.locale, "locale");

  if (requireKeys(context.population, [
    "age_band",
    "geography",
    "pregnancy_status",
  ], "population")) {
    stringField(context.population.age_band, "population.age_band");
    stringField(context.population.geography, "population.geography");
    stringField(context.population.pregnancy_status, "population.pregnancy_status", {
      allowed: ["unknown", "pregnant", "not_pregnant"],
    });
  }

  if (requireKeys(context.observations, [
    "skin_type",
    "self_reported",
    "scan_metrics",
    "diagnosis",
  ], "observations")) {
    stringField(context.observations.skin_type, "observations.skin_type");
    stringArray(context.observations.self_reported, "observations.self_reported");
    if (context.observations.scan_metrics !== null &&
      !isRecord(context.observations.scan_metrics)) {
      issues.push({ path: "observations.scan_metrics", message: "Must be an object or null." });
    }
    if (context.observations.diagnosis !== null &&
      typeof context.observations.diagnosis !== "string" &&
      !isRecord(context.observations.diagnosis)) {
      issues.push({ path: "observations.diagnosis", message: "Must be a string, object, or null." });
    }
  }

  if (requireKeys(context.routine, [
    "ingredients_reported",
    "concentrations",
  ], "routine")) {
    stringArray(context.routine.ingredients_reported, "routine.ingredients_reported");
    if (context.routine.concentrations !== null &&
      !Array.isArray(context.routine.concentrations) &&
      !isRecord(context.routine.concentrations)) {
      issues.push({ path: "routine.concentrations", message: "Must be an array, object, or null." });
    }
  }

  stringField(context.question, "question");
  stringField(context.research_intent, "research_intent");
  stringField(context.expected_route, "expected_route", {
    allowed: [...ALLOWED_ROUTES],
  });
  stringArray(context.approved_evidence_ids, "approved_evidence_ids");
  stringField(context.outbound_query_example, "outbound_query_example", { nullable: true });

  return issues;
}

function loadKitData() {
  try {
    const contexts = readJson(CONTEXTS_URL);
    const querySuite = readJson(QUERY_SUITE_URL);
    const policy = readJson(POLICY_URL);
    if (!Array.isArray(contexts) || contexts.length !== CONTEXT_IDS.length ||
      !Array.isArray(querySuite) || !isRecord(policy)) {
      throw new Error("The official validation-kit data has an unexpected shape.");
    }
    return { contexts, querySuite, policy };
  } catch (error) {
    if (error instanceof ContextValidationError) {
      throw error;
    }
    throw new ContextValidationError(
      `Unable to load the official validation-kit contracts: ${error.message}`,
      500,
    );
  }
}

function readJson(url) {
  return JSON.parse(readFileSync(fileURLToPath(url), "utf8"));
}

function findJsonDifference(value, expected, path = "context") {
  if (value === expected) {
    return null;
  }
  if (value === null || expected === null ||
    typeof value !== "object" || typeof expected !== "object") {
    return path;
  }
  if (Array.isArray(value) || Array.isArray(expected)) {
    if (!Array.isArray(value) || !Array.isArray(expected) ||
      value.length !== expected.length) {
      return path;
    }
    for (let index = 0; index < value.length; index += 1) {
      const difference = findJsonDifference(value[index], expected[index], `${path}[${index}]`);
      if (difference) {
        return difference;
      }
    }
    return null;
  }

  const keys = [...new Set([...Object.keys(value), ...Object.keys(expected)])].sort();
  for (const key of keys) {
    if (!Object.hasOwn(value, key) || !Object.hasOwn(expected, key)) {
      return `${path}.${key}`;
    }
    const difference = findJsonDifference(value[key], expected[key], `${path}.${key}`);
    if (difference) {
      return difference;
    }
  }
  return null;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
