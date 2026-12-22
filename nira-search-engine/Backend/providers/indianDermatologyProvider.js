import { searchIndiaDiscovery, searchWeb } from "../services/searchService.js";
import { searchPubMed, fetchPubMedDetails } from "./pubmedProvider.js";
import { searchEuropePmc } from "./europePmcProvider.js";
import { searchCrossref } from "./crossrefProvider.js";
import { redactSecretText, sanitizeUntrustedData } from "../services/secretRedactionService.js";

const MAX_RESULTS = 50;
const MAX_QUERY_LENGTH = 180;
const JOURNAL_SOURCES = [
  {
    name: "Indian Journal of Dermatology",
    aliases: ["Indian J Dermatol"],
    publisher: "Ovid Technologies (Wolters Kluwer) - Medknow Publications",
    issns: ["0019-5154", "1998-3611"],
    officialWebsite: "https://journals.lww.com/ijdv",
    site: "journals.lww.com/ijdv",
  },
  {
    name: "Indian Journal of Dermatology, Venereology and Leprology",
    aliases: [
      "Indian Journal of Dermatology Venereology and Leprology",
      "Indian J Dermatol Venereol Leprol",
    ],
    publisher: "Scientific Scholar",
    issns: ["0378-6323", "0973-3922"],
    officialWebsite: "https://ijdvl.com/",
    site: "ijdvl.com",
  },
  {
    name: "Indian Dermatology Online Journal",
    aliases: ["Indian Dermatol Online J"],
    publisher: "Ovid Technologies (Wolters Kluwer) - Medknow Publications",
    issns: ["2229-5178", "2249-5673"],
    officialWebsite: "https://journals.lww.com/idoj",
    site: "journals.lww.com/idoj",
  },
  {
    name: "Indian Journal of Paediatric Dermatology",
    aliases: ["Indian J Paediatr Dermatol"],
    publisher: "Ovid Technologies (Wolters Kluwer) - Medknow Publications",
    issns: ["2319-7250", "2319-7269"],
    officialWebsite: "https://journals.lww.com/ijpd",
    site: "journals.lww.com/ijpd",
  },
];

const JOURNAL_QUERY = JOURNAL_SOURCES
  .flatMap((source) => [source.name, ...source.aliases])
  .map((name) => `"${name}"[Journal]`)
  .join(" OR ");

class IndianDermatologyError extends Error {
  constructor(message, statusCode, sourceErrors = []) {
    super(message);
    this.name = "IndianDermatologyError";
    this.statusCode = statusCode;
    this.sourceErrors = sourceErrors;
  }
}

export async function searchIndianDermatology(query, limit = 10, requestOptions = {}) {
  if (typeof query !== "string" || !query.trim()) {
    throw new IndianDermatologyError("A valid dermatology search query is required.", 400);
  }
  if (query.trim().length > MAX_QUERY_LENGTH) {
    throw new IndianDermatologyError(
      `Search query must be ${MAX_QUERY_LENGTH} characters or less.`,
      400,
    );
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RESULTS) {
    throw new IndianDermatologyError("limit must be an integer between 1 and 50.", 400);
  }

  const cleanQuery = query.trim();
  const pubmedQuery = `(${cleanQuery}) AND (${JOURNAL_QUERY})`;
  const europePmcQuery = `(${cleanQuery}) AND (${JOURNAL_SOURCES
    .flatMap((source) => [source.name, ...source.aliases])
    .map((name) => `JOURNAL:"${name}"`)
    .join(" OR ")})`;
  const siteQuery = `(${JOURNAL_SOURCES.map((source) => `site:${source.site}`).join(" OR ")}) ${cleanQuery}`;

  const sourceTasks = [
    {
      name: "PubMed",
      run: async () => {
        const search = await searchPubMed(pubmedQuery, limit, requestOptions);
        const details = search.publicationIds.length
          ? await fetchPubMedDetails(search.publicationIds, requestOptions)
          : { articles: [] };
        return {
          totalFound: search.totalFound,
          articles: details.articles.map((article) =>
            normalizeIndexedArticle(article, "PubMed", pubmedRecordUrl(article.pmid)),
          ),
        };
      },
    },
    {
      name: "Europe PMC",
      run: async () => {
        const search = await searchEuropePmc(europePmcQuery, limit, requestOptions);
        return {
          totalFound: search.totalFound,
          articles: search.articles.map((article) =>
            normalizeIndexedArticle(article, "Europe PMC", europePmcRecordUrl(article)),
          ),
        };
      },
    },
    {
      name: "Crossref",
      run: async () => {
        const search = await searchCrossref(
          cleanQuery,
          Math.min(limit * 2, MAX_RESULTS),
          requestOptions,
        );
        const articles = search.articles
          .filter((article) => findJournalSource(article.journal))
          .map((article) =>
            normalizeIndexedArticle(article, "Crossref", article.url),
          );
        return { totalFound: articles.length, articles };
      },
    },
    {
      name: "SerpApi",
      run: async () => {
        const results = await searchWeb(siteQuery, requestOptions);
        const articles = results
          .map((result) => normalizeWebResult(result))
          .filter(Boolean);
        return {
          totalFound: articles.length,
          articles,
        };
      },
    },
  ];

  const settled = await Promise.allSettled(sourceTasks.map((task) => task.run()));
  const sourceCounts = {};
  const sourceErrors = [];
  const articleGroups = [];

  settled.forEach((result, index) => {
    const sourceName = sourceTasks[index].name;
    if (result.status === "rejected") {
      sourceErrors.push({
        source: sourceName,
        message: redactSecretText(result.reason?.message || "Provider request failed."),
      });
      return;
    }

    sourceCounts[sourceName] = {
      totalFound: result.value.totalFound,
      returned: result.value.articles.length,
    };
    articleGroups.push(result.value.articles);
  });

  if (sourceErrors.length === sourceTasks.length) {
    throw new IndianDermatologyError(
      "All Indian dermatology discovery sources failed.",
      502,
      sourceErrors,
    );
  }

  const articles = deduplicateArticles(interleaveGroups(articleGroups)).slice(0, limit);

  return {
    provider: "NIRA Indian Dermatology Source Discovery",
    query: cleanQuery,
    totalFound: articles.length,
    returned: articles.length,
    sourceCounts,
    sourceErrors,
    journalSources: JOURNAL_SOURCES.map(({ name, publisher, issns, officialWebsite }) => ({
      name,
      publisher,
      issns,
      officialWebsite,
      accessMethods: [
        "PubMed E-utilities journal-field search and EFetch",
        "Europe PMC REST Search API JOURNAL field",
        "Crossref REST Works API with journal-title matching",
        "SerpApi Google search restricted to the official publisher site",
      ],
    })),
    articles,
  };
}

