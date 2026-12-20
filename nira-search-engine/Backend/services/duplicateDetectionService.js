import { createHash } from "node:crypto";
import { normalizeEvidenceRecord } from "./evidenceNormalizationService.js";

const MAX_RECORDS = 150;
const DOI_PATTERN = /^10\.\d{4,9}\/\S+$/i;
const IDENTIFIER_FIELDS = ["doi", "pmid", "pmcid"];
const STRONG_TITLE_SIMILARITY = 0.94;
const REVIEW_TITLE_SIMILARITY = 0.82;

export class DuplicateDetectionError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "DuplicateDetectionError";
    this.statusCode = statusCode;
  }
}

export function detectDuplicatePublications(input) {
  if (input === undefined || input === null) {
    throw new DuplicateDetectionError("Provide a publication record or an array of records.");
  }

  const inputRecords = Array.isArray(input) ? input : [input];
  if (inputRecords.length > MAX_RECORDS) {
    throw new DuplicateDetectionError(`Provide no more than ${MAX_RECORDS} records.`);
  }

  const records = [];
  const invalidRecords = [];
  inputRecords.forEach((sourceRecord, inputIndex) => {
    if (!isRecord(sourceRecord)) {
      invalidRecords.push({ inputIndex, reason: "Record must be a JSON object." });
      return;
    }

    const expanded = expandOriginalRecords(sourceRecord);
    expanded.forEach((item, sourceRecordIndex) => {
      const sourceProvider = getSourceProvider(item.record);
      const normalized = normalizeEvidenceRecord(item.record, { sourceProvider });
      if (!normalized) {
        invalidRecords.push({ inputIndex, sourceRecordIndex, reason: "Record could not be normalized." });
        return;
      }
      records.push({
        inputIndex,
        sourceRecordIndex,
        sourceProvider: normalized.sourceProvider || sourceProvider || "Unknown",
        record: normalized,
      });
    });
  });

  const pairResults = [];
  for (let left = 0; left < records.length; left += 1) {
    for (let right = left + 1; right < records.length; right += 1) {
      pairResults.push(compareRecords(records[left], records[right], left, right));
    }
  }

  const duplicateGroups = buildDuplicateGroups(records, pairResults);
  const groupedIndexes = new Set(duplicateGroups.flatMap((group) =>
    group.recordIndexes
  ));
  const manualReviewGroups = pairResults
    .filter((pair) =>
      pair.classification === "possible_duplicate_manual_review" ||
      pair.classification === "probable_duplicate" && pair.groupingBlocked
    )
    .map((pair) => buildPairGroup(
      pair,
      records,
      pair.classification === "probable_duplicate"
        ? "possible_duplicate_manual_review"
        : pair.classification,
    ));
  const separatePairs = pairResults
    .filter((pair) => pair.classification === "separate" && pair.candidateForReview)
    .map((pair) => {
      const { recordIndexes, ...group } = buildPairGroup(pair, records, "separate");
      return group;
    });
  const reviewedIndexes = new Set(manualReviewGroups.flatMap((group) =>
    group.recordIndexes
  ));
  const recordsNotGrouped = records
    .map((entry, index) => ({ entry, index }))
    .filter(({ index }) => !groupedIndexes.has(index))
    .map(({ entry, index }) => ({
      ...recordReference(entry, index),
      status: reviewedIndexes.has(index) ? "manual_review_candidate" : "not_grouped",
      reason: reviewedIndexes.has(index)
        ? "A possible match is listed for manual review."
        : "No sufficiently reliable pairwise evidence established a duplicate.",
    }));

  return {
    inputCount: inputRecords.length,
    normalizedRecordCount: records.length,
    invalidRecords,
    records: records.map((entry, index) => ({
      inputIndex: entry.inputIndex,
      sourceRecordIndex: entry.sourceRecordIndex,
      ...entry.record,
    })),
    duplicateGroups: duplicateGroups.map(({ recordIndexes, ...group }) => group),
    manualReviewGroups: manualReviewGroups.map(({ recordIndexes, ...group }) => group),
    separatePairs,
    recordsNotGrouped,
  };
}

