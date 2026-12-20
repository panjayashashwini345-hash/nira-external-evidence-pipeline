import { XMLParser } from "fast-xml-parser";

const BASE_URL = "https://api.crossref.org";
const MAX_RESULTS = 100;
const MAX_DOI_LOOKUPS = 10;
const entityParser = new XMLParser({
  htmlEntities: true,
  parseTagValue: false,
  trimValues: false,
});

class CrossrefError extends Error {
  constructor(message, statusCode) {
    super(message);
    this.name = "CrossrefError";
    this.statusCode = statusCode;
  }
}

async function requestCrossref(url, allowNotFound = false) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": "NIRA-External-Evidence-Intelligence-Pipeline/1.0",
      },
      signal: controller.signal,
    });

    if (allowNotFound && response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new CrossrefError(`Crossref request failed: HTTP ${response.status}`, 502);
    }

    try {
      return await response.json();
    } catch {
      throw new CrossrefError("Invalid JSON response received from Crossref.", 502);
    }
  } catch (error) {
    if (error.name === "AbortError") {
      throw new CrossrefError("Crossref request timed out after 15 seconds.", 504);
    }
    if (error instanceof CrossrefError) {
      throw error;
    }
    throw new CrossrefError("Unable to connect to Crossref.", 502);
  } finally {
    clearTimeout(timeout);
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

export async function searchCrossref(query, limit = 10) {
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
  const data = await requestCrossref(`${BASE_URL}/works?${params}`);
  const { items, totalResults } = normalizeWorkList(data);

  return {
    provider: "Crossref",
    query: query.trim(),
    totalFound: totalResults,
    returned: items.length,
    articles: items.map(normalizeWork),
  };
}

export async function fetchCrossrefDetails(dois) {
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

function normalizeDoi(doi) {
  if (
    typeof doi !== "string" ||
    !/^10\.\d{4,9}\/\S+$/i.test(doi.trim())
  ) {
    throw new CrossrefError(`Invalid DOI: ${String(doi ?? "").trim() || "(empty)"}.`, 400);
  }

  return doi.trim();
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

  return {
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
  };
}
