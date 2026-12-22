import { createHash } from "node:crypto";
import { inspectUntrustedContent } from "./contentSafetyService.js";
import {
  assessPublicationAccess,
  sanitizePublicationForStorage,
} from "./publicationAccessService.js";
import {
  sanitizeUntrustedData,
} from "./secretRedactionService.js";

const COMPLETENESS_FIELDS = [
  "title",
  "doi",
  "pmid",
  "pmcid",
  "authors",
  "journal",
  "publisher",
  "publicationDate",
  "abstract",
  "publicationType",
  "keywords",
];
export function normalizeEvidenceRecord(record, options = {}) {
  if (!isRecord(record)) {
    return null;
  }
  const contentSafety = inspectUntrustedContent(record);
  record = sanitizePublicationForStorage(record);

  const sourceProvider = asText(
    options.sourceProvider || record.sourceProvider || record.provider,
  );
  const doi = normalizeDoi(pick(record, ["doi", "DOI", "identifier.doi"]));
  const pmid = asText(pick(record, ["pmid", "PMID"]));
  const pmcid = asText(pick(record, ["pmcid", "PMCID"]));
  const title = firstText(pick(record, ["title", "Title", "articleTitle"]));
  const journal = firstText(pick(record, [
    "journal",
    "journalTitle",
    "container-title",
    "journalInfo.journal.title",
  ]));
  const publisher = firstText(pick(record, ["publisher", "originalSource.publisher"]));
  const publicationDate = pick(record, [
    "publicationDate",
    "firstPublicationDate",
    "published-print",
    "published-online",
    "published",
    "issued",
    "date",
  ]) ?? null;
  const abstract = normalizeAbstract(pick(record, ["abstract", "abstractText"]));
  const publicationType = normalizePublicationType(pick(record, [
    "publicationType",
    "publicationTypes",
    "pubTypeList.pubType",
    "type",
  ]));
  const keywords = normalizeStringList(pick(record, ["keywords", "keywordList.keyword"]));
  const authors = normalizeAuthors(pick(record, ["authors", "authorList.author", "author"]));
  const providedSourceUrl = firstText(pick(record, [
    "sourceUrl",
    "url",
    "URL",
    "link",
    "originalSource.url",
    "originalSource.articleUrl",
  ]));
  const sourceUrl = providedSourceUrl || canonicalRecordUrl({ doi, pmid, pmcid });
  const sourceRecordUrls = normalizeStringList(pick(record, [
    "sourceRecordUrls",
    "sourceRecordUrl",
    "recordUrls",
  ]));
  if (sourceRecordUrls.length === 0 && sourceUrl) {
    sourceRecordUrls.push(sourceUrl);
  }

  const discoveredVia = normalizeStringList(record.discoveredVia);
  if (discoveredVia.length === 0 && sourceProvider) {
    discoveredVia.push(sourceProvider);
  }

  const originalSource = normalizeOriginalSource(record.originalSource, {
    journal,
    publisher,
    sourceUrl,
  });
  const accessAssessment = assessPublicationAccess(record);
  const normalized = {
    recordId: null,
    title,
    doi,
    pmid,
    pmcid,
    authors,
    journal,
    publisher,
    publicationDate,
    abstract,
    publicationType,
    keywords,
    sourceProvider,
    originalSource,
    sourceUrl,
    sourceRecordUrls,
    discoveredVia,
    accessAssessment,
    metadataCompleteness: null,
    originalMetadata: normalizeOriginalMetadata(record, sourceProvider),
    reviewState: "quarantined",
    productionEligible: false,
  };
  if (contentSafety.flagged) {
    normalized.injection_flag = true;
    normalized.contentSafety = contentSafety;
  }

  normalized.recordId = createRecordId(normalized);
  normalized.metadataCompleteness = calculateMetadataCompleteness(normalized);
  return normalized;
}