function expandOriginalRecords(record) {
  const entries = Array.isArray(record.originalMetadata)
    ? record.originalMetadata.filter((entry) =>
      isRecord(entry) && isRecord(entry.metadata)
    )
    : [];
  if (entries.length < 2) {
    return [{ record }];
  }

  return entries.map((entry) => ({
    record: {
      ...entry.metadata,
      sourceProvider: entry.sourceProvider || record.sourceProvider || record.provider,
      originalMetadata: [entry],
      discoveredVia: [entry.sourceProvider].filter(Boolean),
    },
  }));
}

function getSourceProvider(record) {
  if (typeof record.sourceProvider === "string" && record.sourceProvider.trim()) {
    return record.sourceProvider.trim();
  }
  if (typeof record.provider === "string" && record.provider.trim()) {
    return record.provider.trim();
  }
  if (Array.isArray(record.discoveredVia)) {
    const provider = record.discoveredVia.find((value) =>
      typeof value === "string" && value.trim()
    );
    if (provider) {
      return provider.trim();
    }
  }
  return null;
}

function compareRecords(leftEntry, rightEntry, leftIndex, rightIndex) {
  const left = leftEntry.record;
  const right = rightEntry.record;
  const identifiers = Object.fromEntries(IDENTIFIER_FIELDS.map((field) => [
    field,
    {
      left: identifierValue(field, left[field]),
      right: identifierValue(field, right[field]),
    },
  ]));
  const sharedIdentifier = IDENTIFIER_FIELDS.find((field) =>
    identifiers[field].left &&
    identifiers[field].left === identifiers[field].right
  ) || null;
  const conflictingIdentifiers = IDENTIFIER_FIELDS.filter((field) =>
    identifiers[field].left &&
    identifiers[field].right &&
    identifiers[field].left !== identifiers[field].right
  );
  const titleSimilarity = similarity(normalizeTitle(left.title), normalizeTitle(right.title));
  const leftAuthors = normalizeAuthors(left.authors);
  const rightAuthors = normalizeAuthors(right.authors);
  const authorSimilarity = setSimilarity(leftAuthors, rightAuthors);
  const leftDate = normalizePublicationDate(left.publicationDate);
  const rightDate = normalizePublicationDate(right.publicationDate);
  const leftYear = leftDate?.year || null;
  const rightYear = rightDate?.year || null;
  const yearMatches = leftYear && rightYear ? leftYear === rightYear : null;
  const publicationDateMatches = datesMatch(leftDate, rightDate);
  const journalMatches = textValuesMatch(left.journal, right.journal);
  const publisherMatches = textValuesMatch(left.publisher, right.publisher);
  const kinds = comparePublicationKinds(left, right);
  const comparedFields = {
    doi: { ...identifiers.doi, matches: identifierMatch(identifiers.doi) },
    pmid: { ...identifiers.pmid, matches: identifierMatch(identifiers.pmid) },
    pmcid: { ...identifiers.pmcid, matches: identifierMatch(identifiers.pmcid) },
    title: {
      left: left.title,
      right: right.title,
      similarity: titleSimilarity,
      matches: titleSimilarity === null ? null : titleSimilarity >= STRONG_TITLE_SIMILARITY,
    },
    authors: {
      left: leftAuthors,
      right: rightAuthors,
      similarity: authorSimilarity,
      matches: authorSimilarity === null ? null : authorSimilarity >= 0.8,
    },
    journal: { left: left.journal, right: right.journal, matches: journalMatches },
    publisher: { left: left.publisher, right: right.publisher, matches: publisherMatches },
    publicationDate: {
      left: leftDate,
      right: rightDate,
      matches: publicationDateMatches,
    },
    publicationYear: { left: leftYear, right: rightYear, matches: yearMatches },
    publicationType: {
      left: left.publicationType,
      right: right.publicationType,
      specialKinds: kinds,
      matches: kinds.conflict ? false : null,
    },
  };

  const conflictingFields = [...conflictingIdentifiers];
  if (titleSimilarity !== null && titleSimilarity < 0.65) {
    conflictingFields.push("title");
  }
  if (authorSimilarity !== null && authorSimilarity < 0.5) {
    conflictingFields.push("authors");
  }
  if (yearMatches === false) {
    conflictingFields.push("publicationYear");
  }
  if (publicationDateMatches === false) {
    conflictingFields.push("publicationDate");
  }
  if (journalMatches === false) {
    conflictingFields.push("journal");
  }
  if (publisherMatches === false) {
    conflictingFields.push("publisher");
  }
  if (kinds.conflict) {
    conflictingFields.push("publicationType");
  } else if (kinds.requiresReview) {
    conflictingFields.push("publicationType");
  }

  let classification = "separate";
  let matchingReason = "No sufficiently reliable identity or metadata match.";
  if (sharedIdentifier) {
    if (
      conflictingFields.length > 0 ||
      kinds.requiresReview
    ) {
      classification = "possible_duplicate_manual_review";
      matchingReason = `Shared ${sharedIdentifier.toUpperCase()} with conflicting or version-sensitive metadata.`;
    } else {
      classification = "exact_duplicate";
      matchingReason = `Exact normalized ${sharedIdentifier.toUpperCase()} match.`;
    }
  } else {
    const strongTitle = titleSimilarity !== null &&
      titleSimilarity >= STRONG_TITLE_SIMILARITY;
    const reviewTitle = titleSimilarity !== null &&
      titleSimilarity >= REVIEW_TITLE_SIMILARITY;
    const authorsAgree = authorSimilarity !== null && authorSimilarity >= 0.8;
    const authorsDisagree = authorSimilarity !== null && authorSimilarity < 0.5;
    const sameYear = yearMatches === true;
    const unknownYear = yearMatches === null;
    const identifiersDisagree = conflictingIdentifiers.length > 0;
    const hasSupportingMetadata = authorsAgree ||
      sameYear ||
      titleSimilarity === 1 && identifiersDisagree;

    if (
      strongTitle &&
      authorsAgree &&
      sameYear &&
      !identifiersDisagree &&
      !kinds.requiresReview &&
      conflictingFields.length === 0
    ) {
      classification = "probable_duplicate";
      matchingReason = "Strong title, author, and publication-year match; no identifier conflict.";
    } else if (
      reviewTitle &&
      hasSupportingMetadata &&
      !authorsDisagree &&
      yearMatches !== false &&
      (!identifiersDisagree || titleSimilarity === 1)
    ) {
      classification = "possible_duplicate_manual_review";
      matchingReason = kinds.requiresReview
        ? "Strong bibliographic similarity with a correction, retraction, version, or publication-type distinction."
        : conflictingFields.length > 0
          ? "Strong bibliographic similarity but publication metadata conflicts."
        : unknownYear
          ? "Strong title similarity but publication year is missing."
          : identifiersDisagree
            ? "Strong metadata similarity but publication identifiers differ."
            : "Title similarity requires manual confirmation of authorship or publication details.";
    } else if (conflictingFields.length > 0) {
      matchingReason = "Records have conflicting identifiers or publication metadata.";
    } else if (kinds.requiresReview) {
      matchingReason = "Records have a publication-version or publication-type distinction.";
    }
  }

  return {
    leftIndex,
    rightIndex,
    classification,
    matchingReason,
    confidence: confidenceFor(classification),
    sharedIdentifier,
    comparedFields,
    conflictingFields: [...new Set(conflictingFields)],
    candidateForReview: Boolean(
      sharedIdentifier ||
      titleSimilarity !== null && titleSimilarity >= 0.65 ||
      conflictingIdentifiers.length > 0
    ),
    groupingBlocked: false,
  };
}