export async function searchIndianDermatologyCase(caseId, options = {}) {
  const result = await searchIndiaDiscovery(caseId, options);
  return {
    provider: "NIRA Indian Dermatology Source Discovery",
    sourceProvider: "SerpApi India discovery",
    caseId: result.caseId,
    query: result.query,
    status: result.status,
    reason: result.reason || null,
    totalFound: result.totalFound,
    returned: result.results.length,
    articles: result.results.map((item) => ({
      title: item.title || null,
      doi: null,
      pmid: null,
      pmcid: null,
      journal: null,
      publicationDate: null,
      abstract: null,
      authors: [],
      sourceUrl: item.link || null,
      originalSource: item.link || null,
      discoveredVia: ["SerpApi India discovery"],
      populationRelevance: assessPopulationRelevance(item.title),
      recordKind: "discovery_only",
      evidenceEligible: false,
    })),
  };
}

function interleaveGroups(groups) {
  const results = [];
  const maxLength = Math.max(0, ...groups.map((group) => group.length));

  for (let index = 0; index < maxLength; index += 1) {
    for (const group of groups) {
      if (group[index]) {
        results.push(group[index]);
      }
    }
  }

  return results;
}

function normalizeIndexedArticle(article, discoveredVia, recordUrl) {
  const journal = article.journal || null;
  const source = findJournalSource(journal);
  const doi = article.doi || null;
  const sourceUrl = doi ? `https://doi.org/${doi}` : recordUrl || null;
  const abstract = normalizeAbstract(article.abstract);

  return sanitizeUntrustedData({
    title: article.title || null,
    authors: normalizeAuthors(article.authors),
    journal,
    doi,
    publicationDate: article.publicationDate || null,
    abstract,
    populationRelevance: assessPopulationRelevance(article.title, abstract),
    sourceUrl,
    originalSource: {
      journal: source?.name || journal,
      publisher: article.publisher || source?.publisher || null,
      website: source?.officialWebsite || null,
    },
    discoveredVia: [discoveredVia],
    sourceRecordUrls: recordUrl ? [recordUrl] : [],
  });
}

function normalizeWebResult(result) {
  const source = findJournalSourceFromUrl(result.link);
  if (!source) {
    return null;
  }

  return sanitizeUntrustedData({
    title: result.title || null,
    authors: [],
    journal: source.name,
    doi: null,
    publicationDate: null,
    abstract: [],
    sourceUrl: result.link || null,
    originalSource: {
      journal: source.name,
      publisher: source.publisher,
      website: source.officialWebsite,
    },
    discoveredVia: ["SerpApi"],
    sourceRecordUrls: result.link ? [result.link] : [],
    populationRelevance: assessPopulationRelevance(result.title),
    recordKind: "discovery_only",
    evidenceEligible: false,
  });
}

