import { XMLParser } from "fast-xml-parser";
import { requestProviderText } from "../services/providerContractService.js";
import { sanitizeUntrustedData } from "../services/secretRedactionService.js";

const BASE_URL = "https://api.crossref.org";
const MAX_RESULTS = 100;
const MAX_DOI_LOOKUPS = 10;
const entityParser = new XMLParser({
  htmlEntities: true,
  parseTagValue: false,
  trimValues: false,
});

class CrossrefError extends Error {
  constructor(message, statusCode, details = {}) {
    super(message);
    this.name = "CrossrefError";
    this.statusCode = statusCode;
    this.errorCategory = details.errorCategory || null;
    this.requestAttempts = details.requestAttempts || 0;
    this.upstreamStatusCode = details.upstreamStatusCode ?? null;
  }
}

async function requestCrossref(url, allowNotFound = false, requestOptions = {}) {
  try {
    const body = await requestProviderText(url, {
      timeoutMs: requestOptions.timeoutMs,
      maxResponseBytes: requestOptions.maxResponseBytes,
      retries: requestOptions.retries,
      fetchImpl: requestOptions.fetchImpl,
      headers: {
        Accept: "application/json",
        "User-Agent": "NIRA-External-Evidence-Intelligence-Pipeline/1.0",
      },
    });

    try {
      return JSON.parse(body);
    } catch {
      throw new CrossrefError("Invalid JSON response received from Crossref.", 502);
    }
  } catch (error) {
    if (allowNotFound && error.statusCode === 404) {
      return null;
    }
    if (error.errorCategory === "timeout") {
      throw new CrossrefError("Crossref request timed out after 15 seconds.", 504, {
        errorCategory: error.errorCategory,
        requestAttempts: error.requestAttempts,
        upstreamStatusCode: error.statusCode,
      });
    }
    if (error instanceof CrossrefError) {
      throw error;
    }
    throw new CrossrefError(
      error.statusCode
        ? `Crossref request failed: HTTP ${error.statusCode}`
        : error.message || "Unable to connect to Crossref.",
      error.statusCode === 429 ? 429 : 502,
      {
        errorCategory: error.errorCategory,
        requestAttempts: error.requestAttempts,
        upstreamStatusCode: error.statusCode,
      },
    );
  }
}

function validateLimit(limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RESULTS) {
    throw new CrossrefError("limit must be an integer between 1 and 100.", 400);
  }
}

function normalizeWorkList(data) {
  const message = data?.message;
  const items = message?.items;
  const totalResults = Number(message?.["total-results"]);

  if (
    !message ||
    !Array.isArray(items) ||
    !Number.isFinite(totalResults) ||
    !items.every((item) => item && typeof item === "object")
  ) {
    throw new CrossrefError("Unexpected response received from Crossref.", 502);
  }

  return { items, totalResults };
}

export async function searchCrossref(query, limit = 10, requestOptions = {}) {
  if (typeof query !== "string" || !query.trim()) {
    throw new CrossrefError("A valid Crossref search query is required.", 400);
  }
  if (query.trim().length > 1000) {
    throw new CrossrefError("Search query must be 1000 characters or less.", 400);
  }
  validateLimit(limit);

  const params = new URLSearchParams({
    "query.bibliographic": query.trim(),
    rows: String(limit),
  });
  const data = await requestCrossref(`${BASE_URL}/works?${params}`, false, requestOptions);
  const { items, totalResults } = normalizeWorkList(data);

  return {
    provider: "Crossref",
    query: query.trim(),
    totalFound: totalResults,
    returned: items.length,
    articles: items.map(normalizeWork),
  };
}

export async function fetchCrossrefDetails(dois, requestOptions = {}) {
  if (!Array.isArray(dois) || dois.length === 0) {
    throw new CrossrefError("At least one DOI is required.", 400);
  }
  if (dois.length > MAX_DOI_LOOKUPS) {
    throw new CrossrefError(`Provide up to ${MAX_DOI_LOOKUPS} DOIs per request.`, 400);
  }

  const requestedDois = dois.map(normalizeDoi);
  const uniqueDois = [...new Map(
    requestedDois.map((doi) => [doi.toLowerCase(), doi]),
  ).values()];
  const articles = [];
  const missingDois = [];

  for (let index = 0; index < uniqueDois.length; index += 1) {
    if (index > 0) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    const doi = uniqueDois[index];
    const data = await requestCrossref(
      `${BASE_URL}/works/${encodeURIComponent(doi)}`,
      true,
      requestOptions,
    );
    if (!data) {
      missingDois.push(doi);
      continue;
    }
    if (!data.message || typeof data.message !== "object" || Array.isArray(data.message)) {
      throw new CrossrefError("Unexpected response received from Crossref.", 502);
    }

    articles.push(normalizeWork(data.message));
  }

  return {
    provider: "Crossref",
    requestedDois,
    totalFound: articles.length,
    returned: articles.length,
    missingDois,
    articles,
  };
}