function buildDuplicateGroups(records, pairResults) {
  const clusters = records.map((_, index) => [index]);
  const acceptedPairs = pairResults
    .filter((pair) =>
      pair.classification === "exact_duplicate" ||
      pair.classification === "probable_duplicate"
    )
    .sort((left, right) =>
      classificationRank(left.classification) - classificationRank(right.classification) ||
      left.leftIndex - right.leftIndex ||
      left.rightIndex - right.rightIndex
    );

  for (const pair of acceptedPairs) {
    const leftCluster = clusters.findIndex((cluster) => cluster.includes(pair.leftIndex));
    const rightCluster = clusters.findIndex((cluster) => cluster.includes(pair.rightIndex));
    if (leftCluster === rightCluster) {
      continue;
    }

    const leftMembers = clusters[leftCluster];
    const rightMembers = clusters[rightCluster];
    const allPairsAreDuplicates = leftMembers.every((leftIndex) =>
      rightMembers.every((rightIndex) => {
        const comparison = findPair(pairResults, leftIndex, rightIndex);
        return comparison &&
          (comparison.classification === "exact_duplicate" ||
            comparison.classification === "probable_duplicate");
      })
    );
    if (!allPairsAreDuplicates) {
      pair.groupingBlocked = true;
      continue;
    }

    clusters[leftCluster] = [...leftMembers, ...rightMembers].sort((a, b) => a - b);
    clusters.splice(rightCluster, 1);
  }

  return clusters
    .filter((cluster) => cluster.length > 1)
    .map((recordIndexes) => {
      const groupPairs = allPairsForIndexes(recordIndexes, pairResults);
      const classification = groupPairs.every((pair) =>
        pair.classification === "exact_duplicate"
      )
        ? "exact_duplicate"
        : "probable_duplicate";
      return buildGroup(recordIndexes, records, groupPairs, classification);
    });
}

