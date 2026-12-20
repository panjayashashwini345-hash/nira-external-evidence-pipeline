import { detectDuplicatePublications } from "./duplicateDetectionService.js";
import { normalizeEvidenceRecord } from "./evidenceNormalizationService.js";

const CATEGORY_RANK = {
  insufficient_information: 0,
  limited_metadata: 1,
  moderate_metadata: 2,
  strong_metadata: 3,
};
const AGREEMENT_FIELDS = [
  "doi",
  "pmid",
  "pmcid",
  "title",
  "authors",
  "journal",
  "publisher",
  "publicationDate",
  "publicationType",
];
const TYPE_ALIASES = new Set([
  "article",
  "bookchapter",
  "casereport",
  "casereports",
  "clinicaltrial",
  "clinicaltrialprotocol",
  "comment",
  "conferenceabstract",
  "conferencepaper",
  "correctedandrepublishedarticle",
  "dataset",
  "editorial",
  "expressionofconcern",
  "journalarticle",
  "letter",
  "meta-analysis",
  "metaanalysis",
  "monograph",
  "preprint",
  "publishederratum",
  "randomizedcontrolledtrial",
  "retractedpublication",
  "retractionofpublication",
  "review",
  "systematicreview",
]);
const STUDY_DESIGNS = [
  /\b(randomi[sz]ed(?:\s+controlled)?\s+trial)\b/i,
  /\b(systematic review(?:\s+and\s+meta-analysis)?)\b/i,
  /\b(meta-analysis)\b/i,
  /\b(case-control study)\b/i,
  /\b(cross-sectional study)\b/i,
  /\b(cohort study)\b/i,
  /\b(case series)\b/i,
  /\b(case report)\b/i,
  /\b(prospective study)\b/i,
  /\b(retrospective study)\b/i,
  /\b(observational study)\b/i,
  /\b(qualitative study)\b/i,
  /\b(clinical trial)\b/i,
];

export class EvidenceAssessmentError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "EvidenceAssessmentError";
    this.statusCode = statusCode;
  }
}

function publicationDatesConflict(values) {
  const dates = values.map(normalizeDate);
  for (let left = 0; left < dates.length; left += 1) {
    for (let right = left + 1; right < dates.length; right += 1) {
      if (dates[left].year && dates[right].year &&
        dates[left].year !== dates[right].year) {
        return true;
      }
      if (dates[left].month && dates[right].month &&
        dates[left].month !== dates[right].month) {
        return true;
      }
      if (dates[left].day && dates[right].day &&
        dates[left].day !== dates[right].day) {
        return true;
      }
    }
  }
  return false;
}

export function assessEvidence(input, options = {}) {
  if (input === undefined || input === null) {
    throw new EvidenceAssessmentError("Provide a publication record or an array of records.");
  }
  const inputRecords = Array.isArray(input) ? input : [input];
  if (inputRecords.length === 0) {
    throw new EvidenceAssessmentError("Provide at least one publication record.");
  }
  if (inputRecords.length > 150) {
    throw new EvidenceAssessmentError("Provide no more than 150 publication records.");
  }

  const duplicateDetection = options.duplicateResults ||
    detectDuplicatePublications(inputRecords);
  const providerFailures = collectProviderFailures(
    options.providerFailures,
    options.integrityResults,
  );
  const assessments = [];
  const invalidRecords = [];

  inputRecords.forEach((sourceRecord, inputIndex) => {
    const record = normalizeEvidenceRecord(sourceRecord);
    if (!record) {
      invalidRecords.push({ inputIndex, reason: "Record must be a JSON object." });
      return;
    }

    assessments.push(assessRecord(
      record,
      inputIndex,
      duplicateDetection,
      integrityResultForRecord(options.integrityResults, inputIndex),
      providerFailures,
    ));
  });

  return {
    assessmentType: "evidence_metadata_and_source_assessment",
    scope: "Metadata and source availability only; this does not assess clinical validity, scientific quality, safety, or medical usefulness.",
    categoryDefinitions: {
      strong_metadata: "Source and publication metadata are broadly available, with an identifier, a source URL, high source-record completeness, and consistent comparable provider metadata.",
      moderate_metadata: "Useful publication metadata and a source are available, but some fields or corroboration are missing.",
      limited_metadata: "Only a small portion of source or publication metadata is available, or conflicting metadata limits assessment.",
      insufficient_information: "Available information is too sparse to assess the publication metadata.",
    },
    categoryRules: {
      source: "Strong requires an identified source, a stable identifier, a source URL, at least 75% mean source-record completeness, consistent comparable metadata from multiple providers, and no reported provider failures. Moderate requires a source, an identifier or URL, and at least 50% completeness. Conflicting metadata is limited.",
      publication: "Strong requires at least 6 of 7 fields (title, publication type, journal, date, abstract, authors, affiliations), including title. Moderate requires at least 4 fields including title. One or more fields is limited; zero is insufficient.",
      overall: "The overall metadata category is the lower of the source and publication categories. A known retracted publication is capped at moderate_metadata and explicitly flagged.",
      studyInformation: "Study characteristics are reported as assessable, partially_assessable, or not_assessable from explicit metadata or text only; this does not score study quality.",
    },
    assessmentCategory: assessments.length === 1
      ? assessments[0].assessmentCategory
      : null,
    recordCount: assessments.length,
    invalidRecords,
    records: assessments,
    duplicateDetection: summarizeDuplicateDetection(duplicateDetection),
    providerFailures,
    scientificStudyQuality: {
      status: "not_assessed",
      reason: "Metadata completeness, source availability, and study characteristics are not measures of scientific validity or study quality.",
    },
  };
}