function normalizeAuthors(authors) {
  if (!Array.isArray(authors)) {
    return [];
  }

  return authors.map((author) => ({
    name: author.name || null,
    foreName: author.foreName || null,
    lastName: author.lastName || null,
    initials: author.initials || null,
    suffix: author.suffix || null,
    affiliations: Array.isArray(author.affiliations) ? author.affiliations : [],
  }));
}

function normalizeAbstract(abstract) {
  if (!Array.isArray(abstract)) {
    return [];
  }
  return abstract.map((section) => ({
    label: section.label || null,
    nlmCategory: section.nlmCategory || null,
    text: section.text || "",
  })).filter((section) => section.text);
}

function assessPopulationRelevance(title, abstract = []) {
  const titleMatch = matchIndianPopulation(title);
  if (titleMatch) {
    return {
      status: "explicit_population_reference",
      basis: "title",
      evidence: titleMatch,
      caveat: "A metadata reference is not independently verified study-population evidence.",
    };
  }

  const abstractText = Array.isArray(abstract)
    ? abstract.map((section) => section.text).filter(Boolean).join(" ")
    : "";
  const abstractMatch = matchIndianPopulation(abstractText);
  if (abstractMatch) {
    return {
      status: "explicit_population_reference",
      basis: "abstract",
      evidence: abstractMatch,
      caveat: "The abstract explicitly mentions a population; study eligibility still requires review.",
    };
  }

  return {
    status: "not_assessable",
    basis: null,
    evidence: null,
    caveat: "Journal names and search snippets do not establish population relevance.",
  };
}

function matchIndianPopulation(value) {
  if (typeof value !== "string") {
    return null;
  }
  const match = value.match(
    /\b(?:Indian\s+(?:patients|participants|adults|children|women|men|population)|(?:patients|participants|adults|children)\s+in\s+India|study\s+population\s+(?:in|from)\s+India)\b/i,
  );
  return match?.[0] || null;
}

function pubmedRecordUrl(pmid) {
  return pmid ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` : null;
}

function europePmcRecordUrl(article) {
  if (article.pmcid) {
    return `https://europepmc.org/articles/${article.pmcid}`;
  }
  return article.pmid ? `https://europepmc.org/article/MED/${article.pmid}` : null;
}

function findJournalSource(journal) {
  if (typeof journal !== "string") {
    return null;
  }

  const normalizedJournal = normalizeIdentifier(journal);
  return JOURNAL_SOURCES.find((source) =>
    [source.name, ...source.aliases].some(
      (name) => normalizeIdentifier(name) === normalizedJournal,
    ),
  ) || null;
}

function findJournalSourceFromUrl(link) {
  if (typeof link !== "string") {
    return null;
  }

  let url;
  try {
    url = new URL(link);
  } catch {
    return null;
  }

  const hostname = url.hostname.toLowerCase().replace(/^www\./, "");
  const pathname = url.pathname.toLowerCase();

  if (hostname === "ijdvl.com" || hostname.endsWith(".ijdvl.com")) {
    return JOURNAL_SOURCES[1];
  }
  if (hostname === "journals.lww.com") {
    if (/^\/ijdv(?:\/|$)/.test(pathname)) {
      return JOURNAL_SOURCES[0];
    }
    if (/^\/idoj(?:\/|$)/.test(pathname)) {
      return JOURNAL_SOURCES[2];
    }
    if (/^\/ijpd(?:\/|$)/.test(pathname)) {
      return JOURNAL_SOURCES[3];
    }
  }

  return null;
}

function normalizeIdentifier(value) {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function deduplicateArticles(articles) {
  const byKey = new Map();
  for (const article of articles) {
    const key = article.doi
      ? `doi:${article.doi.toLowerCase()}`
      : `${normalizeIdentifier(article.title || "")}|${normalizeIdentifier(article.journal || "")}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, article);
      continue;
    }

    mergeArticle(existing, article);
  }

  return [...byKey.values()];
}

function mergeArticle(existing, incoming) {
  for (const key of ["title", "journal", "doi", "publicationDate", "sourceUrl"]) {
    if (!existing[key] && incoming[key]) {
      existing[key] = incoming[key];
    }
  }

  if (incoming.authors.length > existing.authors.length) {
    existing.authors = incoming.authors;
  }
  if (incoming.abstract.reduce((length, section) => length + section.text.length, 0) >
      existing.abstract.reduce((length, section) => length + section.text.length, 0)) {
    existing.abstract = incoming.abstract;
  }
  for (const key of ["journal", "publisher", "website"]) {
    if (!existing.originalSource[key] && incoming.originalSource[key]) {
      existing.originalSource[key] = incoming.originalSource[key];
    }
  }

  existing.discoveredVia = [...new Set([...existing.discoveredVia, ...incoming.discoveredVia])];
  existing.sourceRecordUrls = [...new Set([...existing.sourceRecordUrls, ...incoming.sourceRecordUrls])];
}
