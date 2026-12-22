
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { requestProviderText } from "../services/providerContractService.js";
import { sanitizeUntrustedData } from "../services/secretRedactionService.js";

const BASE_URL = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";

class PubMedError extends Error {
  constructor(message, statusCode, details = {}) {
    super(message);
    this.name = "PubMedError";
    this.statusCode = statusCode;
    this.errorCategory = details.errorCategory || null;
    this.requestAttempts = details.requestAttempts || 0;
    this.upstreamStatusCode = details.upstreamStatusCode ?? null;
  }
}

// Helper: Make NCBI API requests
async function makePubMedRequest(endpoint, params, requestOptions = {}) {
  const url = `${BASE_URL}/${endpoint}?${new URLSearchParams(params)}`;

  try {
    return await requestProviderText(url, {
      timeoutMs: requestOptions.timeoutMs,
      maxResponseBytes: requestOptions.maxResponseBytes,
      retries: requestOptions.retries,
      fetchImpl: requestOptions.fetchImpl,
      headers: { Accept: "application/json, application/xml, text/xml" },
    });
  } catch (error) {
    if (error.errorCategory === "timeout") {
      throw new PubMedError("PubMed request timed out after 15 seconds.", 504, {
        errorCategory: error.errorCategory,
        requestAttempts: error.requestAttempts,
        upstreamStatusCode: error.statusCode,
      });
    }

    if (error instanceof PubMedError) {
      throw error;
    }

    if (error.statusCode) {
      throw new PubMedError(
        `PubMed request failed: HTTP ${error.statusCode}`,
        error.statusCode === 429 ? 429 : 502,
        {
          errorCategory: error.errorCategory,
          requestAttempts: error.requestAttempts,
          upstreamStatusCode: error.statusCode,
        },
      );
    }
    throw new PubMedError(error.message || "Unable to connect to PubMed.", 502, {
      errorCategory: error.errorCategory,
      requestAttempts: error.requestAttempts,
      upstreamStatusCode: error.statusCode,
    });
  }
}

// 1. Search PubMed publications (ESearch)
export async function searchPubMed(query, maxResults = 5, requestOptions = {}) {
  if (typeof query !== "string" || !query.trim()) {
    throw new PubMedError("A valid PubMed search query is required.", 400);
  }

  if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 100) {
    throw new PubMedError("maxResults must be between 1 and 100.", 400);
  }

  const response = await makePubMedRequest("esearch.fcgi", {
    db: "pubmed",
    term: query.trim(),
    retmode: "json",
    retmax: String(Math.min(maxResults, 5)),
  }, requestOptions);

  let data;
  try {
    data = JSON.parse(response);
  } catch {
    throw new PubMedError("Invalid JSON response received from PubMed.", 502);
  }

  const searchResult = data.esearchresult;

  if (!searchResult || !Array.isArray(searchResult.idlist)) {
    throw new PubMedError("Unexpected response received from PubMed.", 502);
  }

  return {
    provider: "PubMed",
    query: query.trim(),
    totalFound: Number(searchResult.count || 0),
    returned: searchResult.idlist.length,
    publicationIds: searchResult.idlist,
  };
}

// 2. Fetch publication details (EFetch)
export async function fetchPubMedDetails(publicationIds, requestOptions = {}) {
  if (!Array.isArray(publicationIds) || publicationIds.length === 0) {
    throw new PubMedError("At least one PubMed publication ID is required.", 400);
  }

  if (
    publicationIds.length > 100 ||
    !publicationIds.every((id) => /^[1-9]\d*$/.test(String(id)))
  ) {
    throw new PubMedError("Provide up to 100 valid positive numeric PubMed IDs.", 400);
  }

  const xml = await makePubMedRequest("efetch.fcgi", {
    db: "pubmed",
    id: publicationIds.join(","),
    retmode: "xml",
  }, requestOptions);

  const validation = XMLValidator.validate(xml);
  if (validation !== true) {
    throw new PubMedError("Invalid XML response received from PubMed.", 502);
  }

  const parser = new XMLParser({
    ignoreAttributes: false,
    htmlEntities: true,
    parseTagValue: false,
    trimValues: true,
  });
  const parsed = parser.parse(xml);

  if (!parsed.PubmedArticleSet || parsed.ERROR || parsed.eFetchResult?.ERROR) {
    throw new PubMedError("PubMed returned an error while fetching publication details.", 502);
  }

  const pubmedArticles = parsed.PubmedArticleSet?.PubmedArticle;
  const records = asArray(pubmedArticles);
  const articles = records.map(normalizeArticle);
  const returnedIds = new Set(articles.map((article) => article.pmid));

  return {
    provider: "PubMed",
    requestedIds: publicationIds.map(String),
    returned: articles.length,
    missingIds: publicationIds.map(String).filter((id) => !returnedIds.has(id)),
    articles,
  };
}