function assessRecord(record, inputIndex, duplicateDetection, integrityResult, providerFailures) {
  const sourceAssessment = assessSource(record, providerFailures);
  const integrityAssessment = assessIntegrity(record, integrityResult);
  const publicationAssessment = assessPublication(record, integrityAssessment);
  const studyInformation = assessStudyInformation(record);
  const duplicateAssessment = duplicateFlags(record, inputIndex, duplicateDetection);
  let assessmentCategory = lowerCategory(
    sourceAssessment.category,
    publicationAssessment.category,
  );
  const integrityStatus = integrityAssessment.status;
  let categoryReason = `The overall metadata category is limited by the ${lowerDimension(sourceAssessment, publicationAssessment)} dimension.`;

  if (assessmentCategory === "strong_metadata") {
    categoryReason = "Source and publication metadata both meet the documented strong-metadata criteria; this is not a scientific-quality rating.";
  }
  if (integrityStatus === "retracted_publication" &&
    CATEGORY_RANK[assessmentCategory] > CATEGORY_RANK.moderate_metadata) {
    assessmentCategory = "moderate_metadata";
    categoryReason = "Metadata is otherwise strong, but the publication is identified as retracted; the integrity flag is prominent and the overall metadata category is capped at moderate.";
  }

  return {
    inputIndex,
    recordId: record.recordId,
    assessmentCategory,
    categoryReason,
    record,
    sourceAssessment,
    publicationAssessment,
    studyInformation,
    integrityAssessment,
    duplicateAssessment,
    sourceReliability: {
      status: "not_assessed",
      reason: "Provider identity, URLs, completeness, and metadata agreement are reported as observable evidence; they do not establish trustworthiness or reliability.",
    },
    scientificStudyQuality: {
      status: "not_assessed",
      reason: "Study characteristics and bibliographic metadata do not establish scientific quality.",
    },
  };
}

function assessIntegrity(record, integrityResult) {
  const metadataStatus = publicationMetadataIntegrityStatus(record);
  const checkedStatus = integrityResult?.integrityStatus || "not_assessed";
  const checkedPositive = checkedStatus !== "not_assessed" &&
    checkedStatus !== "unable_to_verify" &&
    checkedStatus !== "no_known_integrity_notice_found";
  const metadataConflict = Boolean(
    metadataStatus &&
    checkedStatus !== "not_assessed" &&
    checkedStatus !== "unable_to_verify" &&
    metadataStatus !== checkedStatus
  );
  const status = checkedPositive
    ? checkedStatus
    : metadataStatus || checkedStatus;
  const uncertainty = [...(integrityResult?.uncertainty || [])];

  if (metadataConflict) {
    uncertainty.push("Provider publication-type/title metadata differs from the publication integrity result; manual review is required.");
  }
  if (metadataStatus && !checkedPositive) {
    uncertainty.push("Integrity status is also indicated by explicit provider publication metadata; an unavailable or no-notice lookup does not override that metadata.");
  }
  if (!integrityResult && metadataStatus) {
    uncertainty.push("This status is identified from explicit provider metadata; the publication integrity provider check was not run.");
  }

  return {
    status: status || "not_assessed",
    basis: checkedPositive
      ? "publication_integrity_service"
      : metadataStatus
        ? "provider_publication_metadata"
        : "not_assessed",
    integrityCheckStatus: checkedStatus,
    metadataIndicators: metadataStatus ? [metadataStatus] : [],
    metadataConflict,
    notices: integrityResult?.integrityNotices || [],
    providerDisagreements: integrityResult?.providerDisagreements || [],
    coverageStatus: integrityResult?.coverageStatus || "not_assessed",
    uncertainty,
    reason: status && status !== "not_assessed"
      ? "Status is reported from the integrity service or explicit provider publication metadata without modifying the source record."
      : "No publication integrity result or explicit provider publication-type/title indicator was available.",
  };
}

