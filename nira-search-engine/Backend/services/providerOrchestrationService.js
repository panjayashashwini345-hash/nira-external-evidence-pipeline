import { searchWeb } from "./searchService.js";
import {
  searchPubMed,
  fetchPubMedDetails,
} from "../providers/pubmedProvider.js";
import { searchEuropePmc } from "../providers/europePmcProvider.js";
import { searchCrossref } from "../providers/crossrefProvider.js";
import { searchIndianDermatology } from "../providers/indianDermatologyProvider.js";
import {
  deduplicateEvidenceRecords,
  normalizeEvidenceRecords,
} from "./evidenceNormalizationService.js";

const PROVIDERS = [
  { key: "serpapi", name: "SerpApi" },
  { key: "pubmed", name: "PubMed" },
  { key: "europepmc", name: "Europe PMC" },
  { key: "crossref", name: "Crossref" },
  { key: "indian-dermatology", name: "Indian Dermatology Discovery" },
];
const DEFAULT_PROVIDERS = ["serpapi", "pubmed", "europepmc", "crossref"];
const MAX_LIMIT = 50;
const DEFAULT_TIMEOUT_MS = 35000;
const MAX_TIMEOUT_MS = 60000;
const DEFAULT_RETRIES = 1;
const MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 250;
const MAX_RETRY_DELAY_MS = 5000;

export class ProviderOrchestrationError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "ProviderOrchestrationError";
    this.statusCode = statusCode;
  }
}

export async function searchEvidenceWithFallback(query, options = {}) {
  const cleanQuery = validateQuery(query);
  const limit = validateIntegerOption(options.limit, 10, 1, MAX_LIMIT, "limit");
  const timeoutMs = validateIntegerOption(
    options.timeoutMs,
    DEFAULT_TIMEOUT_MS,
    100,
    MAX_TIMEOUT_MS,
    "timeoutMs",
  );
  const retries = validateIntegerOption(
    options.retries,
    DEFAULT_RETRIES,
    0,
    MAX_RETRIES,
    "retries",
  );
  const retryDelayMs = validateIntegerOption(
    options.retryDelayMs,
    DEFAULT_RETRY_DELAY_MS,
    0,
    MAX_RETRY_DELAY_MS,
    "retryDelayMs",
  );
  const selectedProviders = normalizeProviderSelection(options.providers);
  const providerSearchers = {
    ...createProviderSearchers(),
    ...(isRecord(options.providerSearchers) ? options.providerSearchers : {}),
  };
  const selected = new Set(selectedProviders);

  const providerResults = await Promise.all(PROVIDERS.map(async ({ key, name }) => {
    if (!selected.has(key)) {
      return skippedResult(key, name);
    }

    return runProvider({
      key,
      name,
      query: cleanQuery,
      limit,
      timeoutMs,
      retries,
      retryDelayMs,
      searcher: providerSearchers[key],
    });
  }));

  const providerRecords = providerResults.flatMap((result) => result.records || []);
  const normalizedRecords = normalizeEvidenceRecords(providerRecords);
  const uniqueRecords = deduplicateEvidenceRecords(normalizedRecords);
  const records = uniqueRecords.slice(0, limit);
  const activeResults = providerResults.filter((result) => result.status !== "skipped");
  const successfulProviders = activeResults.filter((result) =>
    result.status === "success" || result.status === "empty"
  ).length;
  const failedProviders = activeResults.filter((result) =>
    ["failed", "timeout", "rate_limited"].includes(result.status)
  ).length;
  const hasProviderWarnings = activeResults.some((result) =>
    (result.componentFailures || []).length > 0 ||
    result.errorCategory === "malformed_response"
  );
  const overallStatus = successfulProviders === 0
    ? records.length > 0
      ? "partial_success"
      : "failed"
    : failedProviders > 0 || hasProviderWarnings
      ? "partial_success"
      : records.length > 0
        ? "success"
        : "empty";

  return {
    query: cleanQuery,
    limit,
    selectedProviders,
    overallStatus,
    success: overallStatus !== "failed",
    totalFound: uniqueRecords.length,
    returned: records.length,
    providerReportedTotal: activeResults.reduce((total, result) =>
      total + (Number.isFinite(result.totalFound) ? result.totalFound : 0), 0),
    providers: providerResults.map(({ records: providerRecordsForResult, ...result }) => result),
    records,
  };
}

