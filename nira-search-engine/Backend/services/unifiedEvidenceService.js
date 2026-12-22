import { searchWeb } from "./searchService.js";
import { searchPubMed, fetchPubMedDetails } from "../providers/pubmedProvider.js";
import {
  searchEuropePmc,
  fetchEuropePmcDetails,
} from "../providers/europePmcProvider.js";
import {
  searchCrossref,
  fetchCrossrefDetails,
} from "../providers/crossrefProvider.js";
import { searchIndianDermatology } from "../providers/indianDermatologyProvider.js";
import {
  redactSecretText,
  sanitizeUntrustedData,
} from "./secretRedactionService.js";
import {
  deduplicateEvidenceRecords,
  normalizeEvidenceRecords,
} from "./evidenceNormalizationService.js";

const MAX_RESULTS = 50;
// This regional provider composes the other APIs, so it is opt-in by default to avoid duplicate calls.
const DEFAULT_PROVIDERS = ["serpapi", "pubmed", "europepmc", "crossref"];
const AVAILABLE_PROVIDERS = [
  ...DEFAULT_PROVIDERS,
  "indian-dermatology",
];
const PROVIDER_NAMES = {
  serpapi: "SerpApi",
  pubmed: "PubMed",
  europepmc: "Europe PMC",
  crossref: "Crossref",
  "indian-dermatology": "Indian Dermatology Discovery",
};

class UnifiedEvidenceError extends Error {
  constructor(message, statusCode, sourceErrors = []) {
    super(message);
    this.name = "UnifiedEvidenceError";
    this.statusCode = statusCode;
    this.sourceErrors = sourceErrors;
  }
}

export async function searchUnifiedEvidence(query, limit = 10, providerKeys) {
  const cleanQuery = validateQuery(query);
  validateLimit(limit);
  const selectedProviders = normalizeProviderSelection(providerKeys);
  const tasks = selectedProviders.map((providerKey) => ({
    providerKey,
    providerName: PROVIDER_NAMES[providerKey],
    run: () => searchProvider(providerKey, cleanQuery, limit),
  }));
  const settled = await Promise.allSettled(tasks.map((task) => task.run()));
  const providerCounts = {};
  const sourceErrors = [];
  const records = [];

  settled.forEach((result, index) => {
    const task = tasks[index];
    if (result.status === "rejected") {
      sourceErrors.push({
        sourceProvider: task.providerName,
        message: safeErrorMessage(result.reason),
      });
      return;
    }

    providerCounts[task.providerName] = {
      totalFound: result.value.totalFound,
      returned: result.value.records.length,
    };
    records.push(...normalizeEvidenceRecords(result.value.records, {
      sourceProvider: task.providerName,
    }));
  });

  if (sourceErrors.length === tasks.length) {
    throw new UnifiedEvidenceError(
      "All selected evidence providers failed.",
      502,
      sourceErrors,
    );
  }

  const deduplicated = deduplicateEvidenceRecords(records);
  const evidence = deduplicated.slice(0, limit);
  return {
    query: cleanQuery,
    providers: selectedProviders.map((key) => PROVIDER_NAMES[key]),
    totalFound: deduplicated.length,
    returned: evidence.length,
    providerCounts,
    sourceErrors,
    records: evidence,
  };
}

export async function fetchUnifiedEvidenceByIdentifiers(identifiers) {
  const normalizedIdentifiers = normalizeIdentifiers(identifiers);
  const pmids = normalizedIdentifiers
    .filter((identifier) => identifier.type === "pmid")
    .map((identifier) => identifier.value);
  const pmcids = normalizedIdentifiers
    .filter((identifier) => identifier.type === "pmcid")
    .map((identifier) => identifier.value);
  const dois = normalizedIdentifiers
    .filter((identifier) => identifier.type === "doi")
    .map((identifier) => identifier.value);
  const tasks = [];

  if (pmids.length) {
    tasks.push({
      sourceProvider: "PubMed",
      run: async () => {
        const result = await fetchPubMedDetails(pmids);
        return { totalFound: result.returned, records: result.articles };
      },
    });
  }

  if (normalizedIdentifiers.length) {
    tasks.push({
      sourceProvider: "Europe PMC",
      run: async () => {
        const result = await fetchEuropePmcDetails(normalizedIdentifiers);
        return { totalFound: result.totalFound, records: result.articles };
      },
    });
  }

  if (dois.length) {
    tasks.push({
      sourceProvider: "Crossref",
      run: async () => {
        const result = await fetchCrossrefDetails(dois);
        return { totalFound: result.totalFound, records: result.articles };
      },
    });
  }

  const settled = await Promise.allSettled(tasks.map((task) => task.run()));
  const providerCounts = {};
  const sourceErrors = [];
  const records = [];

  settled.forEach((result, index) => {
    const task = tasks[index];
    if (result.status === "rejected") {
      sourceErrors.push({
        sourceProvider: task.sourceProvider,
        message: safeErrorMessage(result.reason),
      });
      return;
    }

    providerCounts[task.sourceProvider] = {
      totalFound: result.value.totalFound,
      returned: result.value.records.length,
    };
    records.push(...normalizeEvidenceRecords(result.value.records, {
      sourceProvider: task.sourceProvider,
    }));
  });

  if (sourceErrors.length === tasks.length) {
    throw new UnifiedEvidenceError(
      "All selected evidence providers failed.",
      502,
      sourceErrors,
    );
  }

  const evidence = deduplicateEvidenceRecords(records);
  return {
    identifiers: normalizedIdentifiers,
    providers: tasks.map((task) => task.sourceProvider),
    totalFound: evidence.length,
    returned: evidence.length,
    providerCounts,
    sourceErrors,
    records: evidence,
  };
}

