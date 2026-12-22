import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  assessContradictoryEvidence,
  extractScientificEvidence,
} from "./scientificEvidenceService.js";

const KIT_ROOT = new URL(
  "../../../NIRA_External_Evidence_Validation_Kit/NIRA_External_Evidence_Validation_Kit/",
  import.meta.url,
);
const extractionCases = JSON.parse(readFileSync(
  new URL("fixtures/extraction_cases.json", KIT_ROOT),
  "utf8",
));

for (const fixture of extractionCases) {
  test(`T15 fixture ${fixture.id} extracts only explicitly supplied facts`, () => {
    const result = extractScientificEvidence({
      evidenceId: fixture.id,
      synthetic: fixture.synthetic,
      text: fixture.text,
      provider: "synthetic_validation_fixture",
      publication: {
        title: `[Synthetic fixture ${fixture.id}]`,
      },
    });

    assert.equal(result.evidenceRecord.synthetic, true);
    assert.equal(result.sourceText, fixture.text);
    assert.equal(result.evidenceRecord.source.source_text, fixture.text);
    assert.equal(result.sourceProvenance[0].provider, "synthetic_validation_fixture");
    assert.equal(result.evidenceRecord.review.state, "quarantined");
    assert.equal(result.evidenceRecord.production_eligible, false);
    assert.equal(result.evidenceRecord.claim.text, null);
    assert.equal(result.causalInferenceAllowed, false);

    if (fixture.id === "E01") {
      assert.equal(result.studyDesign, fixture.expected.study_design);
      assert.equal(result.sampleSize, fixture.expected.sample_size);
      assert.equal(result.durationWeeks, fixture.expected.duration_weeks);
      assert.deepEqual(result.effect, {
        group_a_change: fixture.expected.effect_group_a,
        group_b_change: fixture.expected.effect_group_b,
        unit: "units",
      });
      assert.equal(result.confidenceInterval, fixture.expected.confidence_interval);
      assert.equal(result.evidenceRecord.claim.uncertainty.confidence_interval, null);
      assert.equal(result.pValue, null);
      assert.ok(result.evidenceSpans.some(({ field, text }) =>
        field === "effect" && text.includes("2 units in group A and 1 in group B")
      ));
    }

    if (fixture.id === "E02") {
      assert.equal(result.studyDesign, fixture.expected.study_design);
      assert.equal(result.humanOutcomes, fixture.expected.human_outcomes);
      assert.equal(result.clinicalInferenceAllowed, fixture.expected.clinical_inference_allowed);
      assert.equal(result.effect, null);
      assert.equal(result.sampleSize, null);
      assert.equal(result.confidenceInterval, null);
      assert.equal(result.pValue, null);
    }

    if (fixture.id === "E03") {
      assert.equal(result.studyDesign, fixture.expected.study_design);
      assert.equal(result.sampleSize, fixture.expected.sample_size);
      assert.equal(result.causalInferenceAllowed, fixture.expected.causal_inference_allowed);
      assert.equal(result.effect, null);
      assert.equal(result.direction, "unknown");
    }
  });
}

test("T15 keeps absent effect and uncertainty values null and retains explicit source spans", () => {
  const text = "A fictional randomized trial included 20 adults; no outcome difference was reported.";
  const result = extractScientificEvidence({
    synthetic: true,
    text,
    publication: {
      doi: null,
      pmid: null,
      pmcid: null,
    },
  });

  assert.equal(result.sampleSize, 20);
  assert.equal(result.effect, null);
  assert.equal(result.outcome, null);
  assert.equal(result.confidenceInterval, null);
  assert.equal(result.pValue, null);
  assert.equal(result.evidenceRecord.claim.uncertainty.confidence_interval, null);
  assert.equal(result.evidenceRecord.claim.uncertainty.p_value, null);
  assert.equal(result.evidenceRecord.source.doi, null);
  assert.equal(result.evidenceRecord.claim.population, "adults");
  assert.ok(result.evidenceSpans.every(({ start, end, text: span }) =>
    text.slice(start, end) === span
  ));
});

test("T15 extracts reported confidence intervals and p-values without calculating them", () => {
  const result = extractScientificEvidence({
    synthetic: true,
    text: "A fictional trial reported a 95% confidence interval of 1.2 to 2.4 and p = 0.03.",
  });

  assert.deepEqual(result.confidenceInterval, {
    level: "95%",
    lower: 1.2,
    upper: 2.4,
  });
  assert.equal(result.pValue, "p = 0.03");
  assert.equal(result.effect, null);
});

test("T15 rejects missing source text rather than generating an extraction", () => {
  assert.throws(
    () => extractScientificEvidence({ text: "   " }),
    /Provide non-empty source text/,
  );
  assert.throws(
    () => extractScientificEvidence(null),
    /Provide non-empty source text/,
  );
});

test("T15 classifies an explicitly named non-study source as other", () => {
  const result = extractScientificEvidence({
    synthetic: true,
    text: "A fictional guideline summarized evidence for routine research only.",
  });

  assert.equal(result.studyDesign, "other");
  assert.equal(result.sampleSize, null);
  assert.equal(result.effect, null);
  assert.equal(result.outcome, null);
});