export function normalizeEvidenceRecords(records, options = {}) {
  const input = Array.isArray(records) ? records : [records];
  return input
    .map((record) => normalizeEvidenceRecord(record, options))
    .filter(Boolean);
}

export function deduplicateEvidenceRecords(records) {
  const unique = [];
  const identities = new Map();
  const normalizedRecords = normalizeEvidenceRecords(records);
  normalizedRecords.sort((left, right) =>
    compareText(JSON.stringify(left), JSON.stringify(right))
  );

  for (const record of normalizedRecords) {
    const keys = identityKeys(record);
    const existingIndex = keys
      .map((key) => identities.get(key))
      .find((index) => index !== undefined);
    const existing = existingIndex === undefined ? null : unique[existingIndex];
    if (!existing) {
      const index = unique.push(record) - 1;
      for (const key of keys) {
        identities.set(key, index);
      }
      continue;
    }

    mergeEvidenceRecord(existing, record);
    for (const key of identityKeys(existing)) {
      identities.set(key, existingIndex);
    }
  }

  return unique.sort((left, right) =>
    compareText(left.recordId || "", right.recordId || "")
  );
}

/**
 * Completeness is the percentage of 11 bibliographic fields present.
 * Null/blank values and empty arrays count as absent; provenance and recordId
 * are excluded because they do not measure publication metadata.
 */
export function calculateMetadataCompleteness(record) {
  const completeFields = COMPLETENESS_FIELDS.filter((field) => hasValue(record[field])).length;
  return Math.round((completeFields / COMPLETENESS_FIELDS.length) * 100);
}

function createRecordId(record) {
  if (record.doi) {
    return `doi:${record.doi.toLowerCase()}`;
  }
  if (record.pmid) {
    return `pmid:${record.pmid}`;
  }
  if (record.pmcid) {
    return `pmcid:${record.pmcid.toUpperCase()}`;
  }
  if (record.sourceUrl) {
    return `url:${canonicalUrl(record.sourceUrl)}`;
  }

  const signature = [record.title, record.journal, serializeDate(record.publicationDate)]
    .map((value) => asText(value)?.toLowerCase().replace(/\s+/g, " ") || "")
    .join("|");
  if (!signature.replace(/\|/g, "")) {
    return null;
  }

  const hash = createHash("sha256").update(signature).digest("hex");
  return `content:${hash}`;
}

function canonicalUrl(value) {
  try {
    const url = new URL(value);
    url.hash = "";
    return `${url.origin.toLowerCase()}${url.pathname}${url.search}`;
  } catch {
    return value.trim();
  }
}

function canonicalRecordUrl({ doi, pmid, pmcid }) {
  if (doi) {
    return `https://doi.org/${doi}`;
  }
  if (pmcid) {
    return `https://europepmc.org/articles/${pmcid}`;
  }
  if (pmid) {
    return `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`;
  }
  return null;
}

function identityKeys(record) {
  const keys = [];
  if (record.doi) {
    keys.push(`doi:${record.doi.toLowerCase()}`);
  }
  if (record.pmid) {
    keys.push(`pmid:${record.pmid}`);
  }
  if (record.pmcid) {
    keys.push(`pmcid:${record.pmcid.toUpperCase()}`);
  }
  if (record.sourceUrl) {
    keys.push(`url:${canonicalUrl(record.sourceUrl)}`);
  }
  if (keys.length === 0 && record.recordId) {
    keys.push(record.recordId);
  }
  return keys;
}

function serializeDate(value) {
  if (typeof value === "string" || typeof value === "number") {
    return String(value);
  }
  return value && typeof value === "object" ? JSON.stringify(value) : "";
}

function normalizeDoi(value) {
  const doi = firstText(value);
  if (!doi) {
    return null;
  }
  return doi.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "").trim() || null;
}

