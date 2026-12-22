import { loadProviderPolicy } from "./providerContractService.js";
import { resolvePublicationIdentity } from "./publicationIdentityService.js";
import { inspectUntrustedContent } from "./contentSafetyService.js";
import { assessPublicationAccess } from "./publicationAccessService.js";
import { isSecretField } from "./secretRedactionService.js";

const RETRACTED_STATUSES = new Set([
  "retracted",
  "retractedpublication",
]);
const REVIEW_NOTICE_STATUSES = new Set([
  "retractionnotice",
  "correctedpublication",
  "correctionnotice",
  "expressionofconcern",
  "updatedorrepublishedarticle",
  "unabletoverify",
]);

export class ClaimEligibilityError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "ClaimEligibilityError";
    this.statusCode = statusCode;
  }
}

export function assessClaimEligibility(record, options = {}) {
  if (!isRecord(record)) {
    throw new ClaimEligibilityError("Provide one publication record.");
  }
  if (options.identityResult !== undefined && !isRecord(options.identityResult)) {
    throw new ClaimEligibilityError("identityResult must be an object.");
  }
  if (options.integrityResult !== undefined && !isRecord(options.integrityResult)) {
    throw new ClaimEligibilityError("integrityResult must be an object.");
  }

  const policy = loadProviderPolicy();
  const identity = options.identityResult || inferIdentity(record);
  const integrity = options.integrityResult || null;
  const integrityEvidence = collectIntegrityEvidence(record, integrity, identity);
  const integrityStatus = effectiveIntegrityStatus(record, integrity, integrityEvidence, identity);
  const content = assessContentAvailability(record);
  const contentSafety = inspectUntrustedContent(record);
  const identityStatus = identity?.identityStatus || record.identityStatus || "unconfirmed";
  const untrusted = identityStatus === "blocked_untrusted_content" ||
    contentSafety.flagged;
  const identityConflict = identityStatus === "identity_conflict" ||
    identityStatus === "identity_metadata_conflict";
  const retracted = isRetractionStatus(integrityStatus) ||
    identityStatus === "blocked_retracted";
  const reviewNotice = REVIEW_NOTICE_STATUSES.has(normalizeStatus(integrityStatus));

  let eligibilityStatus;
  let reason;
  if (retracted) {
    eligibilityStatus = "blocked_retracted";
    reason = "The publication is marked as retracted and cannot support a claim.";
  } else if (untrusted) {
    eligibilityStatus = "blocked_untrusted_content";
    reason = "The record is flagged as untrusted and cannot support a claim.";
  } else if (identityConflict) {
    eligibilityStatus = "identity_conflict_quarantined";
    reason = "Conflicting publication identity metadata requires resolution before any claim review.";
  } else if (!content.available) {
    eligibilityStatus = "insufficient_evidence";
    reason = content.status === "snippet_only"
      ? "Search-result snippets or summaries are discovery-only and cannot support a claim."
      : "No abstract or license-eligible full text is available; no study details were inferred.";
  } else {
    eligibilityStatus = "quarantined_pending_review";
    reason = integrityStatus === "unable_to_verify"
      ? "Publication integrity could not be verified; uncertainty requires review."
      : integrityStatus === "no_known_integrity_notice_found"
        ? "Queried sources returned no known integrity notice; this does not prove that none exists."
        : reviewNotice
          ? "A correction, expression of concern, update, or notice requires review; it is not automatically treated as a retraction."
          : "Publication text is available for review, but no claim is approved or production-eligible.";
  }

  return {
    claimEligibilityStatus: eligibilityStatus,
    reason,
    claimSupportAllowed: false,
    productionEligible: false,
    blocked: retracted || untrusted || identityConflict,
    reviewState: policy.default_state,
    identityStatus,
    integrityStatus,
    integrityEvidence,
    contentSafety,
    contentAssessment: {
      status: content.status,
      source: content.source,
      abstractAvailable: content.abstractAvailable,
      fullTextAvailable: content.fullTextAvailable,
      snippetPresent: content.snippetPresent,
      snippetUsedAsEvidence: false,
      missingContentRemainsMissing: !content.available,
    },
    sourceProvenance: collectSourceProvenance(record),
  };
}