function asArray(value) {
  if (value === undefined || value === null) {
    return [];
  }

  return Array.isArray(value) ? value : [value];
}

function text(value) {
  if (value === undefined || value === null) {
    return "";
  }

  if (typeof value !== "object") {
    return String(value).trim();
  }

  if (Array.isArray(value)) {
    return value.map(text).filter(Boolean).join(" ").trim();
  }

  const parts = [];
  if (value["#text"] !== undefined) {
    parts.push(text(value["#text"]));
  }
  for (const [key, nestedValue] of Object.entries(value)) {
    if (key !== "#text" && !key.startsWith("@_")) {
      const nestedText = text(nestedValue);
      if (nestedText) {
        parts.push(nestedText);
      }
    }
  }

  return parts.join(" ").trim();
}

function textList(value) {
  return asArray(value).map(text).filter(Boolean);
}

function normalizeDate(date) {
  if (!date) {
    return null;
  }

  const year = text(date.Year) || null;
  const month = text(date.Month) || null;
  const day = text(date.Day) || null;
  const medlineDate = text(date.MedlineDate) || null;
  const season = text(date.Season) || null;

  if (!year && !month && !day && !medlineDate && !season) {
    return null;
  }

  return { year, month, day, season, medlineDate };
}

function getPublicationDate(article) {
  const articleDate = asArray(article.ArticleDate)[0];
  if (articleDate) {
    const date = normalizeDate(articleDate);
    if (date) {
      return date;
    }
  }

  return normalizeDate(article.Journal?.JournalIssue?.PubDate);
}

function normalizeAuthor(author) {
  const affiliations = asArray(author.AffiliationInfo)
    .map((item) => text(item.Affiliation))
    .filter(Boolean);
  const foreName = text(author.ForeName) || null;
  const lastName = text(author.LastName) || null;
  const collectiveName = text(author.CollectiveName) || null;

  return {
    name: collectiveName || [foreName || text(author.Initials), lastName]
      .filter(Boolean)
      .join(" "),
    foreName,
    lastName,
    initials: text(author.Initials) || null,
    suffix: text(author.Suffix) || null,
    affiliations,
  };
}

function getDoi(article, pubmedData) {
  const electronicIds = asArray(article.ELocationID);
  const publicationIds = asArray(pubmedData.ArticleIdList?.ArticleId);
  const doiEntry = [...electronicIds, ...publicationIds].find((entry) => {
    const type = entry?.["@_EIdType"] || entry?.["@_IdType"];
    return type?.toLowerCase() === "doi";
  });

  return doiEntry ? text(doiEntry) || null : null;
}

function extractDoi(value) {
  const match = typeof value === "string"
    ? value.match(/10\.\d{4,9}\/[^\s"<>]+/i)
    : null;
  return match ? match[0].replace(/[.,;]+$/, "") : null;
}

function normalizeIntegrityRelations(value) {
  return asArray(value).map((relation) => {
    const reference = text(relation.RefSource) || null;
    const relatedPmid = text(relation.PMID) || null;
    return {
      type: relation["@_RefType"] || null,
      relatedPmid,
      relatedDoi: extractDoi(reference),
      reference,
    };
  }).filter((relation) => relation.type || relation.relatedPmid || relation.relatedDoi);
}

function normalizeArticle(record) {
  const citation = record.MedlineCitation || {};
  const article = citation.Article || {};
  const pubmedData = record.PubmedData || {};
  const abstractSections = asArray(article.Abstract?.AbstractText)
    .map((section) => ({
      label: section?.["@_Label"] || null,
      nlmCategory: section?.["@_NlmCategory"] || null,
      text: text(section),
    }))
    .filter((section) => section.text);
  const keywordLists = asArray(citation.KeywordList);
  const keywords = keywordLists.flatMap((list) => textList(list.Keyword));
  const journal = article.Journal || {};

  return sanitizeUntrustedData({
    pmid: text(citation.PMID) || null,
    doi: getDoi(article, pubmedData),
    title: text(article.ArticleTitle) || null,
    journal: text(journal.Title) || null,
    publicationDate: getPublicationDate(article),
    abstract: abstractSections,
    authors: asArray(article.AuthorList?.Author).map(normalizeAuthor),
    affiliations: [...new Set(asArray(article.AuthorList?.Author)
      .flatMap((author) => normalizeAuthor(author).affiliations))],
    publicationTypes: textList(article.PublicationTypeList?.PublicationType),
    keywords,
    publicationStatus: text(pubmedData.PublicationStatus) || null,
    integrityRelations: normalizeIntegrityRelations(
      citation.CommentsCorrectionsList?.CommentsCorrections,
    ),
  });
}