function publicationMetadataIntegrityStatus(record) {
  const sources = providerMetadata(record);
  const typeValues = sources.flatMap(({ metadata }) =>
    publicationTypeValues(pick(metadata, [
      "publicationType",
      "publicationTypes",
      "pubTypeList.pubType",
      "type",
    ]))
  ).map(normalizeType);
  const titles = sources.map(({ record: sourceRecord }) =>
    typeof sourceRecord.title === "string" ? sourceRecord.title.trim().toLowerCase() : ""
  );

  if (typeValues.includes("retractedpublication") ||
    titles.some((title) => /^retracted\b/.test(title))) {
    return "retracted_publication";
  }
  if (typeValues.some((type) =>
    ["retractionofpublication", "retractionnotice"].includes(type)
  ) || titles.some((title) => /^retraction\b/.test(title))) {
    return "retraction_notice";
  }
  if (typeValues.some((type) =>
    ["expressionofconcern", "expressionofconcernnotice"].includes(type)
  ) || titles.some((title) => /^expression of concern\b/.test(title))) {
    return "expression_of_concern";
  }
  if (typeValues.some((type) =>
    ["correctedandrepublishedarticle", "updatedarticle", "republishedarticle"].includes(type)
  ) || titles.some((title) => /^(?:updated version|republished article)\b/.test(title))) {
    return "updated_or_republished_article";
  }
  if (typeValues.some((type) =>
    [
      "publishederratum",
      "correction",
      "correctionnotice",
      "corrigendum",
      "correctedpublication",
      "erratum",
    ].includes(type)
  ) || titles.some((title) => /^(?:correction|erratum|corrigendum)\b/.test(title))) {
    return typeValues.includes("correctedpublication")
      ? "corrected_publication"
      : "correction_notice";
  }
  return null;
}

function assessSource(record, providerFailures) {
  const sources = providerMetadata(record);
  const sourceProviders = unique([
    ...sources.map((source) => source.sourceProvider),
    ...(Array.isArray(record.discoveredVia) ? record.discoveredVia : []),
  ].filter(Boolean));
  const identifiers = {
    doi: record.doi,
    pmid: record.pmid,
    pmcid: record.pmcid,
  };
  const stableIdentifiers = Object.entries(identifiers)
    .filter(([, value]) => value)
    .map(([type, value]) => ({ type, value }));
  const sourceUrls = unique([
    record.sourceUrl,
    ...record.sourceRecordUrls,
    ...sources.flatMap((source) => [
      source.record.sourceUrl,
      source.record.sourceRecordUrls?.[0],
    ]),
  ].filter(Boolean));
  const agreement = compareProviderMetadata(sources);
  const completenessValues = sources.map(({ record: sourceRecord }) =>
    sourceRecord.metadataCompleteness
  ).filter(Number.isFinite);
  const sourceMetadataCompleteness = completenessValues.length
    ? Math.round(completenessValues.reduce((sum, value) => sum + value, 0) / completenessValues.length)
    : Number.isFinite(record.metadataCompleteness)
      ? record.metadataCompleteness
      : 0;
  const missingInformation = [];

  if (sourceProviders.length === 0) {
    missingInformation.push("Original provider/source is unavailable.");
  }
  if (stableIdentifiers.length === 0) {
    missingInformation.push("No stable DOI, PMID, or PMCID is available.");
  }
  if (sourceUrls.length === 0) {
    missingInformation.push("No source record URL is available.");
  }
  if (agreement.status === "single_source" || agreement.status === "not_assessable") {
    missingInformation.push("Provider metadata agreement cannot be established from one source or without comparable fields.");
  }
  if (providerFailures.length) {
    missingInformation.push("One or more provider checks failed or returned incomplete data.");
  }

  const category = sourceCategory({
    sourceProviders,
    stableIdentifiers,
    sourceUrls,
    agreement,
    sourceMetadataCompleteness,
    providerFailures,
  });
  const observedEvidence = [];
  if (sourceProviders.length) {
    observedEvidence.push(`Original provider/source: ${sourceProviders.join(", ")}.`);
  }
  if (stableIdentifiers.length) {
    observedEvidence.push(`Stable identifier(s): ${stableIdentifiers.map(({ type, value }) => `${type.toUpperCase()} ${value}`).join("; ")}.`);
  }
  if (sourceUrls.length) {
    observedEvidence.push(`Source record URL(s): ${sourceUrls.join("; ")}.`);
  }
  if (hasValue(record.originalSource)) {
    observedEvidence.push(`Original source metadata: ${summarizeValue(record.originalSource)}.`);
  }
  observedEvidence.push(`Mean source-record metadata completeness: ${sourceMetadataCompleteness}% across ${Math.max(1, completenessValues.length)} source record(s).`);
  observedEvidence.push(`Provider metadata agreement: ${agreement.status}.`);
  if (agreement.conflictingFields.length) {
    observedEvidence.push(`Conflicting provider fields: ${agreement.conflictingFields.join(", ")}.`);
  }
  if (providerFailures.length) {
    observedEvidence.push(`${providerFailures.length} provider failure(s) were reported.`);
  }

  return {
    dimension: "source_assessment",
    category,
    observedEvidence,
    missingInformation,
    originalProviders: sourceProviders,
    originalSource: record.originalSource,
    stableIdentifiers,
    sourceRecordUrls: sourceUrls,
    sourceMetadataCompleteness,
    providerAgreement: agreement,
    providerFailures,
    reason: sourceCategoryReason(category, agreement, sourceMetadataCompleteness),
  };
}