function inferIdentity(record) {
  if (Array.isArray(record.originalMetadata)) {
    const sourceRecords = record.originalMetadata
      .filter((entry) => isRecord(entry) && isRecord(entry.metadata))
      .map((entry) => ({
        ...entry.metadata,
        provider: entry.sourceProvider || entry.metadata.provider || null,
      }));
    if (sourceRecords.length > 1) {
      return resolvePublicationIdentity(sourceRecords);
    }
  }
  return null;
}

function effectiveIntegrityStatus(record, integrity, evidence, identity) {
  const statuses = [
    integrity?.integrityStatus,
    ...(Array.isArray(integrity?.observedStatuses) ? integrity.observedStatuses : []),
    ...evidence.map((finding) => finding.classification),
    ...publicationMetadataStatuses(record).map((finding) => finding.status),
    ...(identity?.identityStatus === "blocked_retracted" ? ["retracted_publication"] : []),
  ].filter((status) => typeof status === "string");

  if (statuses.some(isRetractionStatus)) {
    return "retracted_publication";
  }
  const priority = [
    "expression_of_concern",
    "correction_notice",
    "corrected_publication",
    "retraction_notice",
    "updated_or_republished_article",
  ];
  const status = priority.find((status) =>
    statuses.some((candidate) => normalizeStatus(candidate) === normalizeStatus(status))
  );
  if (status) {
    return status;
  }
  const providerStatus = integrity?.integrityStatus;
  if (providerStatus === "unable_to_verify" ||
    providerStatus === "no_known_integrity_notice_found") {
    return providerStatus;
  }
  return "not_assessed";
}

function publicationMetadataStatuses(record) {
  const metadata = getProviderMetadata(record);
  const statuses = [];
  for (const { sourceProvider, value } of metadata) {
    if (value.retracted === true ||
      RETRACTED_STATUSES.has(normalizeStatus(value.publicationStatus)) ||
      RETRACTED_STATUSES.has(normalizeStatus(value.retractionStatus)) ||
      RETRACTED_STATUSES.has(normalizeStatus(value.source?.retraction_status))) {
      statuses.push({
        status: "retracted_publication",
        sourceProvider,
        sourceUrl: firstText(value.sourceUrl || value.url || value.source?.canonical_url),
        noticeTitle: firstText(value.title || value.source?.title),
      });
      continue;
    }

    const types = toTextList(value.publicationTypes || value.publicationType || value.type)
      .map(normalizeStatus);
    const title = firstText(value.title);
    const titleStatus = classifyTitle(title);
    if (types.includes("retractedpublication") || titleStatus === "retracted_publication") {
      statuses.push({
        status: "retracted_publication",
        sourceProvider,
        sourceUrl: firstText(value.sourceUrl || value.url || value.source?.canonical_url),
        noticeTitle: title,
      });
    } else if (types.includes("retractionofpublication") ||
      types.includes("retractionnotice") || titleStatus === "retraction_notice") {
      statuses.push({
        status: "retraction_notice",
        sourceProvider,
        sourceUrl: firstText(value.sourceUrl || value.url || value.source?.canonical_url),
        noticeTitle: title,
      });
    } else if (types.some((type) => type.includes("expressionofconcern")) ||
      titleStatus === "expression_of_concern") {
      statuses.push({
        status: "expression_of_concern",
        sourceProvider,
        sourceUrl: firstText(value.sourceUrl || value.url || value.source?.canonical_url),
        noticeTitle: title,
      });
    } else if (types.some((type) =>
      ["publishederratum", "correction", "correctionnotice", "corrigendum", "erratum"].includes(type)
    ) || titleStatus === "correction_notice") {
      statuses.push({
        status: "correction_notice",
        sourceProvider,
        sourceUrl: firstText(value.sourceUrl || value.url || value.source?.canonical_url),
        noticeTitle: title,
      });
    } else if (types.some((type) =>
      ["correctedpublication", "correctedandrepublishedarticle"].includes(type)
    )) {
      statuses.push({
        status: "corrected_publication",
        sourceProvider,
        sourceUrl: firstText(value.sourceUrl || value.url || value.source?.canonical_url),
        noticeTitle: title,
      });
    } else if (types.some((type) =>
      ["updatedarticle", "republishedarticle"].includes(type)
    )) {
      statuses.push({
        status: "updated_or_republished_article",
        sourceProvider,
        sourceUrl: firstText(value.sourceUrl || value.url || value.source?.canonical_url),
        noticeTitle: title,
      });
    }
  }
  return statuses;
}