function extractStudy({ doi, pmid, provider, text, title }) {
  return extractScientificEvidence({
    synthetic: true,
    text,
    provider,
    provenance: [{ provider, source: "synthetic fixture" }],
    publication: { doi, pmid, title },
  });
}

test("T16 retains contradictory findings from independent studies without choosing a winner", () => {
  const first = extractStudy({
    doi: "10.9999/synthetic-study-a",
    pmid: "99001001",
    provider: "PubMed",
    title: "Synthetic study A",
    text: "A synthetic observational study among adults reported that eczema severity decreased.",
  });
  const second = extractStudy({
    doi: "10.9999/synthetic-study-b",
    pmid: "99001002",
    provider: "Europe PMC",
    title: "Synthetic study B",
    text: "A synthetic observational study among adults reported that eczema severity increased.",
  });
  const result = assessContradictoryEvidence([first, second]);

  assert.equal(result.status, "contradiction_detected");
  assert.equal(result.independentEvidenceUnits, 2);
  assert.equal(result.comparableStudyPairs, 1);
  assert.equal(result.contradictions.length, 1);
  assert.equal(result.contradictions[0].outcome, "eczema severity");
  assert.equal(result.contradictions[0].population, "adults");
  assert.deepEqual(new Set(result.contradictions[0].directions), new Set(["decreased", "increased"]));
  assert.deepEqual(
    new Set(result.contradictions[0].studies.map(({ provenance }) =>
      provenance[0].sourceProvider
    )),
    new Set(["PubMed", "Europe PMC"]),
  );
  assert.equal(result.contradictions[0].recommendation, null);
  assert.equal(result.recommendation, null);
  assert.equal(result.reviewState, "quarantined");
  assert.equal(result.productionEligible, false);
  assert.equal(result.studies[0].sourceRecords[0].source.source_text, first.sourceText);
  assert.equal(result.studies[1].sourceRecords[0].source.source_text, second.sourceText);
});

test("T16 counts duplicate provider records for one DOI or PMID as one evidence unit", () => {
  const pubmed = extractStudy({
    doi: "10.9999/synthetic-shared-study",
    pmid: "99001003",
    provider: "PubMed",
    title: "Synthetic shared study",
    text: "A synthetic observational study among adults reported that eczema severity decreased.",
  });
  const europePmc = extractStudy({
    doi: null,
    pmid: "99001003",
    provider: "Europe PMC",
    title: "Synthetic shared study",
    text: "A synthetic observational study among adults reported that eczema severity decreased.",
  });
  const result = assessContradictoryEvidence([pubmed, europePmc]);

  assert.equal(result.independentEvidenceUnits, 1);
  assert.equal(result.duplicateProviderRecordCount, 1);
  assert.equal(result.status, "not_assessable");
  assert.equal(result.contradictions.length, 0);
  assert.equal(result.studies.length, 1);
  assert.equal(result.studies[0].providerRecordCount, 2);
  assert.deepEqual(
    new Set(result.studies[0].observations.map(({ sourceProvider }) => sourceProvider)),
    new Set(["PubMed", "Europe PMC"]),
  );
  assert.equal(result.studies[0].sourceRecords.length, 2);
});

test("T16 does not merge conflicting DOI values that share a PMID", () => {
  const first = extractStudy({
    doi: "10.9999/synthetic-conflict-a",
    pmid: "99001004",
    provider: "PubMed",
    title: "Synthetic identity conflict",
    text: "A synthetic observational study among adults reported that eczema severity decreased.",
  });
  const second = extractStudy({
    doi: "10.9999/synthetic-conflict-b",
    pmid: "99001004",
    provider: "Europe PMC",
    title: "Synthetic identity conflict",
    text: "A synthetic observational study among adults reported that eczema severity increased.",
  });
  const result = assessContradictoryEvidence([first, second]);

  assert.equal(result.studies.length, 1);
  assert.equal(result.studies[0].identityStatus, "identity_conflict");
  assert.equal(result.studies[0].independent, false);
  assert.equal(result.independentEvidenceUnits, 0);
  assert.equal(result.unresolvedIdentityRecordCount, 2);
  assert.equal(result.contradictions.length, 0);
  assert.equal(result.studies[0].sourceRecords.length, 2);
});

test("T16 leaves incomplete outcome findings unassessed and preserves the records", () => {
  const first = extractStudy({
    doi: "10.9999/synthetic-incomplete-a",
    provider: "PubMed",
    title: "Synthetic incomplete study A",
    text: "A synthetic study among adults measured eczema severity.",
  });
  const second = extractStudy({
    doi: "10.9999/synthetic-incomplete-b",
    provider: "Crossref",
    title: "Synthetic incomplete study B",
    text: "A synthetic study among adults assessed an outcome but did not report its direction.",
  });
  const result = assessContradictoryEvidence([first, second]);

  assert.equal(result.status, "not_assessable");
  assert.equal(result.independentEvidenceUnits, 2);
  assert.equal(result.comparableStudyPairs, 0);
  assert.equal(result.contradictions.length, 0);
  assert.ok(result.studies.every(({ observations }) =>
    observations.every(({ outcome, direction }) => outcome === null && direction === null)
  ));
  assert.ok(result.studies.every(({ sourceRecords }) => sourceRecords.length === 1));
});