function validateQuery(query) {
  if (typeof query !== "string" || !query.trim()) {
    throw new UnifiedEvidenceError("A valid evidence search query is required.", 400);
  }
  if (query.trim().length > 180) {
    throw new UnifiedEvidenceError("Search query must be 180 characters or less.", 400);
  }
  return query.trim();
}

function validateLimit(limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RESULTS) {
    throw new UnifiedEvidenceError("limit must be an integer between 1 and 50.", 400);
  }
}

function normalizeProviderSelection(providerKeys) {
  if (providerKeys === undefined || providerKeys === null) {
    return DEFAULT_PROVIDERS;
  }
  if (!Array.isArray(providerKeys) || providerKeys.length === 0) {
    throw new UnifiedEvidenceError("Select at least one evidence provider.", 400);
  }

  const normalized = [...new Set(providerKeys.map((key) => String(key).trim().toLowerCase()))];
  if (normalized.length === 1 && normalized[0] === "all") {
    return AVAILABLE_PROVIDERS;
  }

  const unknown = normalized.filter((key) => !AVAILABLE_PROVIDERS.includes(key));
  if (unknown.length) {
    throw new UnifiedEvidenceError(
      `Unsupported evidence provider: ${unknown.join(", ")}.`,
      400,
    );
  }

  return normalized;
}

function normalizeIdentifiers(identifiers) {
  if (!Array.isArray(identifiers) || identifiers.length === 0) {
    throw new UnifiedEvidenceError("Provide at least one PMID, PMCID, or DOI.", 400);
  }
  if (identifiers.length > 100) {
    throw new UnifiedEvidenceError("Provide no more than 100 identifiers.", 400);
  }

  const normalized = identifiers.map((identifier) => {
    if (
      !identifier ||
      typeof identifier !== "object" ||
      typeof identifier.type !== "string" ||
      typeof identifier.value !== "string"
    ) {
      throw new UnifiedEvidenceError("Each identifier must include a type and value.", 400);
    }

    const type = identifier.type.toLowerCase();
    const value = identifier.value.trim();
    const patterns = {
      pmid: /^[1-9]\d*$/,
      pmcid: /^PMC[1-9]\d*$/i,
      doi: /^10\.\d{4,9}\/\S+$/i,
    };
    if (!patterns[type] || !patterns[type].test(value)) {
      throw new UnifiedEvidenceError(`Invalid ${type || "publication"} identifier.`, 400);
    }
    return { type, value };
  });

  const dois = normalized.filter((identifier) => identifier.type === "doi");
  if (dois.length > 10) {
    throw new UnifiedEvidenceError("Provide no more than 10 DOIs per request.", 400);
  }

  return normalized;
}

async function searchProvider(providerKey, query, limit) {
  switch (providerKey) {
    case "serpapi": {
      const records = await searchWeb(query);
      return {
        totalFound: records.length,
        records: records.map((record) => {
          const { snippet: _snippet, ...metadata } = record;
          return {
            ...metadata,
            recordKind: "discovery_only",
            evidenceEligible: false,
          };
        }),
      };
    }
    case "pubmed": {
      const search = await searchPubMed(query, limit);
      const details = search.publicationIds.length
        ? await fetchPubMedDetails(search.publicationIds)
        : { articles: [] };
      return { totalFound: search.totalFound, records: details.articles };
    }
    case "europepmc": {
      const search = await searchEuropePmc(query, limit);
      return { totalFound: search.totalFound, records: search.articles };
    }
    case "crossref": {
      const search = await searchCrossref(query, limit);
      return { totalFound: search.totalFound, records: search.articles };
    }
    case "indian-dermatology": {
      const search = await searchIndianDermatology(query, limit);
      return { totalFound: search.totalFound, records: search.articles };
    }
    default:
      throw new UnifiedEvidenceError(`Unsupported evidence provider: ${providerKey}.`, 400);
  }
}

function safeErrorMessage(error) {
  const message = typeof error?.message === "string"
    ? error.message
    : "Provider request failed.";
  return redactSecretText(message);
}