function collectIntegrityEvidence(record, integrity, identity) {
  const findings = Array.isArray(integrity?.integrityNotices)
    ? integrity.integrityNotices
    : [];
  const fromProviders = Array.isArray(integrity?.providerResults)
    ? integrity.providerResults.flatMap((provider) => {
      const sourceProvider = provider.sourceProvider || provider.provider || null;
      const records = [
        ...(Array.isArray(provider.publicationRecords) ? provider.publicationRecords : []),
        ...(Array.isArray(provider.relatedRecords) ? provider.relatedRecords : []),
      ];
      return records.flatMap((sourceRecord) => publicationMetadataStatuses({
        originalMetadata: [{ sourceProvider, metadata: sourceRecord }],
      }));
    })
    : [];
  const explicit = publicationMetadataStatuses(record);
  const fromIdentity = Array.isArray(identity?.records)
    ? identity.records.flatMap((entry) =>
      isRecord(entry) && isRecord(entry.originalRecord)
        ? publicationMetadataStatuses(entry.originalRecord)
        : []
    )
    : [];
  return [...findings, ...fromProviders, ...explicit, ...fromIdentity]
    .filter((finding) => isRecord(finding))
    .map((finding) => ({
      classification: finding.classification || finding.status || null,
      sourceProvider: finding.sourceProvider || finding.relationshipProvider || null,
      sourceUrl: safeSourceUrl(finding.sourceUrl),
      noticeTitle: finding.noticeTitle || null,
      noticeType: finding.noticeType || null,
      noticePublicationDate: finding.noticePublicationDate || null,
      originalPublicationIdentifiers: isRecord(finding.originalPublicationIdentifiers)
        ? finding.originalPublicationIdentifiers
        : null,
      noticeIdentifiers: isRecord(finding.noticeIdentifiers)
        ? finding.noticeIdentifiers
        : null,
      relationshipToOriginal: finding.relationshipToOriginal || null,
    }));
}

function assessContentAvailability(record) {
  const abstract = extractText(record.abstract ?? record.abstractText);
  const fullText = firstText(record.fullText);
  const access = assessPublicationAccess(record);
  const licensedFullText = fullText && access.fullTextStorageAllowed;
  const sources = getProviderMetadata(record);
  const snippetPresent = sources.some(({ value }) =>
    hasText(value.snippet) || hasText(value.discoverySnippet) || hasText(value.summary)
  );
  const discoveryOnly = record.recordKind === "discovery_only" ||
    record.evidenceEligible === false ||
    sources.every(({ value, sourceProvider }) => isDiscoverySource(sourceProvider, value));
  const abstractHasScholarlySource = abstract && (
    Array.isArray(record.originalMetadata)
      ? sources.some(({ value, sourceProvider }) =>
        Boolean(extractText(value.abstract ?? value.abstractText)) &&
        !isDiscoverySource(sourceProvider, value)
      )
      : !isDiscoverySource(record.sourceProvider || record.provider, record)
  );

  if (abstract && abstractHasScholarlySource) {
    return {
      status: "abstract_available",
      source: "abstract",
      available: true,
      abstractAvailable: true,
      fullTextAvailable: false,
      snippetPresent,
    };
  }
  if (licensedFullText) {
    return {
      status: "licensed_full_text_available",
      source: "licensed_full_text",
      available: true,
      abstractAvailable: false,
      fullTextAvailable: true,
      snippetPresent,
    };
  }
  return {
    status: snippetPresent || discoveryOnly ? "snippet_only" : "not_available",
    source: null,
    available: false,
    abstractAvailable: false,
    fullTextAvailable: false,
    snippetPresent,
  };
}