function buildPairGroup(pair, records, classification) {
  return buildGroup(
    [pair.leftIndex, pair.rightIndex],
    records,
    [pair],
    classification,
  );
}

function buildGroup(recordIndexes, records, pairResults, classification) {
  const sourceProviders = [...new Set(recordIndexes.flatMap((index) =>
    getOriginalProviders(records[index])
  ))];
  const comparedFields = pairResults.map((pair) => ({
    recordIdentifiers: [
      recordReference(records[pair.leftIndex], pair.leftIndex),
      recordReference(records[pair.rightIndex], pair.rightIndex),
    ],
    fields: pair.comparedFields,
  }));
  const conflictingFields = [...new Set(pairResults.flatMap((pair) =>
    pair.conflictingFields
  ))];
  const matchingReasons = [...new Set(pairResults.map((pair) => pair.matchingReason))];
  const seed = recordIndexes
    .map((index) => `${records[index].inputIndex}:${records[index].sourceRecordIndex}:${records[index].record.recordId || ""}`)
    .sort()
    .join("|");

  return {
    groupId: `${groupPrefix(classification)}-${createHash("sha256").update(seed).digest("hex").slice(0, 16)}`,
    classification,
    confidence: confidenceFor(classification),
    matchingReason: matchingReasons.join(" "),
    recordIdentifiers: recordIndexes.map((index) =>
      recordReference(records[index], index)
    ),
    sourceProviders,
    comparedFields,
    conflictingFields,
    recordIndexes,
  };
}

function recordReference(entry, index) {
  const record = entry.record;
  return {
    inputIndex: entry.inputIndex,
    sourceRecordIndex: entry.sourceRecordIndex,
    recordId: record.recordId,
    doi: record.doi,
    pmid: record.pmid,
    pmcid: record.pmcid,
    title: record.title,
    sourceProvider: entry.sourceProvider,
    sourceUrl: record.sourceUrl,
  };
}

function getOriginalProviders(entry) {
  const providers = [entry.sourceProvider];
  if (Array.isArray(entry.record.discoveredVia)) {
    providers.push(...entry.record.discoveredVia);
  }
  return [...new Set(providers.filter((provider) =>
    typeof provider === "string" && provider.trim()
  ))];
}

function findPair(pairResults, leftIndex, rightIndex) {
  const left = Math.min(leftIndex, rightIndex);
  const right = Math.max(leftIndex, rightIndex);
  return pairResults.find((pair) =>
    pair.leftIndex === left && pair.rightIndex === right
  );
}

