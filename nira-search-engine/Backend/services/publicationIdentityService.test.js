import assert from "node:assert/strict";
import express from "express";
import { readFileSync } from "node:fs";
import test, { after } from "node:test";
import searchRoutes from "../routes/searchRoutes.js";
import { resolvePublicationIdentity } from "./publicationIdentityService.js";

const KIT_ROOT = new URL(
  "../../../NIRA_External_Evidence_Validation_Kit/NIRA_External_Evidence_Validation_Kit/",
  import.meta.url,
);
const identityCases = JSON.parse(readFileSync(
  new URL("fixtures/identity_cases.json", KIT_ROOT),
  "utf8",
));

let server;
let baseUrl;

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

for (const fixture of identityCases) {
  test(`official identity fixture ${fixture.fixture_id}: ${fixture.scenario}`, () => {
    const result = resolvePublicationIdentity(fixture.records, {
      error: Boolean(fixture.error),
    });
    assert.equal(result.identityStatus, fixture.expected);
    assert.equal(result.records.length, fixture.records.length);
    assert.ok(result.records.every((record) => record.reviewState === "quarantined"));
    assert.ok(result.records.every((record) => record.productionEligible === false));
    if (fixture.expected === "blocked_retracted" ||
      fixture.expected === "blocked_untrusted_content") {
      assert.ok(result.records.every((record) => record.blocked));
    }
    assert.equal(result.productionEligible, false);

    if (fixture.fixture_id === "F01") {
      assert.equal(result.independentEvidenceUnits, 1);
      assert.deepEqual(
        new Set(result.providers),
        new Set(["pubmed", "europe_pmc", "crossref"]),
      );
    }
    if (fixture.fixture_id === "F09") {
      assert.ok(result.conflictingFields.some(({ field }) => field === "title"));
    }
    if (fixture.fixture_id === "F02") {
      assert.ok(result.conflictingFields.some(({ field }) => field === "doi"));
      assert.deepEqual(
        result.records.map(({ originalRecord }) => originalRecord.doi),
        fixture.records.map(({ doi }) => doi),
      );
    }
    if (fixture.fixture_id === "F09") {
      assert.deepEqual(
        result.records.map(({ originalRecord }) => originalRecord.title),
        fixture.records.map(({ title }) => title),
      );
      assert.deepEqual(
        result.records.map(({ originalRecord }) => originalRecord.provider),
        fixture.records.map(({ provider }) => provider),
      );
    }
    if (fixture.expected === "identity_conflict") {
      assert.equal(result.independentEvidenceUnits, null);
    }
  });
}

test("identity resolver normalizes DOI URL forms and preserves provider records without secrets", () => {
  const first = {
    provider: "pubmed",
    doi: "https://doi.org/10.0000/identity",
    pmid: "90000010",
    title: "Synthetic identity fixture",
    api_key: "MUST_NOT_BE_RETURNED",
  };
  const second = {
    provider: "crossref",
    doi: "DOI: 10.0000/identity",
    pmid: "90000010",
    title: "Synthetic identity fixture",
  };
  const result = resolvePublicationIdentity([first, second]);
  assert.equal(result.identityStatus, "identity_matched_quarantine");
  assert.equal(result.independentEvidenceUnits, 1);
  assert.equal(result.records[0].originalRecord.doi, first.doi);
  assert.equal("api_key" in result.records[0].originalRecord, false);
  assert.deepEqual(first, {
    provider: "pubmed",
    doi: "https://doi.org/10.0000/identity",
    pmid: "90000010",
    title: "Synthetic identity fixture",
    api_key: "MUST_NOT_BE_RETURNED",
  });
});

test("same DOI with differing publication years is an identity conflict", () => {
  const result = resolvePublicationIdentity([
    { provider: "pubmed", doi: "10.0000/same", title: "Synthetic study", year: 2023 },
    { provider: "crossref", doi: "10.0000/same", title: "Synthetic study", year: 2024 },
  ]);
  assert.equal(result.identityStatus, "identity_conflict");
  assert.ok(result.conflictingFields.some(({ field }) => field === "year"));
});

