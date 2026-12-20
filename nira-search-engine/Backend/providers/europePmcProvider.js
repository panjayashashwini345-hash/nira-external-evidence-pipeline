import { XMLParser } from "fast-xml-parser";

const BASE_URL = "https://www.ebi.ac.uk/europepmc/webservices/rest";
const MAX_RESULTS = 100;
const entityParser = new XMLParser({
  htmlEntities: true,
  parseTagValue: false,
  trimValues: false,
});

class EuropePmcError extends Error {
  constructor(message, statusCode) {
    super(message);
    this.name = "EuropePmcError";
    this.statusCode = statusCode;
  }
}

async function requestEuropePmc(params) {
  const url = `${BASE_URL}/search?${new URLSearchParams(params)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new EuropePmcError(
        `Europe PMC request failed: HTTP ${response.status}`,
        502,
      );
    }

    try {
      return await response.json();
    } catch {
      throw new EuropePmcError("Invalid JSON response received from Europe PMC.", 502);
    }
  } catch (error) {
    if (error.name === "AbortError") {
      throw new EuropePmcError("Europe PMC request timed out after 15 seconds.", 504);
    }

    if (error instanceof EuropePmcError) {
      throw error;
    }

    throw new EuropePmcError("Unable to connect to Europe PMC.", 502);
  } finally {
    clearTimeout(timeout);
  }
}

function validatePageSize(pageSize) {
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_RESULTS) {
    throw new EuropePmcError("limit must be an integer between 1 and 100.", 400);
  }
}

function getResults(data) {
  const hitCount = Number(data?.hitCount);
  const results = data?.resultList?.result;

  if (!Number.isFinite(hitCount) || !Array.isArray(results)) {
    throw new EuropePmcError("Unexpected response received from Europe PMC.", 502);
  }

  if (!results.every((result) => result && typeof result === "object")) {
    throw new EuropePmcError("Malformed publication data received from Europe PMC.", 502);
  }

  return { hitCount, results };
}

export async function searchEuropePmc(query, limit = 10) {
  if (typeof query !== "string" || !query.trim()) {
    throw new EuropePmcError("A valid Europe PMC search query is required.", 400);
  }
  if (query.trim().length > 1000) {
    throw new EuropePmcError("Search query must be 1000 characters or less.", 400);
  }
  validatePageSize(limit);

  const data = await requestEuropePmc({
    query: query.trim(),
    format: "json",
    pageSize: String(limit),
    resultType: "core",
  });
  const { hitCount, results } = getResults(data);

  return {
    provider: "Europe PMC",
    query: query.trim(),
    totalFound: hitCount,
    returned: results.length,
    articles: results.map(normalizePublication),
  };
}

export async function fetchEuropePmcDetails(identifiers) {
  if (!Array.isArray(identifiers) || identifiers.length === 0) {
    throw new EuropePmcError("At least one Europe PMC identifier is required.", 400);
  }
  if (identifiers.length > MAX_RESULTS) {
    throw new EuropePmcError("Provide up to 100 Europe PMC identifiers.", 400);
  }

  const normalizedIdentifiers = identifiers.map(normalizeIdentifier);
  const query = normalizedIdentifiers.map(identifierQuery).join(" OR ");
  const data = await requestEuropePmc({
    query: normalizedIdentifiers.length > 1 ? `(${query})` : query,
    format: "json",
    pageSize: String(MAX_RESULTS),
    resultType: "core",
  });
  const { hitCount, results } = getResults(data);
  const articles = uniquePublications(results.map(normalizePublication));
  const missingIdentifiers = normalizedIdentifiers.filter((identifier) =>
    !articles.some((article) => matchesIdentifier(article, identifier)),
  );

  return {
    provider: "Europe PMC",
    requestedIdentifiers: normalizedIdentifiers,
    totalFound: hitCount,
    returned: articles.length,
    missingIdentifiers,
    articles,
  };
}

function normalizeIdentifier(identifier) {
  if (
    !identifier ||
    typeof identifier !== "object" ||
    typeof identifier.type !== "string" ||
    typeof identifier.value !== "string"
  ) {
    throw new EuropePmcError("Each identifier must include a type and value.", 400);
  }

  const type = identifier.type.toLowerCase();
  const value = identifier.value.trim();
  const valid = {
    pmid: /^[1-9]\d*$/,
    pmcid: /^PMC[1-9]\d*$/i,
    doi: /^10\.\d{4,9}\/\S+$/i,
  };

  if (!valid[type] || !valid[type].test(value)) {
    throw new EuropePmcError(`Invalid ${type || "Europe PMC"} identifier: ${value || "(empty)"}.`, 400);
  }

  return { type, value };
}

function identifierQuery(identifier) {
  if (identifier.type === "pmid") {
    return `EXT_ID:${identifier.value}`;
  }
  if (identifier.type === "pmcid") {
    return `PMCID:${identifier.value.toUpperCase()}`;
  }

  const escapedDoi = identifier.value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `DOI:"${escapedDoi}"`;
}

function matchesIdentifier(article, identifier) {
  if (identifier.type === "pmid") {
    return article.pmid === identifier.value;
  }
  if (identifier.type === "pmcid") {
    return article.pmcid?.toUpperCase() === identifier.value.toUpperCase();
  }
  return article.doi?.toLowerCase() === identifier.value.toLowerCase();
}

function uniquePublications(articles) {
  const seen = new Set();
  return articles.filter((article) => {
    const key = article.pmid
      ? `pmid:${article.pmid}`
      : article.pmcid
        ? `pmcid:${article.pmcid.toUpperCase()}`
        : article.doi
          ? `doi:${article.doi.toLowerCase()}`
          : null;

    if (!key) {
      return true;
    }
    if (seen.has(key)) {
      return false;
    }

    seen.add(key);
    return true;
  });
}

function asArray(value) {
  if (value === undefined || value === null) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

function plainText(value) {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value !== "string" && typeof value !== "number") {
    return "";
  }

  const withoutMarkup = String(value)
    .replace(/<\/(?:p|div|li|br)\s*>/gi, " ")
    .replace(/<br\b[^>]*>/gi, " ")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/&(?!#(?:x[\da-f]+|\d+);|[a-z][a-z\d]+;)/gi, "&amp;")
    .replace(/</g, "&lt;");
  const decoded = entityParser.parse(`<value>${withoutMarkup}</value>`).value;

  return (typeof decoded === "string" ? decoded : "")
    .replace(/\s+/g, " ")
    .trim();
}

function nullableText(value) {
  return plainText(value) || null;
}

function normalizeAbstract(value) {
  const source = typeof value === "string" ? value.trim() : "";
  if (!source) {
    return [];
  }

  const headingPattern = /<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]\s*>/gi;
  const headings = [...source.matchAll(headingPattern)];
  if (headings.length === 0) {
    const text = plainText(source);
    return text ? [{ label: null, nlmCategory: null, text }] : [];
  }

  const sections = [];
  const firstHeadingIndex = headings[0].index;
  const leadingText = plainText(source.slice(0, firstHeadingIndex));
  if (leadingText) {
    sections.push({ label: null, nlmCategory: null, text: leadingText });
  }

  headings.forEach((heading, index) => {
    const bodyStart = heading.index + heading[0].length;
    const bodyEnd = headings[index + 1]?.index ?? source.length;
    const label = plainText(heading[1]) || null;
    const text = plainText(source.slice(bodyStart, bodyEnd));
    if (text) {
      sections.push({ label, nlmCategory: null, text });
    }
  });

  return sections;
}

function normalizeDate(publication) {
  const value =
    publication.firstPublicationDate ||
    publication.electronicPublicationDate ||
    publication.journalInfo?.printPublicationDate ||
    publication.journalInfo?.dateOfPublication ||
    publication.pubYear;
  if (value === undefined || value === null || value === "") {
    return null;
  }

  const date = String(value).trim();
  const iso = date.match(/^(\d{4})(?:-(\d{1,2})(?:-(\d{1,2}))?)?/);
  const yearMonth = date.match(/^(\d{4})\s+([A-Za-z]+)/);
  const monthNames = {
    jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
    jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
  };
  const year = iso?.[1] || yearMonth?.[1] || (/^\d{4}$/.test(date) ? date : null);
  const month = iso?.[2]?.padStart(2, "0") ||
    (yearMonth ? monthNames[yearMonth[2].slice(0, 3).toLowerCase()] || null : null);
  const day = iso?.[3]?.padStart(2, "0") || null;

  if (!year) {
    return { year: null, month: null, day: null, season: null, medlineDate: date };
  }

  return { year, month: month || null, day, season: null, medlineDate: null };
}

function normalizeAuthor(author) {
  const firstName = nullableText(author.firstName);
  const lastName = nullableText(author.lastName);
  const affiliations = asArray(author.authorAffiliationDetailsList?.authorAffiliation)
    .map((item) => nullableText(item?.affiliation))
    .filter(Boolean);

  return {
    name: [firstName, lastName].filter(Boolean).join(" ") ||
      nullableText(author.fullName) ||
      "",
    foreName: firstName,
    lastName,
    initials: nullableText(author.initials),
    suffix: null,
    affiliations,
  };
}

function extractDoi(value) {
  const match = typeof value === "string"
    ? value.match(/10\.\d{4,9}\/[^\s"<>]+/i)
    : null;
  return match ? match[0].replace(/[.,;]+$/, "") : null;
}

function normalizeIntegrityRelations(value) {
  return asArray(value).map((relation) => {
    const reference = nullableText(relation?.reference);
    const id = nullableText(relation?.id);
    return {
      type: nullableText(relation?.type),
      relatedPmid: id && /^[1-9]\d*$/.test(id) ? id : null,
      relatedPmcid: id && /^PMC[1-9]\d*$/i.test(id) ? id.toUpperCase() : null,
      relatedDoi: extractDoi(reference),
      reference,
      source: nullableText(relation?.source),
    };
  }).filter((relation) =>
    relation.type || relation.relatedPmid || relation.relatedPmcid || relation.relatedDoi
  );
}

function normalizePublication(publication) {
  const authors = asArray(publication.authorList?.author).map(normalizeAuthor);
  const affiliations = [
    ...authors.flatMap((author) => author.affiliations),
    ...asArray(publication.affiliation).map(nullableText),
  ].filter(Boolean);

  return {
    pmid: nullableText(publication.pmid),
    pmcid: nullableText(publication.pmcid),
    doi: nullableText(publication.doi),
    title: nullableText(publication.title),
    journal: nullableText(publication.journalInfo?.journal?.title || publication.journalTitle),
    publicationDate: normalizeDate(publication),
    abstract: normalizeAbstract(publication.abstractText),
    authors,
    affiliations: [...new Set(affiliations)],
    publicationTypes: asArray(publication.pubTypeList?.pubType).map(nullableText).filter(Boolean),
    keywords: asArray(publication.keywordList?.keyword).map(nullableText).filter(Boolean),
    publicationStatus: nullableText(publication.publicationStatus),
    integrityRelations: normalizeIntegrityRelations(
      publication.commentCorrectionList?.commentCorrection,
    ),
  };
}