function collectSourceProvenance(record) {
  const sources = getProviderMetadata(record).map(({ sourceProvider, value }) => ({
    sourceProvider,
    sourceUrl: safeSourceUrl(value.sourceUrl || value.url || value.link),
    sourceRecordUrls: toTextList(value.sourceRecordUrls || value.recordUrls)
      .map(safeSourceUrl)
      .filter(Boolean),
  }));
  if (!sources.length && (record.sourceProvider || record.sourceUrl)) {
    sources.push({
      sourceProvider: record.sourceProvider || null,
      sourceUrl: safeSourceUrl(record.sourceUrl),
      sourceRecordUrls: toTextList(record.sourceRecordUrls).map(safeSourceUrl).filter(Boolean),
    });
  }
  return uniqueByJson(sources);
}

function getProviderMetadata(record) {
  if (!Array.isArray(record.originalMetadata)) {
    return [{
      sourceProvider: record.sourceProvider || record.provider || null,
      value: record,
    }];
  }
  return record.originalMetadata
    .filter((entry) => isRecord(entry) && isRecord(entry.metadata))
    .map((entry) => ({
      sourceProvider: entry.sourceProvider || entry.metadata.sourceProvider ||
        entry.metadata.provider || null,
      value: entry.metadata,
    }));
}

function extractText(value) {
  if (typeof value === "string") {
    return value.trim() || null;
  }
  if (!Array.isArray(value)) {
    return null;
  }
  const text = value.map((section) =>
    typeof section === "string"
      ? section
      : isRecord(section) && typeof section.text === "string"
        ? section.text
        : ""
  ).filter(Boolean).join("\n").trim();
  return text || null;
}

function safeSourceUrl(value) {
  const text = firstText(value);
  if (!text) {
    return null;
  }
  try {
    const url = new URL(text);
    if (!["http:", "https:"].includes(url.protocol)) {
      return null;
    }
    url.username = "";
    url.password = "";
    for (const key of [...url.searchParams.keys()]) {
      if (isSecretField(key)) {
        url.searchParams.delete(key);
      }
    }
    return url.toString();
  } catch {
    return null;
  }
}

function isDiscoverySource(sourceProvider, metadata) {
  return metadata?.recordKind === "discovery_only" ||
    metadata?.evidenceEligible === false ||
    /serpapi|serp_google|google scholar/i.test(
      `${sourceProvider || ""} ${metadata?.provider || ""}`
    );
}

function classifyTitle(title) {
  if (typeof title !== "string") {
    return null;
  }
  const normalized = normalizeStatus(title);
  if (/^retracted\b/.test(normalized)) {
    return "retracted_publication";
  }
  if (/^retraction\b/.test(normalized)) {
    return "retraction_notice";
  }
  if (/^expression of concern\b/.test(normalized)) {
    return "expression_of_concern";
  }
  if (/^(correction|erratum|corrigendum)\b/.test(normalized)) {
    return "correction_notice";
  }
  return null;
}

function normalizeStatus(value) {
  return typeof value === "string"
    ? value.toLowerCase().replace(/[^a-z0-9]+/g, "")
    : "";
}

function isRetractionStatus(value) {
  return RETRACTED_STATUSES.has(normalizeStatus(value));
}

function toTextList(value) {
  const input = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  return input.map(firstText).filter(Boolean);
}

function firstText(value) {
  if (typeof value === "string" || typeof value === "number") {
    return String(value).trim() || null;
  }
  return null;
}

function hasText(value) {
  return typeof value === "string" && Boolean(value.trim());
}

function uniqueByJson(values) {
  const seen = new Set();
  return values.filter((value) => {
    const key = JSON.stringify(value);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