function allPairsForIndexes(indexes, pairResults) {
  const pairs = [];
  for (let left = 0; left < indexes.length; left += 1) {
    for (let right = left + 1; right < indexes.length; right += 1) {
      const pair = findPair(pairResults, indexes[left], indexes[right]);
      if (pair) {
        pairs.push(pair);
      }
    }
  }
  return pairs;
}

function identifierValue(field, value) {
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }
  if (field === "doi") {
    return normalizeDoi(value);
  }
  if (field === "pmid") {
    return /^[1-9]\d*$/.test(value.trim()) ? value.trim() : null;
  }
  return /^PMC[1-9]\d*$/i.test(value.trim()) ? value.trim().toUpperCase() : null;
}

function normalizeDoi(value) {
  let doi = value.trim();
  if (/^doi:/i.test(doi)) {
    doi = doi.replace(/^doi:\s*/i, "");
  } else if (/^https?:\/\//i.test(doi)) {
    try {
      const url = new URL(doi);
      if (!["doi.org", "dx.doi.org"].includes(url.hostname.toLowerCase())) {
        return null;
      }
      doi = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
    } catch {
      return null;
    }
  }
  try {
    doi = decodeURIComponent(doi).trim();
  } catch {
    return null;
  }
  return DOI_PATTERN.test(doi) ? doi.toLowerCase() : null;
}

function normalizeTitle(value) {
  return normalizeText(value);
}

function normalizeText(value) {
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }
  const normalized = String(value)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
  return normalized || null;
}

function similarity(left, right) {
  if (!left || !right) {
    return null;
  }
  if (left === right) {
    return 1;
  }
  if (Math.min(left.length, right.length) < 4) {
    return 0;
  }
  const leftBigrams = bigrams(left);
  const rightBigrams = bigrams(right);
  let overlap = 0;
  for (const bigram of leftBigrams) {
    if (rightBigrams.has(bigram)) {
      overlap += 1;
    }
  }
  return (2 * overlap) / (leftBigrams.size + rightBigrams.size);
}

function bigrams(value) {
  const result = new Set();
  for (let index = 0; index < value.length - 1; index += 1) {
    result.add(value.slice(index, index + 2));
  }
  return result;
}

function normalizeAuthors(authors) {
  if (!Array.isArray(authors)) {
    return [];
  }
  return [...new Set(authors.map(authorIdentity).filter(Boolean))];
}

function authorIdentity(author) {
  const parts = isRecord(author)
    ? [
      author.foreName || author.given || author.initials || "",
      author.lastName || author.family || "",
    ].filter(Boolean).join(" ") || author.name || author.fullName
    : author;
  const name = normalizeText(parts);
  if (!name) {
    return null;
  }
  const nameParts = name.split(" ");
  if (nameParts.length === 1) {
    return `single:${nameParts[0]}`;
  }
  const familyName = nameParts.pop();
  const initials = nameParts.map((part) => part[0]).join("");
  return `${familyName}|${initials}`;
}

function setSimilarity(left, right) {
  if (left.length === 0 || right.length === 0) {
    return null;
  }
  const rightSet = new Set(right);
  const intersection = left.filter((value) => rightSet.has(value)).length;
  return intersection / new Set([...left, ...right]).size;
}

function publicationYear(value) {
  return normalizePublicationDate(value)?.year || null;
}

function normalizePublicationDate(value) {
  if (typeof value === "string" || typeof value === "number") {
    const text = String(value).trim();
    const match = text.match(/^(\d{4})(?:[-/ ]([A-Za-z]{3,9}|\d{1,2})(?:[-/ ](\d{1,2}))?)?/);
    if (!match) {
      return null;
    }
    return {
      year: match[1],
      month: normalizeMonth(match[2]),
      day: match[3] ? match[3].padStart(2, "0") : null,
    };
  }
  if (!isRecord(value)) {
    return null;
  }
  const medlineDate = typeof value.medlineDate === "string"
    ? value.medlineDate
    : null;
  const year = String(value.year || "").match(/\b(?:19|20)\d{2}\b/)?.[0] ||
    medlineDate?.match(/\b(?:19|20)\d{2}\b/)?.[0] ||
    null;
  const month = normalizeMonth(value.month);
  const day = value.day ? String(value.day).padStart(2, "0") : null;
  return year || month || day ? { year, month, day } : null;
}