function sourceCategory({ sourceProviders, stableIdentifiers, sourceUrls, agreement, sourceMetadataCompleteness, providerFailures }) {
  if (!sourceProviders.length && !stableIdentifiers.length && !sourceUrls.length &&
    sourceMetadataCompleteness === 0) {
    return "insufficient_information";
  }
  if (agreement.status === "conflicting") {
    return "limited_metadata";
  }
  if (sourceProviders.length && stableIdentifiers.length && sourceUrls.length &&
    sourceMetadataCompleteness >= 75 && agreement.status === "consistent" &&
    providerFailures.length === 0) {
    return "strong_metadata";
  }
  if (sourceProviders.length && (stableIdentifiers.length || sourceUrls.length) &&
    sourceMetadataCompleteness >= 50) {
    return "moderate_metadata";
  }
  return "limited_metadata";
}

function sourceCategoryReason(category, agreement, completeness) {
  if (category === "strong_metadata") {
    return "A source, stable identifier, source URL, at least 75% mean source-record completeness, and consistent comparable metadata from multiple providers are available.";
  }
  if (category === "moderate_metadata") {
    return "A source and useful identifying or URL metadata are available, with at least 50% mean source-record completeness; some corroboration or fields may be missing.";
  }
  if (category === "insufficient_information") {
    return "No provider, stable identifier, source URL, or assessable metadata completeness was supplied.";
  }
  return agreement.status === "conflicting"
    ? `Provider metadata conflicts in ${agreement.conflictingFields.join(", ") || "one or more fields"}; conflicting values are preserved.`
    : `Source evidence is limited or incomplete (mean source-record completeness ${completeness}%).`;
}

function assessPublication(record, integrityResult) {
  const publicationType = assessPublicationType(record);
  const fields = [
    { field: "title", value: record.title },
    { field: "publicationType", value: record.publicationType, typeState: publicationType.status },
    { field: "journal", value: record.journal },
    { field: "publicationDate", value: record.publicationDate },
    { field: "abstract", value: record.abstract },
    { field: "authors", value: record.authors },
    { field: "authorAffiliations", value: getAffiliations(record) },
  ];
  const availableFields = fields.filter(({ value, typeState }) =>
    hasValue(value) && typeState !== "malformed"
  );
  const missingInformation = fields
    .filter(({ value }) => !hasValue(value))
    .map(({ field }) => `${field} is unavailable.`);
  if (publicationType.status === "malformed") {
    missingInformation.push("Publication type metadata is malformed and was not interpreted.");
  }

  const integrityStatus = integrityResult?.status ||
    integrityResult?.integrityStatus ||
    "not_assessed";
  const integrityEvidence = [];
  if (integrityStatus !== "not_assessed") {
    integrityEvidence.push(`Publication integrity status: ${integrityStatus}.`);
  }
  const notices = integrityResult?.notices || integrityResult?.integrityNotices || [];
  if (notices.length) {
    integrityEvidence.push(`${notices.length} integrity notice/relationship record(s) were returned.`);
  }
  if (integrityResult?.providerDisagreements?.length) {
    integrityEvidence.push("Integrity providers disagree; manual review is required.");
  } else if (integrityStatus === "not_assessed") {
    missingInformation.push("Retraction/correction status has not been assessed.");
  }
  if (integrityResult?.uncertainty?.length) {
    integrityEvidence.push(...integrityResult.uncertainty);
  }

  const category = publicationCategory(availableFields.length, Boolean(record.title));
  const observedEvidence = availableFields.map(({ field, value, typeState }) =>
    `${field}: ${summarizeValue(value)}${field === "publicationType" ? ` (${typeState})` : ""}.`
  );
  observedEvidence.push(...integrityEvidence);

  return {
    dimension: "publication_assessment",
    category,
    observedEvidence,
    missingInformation,
    fields: Object.fromEntries(fields.map(({ field, value }) => [
      field,
      {
        status: hasValue(value) && !(field === "publicationType" && publicationType.status === "malformed")
          ? "available"
          : "not_available",
        value: hasValue(value) ? value : null,
      },
    ])),
    publicationType,
    integrityStatus,
    integrityNotices: notices,
    providerDisagreements: integrityResult?.providerDisagreements || [],
    reason: publicationCategoryReason(category, availableFields.length),
  };
}