async function runProvider({
  key,
  name,
  query,
  limit,
  timeoutMs,
  retries,
  retryDelayMs,
  searcher,
}) {
  const startTime = Date.now();
  let attempts = 0;
  let lastError;

  while (attempts <= retries) {
    attempts += 1;
    try {
      if (typeof searcher !== "function") {
        const error = new Error("Provider adapter is unavailable.");
        error.errorCategory = "configuration_error";
        throw error;
      }

      const response = await withTimeout(
        () => searcher(query, limit),
        timeoutMs,
        `${name} search timed out after ${timeoutMs} ms.`,
      );
      const parsed = parseProviderResponse(response);
      const validRawRecords = parsed.records.filter(isProviderRecord);
      const malformedCount = parsed.records.length - validRawRecords.length;
      const records = normalizeEvidenceRecords(validRawRecords, {
        sourceProvider: name,
      });

      if (malformedCount > 0 || records.length !== validRawRecords.length) {
        return {
          ...resultBase(key, name, startTime, attempts),
          status: "failed",
          resultCount: records.length,
          totalFound: parsed.totalFound,
          errorCategory: "malformed_response",
          message: `Provider returned ${malformedCount + validRawRecords.length - records.length} malformed record(s); valid records were retained.`,
          records,
          componentFailures: parsed.componentFailures,
        };
      }

      const componentFailures = parsed.componentFailures.map((failure) => ({
        source: safeText(failure.source || failure.sourceProvider) || name,
        message: safeErrorMessage(failure.message || failure.error),
      }));
      const status = records.length > 0 ? "success" : "empty";
      const hasComponentFailures = componentFailures.length > 0;

      return {
        ...resultBase(key, name, startTime, attempts),
        status,
        resultCount: records.length,
        totalFound: parsed.totalFound,
        errorCategory: hasComponentFailures ? "partial_upstream_failures" : null,
        message: hasComponentFailures
          ? "Some component sources failed; results returned by this provider were retained."
          : null,
        componentFailures,
        records,
      };
    } catch (error) {
      lastError = error;
      const category = classifyError(error);
      const canRetry = isRetryable(category, error) && attempts <= retries;
      if (!canRetry) {
        return {
          ...resultBase(key, name, startTime, attempts),
          status: statusForError(category),
          resultCount: 0,
          totalFound: 0,
          errorCategory: category,
          message: safeErrorMessage(error),
          records: [],
          componentFailures: normalizeComponentFailures(error, name),
        };
      }

      await delay(retryDelayMs * (2 ** (attempts - 1)));
    }
  }

  const category = classifyError(lastError);
  return {
    ...resultBase(key, name, startTime, attempts),
    status: statusForError(category),
    resultCount: 0,
    totalFound: 0,
    errorCategory: category,
    message: safeErrorMessage(lastError),
    records: [],
    componentFailures: normalizeComponentFailures(lastError, name),
  };
}

function createProviderSearchers() {
  return {
    serpapi: async (query) => {
      const records = await searchWeb(query);
      return { totalFound: records.length, records };
    },
    pubmed: async (query, limit) => {
      const search = await searchPubMed(query, limit);
      const details = search.publicationIds.length
        ? await fetchPubMedDetails(search.publicationIds)
        : { articles: [] };
      return {
        totalFound: search.totalFound,
        records: details.articles,
      };
    },
    europepmc: async (query, limit) => {
      const result = await searchEuropePmc(query, limit);
      return {
        totalFound: result.totalFound,
        records: result.articles,
      };
    },
    crossref: async (query, limit) => {
      const result = await searchCrossref(query, limit);
      return {
        totalFound: result.totalFound,
        records: result.articles,
      };
    },
    "indian-dermatology": async (query, limit) => {
      const result = await searchIndianDermatology(query, limit);
      return {
        totalFound: result.totalFound,
        records: result.articles,
        componentFailures: result.sourceErrors || [],
      };
    },
  };
}

function parseProviderResponse(response) {
  if (!isRecord(response) || !Array.isArray(response.records)) {
    const error = new Error("Malformed provider response: expected an object containing a records array.");
    error.errorCategory = "malformed_response";
    throw error;
  }
  if (response.totalFound !== undefined &&
    (!Number.isFinite(response.totalFound) || response.totalFound < 0)) {
    const error = new Error("Malformed provider response: totalFound must be a non-negative number.");
    error.errorCategory = "malformed_response";
    throw error;
  }
  if (response.componentFailures !== undefined &&
    (!Array.isArray(response.componentFailures) ||
      !response.componentFailures.every(isRecord))) {
    const error = new Error("Malformed provider response: componentFailures must be an array of objects.");
    error.errorCategory = "malformed_response";
    throw error;
  }

  return {
    records: response.records,
    totalFound: response.totalFound ?? response.records.length,
    componentFailures: response.componentFailures || [],
  };
}

function normalizeProviderSelection(providers) {
  if (providers === undefined || providers === null) {
    return DEFAULT_PROVIDERS;
  }
  const values = Array.isArray(providers)
    ? providers
    : typeof providers === "string"
      ? providers.split(",")
      : null;
  if (!values || values.length === 0) {
    throw new ProviderOrchestrationError("Select at least one provider.");
  }

  const normalized = [...new Set(values.map((value) =>
    typeof value === "string" ? value.trim().toLowerCase() : ""
  ))];
  if (normalized.length === 1 && normalized[0] === "all") {
    return PROVIDERS.map(({ key }) => key);
  }
  const unknown = normalized.filter((key) =>
    !PROVIDERS.some((provider) => provider.key === key)
  );
  if (unknown.length) {
    throw new ProviderOrchestrationError(
      `Unsupported provider selection: ${unknown.join(", ")}.`,
    );
  }
  return normalized;
}