function normalizeMonth(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  const month = String(value).trim().toLowerCase();
  const monthNames = {
    jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
    jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
  };
  if (/^(?:0?[1-9]|1[0-2])$/.test(month)) {
    return month.padStart(2, "0");
  }
  return monthNames[month.slice(0, 3)] || null;
}

function datesMatch(left, right) {
  if (!left || !right) {
    return null;
  }
  let comparedParts = 0;
  for (const part of ["year", "month", "day"]) {
    if (left[part] && right[part]) {
      comparedParts += 1;
      if (left[part] !== right[part]) {
        return false;
      }
    }
  }
  return comparedParts ? true : null;
}

function textValuesMatch(left, right) {
  const leftText = normalizeText(left);
  const rightText = normalizeText(right);
  if (!leftText || !rightText) {
    return null;
  }
  return leftText === rightText;
}

function comparePublicationKinds(left, right) {
  const leftKinds = publicationKinds(left);
  const rightKinds = publicationKinds(right);
  const leftSpecial = leftKinds.filter(isVersionSensitiveKind);
  const rightSpecial = rightKinds.filter(isVersionSensitiveKind);
  const conflict = leftSpecial.length > 0 && rightSpecial.length > 0
    ? leftSpecial.some((kind) => !rightSpecial.includes(kind)) ||
      rightSpecial.some((kind) => !leftSpecial.includes(kind))
    : false;
  const requiresReview = conflict ||
    leftSpecial.length > 0 && !rightSpecial.includes(leftSpecial[0]) ||
    rightSpecial.length > 0 && !leftSpecial.includes(rightSpecial[0]);
  return {
    left: leftKinds,
    right: rightKinds,
    conflict,
    requiresReview,
  };
}

function publicationKinds(record) {
  const type = normalizeText(record.publicationType) || "";
  const title = normalizeText(record.title) || "";
  const kinds = [];
  if (/\b(correction|corrected article|erratum|errata|corrigendum)\b/.test(type) ||
    /^(correction|erratum|errata|corrigendum)\b/.test(title)) {
    kinds.push("correction");
  }
  if (/\b(retraction|retracted publication|retraction of publication)\b/.test(type) ||
    /^(retraction|retracted)\b/.test(title)) {
    kinds.push("retraction");
  }
  if (/\b(comment|letter to the editor)\b/.test(type) ||
    /^(comment on|response to|reply to|letter to the editor)\b/.test(title)) {
    kinds.push("comment");
  }
  if (/\b(conference abstract|meeting abstract|conference paper|conference proceeding|proceedings article)\b/.test(type) ||
    /\bconference abstract\b/.test(title)) {
    kinds.push("conference_abstract");
  }
  if (/\b(preprint|version \d+|accepted manuscript|republication)\b/.test(type) ||
    /\b(version \d+|preprint)\b/.test(title)) {
    kinds.push("version");
  }
  if (/\b(journal article|journal-article|research article)\b/.test(type)) {
    kinds.push("journal_article");
  }
  return [...new Set(kinds)];
}

function isVersionSensitiveKind(kind) {
  return ["correction", "retraction", "comment", "conference_abstract", "version"]
    .includes(kind);
}

function identifierMatch(values) {
  return values.left && values.right ? values.left === values.right : null;
}

function confidenceFor(classification) {
  if (classification === "exact_duplicate") {
    return "high";
  }
  if (classification === "probable_duplicate") {
    return "medium";
  }
  if (classification === "possible_duplicate_manual_review") {
    return "low";
  }
  return "none";
}

function classificationRank(classification) {
  return classification === "exact_duplicate" ? 0 : 1;
}

function groupPrefix(classification) {
  if (classification === "possible_duplicate_manual_review") {
    return "review";
  }
  if (classification === "separate") {
    return "separate";
  }
  return "duplicate";
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