function publicationCategory(availableCount, hasTitle) {
  if (availableCount >= 6 && hasTitle) {
    return "strong_metadata";
  }
  if (availableCount >= 4 && hasTitle) {
    return "moderate_metadata";
  }
  if (availableCount > 0) {
    return "limited_metadata";
  }
  return "insufficient_information";
}

function publicationCategoryReason(category, availableCount) {
  if (category === "strong_metadata") {
    return `${availableCount} of 7 publication metadata fields are available, including title; this does not indicate scientific quality.`;
  }
  if (category === "moderate_metadata") {
    return `${availableCount} of 7 publication metadata fields are available, including title; some requested metadata is missing.`;
  }
  if (category === "limited_metadata") {
    return `Only ${availableCount} of 7 publication metadata fields are available.`;
  }
  return "No requested publication metadata fields are available.";
}

function assessPublicationType(record) {
  const rawValues = providerMetadata(record)
    .map(({ metadata }) => pick(metadata, ["publicationType", "publicationTypes", "pubTypeList.pubType", "type"]))
    .filter((value) => value !== undefined && value !== null && value !== "");
  const malformedValues = rawValues.filter((value) => !isPublicationTypeValue(value));
  const values = unique(rawValues.flatMap(publicationTypeValues));
  const unknownValues = values.filter((value) => !TYPE_ALIASES.has(normalizeType(value)));

  let status = "not_available";
  if (malformedValues.length) {
    status = "malformed";
  } else if (values.length && unknownValues.length === values.length) {
    status = "unclassified";
  } else if (values.length) {
    status = unknownValues.length ? "partially_unclassified" : "recognized";
  }

  return {
    status,
    values,
    unclassifiedValues: unknownValues,
    malformedValues: malformedValues.map(summarizeValue),
    reason: status === "malformed"
      ? "Publication type was present in a form that could not be safely interpreted."
      : status === "unclassified" || status === "partially_unclassified"
        ? "The original publication type is preserved, but one or more values are not in the service's limited recognition list."
        : status === "recognized"
          ? "Publication type is present and matches a known label; this label is not a quality judgment."
          : "No publication type was supplied.",
  };
}

function assessStudyInformation(record) {
  const sources = providerMetadata(record);
  const abstractSections = abstractEntries(record.abstract);
  const abstractText = abstractSections.map(({ text }) => text).join("\n");
  const design = extractStudyDesign(sources, abstractText);
  const sampleSize = extractSampleSize(sources, abstractText);
  const population = extractLabeledOrStructuredValue(
    sources,
    ["population", "studyPopulation", "participants", "populationInformation"],
    abstractSections,
    /^(?:(?:(?:study|patient)\s+)?population|participants?|patients?)$/i,
  );
  const intervention = extractLabeledOrStructuredValue(
    sources,
    ["intervention", "treatment", "exposure", "interventionInformation"],
    abstractSections,
    /^(intervention|treatment|exposure)$/i,
  );
  const limitations = extractLimitations(sources, abstractSections, abstractText);
  const findings = [
    ["studyDesign", design],
    ["sampleSize", sampleSize],
    ["population", population],
    ["intervention", intervention],
    ["limitations", limitations],
  ];
  const observedEvidence = findings
    .filter(([, finding]) => finding.value)
    .map(([field, finding]) => ({
      field,
      value: finding.value,
      evidence: finding.evidence,
      source: finding.source,
    }));
  const missingInformation = findings
    .filter(([, finding]) => !finding.value)
    .map(([field]) => `${field} is not explicitly available.`);
  const status = observedEvidence.length === 0
    ? "not_assessable"
    : observedEvidence.length === findings.length
      ? "assessable"
      : "partially_assessable";

  return {
    dimension: "study_information",
    status,
    observedEvidence,
    missingInformation,
    studyDesign: fieldAssessment(design),
    sampleSize: fieldAssessment(sampleSize),
    population: fieldAssessment(population),
    intervention: fieldAssessment(intervention),
    limitations: fieldAssessment(limitations),
    reason: status === "not_assessable"
      ? "No study characteristics were explicitly reported in the supplied metadata or abstract; none were inferred."
      : "Only explicitly labeled metadata or text evidence is reported; unavailable study details remain not_assessable.",
    scientificStudyQuality: "not_assessed",
  };
}

