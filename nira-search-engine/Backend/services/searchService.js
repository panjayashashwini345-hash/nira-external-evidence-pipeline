import {
  loadOfficialQueryCase,
  loadProviderContracts,
  loadProviderPolicy,
  ProviderRequestError,
  requestProviderText,
} from "./providerContractService.js";
import { inspectUntrustedContent } from "./contentSafetyService.js";
import { sanitizeUntrustedData } from "./secretRedactionService.js";

const MAX_QUERY_LENGTH = 300;

export async function searchWeb(query, options = {}) {
  return searchSerpApi(query, { ...options, contractName: "serp_google" });
}

export async function searchGoogle(query, options = {}) {
  return searchSerpApi(query, { ...options, contractName: "serp_google" });
}

export async function searchGoogleScholar(query, options = {}) {
  return searchSerpApi(query, { ...options, contractName: "serp_scholar" });
}

export async function searchIndiaDiscovery(caseId, options = {}) {
  const queryCase = loadOfficialQueryCase(caseId);
  if (!queryCase) {
    throw new Error("Unknown official query case.");
  }
  if (queryCase.execute !== true || typeof queryCase.india_query !== "string" ||
    !queryCase.india_query.trim()) {
    return {
      provider: "SerpApi India discovery",
      caseId,
      query: null,
      totalFound: 0,
      results: [],
      status: "skipped",
      reason: "The official query suite does not permit this case to execute.",
    };
  }

  const results = await searchSerpApi(queryCase.india_query, {
    ...options,
    contractName: "india_discovery",
  });
  return {
    provider: "SerpApi India discovery",
    caseId,
    query: queryCase.india_query,
    totalFound: results.length,
    results: results.map((result) => ({
      ...result,
      evidenceEligible: false,
    })),
    status: results.length ? "success" : "empty",
  };
}

async function searchSerpApi(query, options) {
  if (typeof query !== "string" || !query.trim()) {
    throw new Error("A valid search query is required.");
  }

  const cleanQuery = query.trim();
  if (cleanQuery.length > MAX_QUERY_LENGTH) {
    throw new Error(`Search query must be ${MAX_QUERY_LENGTH} characters or less.`);
  }

  const apiKey = process.env.SERPAPI_KEY;
  if (!apiKey) {
    throw new Error("SERPAPI_KEY is missing in environment configuration.");
  }

  const policy = loadProviderPolicy();
  const runContext = options.runContext || {
    calls: 0,
    maxCalls: policy.max_serp_calls_per_run,
  };
  const contract = loadProviderContracts().find(
    (item) => item.provider === options.contractName,
  );
  if (!contract || contract.method !== "GET" || typeof contract.url !== "string") {
    throw new Error("The requested SerpApi provider contract is unavailable.");
  }
  if (contract.params?.api_key !== "ENV:SERPAPI_KEY" ||
    typeof contract.response_root !== "string") {
    throw new Error("The SerpApi provider contract is malformed.");
  }

  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(contract.params)) {
    if (key === "api_key" && value === "ENV:SERPAPI_KEY") {
      params.set(key, apiKey);
    } else {
      params.set(key, String(value).replace(/\{(?:query|india_query)\}/g, cleanQuery));
    }
  }

  const callsBefore = runContext.calls;
  const responseText = await requestProviderText(
    `${contract.url}?${params.toString()}`,
    {
      timeoutMs: options.timeoutMs,
      maxResponseBytes: options.maxResponseBytes,
      retries: options.retries,
      fetchImpl: options.fetchImpl,
      headers: { Accept: "application/json" },
      beforeAttempt: () => consumeSerpCall(runContext, policy.max_serp_calls_per_run),
    },
  );

  let data;
  try {
    data = JSON.parse(responseText);
  } catch {
    const error = new Error("Invalid JSON response received from SerpApi.");
    error.errorCategory = "malformed_response";
    error.requestAttempts = runContext.calls - callsBefore;
    throw error;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    const error = new Error("Malformed response received from SerpApi.");
    error.errorCategory = "malformed_response";
    error.requestAttempts = runContext.calls - callsBefore;
    throw error;
  }
  if (data.error) {
    const errorText = typeof data.error === "string"
      ? data.error
      : JSON.stringify(data.error);
    const quotaExhausted = /quota|credits?\s+(?:limit|exhausted|used|remaining)|monthly limit|daily limit|out of searches|searches? exhausted|(?:no|zero|0)\s+(?:searches?|credits?)\s+(?:left|remaining)/i
      .test(errorText);
    const error = new Error(quotaExhausted
      ? "SerpApi quota is exhausted."
      : "SerpApi returned an API error.");
    error.errorCategory = quotaExhausted ? "quota_exhausted" : "provider_error";
    error.requestAttempts = runContext.calls - callsBefore;
    throw error;
  }
  const organicResults = contract.response_root.split(".").reduce(
    (value, key) => value?.[key],
    data,
  );
  if (!Array.isArray(organicResults) ||
    !organicResults.every((item) => item && typeof item === "object" && !Array.isArray(item))) {
    const error = new Error("Malformed organic_results received from SerpApi.");
    error.errorCategory = "malformed_response";
    error.requestAttempts = runContext.calls - callsBefore;
    throw error;
  }

  if (policy.mode !== "research_only" || policy.production_write !== false) {
    throw new Error("The official policy does not permit this SerpApi request.");
  }

  return organicResults.map((item) => {
    const result = sanitizeUntrustedData({
      title: typeof item.title === "string" ? item.title : "",
      link: typeof item.link === "string" ? item.link : "",
      snippet: typeof item.snippet === "string" ? item.snippet : "",
    });
    const contentSafety = inspectUntrustedContent(item);
    if (contentSafety.flagged) {
      result.injection_flag = true;
      result.contentSafety = contentSafety;
    }
    return result;
  });
}

function consumeSerpCall(runContext, maximumCalls) {
  const context = runContext || { calls: 0, maxCalls: maximumCalls };
  const limit = Math.min(
    Number.isInteger(context.maxCalls) ? context.maxCalls : maximumCalls,
    maximumCalls,
  );
  if (!Number.isInteger(context.calls) || context.calls < 0 || context.calls >= limit) {
    throw new ProviderRequestError(`SerpApi call limit of ${limit} per run was reached.`, {
      category: "call_limit",
    });
  }
  context.calls += 1;
}