function validateQuery(query) {
  if (typeof query !== "string" || !query.trim()) {
    throw new ProviderOrchestrationError("A valid search query is required.");
  }
  if (query.trim().length > 180) {
    throw new ProviderOrchestrationError("Search query must be 180 characters or less.");
  }
  return query.trim();
}

function validateIntegerOption(value, fallback, minimum, maximum, name) {
  if (value === undefined || value === null) {
    return fallback;
  }
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new ProviderOrchestrationError(
      `${name} must be an integer between ${minimum} and ${maximum}.`,
    );
  }
  return value;
}

function classifyError(error) {
  if (error?.errorCategory) {
    return error.errorCategory;
  }
  const message = String(error?.message || "");
  const httpStatus = message.match(
    /\b(?:http(?:\s+status)?|status(?:\s+code)?|returned(?:\s+status)?)\s*[:=]?\s*(\d{3})\b/i,
  );
  const status = Number(httpStatus?.[1] || error?.statusCode || 0);

  if (status === 429 || /\b429\b|rate.?limit/i.test(message)) {
    return "rate_limited";
  }
  if (error?.orchestrationTimeout || error?.name === "AbortError" ||
    /\btime(?:d)? out\b|\btimeout\b/i.test(message)) {
    return "timeout";
  }
  if (/invalid\s+(?:json|xml)|malformed|unexpected response|invalid response/i.test(message)) {
    return "invalid_response";
  }
  if (/SERPAPI_KEY is missing|provider adapter is unavailable/i.test(message)) {
    return "configuration_error";
  }
  if (status >= 400 && status < 500) {
    return "client_error";
  }
  if (status >= 500 && status < 600) {
    return "server_error";
  }
  if (error?.name === "TypeError" ||
    /\b(?:network|fetch failed|unable to connect|connection|econn|enotfound|eai_again)\b/i.test(message)) {
    return "network_error";
  }
  return "provider_error";
}

function isRetryable(category, error) {
  if (category === "rate_limited" || category === "server_error" ||
    category === "network_error") {
    return true;
  }
  return category === "timeout" && !error?.orchestrationTimeout;
}

function statusForError(category) {
  if (category === "timeout") {
    return "timeout";
  }
  if (category === "rate_limited") {
    return "rate_limited";
  }
  return "failed";
}

function normalizeComponentFailures(error, providerName) {
  const failures = Array.isArray(error?.sourceErrors) ? error.sourceErrors : [];
  return failures.map((failure) => ({
    source: safeText(failure.source || failure.sourceProvider) || providerName,
    message: safeErrorMessage(failure.message || failure.error),
  }));
}

function resultBase(key, name, startTime, attempts) {
  return {
    provider: key,
    providerName: name,
    durationMs: Math.max(0, Date.now() - startTime),
    attempts,
    retryCount: Math.max(0, attempts - 1),
  };
}

function skippedResult(key, name) {
  return {
    provider: key,
    providerName: name,
    status: "skipped",
    durationMs: 0,
    resultCount: 0,
    totalFound: 0,
    attempts: 0,
    retryCount: 0,
    errorCategory: null,
    message: "Provider was not selected.",
    componentFailures: [],
  };
}

function withTimeout(operation, timeoutMs, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(message);
      error.orchestrationTimeout = true;
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([Promise.resolve().then(operation), timeout])
    .finally(() => clearTimeout(timer));
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function safeErrorMessage(error) {
  const message = typeof error?.message === "string"
    ? error.message
    : "Provider request failed.";
  return message
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]")
    .replace(/((?:api[_-]?key|access[_-]?token|authorization|password|client[_-]?secret|credential|serpapi_key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;]+)/gi, "$1[redacted]")
    .replace(/([?&](?:api[_-]?key|access[_-]?token|token)=)[^&\s]+/gi, "$1[redacted]")
    .slice(0, 500);
}

function safeText(value) {
  return typeof value === "string" ? value.trim().slice(0, 120) : null;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isProviderRecord(value) {
  if (!isRecord(value)) {
    return false;
  }
  return [
    "doi",
    "pmid",
    "pmcid",
    "title",
    "journal",
    "sourceUrl",
    "sourceRecordUrls",
    "url",
    "link",
    "abstract",
    "authors",
  ].some((field) => hasValue(value[field]));
}

function hasValue(value) {
  if (value === null || value === undefined) {
    return false;
  }
  if (typeof value === "string") {
    return Boolean(value.trim());
  }
  if (Array.isArray(value)) {
    return value.some(hasValue);
  }
  if (isRecord(value)) {
    return Object.values(value).some(hasValue);
  }
  return true;
}