function extractStudyDesign(sources, abstractText) {
  for (const { metadata, sourceProvider } of sources) {
    const value = pick(metadata, ["studyDesign", "study_design", "design"]);
    if (hasValue(value) && (typeof value === "string" || typeof value === "number")) {
      return { value: String(value).trim(), evidence: String(value).trim(), source: sourceProvider || "metadata" };
    }
  }
  const rawTypes = sources.flatMap(({ metadata, sourceProvider }) =>
    publicationTypeValues(pick(metadata, ["publicationType", "publicationTypes", "pubTypeList.pubType", "type"]))
      .map((value) => ({ value, source: sourceProvider || "publication type metadata" }))
  );
  for (const item of rawTypes) {
    const match = findStudyDesign(item.value);
    if (match) {
      return { value: match, evidence: item.value, source: item.source };
    }
  }
  const match = findStudyDesign(abstractText);
  return match
    ? { value: match, evidence: matchingSentence(abstractText, match), source: "abstract" }
    : emptyFinding();
}

function findStudyDesign(text) {
  if (typeof text !== "string") {
    return null;
  }
  for (const pattern of STUDY_DESIGNS) {
    const match = text.match(pattern);
    if (match) {
      return match[1].replace(/\s+/g, " ").trim();
    }
  }
  return null;
}

function extractSampleSize(sources, abstractText) {
  for (const { metadata, sourceProvider } of sources) {
    const value = pick(metadata, [
      "sampleSize",
      "sample_size",
      "numberOfParticipants",
      "participantCount",
      "enrollmentCount",
    ]);
    if ((typeof value === "string" || typeof value === "number") && String(value).trim()) {
      return {
        value: String(value).trim(),
        evidence: `Explicit sample-size metadata: ${String(value).trim()}`,
        source: sourceProvider || "metadata",
      };
    }
  }
  const groupedCount = String.raw`(?:\d{1,3}(?:[,\s\u00a0\u2000-\u200a\u202f]\d{3})+|\d{1,7})`;
  const match = abstractText.match(new RegExp(
    String.raw`\b(?:sample size\s*(?:was|of|=)?\s*|n\s*=\s*)(${groupedCount})\b`,
    "i",
  )) || abstractText.match(new RegExp(
    String.raw`(?<!\d,)(?<!\d[\s\u00a0\u2000-\u200a\u202f])(${groupedCount})\s+(?:participants|patients|subjects|individuals)\b`,
    "i",
  ));
  return match
    ? { value: match[0], evidence: matchingSentence(abstractText, match[0]), source: "abstract" }
    : emptyFinding();
}

function extractLabeledOrStructuredValue(sources, keys, sections, labelPattern) {
  for (const { metadata, sourceProvider } of sources) {
    const value = pick(metadata, keys);
    if (hasValue(value) && (typeof value === "string" || typeof value === "number")) {
      return { value: String(value).trim(), evidence: String(value).trim(), source: sourceProvider || "metadata" };
    }
  }
  const section = sections.find(({ label }) => labelPattern.test(label || ""));
  return section
    ? { value: section.text, evidence: section.text, source: "labeled abstract section" }
    : emptyFinding();
}

function extractLimitations(sources, sections, abstractText) {
  for (const { metadata, sourceProvider } of sources) {
    const value = pick(metadata, ["limitations", "studyLimitations", "limitationsText"]);
    if (hasValue(value) && (typeof value === "string" || typeof value === "number")) {
      return { value: String(value).trim(), evidence: String(value).trim(), source: sourceProvider || "metadata" };
    }
  }
  const section = sections.find(({ label }) => /^limitations?$/i.test(label || ""));
  if (section) {
    return { value: section.text, evidence: section.text, source: "labeled abstract section" };
  }
  const sentence = abstractText
    .split(/(?<=[.!?])\s+/)
    .find((part) => /\b(?:limitations include|limitations are|main limitation|major limitation|our study has .* limitations)\b/i.test(part));
  return sentence
    ? { value: sentence.trim(), evidence: sentence.trim(), source: "abstract" }
    : emptyFinding();
}

function providerMetadata(record) {
  const originalMetadata = Array.isArray(record.originalMetadata)
    ? record.originalMetadata.filter((entry) => isRecord(entry) && isRecord(entry.metadata))
    : [];
  const sources = originalMetadata.map((entry) => ({
    sourceProvider: typeof entry.sourceProvider === "string" ? entry.sourceProvider : null,
    metadata: entry.metadata,
    record: normalizeEvidenceRecord(entry.metadata, {
      sourceProvider: entry.sourceProvider || undefined,
    }),
  })).filter((source) => source.record);

  return sources.length
    ? sources
    : [{
      sourceProvider: record.sourceProvider ||
        (Array.isArray(record.discoveredVia) ? record.discoveredVia[0] : null),
      metadata: record,
      record,
    }];
}

function getAffiliations(record) {
  return unique([
    ...(Array.isArray(record.authors)
      ? record.authors.flatMap((author) => Array.isArray(author.affiliations) ? author.affiliations : [])
      : []),
    ...providerMetadata(record).flatMap(({ metadata }) => {
      const affiliations = pick(metadata, ["affiliations", "authorAffiliations"]);
      return Array.isArray(affiliations)
        ? affiliations.map((item) => typeof item === "string" ? item : item?.affiliation)
        : typeof affiliations === "string"
          ? [affiliations]
          : [];
    }),
  ].filter((value) => typeof value === "string" && value.trim()));
}