export async function resolveCrossrefDoi(doi, expected = {}, requestOptions = {}) {
  const requestedDoi = normalizeDoi(doi);
  if (!expected || typeof expected !== "object" || Array.isArray(expected)) {
    throw new CrossrefError("Expected publication metadata must be an object.", 400);
  }
  const expectedTitle = typeof expected.title === "string" && expected.title.trim()
    ? expected.title.trim()
    : null;
  const expectedYear = expected.year === undefined || expected.year === null
    ? null
    : String(expected.year).trim();
  if (expectedYear !== null && !/^\d{4}$/.test(expectedYear)) {
    throw new CrossrefError("Expected publication year must be a four-digit year.", 400);
  }

  const result = await fetchCrossrefDetails([requestedDoi], requestOptions);
  const work = result.articles[0] || null;
  if (!work) {
    return {
      requestedDoi,
      status: "not_found",
      work: null,
      comparisons: [],
    };
  }

  const returnedDoi = normalizeDoiValue(work.doi);
  const returnedTitle = firstTitle(work.title);
  const returnedYear = work.publicationDate?.year || null;
  const comparisons = [
    {
      field: "doi",
      expected: requestedDoi,
      returned: returnedDoi,
      matches: returnedDoi?.toLowerCase() === requestedDoi.toLowerCase(),
    },
  ];
  if (expectedTitle) {
    comparisons.push({
      field: "title",
      expected: expectedTitle,
      returned: returnedTitle,
      matches: normalizeTitle(expectedTitle) === normalizeTitle(returnedTitle),
    });
  }
  if (expectedYear) {
    comparisons.push({
      field: "publicationYear",
      expected: expectedYear,
      returned: returnedYear,
      matches: returnedYear === expectedYear,
    });
  }

  return {
    requestedDoi,
    status: comparisons.some((item) => item.matches === false)
      ? "mismatch"
      : expectedTitle || expectedYear
        ? "matched"
        : "doi_match_metadata_unchecked",
    work,
    comparisons,
  };
}

function normalizeDoi(doi) {
  if (typeof doi !== "string") {
    throw new CrossrefError(`Invalid DOI: ${String(doi ?? "").trim() || "(empty)"}.`, 400);
  }

  const normalized = doi.trim()
    .replace(/^doi:\s*/i, "")
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "");
  if (!/^10\.\d{4,9}\/\S+$/i.test(normalized)) {
    throw new CrossrefError(`Invalid DOI: ${doi.trim() || "(empty)"}.`, 400);
  }
  return normalized;
}

function normalizeDoiValue(value) {
  try {
    return normalizeDoi(value);
  } catch {
    return null;
  }
}

function firstTitle(value) {
  return Array.isArray(value) ? value.find((item) => typeof item === "string") || null : value;
}

function normalizeTitle(value) {
  return typeof value === "string"
    ? value.toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    : "";
}

function asArray(value) {
  if (value === undefined || value === null) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

function cleanText(value) {
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }

  const text = String(value)
    .replace(/<\/(?:p|div|li|br)\s*>/gi, " ")
    .replace(/<br\b[^>]*>/gi, " ")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/&(?!#(?:x[\da-f]+|\d+);|[a-z][a-z\d]+;)/gi, "&amp;")
    .replace(/</g, "&lt;");
  const decoded = entityParser.parse(`<value>${text}</value>`).value;

  return (typeof decoded === "string" ? decoded : "")
    .replace(/\s+/g, " ")
    .trim() || null;
}

function normalizeDate(work) {
  const dateParts =
    work["published-print"]?.["date-parts"]?.[0] ||
    work["published-online"]?.["date-parts"]?.[0] ||
    work.published?.["date-parts"]?.[0] ||
    work.issued?.["date-parts"]?.[0];

  if (!Array.isArray(dateParts) || dateParts.length === 0) {
    return null;
  }

  return {
    year: dateParts[0] === undefined ? null : String(dateParts[0]),
    month: dateParts[1] === undefined ? null : String(dateParts[1]).padStart(2, "0"),
    day: dateParts[2] === undefined ? null : String(dateParts[2]).padStart(2, "0"),
    season: null,
    medlineDate: null,
  };
}

function normalizeAuthor(author) {
  const given = cleanText(author?.given);
  const family = cleanText(author?.family);
  const name = cleanText(author?.name) ||
    [given, family].filter(Boolean).join(" ") ||
    null;
  const affiliations = asArray(author?.affiliation)
    .flatMap((affiliation) => asArray(affiliation?.name ?? affiliation))
    .map(cleanText)
    .filter(Boolean);

  return {
    name,
    foreName: given,
    lastName: family,
    initials: null,
    suffix: null,
    affiliations,
  };
}

function normalizeIntegrityRelations(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return [];
  }

  return Object.entries(value).flatMap(([type, relations]) =>
    asArray(relations).map((relation) => {
      const identifierType = String(relation?.["id-type"] || "").toLowerCase();
      const identifier = cleanText(relation?.id);
      return {
        type,
        relatedDoi: identifierType === "doi" ? identifier : null,
        relatedPmid: identifierType === "pmid" ? identifier : null,
        relatedPmcid: identifierType === "pmcid" ? identifier : null,
        reference: null,
      };
    }).filter((relation) =>
      relation.relatedDoi || relation.relatedPmid || relation.relatedPmcid
    )
  );
}

function normalizeWork(work) {
  const authors = asArray(work.author).map(normalizeAuthor);
  const affiliations = authors.flatMap((author) => author.affiliations);

  return sanitizeUntrustedData({
    doi: cleanText(work.DOI),
    title: cleanText(asArray(work.title)[0]),
    authors,
    affiliations: [...new Set(affiliations)],
    journal: cleanText(asArray(work["container-title"])[0]),
    publisher: cleanText(work.publisher),
    publicationDate: normalizeDate(work),
    abstract: asArray(work.abstract)
      .map(cleanText)
      .filter(Boolean)
      .map((text) => ({ label: null, nlmCategory: null, text })),
    volume: cleanText(work.volume),
    issue: cleanText(work.issue),
    page: cleanText(work.page),
    type: cleanText(work.type),
    integrityRelations: normalizeIntegrityRelations(work.relation),
    issn: asArray(work.ISSN).map(cleanText).filter(Boolean),
    url: cleanText(work.URL),
  });
}
