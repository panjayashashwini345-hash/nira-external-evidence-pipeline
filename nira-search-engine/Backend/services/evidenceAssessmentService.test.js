import assert from "node:assert/strict";
import test from "node:test";
import { assessEvidence } from "./evidenceAssessmentService.js";
import { deduplicateEvidenceRecords } from "./evidenceNormalizationService.js";

const DOI = "10.1234/nira.assessment.2026";
const BASE_RECORD = {
  doi: DOI,
  pmid: "23456789",
  title: "Treatment response in a dermatology study",
  authors: [{
    name: "Ada Lovelace",
    affiliations: ["University Dermatology Department"],
  }],
  journal: "Journal of Evidence",
  publisher: "Evidence Press",
  publicationDate: { year: "2026", month: "02", day: "10" },
  publicationTypes: ["Journal Article"],
  keywords: ["dermatology"],
  abstract: [
    { label: "Design", text: "A randomized controlled trial enrolled 120 participants." },
    { label: "Population", text: "Adults with moderate atopic dermatitis." },
    { label: "Intervention", text: "Participants received topical treatment A." },
    { label: "Limitations", text: "The study was limited by a short follow-up period." },
  ],
  sourceProvider: "PubMed",
  sourceUrl: "https://pubmed.ncbi.nlm.nih.gov/23456789/",
  sourceRecordUrls: ["https://pubmed.ncbi.nlm.nih.gov/23456789/"],
};

function completeRecord(overrides = {}) {
  return { ...BASE_RECORD, ...overrides };
}

function mergedCompleteRecord(overrides = {}) {
  const pubmed = completeRecord(overrides);
  const crossref = {
    ...completeRecord(overrides),
    sourceProvider: "Crossref",
    publicationTypes: undefined,
    publicationType: "journal-article",
    sourceUrl: `https://doi.org/${DOI}`,
    sourceRecordUrls: [`https://api.crossref.org/works/${DOI}`],
  };
  return deduplicateEvidenceRecords([pubmed, crossref])[0];
}

function getAssessment(result, index = 0) {
  return result.records[index];
}

test("assesses complete, consistent metadata without rating scientific quality", () => {
  const result = assessEvidence(mergedCompleteRecord(), {
    integrityResults: {
      integrityStatus: "no_known_integrity_notice_found",
      coverageStatus: "complete",
      integrityNotices: [],
    },
  });
  const assessment = getAssessment(result);

  assert.equal(assessment.assessmentCategory, "strong_metadata");
  assert.equal(assessment.sourceAssessment.category, "strong_metadata");
  assert.equal(assessment.sourceAssessment.providerAgreement.status, "consistent");
  assert.equal(assessment.publicationAssessment.category, "strong_metadata");
  assert.equal(assessment.studyInformation.status, "assessable");
  assert.equal(assessment.studyInformation.sampleSize.value, "120 participants");
  assert.equal(assessment.studyInformation.studyDesign.status, "available");
  assert.equal(assessment.studyInformation.population.value, "Adults with moderate atopic dermatitis.");
  assert.equal(assessment.studyInformation.intervention.value, "Participants received topical treatment A.");
  assert.equal(assessment.studyInformation.limitations.value, "The study was limited by a short follow-up period.");
  assert.equal(assessment.sourceReliability.status, "not_assessed");
  assert.equal(assessment.scientificStudyQuality.status, "not_assessed");
});

test("reports incomplete source and publication metadata without promoting it", () => {
  const result = assessEvidence({
    title: "An incomplete publication record",
    sourceProvider: "PubMed",
  });
  const assessment = getAssessment(result);

  assert.notEqual(assessment.assessmentCategory, "strong_metadata");
  assert.ok(assessment.sourceAssessment.missingInformation.length > 0);
  assert.ok(assessment.publicationAssessment.missingInformation.includes("abstract is unavailable."));
  assert.equal(assessment.studyInformation.status, "not_assessable");
  assert.equal(assessment.studyInformation.studyDesign.status, "not_assessable");
});

test("reports an unavailable abstract and study design as not assessable", () => {
  const result = assessEvidence(completeRecord({ abstract: null }));
  const assessment = getAssessment(result);

  assert.equal(assessment.publicationAssessment.fields.abstract.status, "not_available");
  assert.equal(assessment.studyInformation.status, "not_assessable");
  assert.equal(assessment.studyInformation.studyDesign.status, "not_assessable");
  assert.equal(assessment.studyInformation.sampleSize.status, "not_assessable");
});

test("does not infer a study design when the abstract does not identify one", () => {
  const result = assessEvidence(completeRecord({
    abstract: [{ label: "Abstract", text: "We describe outcomes in 32 participants." }],
  }));
  const study = getAssessment(result).studyInformation;

  assert.equal(study.studyDesign.status, "not_assessable");
  assert.equal(study.sampleSize.value, "32 participants");
  assert.equal(study.population.status, "not_assessable");
});

test("preserves explicitly reported grouped sample sizes without truncating them", () => {
  const result = assessEvidence(completeRecord({
    abstract: "A total of 96\u2009032 patients were included in this analysis.",
  }));
  const sampleSize = getAssessment(result).studyInformation.sampleSize;

  assert.equal(sampleSize.status, "available");
  assert.equal(sampleSize.value, "96\u2009032 patients");
});

