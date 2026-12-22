import assert from "node:assert/strict";
import test from "node:test";
import { normalizeEvidenceRecord } from "./evidenceNormalizationService.js";
import { detectDuplicatePublications } from "./duplicateDetectionService.js";

const BASE_RECORD = {
  title: "A study of the skin barrier in atopic dermatitis",
  authors: [{ name: "Ada Lovelace" }, { name: "Grace Hopper" }],
  journal: "Journal of Evidence",
  publisher: "Evidence Press",
  publicationDate: { year: "2024", month: "03", day: "05" },
  publicationType: "Journal Article",
};

function publication(overrides = {}) {
  return { ...BASE_RECORD, ...overrides };
}

function oneGroup(result, classification) {
  return result.duplicateGroups.find((group) => group.classification === classification);
}

test("groups records with the same normalized DOI from multiple providers", () => {
  const result = detectDuplicatePublications([
    { ...publication({ doi: "10.1234/skin.2024" }), sourceProvider: "PubMed" },
    { ...publication({ doi: "10.1234/skin.2024" }), sourceProvider: "Crossref" },
  ]);
  const group = oneGroup(result, "exact_duplicate");

  assert.ok(group);
  assert.equal(group.recordIdentifiers.length, 2);
  assert.deepEqual(group.sourceProviders, ["PubMed", "Crossref"]);
  assert.ok(group.groupId.startsWith("duplicate-"));
  assert.ok(group.comparedFields[0].fields.doi.matches);
});

test("uses a shared PMID when provider records differ in source metadata", () => {
  const result = detectDuplicatePublications([
    { ...publication({ pmid: "12345678" }), sourceProvider: "PubMed" },
    {
      ...publication({ pmid: "12345678", title: "A study of the skin barrier in atopic dermatitis." }),
      sourceProvider: "Europe PMC",
    },
  ]);

  assert.equal(oneGroup(result, "exact_duplicate")?.matchingReason, "Exact normalized PMID match.");
  assert.equal(result.records.length, 2);
});

test("detects an exact PMCID match", () => {
  const result = detectDuplicatePublications([
    { ...publication({ pmcid: "PMC7654321" }), sourceProvider: "Europe PMC" },
    { ...publication({ pmcid: "pmc7654321" }), sourceProvider: "PubMed mirror" },
  ]);

  assert.equal(oneGroup(result, "exact_duplicate")?.comparedFields[0].fields.pmcid.matches, true);
});

test("normalizes DOI URLs against plain DOI values", () => {
  const result = detectDuplicatePublications([
    { ...publication({ doi: "https://doi.org/10.1234/skin.2024" }), sourceProvider: "PubMed" },
    { ...publication({ doi: "10.1234/skin.2024" }), sourceProvider: "Crossref" },
  ]);

  assert.ok(oneGroup(result, "exact_duplicate"));
});

test("keeps a same-title pair with different authors separate", () => {
  const result = detectDuplicatePublications([
    publication({ authors: [{ name: "Ada Lovelace" }], sourceProvider: "PubMed" }),
    publication({ authors: [{ name: "Katherine Johnson" }], sourceProvider: "Crossref" }),
  ]);

  assert.equal(result.duplicateGroups.length, 0);
  assert.equal(result.separatePairs[0].classification, "separate");
  assert.ok(result.separatePairs[0].conflictingFields.includes("authors"));
});

test("keeps similar titles with different DOIs separate", () => {
  const result = detectDuplicatePublications([
    publication({
      doi: "10.1234/skin.first",
      sourceProvider: "PubMed",
    }),
    publication({
      doi: "10.1234/skin.second",
      title: "Effect of the skin barrier in atopic dermatitis",
      sourceProvider: "Crossref",
    }),
  ]);

  assert.equal(result.duplicateGroups.length, 0);
  assert.equal(result.separatePairs[0].classification, "separate");
  assert.ok(result.separatePairs[0].conflictingFields.includes("doi"));
});

test("keeps otherwise similar records from different years separate", () => {
  const result = detectDuplicatePublications([
    publication({ sourceProvider: "PubMed" }),
    publication({
      publicationDate: { year: "2025" },
      sourceProvider: "Crossref",
    }),
  ]);

  assert.equal(result.duplicateGroups.length, 0);
  assert.equal(result.separatePairs[0].classification, "separate");
  assert.ok(result.separatePairs[0].conflictingFields.includes("publicationYear"));
});