function mergeEvidenceRecord(existing, incoming) {
  for (const field of [
    "title",
    "doi",
    "pmid",
    "pmcid",
    "journal",
    "publisher",
    "publicationDate",
    "abstract",
    "publicationType",
    "sourceUrl",
  ]) {
    if (!hasValue(existing[field]) && hasValue(incoming[field])) {
      existing[field] = incoming[field];
    }
  }
  existing.originalSource = mergeOriginalSource(
    existing.originalSource,
    incoming.originalSource,
  );
  existing.accessAssessment = mergeAccessAssessments(
    existing.accessAssessment,
    incoming.accessAssessment,
  );
  existing.recordId = createRecordId(existing);

  existing.authors = mergeAuthors(existing.authors, incoming.authors);
  existing.keywords = uniqueValues([...existing.keywords, ...incoming.keywords]);
  existing.sourceRecordUrls = uniqueValues([
    ...existing.sourceRecordUrls,
    ...incoming.sourceRecordUrls,
  ]);
  existing.discoveredVia = uniqueValues([
    ...existing.discoveredVia,
    ...incoming.discoveredVia,
  ]);
  existing.originalMetadata = uniqueOriginalMetadata(
    [...existing.originalMetadata, ...incoming.originalMetadata],
  );
  if (incoming.injection_flag) {
    existing.injection_flag = true;
    existing.contentSafety = {
      flagged: true,
      findings: uniqueValues([
        ...(existing.contentSafety?.findings || []),
        ...(incoming.contentSafety?.findings || []),
      ]),
      scanComplete: existing.contentSafety?.scanComplete !== false &&
        incoming.contentSafety?.scanComplete !== false,
    };
  }
  existing.metadataCompleteness = calculateMetadataCompleteness(existing);
}

function mergeAccessAssessments(existing, incoming) {
  const assessments = [existing, incoming].filter(isRecord);
  const statuses = assessments.map(({ status }) => status);
  const status = statuses.includes("restricted")
    ? "restricted"
    : statuses.includes("open_access")
      ? "open_access"
      : statuses.includes("licensed")
        ? "licensed"
        : "unknown";
  const license = assessments.find(({ license: value }) => hasValue(value))?.license || null;
  const sourceUrl = assessments.find(({ sourceUrl: value }) => hasValue(value))?.sourceUrl || null;

  return {
    status,
    license,
    sourceUrl,
    fullTextStorageAllowed: assessments.some((item) =>
      item.fullTextStorageAllowed === true
    ),
  };
}

function mergeOriginalSource(existing, incoming) {
  if (!hasValue(existing)) {
    return incoming;
  }
  if (!isRecord(existing) || !isRecord(incoming)) {
    return existing;
  }

  const merged = { ...existing };
  for (const [key, value] of Object.entries(incoming)) {
    if (!hasValue(merged[key]) && hasValue(value)) {
      merged[key] = value;
    }
  }
  return merged;
}

function mergeAuthors(existing, incoming) {
  const authors = new Map();
  for (const author of [...existing, ...incoming]) {
    const key = normalizeName(author.name) || JSON.stringify(author);
    const current = authors.get(key);
    if (!current) {
      authors.set(key, author);
    } else {
      current.affiliations = uniqueValues([
        ...current.affiliations,
        ...author.affiliations,
      ]);
      for (const field of ["foreName", "lastName", "initials", "suffix"]) {
        if (!current[field] && author[field]) {
          current[field] = author[field];
        }
      }
    }
  }
  return [...authors.values()];
}

function normalizeAuthors(value) {
  if (value === undefined || value === null) {
    return [];
  }

  const authors = Array.isArray(value) ? value : [value];
  return authors.map((author) => {
    if (typeof author === "string") {
      return {
        name: author.trim() || null,
        foreName: null,
        lastName: null,
        initials: null,
        suffix: null,
        affiliations: [],
      };
    }
    if (!isRecord(author)) {
      return null;
    }

    const foreName = firstText(pick(author, ["foreName", "given", "firstName"]));
    const lastName = firstText(pick(author, ["lastName", "family"]));
    const name = firstText(pick(author, ["name", "fullName"])) ||
      [foreName, lastName].filter(Boolean).join(" ") ||
      null;

    return {
      name,
      foreName,
      lastName,
      initials: firstText(pick(author, ["initials"])),
      suffix: firstText(pick(author, ["suffix"])),
      affiliations: normalizeStringList(pick(author, [
        "affiliations",
        "affiliation",
        "authorAffiliationDetailsList.authorAffiliation",
      ])),
    };
  }).filter(Boolean);
}