test("flags retracted publications and caps the overall category", () => {
  const result = assessEvidence(mergedCompleteRecord(), {
    integrityResults: {
      integrityStatus: "retracted_publication",
      observedStatuses: ["retracted_publication"],
      integrityNotices: [{ classification: "retracted_publication" }],
      coverageStatus: "complete",
    },
  });
  const assessment = getAssessment(result);

  assert.equal(assessment.assessmentCategory, "moderate_metadata");
  assert.equal(assessment.integrityAssessment.status, "retracted_publication");
  assert.equal(assessment.publicationAssessment.integrityStatus, "retracted_publication");
  assert.ok(assessment.categoryReason.includes("identified as retracted"));
});

test("flags explicit retraction metadata even when no integrity lookup was supplied", () => {
  const record = completeRecord({
    publicationTypes: ["Retracted Publication"],
  });
  const assessment = getAssessment(assessEvidence(record));

  assert.equal(assessment.integrityAssessment.status, "retracted_publication");
  assert.equal(assessment.integrityAssessment.basis, "provider_publication_metadata");
  assert.notEqual(assessment.assessmentCategory, "strong_metadata");
  assert.ok(assessment.integrityAssessment.uncertainty.length > 0);
});

test("does not let a no-notice lookup erase an explicit retraction indicator", () => {
  const assessment = getAssessment(assessEvidence(
    completeRecord({ publicationTypes: ["Retracted Publication"] }),
    {
      integrityResults: {
        integrityStatus: "no_known_integrity_notice_found",
        coverageStatus: "complete",
      },
    },
  ));

  assert.equal(assessment.integrityAssessment.status, "retracted_publication");
  assert.equal(assessment.integrityAssessment.integrityCheckStatus, "no_known_integrity_notice_found");
  assert.equal(assessment.integrityAssessment.metadataConflict, true);
});

test("highlights a corrected publication without mislabeling it as retracted", () => {
  const result = assessEvidence(completeRecord(), {
    integrityResults: {
      integrityStatus: "corrected_publication",
      integrityNotices: [{ classification: "corrected_publication" }],
      coverageStatus: "partial",
    },
  });
  const assessment = getAssessment(result);

  assert.equal(assessment.integrityAssessment.status, "corrected_publication");
  assert.equal(assessment.publicationAssessment.integrityStatus, "corrected_publication");
  assert.equal(assessment.assessmentCategory, "moderate_metadata");
  assert.equal(assessment.scientificStudyQuality.status, "not_assessed");
});

test("flags duplicate records while retaining each input record", () => {
  const result = assessEvidence([
    completeRecord({ sourceProvider: "PubMed" }),
    completeRecord({ sourceProvider: "Crossref" }),
  ]);

  assert.equal(result.records.length, 2);
  assert.ok(result.duplicateDetection.duplicateGroups.length > 0);
  assert.ok(result.records.every((record) => record.duplicateAssessment.isDuplicate));
});

test("reports conflicting provider metadata and preserves both source values", () => {
  const pubmed = completeRecord({ sourceProvider: "PubMed" });
  const crossref = {
    ...completeRecord({
      title: "A conflicting title from another provider",
      sourceProvider: "Crossref",
    }),
    publicationTypes: undefined,
    publicationType: "journal-article",
  };
  const merged = deduplicateEvidenceRecords([pubmed, crossref])[0];
  const assessment = getAssessment(assessEvidence(merged));

  assert.equal(assessment.sourceAssessment.providerAgreement.status, "conflicting");
  assert.ok(assessment.sourceAssessment.providerAgreement.conflictingFields.includes("title"));
  assert.equal(assessment.record.originalMetadata.length, 2);
  assert.equal(assessment.sourceAssessment.category, "limited_metadata");
});

test("distinguishes unclassified and malformed publication types", () => {
  const unknown = getAssessment(assessEvidence(completeRecord({
    publicationTypes: ["NIRA Experimental Category"],
  })));
  assert.equal(unknown.publicationAssessment.publicationType.status, "unclassified");
  assert.deepEqual(unknown.publicationAssessment.publicationType.unclassifiedValues, [
    "NIRA Experimental Category",
  ]);

  const malformed = getAssessment(assessEvidence(completeRecord({
    publicationTypes: [{ unexpected: true }],
  })));
  assert.equal(malformed.publicationAssessment.publicationType.status, "malformed");
  assert.ok(malformed.publicationAssessment.missingInformation.some((item) =>
    item.includes("Publication type metadata is malformed")
  ));
});

test("surfaces provider failures and lowers the source assessment category", () => {
  const result = assessEvidence(mergedCompleteRecord(), {
    providerFailures: [{
      sourceProvider: "Europe PMC",
      stage: "primary",
      message: "Upstream request failed.",
    }],
  });
  const assessment = getAssessment(result);

  assert.equal(assessment.sourceAssessment.category, "moderate_metadata");
  assert.equal(result.providerFailures.length, 1);
  assert.equal(assessment.sourceAssessment.providerFailures[0].sourceProvider, "Europe PMC");
  assert.ok(assessment.sourceAssessment.missingInformation.some((item) =>
    item.includes("provider checks failed")
  ));
});