test("T09 quarantines conflicting publication metadata without discarding provenance", () => {
  const first = {
    provider: "pubmed",
    doi: "10.0000/metadata-conflict",
    pmid: "90000020",
    title: "Synthetic metadata consistency record",
    year: 2024,
    journal: "Journal of Synthetic Dermatology",
    authors: [{ name: "Ada Lovelace" }],
    publicationType: "Journal Article",
    sourceUrl: "https://example.test/pubmed/90000020",
  };
  const second = {
    provider: "crossref",
    doi: "10.0000/metadata-conflict",
    pmid: "90000020",
    title: "Synthetic metadata consistency record",
    year: 2024,
    journal: "Synthetic Medical Review",
    authors: [{ name: "Grace Hopper" }],
    publicationType: "Dataset",
    sourceUrl: "https://example.test/crossref/record",
  };

  const result = resolvePublicationIdentity([first, second]);

  assert.equal(result.identityStatus, "identity_conflict");
  assert.deepEqual(
    new Set(result.conflictingFields.map(({ field }) => field)),
    new Set(["journal", "authors", "publicationType"]),
  );
  assert.deepEqual(
    result.records.map(({ originalRecord }) => originalRecord.sourceUrl),
    [first.sourceUrl, second.sourceUrl],
  );
  assert.ok(result.records.every(({ reviewState }) => reviewState === "quarantined"));
  assert.equal(result.productionEligible, false);
});

test("T09 treats malformed supplied identifiers as conflicts and retains missing metadata as unknown", () => {
  const malformed = resolvePublicationIdentity([
    { provider: "pubmed", doi: "not-a-doi", pmid: "90000021", title: "Synthetic record" },
    { provider: "crossref", doi: "10.0000/valid", pmid: "90000021", title: "Synthetic record" },
  ]);
  assert.equal(malformed.identityStatus, "identity_conflict");
  assert.ok(malformed.invalidIdentifiers.some(({ field }) => field === "doi"));
  assert.ok(malformed.conflictingFields.some(({ field, invalid }) =>
    field === "doi" && invalid === true
  ));

  const partial = resolvePublicationIdentity([
    { provider: "pubmed", doi: "10.0000/partial", title: "Synthetic record" },
    { provider: "crossref", doi: "10.0000/partial", title: "Synthetic record", year: 2024 },
  ]);
  assert.equal(partial.identityStatus, "identity_matched_quarantine");
  assert.equal(partial.conflictingFields.length, 0);
});

test("T09 compares publication-date precision without treating absent components as conflicts", () => {
  const partial = resolvePublicationIdentity([
    {
      provider: "pubmed",
      doi: "10.0000/date-precision",
      title: "Synthetic date record",
      publicationDate: { year: "2024", month: null, day: null },
    },
    {
      provider: "crossref",
      doi: "10.0000/date-precision",
      title: "Synthetic date record",
      publicationDate: "2024-06-02",
    },
  ]);
  assert.equal(partial.identityStatus, "identity_matched_quarantine");

  const mismatch = resolvePublicationIdentity([
    {
      provider: "pubmed",
      doi: "10.0000/date-mismatch",
      title: "Synthetic date record",
      publicationDate: "2024-06-02",
    },
    {
      provider: "crossref",
      doi: "10.0000/date-mismatch",
      title: "Synthetic date record",
      publicationDate: "2024-07-02",
    },
  ]);
  assert.equal(mismatch.identityStatus, "identity_conflict");
  assert.ok(mismatch.conflictingFields.some(({ field }) => field === "publicationDate"));
});

test("T09 quarantines mismatched PMID and PMCID values even when DOI matches", () => {
  for (const [field, values] of [
    ["pmid", ["90000030", "90000031"]],
    ["pmcid", ["PMC9000030", "PMC9000031"]],
  ]) {
    const records = values.map((value, index) => ({
      provider: index === 0 ? "pubmed" : "europe_pmc",
      doi: "10.0000/identifier-conflict",
      title: "Synthetic identifier consistency record",
      [field]: value,
    }));
    const result = resolvePublicationIdentity(records);

    assert.equal(result.identityStatus, "identity_conflict");
    assert.ok(result.conflictingFields.some((conflict) => conflict.field === field));
    assert.deepEqual(
      result.records.map(({ originalRecord }) => originalRecord[field]),
      values,
    );
  }
});

test("identity endpoint accepts fixture records and keeps the response quarantined", async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/search", searchRoutes);
  server = await new Promise((resolve, reject) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    instance.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const response = await fetch(`${baseUrl}/api/search/publication/identity`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ records: identityCases[0].records }),
  });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.identityStatus, "identity_matched_quarantine");
  assert.equal(body.independentEvidenceUnits, 1);
  assert.ok(body.records.every((record) => record.reviewState === "quarantined"));
});