function normalizeAbstract(value) {
  if (typeof value === "string") {
    return value.trim() || null;
  }
  if (!Array.isArray(value)) {
    return value && typeof value === "object" && hasValue(value) ? value : null;
  }

  const sections = value.map((section) => {
    if (typeof section === "string") {
      return section.trim() ? { text: section.trim() } : null;
    }
    if (!isRecord(section)) {
      return null;
    }
    return {
      ...section,
      text: firstText(pick(section, ["text", "#text"])) || null,
    };
  }).filter((section) => section && hasValue(section.text));

  return sections.length ? sections : null;
}

function normalizePublicationType(value) {
  const values = normalizeStringList(value);
  return values.length ? values.join("; ") : null;
}

function normalizeStringList(value) {
  if (value === undefined || value === null) {
    return [];
  }

  const input = Array.isArray(value) ? value : [value];
  return uniqueValues(input.map((item) => {
    if (typeof item === "string" || typeof item === "number") {
      return String(item).trim();
    }
    if (isRecord(item)) {
      return firstText(pick(item, ["name", "value", "keyword", "affiliation"]));
    }
    return null;
  }).filter(Boolean));
}

function normalizeOriginalSource(value, fallback) {
  if (typeof value === "string") {
    return value.trim() || null;
  }
  if (isRecord(value)) {
    return sanitizeMetadata(value);
  }
  if (fallback.journal || fallback.publisher || fallback.sourceUrl) {
    return {
      journal: fallback.journal,
      publisher: fallback.publisher,
      url: fallback.sourceUrl,
    };
  }
  return null;
}

function normalizeOriginalMetadata(record, sourceProvider) {
  if (Array.isArray(record.originalMetadata)) {
    return uniqueOriginalMetadata(record.originalMetadata.map((item) => {
      if (isRecord(item) && isRecord(item.metadata)) {
        return sanitizePublicationForStorage(item);
      }
      return sanitizePublicationForStorage(item);
    }));
  }

  return [{
    sourceProvider,
    metadata: sanitizePublicationForStorage(record),
  }];
}

function uniqueOriginalMetadata(items) {
  const seen = new Set();
  return items.filter((item) => {
    const key = JSON.stringify(item);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  }).sort((left, right) =>
    compareText(JSON.stringify(left), JSON.stringify(right))
  );
}

function sanitizeMetadata(value, seen = new WeakSet()) {
  return sanitizeUntrustedData(value, seen);
}

function pick(value, paths) {
  for (const path of paths) {
    const result = path.split(".").reduce((current, key) => {
      if (key === "#text" && isRecord(current)) {
        return current[key];
      }
      return current && typeof current === "object" ? current[key] : undefined;
    }, value);
    if (hasValue(result)) {
      return result;
    }
  }
  return undefined;
}

function firstText(value) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const text = firstText(item);
      if (text) {
        return text;
      }
    }
    return null;
  }
  return asText(value);
}

function asText(value) {
  if (typeof value === "string" || typeof value === "number") {
    return String(value).trim() || null;
  }
  return null;
}

function hasValue(value) {
  if (value === null || value === undefined) {
    return false;
  }
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  if (Array.isArray(value)) {
    return value.some(hasValue);
  }
  if (typeof value === "object") {
    return Object.values(value).some(hasValue);
  }
  return true;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function uniqueValues(values) {
  return [...new Set(values.filter((value) => value !== null && value !== undefined && value !== ""))];
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeName(value) {
  return value?.toLowerCase().replace(/[^a-z0-9]/g, "") || "";
}