test("sends corrections sharing an identifier to manual review", () => {
  const result = detectDuplicatePublications([
    publication({ doi: "10.1234/skin.2024", sourceProvider: "PubMed" }),
    publication({
      doi: "10.1234/skin.2024",
      title: "Correction: A study of the skin barrier in atopic dermatitis",
      publicationType: "Correction",
      sourceProvider: "Europe PMC",
    }),
  ]);

  assert.equal(result.duplicateGroups.length, 0);
  assert.equal(result.manualReviewGroups[0].classification, "possible_duplicate_manual_review");
  assert.ok(result.manualReviewGroups[0].conflictingFields.includes("publicationType"));
});

test("sends retractions sharing an identifier to manual review", () => {
  const result = detectDuplicatePublications([
    publication({ doi: "10.1234/skin.2024", sourceProvider: "PubMed" }),
    publication({
      doi: "10.1234/skin.2024",
      publicationType: "Retracted Publication",
      sourceProvider: "Europe PMC",
    }),
  ]);

  assert.equal(result.duplicateGroups.length, 0);
  assert.equal(result.manualReviewGroups[0].classification, "possible_duplicate_manual_review");
});

test("does not automatically merge a conference abstract and full article", () => {
  const result = detectDuplicatePublications([
    publication({
      doi: "10.1234/skin.abstract",
      publicationType: "Conference Abstract",
      sourceProvider: "Europe PMC",
    }),
    publication({
      doi: "10.1234/skin.article",
      publicationType: "Journal Article",
      sourceProvider: "Crossref",
    }),
  ]);

  assert.equal(result.duplicateGroups.length, 0);
  assert.equal(result.manualReviewGroups[0].classification, "possible_duplicate_manual_review");
});

test("finds probable duplicates when external identifiers are missing", () => {
  const result = detectDuplicatePublications([
    publication({ sourceProvider: "PubMed" }),
    publication({ title: "A study of the skin barrier in atopic dermatitis.", sourceProvider: "Europe PMC" }),
  ]);

  assert.equal(result.duplicateGroups.length, 1);
  assert.equal(result.duplicateGroups[0].classification, "probable_duplicate");
  assert.equal(result.duplicateGroups[0].confidence, "medium");
});

test("examines source records retained in a normalized multi-provider record", () => {
  const normalized = normalizeEvidenceRecord({
    ...publication({ doi: "10.1234/skin.2024", sourceProvider: "PubMed" }),
    sourceProvider: "PubMed",
    originalMetadata: [
      {
        sourceProvider: "PubMed",
        metadata: publication({ doi: "10.1234/skin.2024" }),
      },
      {
        sourceProvider: "Europe PMC",
        metadata: publication({ doi: "https://doi.org/10.1234/skin.2024" }),
      },
    ],
  });
  const result = detectDuplicatePublications(normalized);

  assert.equal(result.inputCount, 1);
  assert.equal(result.normalizedRecordCount, 2);
  assert.deepEqual(
    new Set(oneGroup(result, "exact_duplicate")?.sourceProviders),
    new Set(["PubMed", "Europe PMC"]),
  );
});

test("supports a single incomplete record and reports malformed array entries", () => {
  const single = detectDuplicatePublications({ title: "Incomplete record" });
  assert.equal(single.normalizedRecordCount, 1);
  assert.equal(single.duplicateGroups.length, 0);

  const malformed = detectDuplicatePublications([null, "not a record", {}]);
  assert.equal(malformed.normalizedRecordCount, 1);
  assert.equal(malformed.invalidRecords.length, 2);
  assert.equal(malformed.recordsNotGrouped[0].status, "not_grouped");
});

test("does not call similar titles alone duplicates", () => {
  const result = detectDuplicatePublications([
    { title: "A study of skin barrier function" },
    { title: "A study of skin barrier dysfunction" },
  ]);

  assert.equal(result.duplicateGroups.length, 0);
  assert.equal(result.manualReviewGroups.length, 0);
  assert.equal(result.separatePairs[0].classification, "separate");
});