function compareProviderMetadata(sources) {
  const fields = {};
  const conflictingFields = [];
  let comparableFieldCount = 0;
  for (const field of AGREEMENT_FIELDS) {
    const values = sources
      .map(({ sourceProvider, record }) => ({
        sourceProvider,
        value: record[field],
        normalizedValue: canonicalFieldValue(field, record[field]),
      }))
      .filter(({ normalizedValue }) => normalizedValue !== null);
    const distinct = unique(values.map(({ normalizedValue }) => normalizedValue));
    const comparable = values.length >= 2;
    if (comparable) {
      comparableFieldCount += 1;
    }
    const conflict = field === "publicationDate"
      ? publicationDatesConflict(values.map(({ value }) => value))
      : distinct.length > 1;
    if (conflict) {
      conflictingFields.push(field);
    }
    fields[field] = {
      values: values.map(({ sourceProvider, value }) => ({ sourceProvider, value })),
      comparable,
      matches: comparable ? !conflict : null,
      conflict,
    };
  }
  const sourceCount = unique(sources.map(({ sourceProvider }) => sourceProvider).filter(Boolean)).length;
  const status = conflictingFields.length
    ? "conflicting"
    : sourceCount < 2
      ? "single_source"
      : comparableFieldCount === 0
        ? "not_assessable"
        : "consistent";

  return {
    status,
    sourceCount,
    comparableFieldCount,
    fields,
    conflictingFields,
    reason: status === "conflicting"
      ? `Provider values conflict for: ${conflictingFields.join(", ")}.`
      : status === "consistent"
        ? `No conflicts were found in ${comparableFieldCount} comparable field(s) across ${sourceCount} sources.`
        : status === "single_source"
          ? "Only one identifiable source is available, so provider agreement cannot be assessed."
          : "No shared non-empty metadata fields were available for provider comparison.",
  };
}

function canonicalFieldValue(field, value) {
  if (!hasValue(value)) {
    return null;
  }
  if (field === "doi") {
    return String(value).trim().replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, "").toLowerCase();
  }
  if (field === "pmcid") {
    return String(value).trim().toUpperCase();
  }
  if (field === "pmid") {
    return String(value).trim();
  }
  if (field === "authors") {
    const names = (Array.isArray(value) ? value : [value])
      .map((author) => typeof author === "string" ? author : author?.name)
      .filter((name) => typeof name === "string" && name.trim())
      .map(normalizeText)
      .sort();
    return names.length ? names.join("|") : null;
  }
  if (field === "publicationDate") {
    const date = normalizeDate(value);
    return date.year ? [date.year, date.month || "", date.day || ""].join("-") : null;
  }
  if (field === "publicationType") {
    return publicationTypeValues(value).map(normalizeType).sort().join("|") || null;
  }
  return normalizeText(value);
}

function normalizeDate(value) {
  const source = typeof value === "string" || typeof value === "number"
    ? { year: String(value).match(/\b(19|20)\d{2}\b/)?.[0] || null }
    : isRecord(value)
      ? value
      : {};
  const year = String(source.year || source.Year || "").match(/\b(19|20)\d{2}\b/)?.[0] || null;
  const monthValue = source.month || source.Month || "";
  const monthMap = {
    jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
    jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
  };
  const month = /^\d{1,2}$/.test(String(monthValue))
    ? String(monthValue).padStart(2, "0")
    : monthMap[String(monthValue).slice(0, 3).toLowerCase()] || null;
  const dayValue = source.day || source.Day || "";
  const day = /^\d{1,2}$/.test(String(dayValue))
    ? String(dayValue).padStart(2, "0")
    : null;
  return { year, month, day };
}

function abstractEntries(value) {
  if (typeof value === "string") {
    return value.trim() ? [{ label: null, text: value.trim() }] : [];
  }
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((section) => {
    if (typeof section === "string" && section.trim()) {
      return [{ label: null, text: section.trim() }];
    }
    if (!isRecord(section)) {
      return [];
    }
    const text = firstText(section.text || section["#text"]);
    return text ? [{ label: firstText(section.label || section.nlmCategory), text }] : [];
  });
}

function integrityResultForRecord(results, inputIndex) {
  if (Array.isArray(results)) {
    return results[inputIndex] || null;
  }
  return isRecord(results) ? results : null;
}

function duplicateFlags(record, inputIndex, results) {
  const duplicateGroups = Array.isArray(results?.duplicateGroups)
    ? results.duplicateGroups.filter((group) => groupMatchesRecord(group, record, inputIndex))
    : [];
  const manualReviewGroups = Array.isArray(results?.manualReviewGroups)
    ? results.manualReviewGroups.filter((group) => groupMatchesRecord(group, record, inputIndex))
    : [];
  return {
    isDuplicate: duplicateGroups.length > 0,
    requiresManualReview: manualReviewGroups.length > 0,
    duplicateGroups,
    manualReviewGroups,
    reason: duplicateGroups.length
      ? "A duplicate group was detected; this record is retained."
      : manualReviewGroups.length
        ? "A possible duplicate requires manual review; this record is retained."
        : "No duplicate group was established for this record.",
  };
}

function groupMatchesRecord(group, record, inputIndex) {
  const references = Array.isArray(group.recordIdentifiers) ? group.recordIdentifiers : [];
  return references.some((reference) => {
    if (reference.inputIndex === inputIndex) {
      return true;
    }
    return ["doi", "pmid", "pmcid"].some((field) =>
      record[field] && reference[field] &&
      canonicalFieldValue(field, record[field]) === canonicalFieldValue(field, reference[field])
    );
  });
}

function collectProviderFailures(providedFailures, integrityResults) {
  const failures = [
    ...(Array.isArray(providedFailures) ? providedFailures : []),
    ...(Array.isArray(integrityResults?.providerFailures)
      ? integrityResults.providerFailures
      : []),
  ];
  const seen = new Set();
  return failures.filter((failure) => {
    if (!isRecord(failure)) {
      return false;
    }
    const key = `${failure.sourceProvider || ""}|${failure.stage || ""}|${failure.message || ""}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  }).map((failure) => ({
    sourceProvider: firstText(failure.sourceProvider) || "Unknown",
    stage: firstText(failure.stage) || null,
    message: firstText(failure.message) || "Provider request failed.",
  }));
}

function summarizeDuplicateDetection(result) {
  return {
    duplicateGroups: Array.isArray(result?.duplicateGroups) ? result.duplicateGroups : [],
    manualReviewGroups: Array.isArray(result?.manualReviewGroups) ? result.manualReviewGroups : [],
    separatePairs: Array.isArray(result?.separatePairs) ? result.separatePairs : [],
    invalidRecords: Array.isArray(result?.invalidRecords) ? result.invalidRecords : [],
  };
}

function lowerCategory(left, right) {
  return CATEGORY_RANK[left] <= CATEGORY_RANK[right] ? left : right;
}

function lowerDimension(sourceAssessment, publicationAssessment) {
  return CATEGORY_RANK[sourceAssessment.category] <= CATEGORY_RANK[publicationAssessment.category]
    ? "source"
    : "publication";
}

function fieldAssessment(finding) {
  return {
    status: finding.value ? "available" : "not_assessable",
    value: finding.value || null,
    evidence: finding.evidence || null,
    source: finding.source || null,
  };
}

function emptyFinding() {
  return { value: null, evidence: null, source: null };
}

function isPublicationTypeValue(value) {
  if (typeof value === "string") {
    return Boolean(value.trim());
  }
  if (!Array.isArray(value)) {
    return false;
  }
  return value.every((item) =>
    typeof item === "string" && Boolean(item.trim()) ||
    isRecord(item) && Boolean(firstText(item.name || item.value || item.pubType))
  );
}

function publicationTypeValues(value) {
  const items = Array.isArray(value) ? value : [value];
  return items.flatMap((item) => {
    if (typeof item === "string") {
      return item.split(";").map((part) => part.trim()).filter(Boolean);
    }
    if (isRecord(item)) {
      const text = firstText(item.name || item.value || item.pubType);
      return text ? [text] : [];
    }
    return [];
  });
}

function pick(value, paths) {
  for (const path of paths) {
    const result = path.split(".").reduce((current, key) =>
      current && typeof current === "object" ? current[key] : undefined, value);
    if (result !== undefined && result !== null && result !== "") {
      return result;
    }
  }
  return undefined;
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

function summarizeValue(value) {
  if (typeof value === "string" || typeof value === "number") {
    return String(value).trim();
  }
  if (Array.isArray(value)) {
    return value.map(summarizeValue).filter(Boolean).join("; ");
  }
  if (isRecord(value)) {
    return Object.entries(value)
      .map(([key, item]) => `${key}: ${summarizeValue(item)}`)
      .filter((part) => !part.endsWith(": "))
      .join("; ");
  }
  return "";
}

function matchingSentence(text, phrase) {
  const sentence = text.split(/(?<=[.!?])\s+/)
    .find((part) => part.toLowerCase().includes(String(phrase).toLowerCase()));
  return sentence?.trim() || String(phrase);
}

function normalizeText(value) {
  const text = typeof value === "string" ? value : summarizeValue(value);
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

function normalizeType(value) {
  return normalizeText(value).replace(/\s/g, "");
}

function unique(values) {
  return [...new Set(values)];
}

function firstText(value) {
  return typeof value === "string" || typeof value === "number"
    ? String(value).trim() || null
    : null;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
